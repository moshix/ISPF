/**
 * The files of CLISTs: OPENFILE, GETFILE, PUTFILE and CLOSFILE (z/OS TSO/E CLISTs, SA32-0978,
 * chapter 10), &SYSDSN, LISTDSI, and the TSO commands ALLOCATE, FREE, DELETE, RENAME and LISTDS,
 * for ordinary files and folders. Nothing here starts a program or a shell.
 *
 * Names. A sequential data set is a file, a partitioned one is a folder, and a member is a file in
 * it. Each name can stand for more than one place, and the first that exists is taken:
 *
 * - Unquoted, `notes.txt` or `work/notes.txt`: from the current folder of the host. With a member,
 *   `A.B(C)`, then also the folder A/B of the data set library, as everywhere in the editor.
 * - Quoted, `'A.B.C'` or `'A.B(C)'`: complete, so first in the data set library, then as the name
 *   of a file in the current folder. Quoted names with a slash are paths.
 * - In each place the exact name comes first, then one that differs only in upper and lower case,
 *   because PROC folds its parameters. Letters such as ß and SS are the same only for a name that
 *   is all in upper case. When several files fit equally well, the name is refused.
 * - A member is also found without its extension. The usual extension of the library is always
 *   fine. Any other one is a guess, which is good enough to read a file but never to change it.
 *
 * Writing. A file that is open for OUTPUT or UPDATE never changes itself. The new contents go to a
 * temporary file next to it, which replaces it in one step at CLOSFILE. So the old file stays as it
 * was after a disk error, after an abort, or when another program changed it in the meantime. When
 * the CLIST fails before CLOSFILE, OUTPUT does not replace a file that had contents: the new records
 * go to a new file next to it. Everything else that was written is saved then. The
 * new file keeps the permissions and, if possible, the group; access control lists and extended
 * attributes are lost, as with ISPF tables. Files with several hard links and files of other
 * users are refused, because a replacement would break them.
 *
 * saveFile of the files package is not used: it needs all contents in memory, writes in place in
 * some cases, and starts `cp` on macOS.
 */

import { randomBytes } from 'node:crypto';
import { accessSync, constants, readdirSync, statSync, type BigIntStats, type Dirent } from 'node:fs';
import { access, link, lstat, open, readdir, readlink, realpath, rename, rm, rmdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import { EOL, homedir, platform } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { CommandError } from '@ispf/core';
import { checkName, libraryPath, parseDataSet, pathTarget, type LibraryConfig } from '@ispf/files';
import type { HostResult } from '../engine.ts';
import type { ClistFileCommand, ClistFileService } from './engine.ts';
import { ClistError } from './errors.ts';
import type { SysdsnResult } from './functions.ts';
import type { ClistFiles } from './interpreter.ts';
import { splitValues } from './parameters.ts';
import { FlaggedText, MAX_TEXT } from './text.ts';

/** What this module needs from the application. */
export interface FileHost {
  /** Where unquoted names start: the folder of the edited file, or the working directory. */
  readonly cwd: string;
  readonly library: LibraryConfig;
  /** The signal of the run. After an abort no file is replaced any more: the old ones stay. */
  readonly signal: AbortSignal;
  /**
   * Files and folders that no CLIST may create, change, rename or delete, with everything below
   * them: the programs that the editor starts, such as the REXX helper, and its settings. A CLIST
   * can never start a program, but else it could replace one and let the editor start that. They
   * need not exist. Blank ones do not count.
   */
  readonly protectedPaths: readonly string[];
  /**
   * One sentence that says why this file must not be created, changed, replaced or removed now, for
   * example because it has unsaved changes in the editor. It gets the real path. It is asked at
   * OPENFILE and again right before a file is replaced. `id` is what fileId gives for it. Compare
   * files by that and not by their paths, because one file can have several real paths.
   */
  busy?(path: string, id: string): string | undefined | Promise<string | undefined>;
  /**
   * Asks the user before DELETE removes something, whatever CONTROL PROMPT says. `all` is yes for
   * this file and for all further ones of this DataSets object. Undefined, no answer, means no.
   */
  confirm(question: DeleteQuestion): Promise<'yes' | 'no' | 'all' | undefined>;
}

export interface DeleteQuestion {
  /** The full real path. The question must show all of it. It can hold control characters; `shown` has none. */
  readonly path: string;
  readonly shown: string;
  /** An empty folder, not a file. */
  readonly folder: boolean;
}

/** A line of a command: `output` is what the user asked for; CONTROL NOMSG suppresses only `information`. */
export interface FileCommandLine {
  readonly kind: 'output' | 'information' | 'error';
  readonly text: string;
}
export interface FileCommandResult {
  readonly rc: number;
  readonly lines: readonly FileCommandLine[];
}

export type Disposition = 'OLD' | 'SHR' | 'NEW' | 'MOD';

/** What ALLOCATE has connected to a file name. */
export interface Allocation {
  readonly file: string;
  /** The file or the folder. For a member that does not exist yet, where OPENFILE OUTPUT creates it. */
  readonly path: string;
  /** The folder of a member, otherwise the same as `path`: what LISTDSI describes. */
  readonly dataSet: string;
  readonly disposition: Disposition;
  /** It did not exist, which OLD and SHR allow for a member only. */
  readonly missing: boolean;
  /** The name as written in ALLOCATE, so that FREE finds it when the file is gone. */
  readonly name: string;
  /** The member was found only by a guess of its extension: the file can be read, but not changed. */
  readonly guessed: boolean;
}

/** How much is read or written at once. */
const CHUNK = 64 * 1024;
/** Above this size LISTDSI and LISTDS do not look for the longest line, which needs the whole file. */
const LARGEST_SCAN = 256 * 1024 * 1024;
const LF = 10;
const CR = 13;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const FILE_NAME = /^[A-Z#$@][A-Z0-9#$@]{0,7}$/;
/** Every record is decoded alone, which works because no part of a longer UTF-8 character looks like a line end. */
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// ------------------------------------------------------------- errors

/** Temporary files, and the age at which no CLIST can still be writing one, even if the clocks of two computers differ. */
const TEMP_NAME = /^\.[0-9a-f]{16}\.ispf\.tmp$/;
const OLD_TEMP_MS = 2 * 24 * 60 * 60_000;

const codeOf = (error: unknown): string | undefined => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined);
/** ENOTDIR: a part of the path is a file, so there is nothing behind it. */
const isMissing = (error: unknown): boolean => codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR';
const isDenied = (error: unknown): boolean => codeOf(error) === 'EACCES' || codeOf(error) === 'EPERM';

const REASONS: Readonly<Record<string, string>> = {
  EACCES: 'there is no permission for it', EPERM: 'the system does not allow it', EROFS: 'the disk is read-only',
  ENOENT: 'it does not exist', ENOTDIR: 'a part of its path is not a folder', EISDIR: 'it is a folder', ENOTEMPTY: 'the folder is not empty',
  ENOSPC: 'the disk is full', EDQUOT: 'the disk quota is used up', EIO: 'the disk has an error', EMFILE: 'too many files are open',
  ENAMETOOLONG: 'the name is too long', ELOOP: 'its links lead back to themselves', EBUSY: 'another program uses it',
  EXDEV: 'the two names are on different disks',
};
/** The reason of a system error as a part of a sentence. Rethrows what is no system error: that is a bug and must not be hidden. */
function reasonOf(error: unknown): string {
  const code = codeOf(error);
  if (code === undefined || !(error instanceof Error)) throw error;
  return REASONS[code] ?? error.message;
}

/** A path for a message. File names can hold control characters, which would disturb the screen. */
const show = (path: string): string => path.replace(/\p{Cc}/gu, '?');

/** A name that leads to no usable file. The message is a full sentence. */
class NameProblem extends Error {
  constructor(readonly why: 'invalid' | 'notPartitioned' | 'ambiguous' | 'guessed', message: string) {
    super(message);
  }
}

/** Ends a command with an error line. */
class Refused extends Error {
  constructor(message: string, readonly rc = 12) {
    super(message);
  }
}

const notOpened = (reason: string): ClistError => new ClistError(348, 0, reason);

/** The new contents are complete, but their place is not free: the file changed, or the editor needs it. */
class Displaced extends ClistError {
  constructor(reason: string) {
    super(348, 0, reason.replace(/\.$/, ''));
  }
}

const guessMessage = (path: string): string =>
  `The name fits ${show(path)} only by a guess, so the file was not changed. Write its name in full: ${show(basename(path))}`;

// ------------------------------------------------------------- finding files

/**
 * &SYSDSN has to be synchronous, and everything else must not be. So that both follow the same
 * rules, the search is a generator: it yields what it wants to know from the disk, and two small
 * drivers get the answers, one with synchronous and one with asynchronous calls. An empty answer
 * means that there is no such file or folder. Other errors are thrown into the generator.
 */
interface Question {
  readonly ask: 'stat' | 'list';
  readonly path: string;
}
interface Answer {
  readonly stats?: BigIntStats;
  readonly entries?: readonly Dirent[];
}
type Search<T> = Generator<Question, T, Answer>;

const statOf = (path: string): Question => ({ ask: 'stat', path });
const listOf = (path: string): Question => ({ ask: 'list', path });

function searchNow<T>(search: Search<T>): T {
  let step = search.next();
  while (!step.done) {
    const { ask, path } = step.value;
    let answer: Answer = {};
    try {
      answer = ask === 'stat' ? { stats: statSync(path, { bigint: true }) } : { entries: readdirSync(path, { withFileTypes: true }) };
    } catch (error) {
      if (!isMissing(error)) {
        step = search.throw(error);
        continue;
      }
    }
    step = search.next(answer);
  }
  return step.value;
}

async function searchLater<T>(search: Search<T>): Promise<T> {
  let step = search.next();
  while (!step.done) {
    const { ask, path } = step.value;
    let answer: Answer = {};
    try {
      answer = ask === 'stat' ? { stats: await stat(path, { bigint: true }) } : { entries: await readdir(path, { withFileTypes: true }) };
    } catch (error) {
      if (!isMissing(error)) {
        step = search.throw(error);
        continue;
      }
    }
    step = search.next(answer);
  }
  return step.value;
}

/** Equal for names that differ only in case, or in how an accented letter is stored. */
const lowerKey = (name: string): string => name.toLowerCase().normalize('NFC');
/** The same for names that PROC has folded to upper case, where ß has become SS. */
const upperKey = (name: string): string => name.toUpperCase().normalize('NFC');
type Key = (name: string) => string;
/** Masse and maße are different files, unless the operand is all in upper case and nobody can tell any more. */
const keyFor = (operand: string): Key => (operand === operand.toUpperCase() ? upperKey : lowerKey);

/** The one name that fits, or undefined. */
function onlyOne(fitting: readonly string[], wanted: string, folder: string): string | undefined {
  if (fitting.length > 1) {
    throw new NameProblem('ambiguous', `${show(wanted)} could be ${fitting.slice(0, 4).map(show).join(', ')} in ${show(folder)}. Write the exact name.`);
  }
  return fitting[0];
}

interface Found {
  readonly path: string;
  readonly stats: BigIntStats;
}

/**
 * The file or folder with this path, in the case as written or, if there is none, in another one.
 * Normally that is one call, and two calls and one list when only the last name is wrong: the
 * search first goes up to the last folder that exists, and from there down again.
 */
function* findPath(path: string, key: Key): Search<Found | undefined> {
  let { stats } = yield statOf(path);
  if (stats) return { path, stats };
  const names: string[] = [];
  let at = path;
  while (!stats) {
    const folder = dirname(at);
    if (folder === at) return undefined;
    names.unshift(basename(at));
    at = folder;
    ({ stats } = yield statOf(at));
  }
  for (const name of names) {
    let entries: Answer['entries'];
    try {
      ({ entries } = yield listOf(at));
    } catch (error) {
      // A folder can allow its files to be used but not to be listed. The exact name is missing there in any case.
      if (isDenied(error)) return undefined;
      throw error;
    }
    const match = onlyOne((entries ?? []).map((entry) => entry.name).filter((entry) => key(entry) === key(name)), name, at);
    if (match === undefined) return undefined;
    at = join(at, match);
    ({ stats } = yield statOf(at));
    // A link that leads nowhere.
    if (!stats) return undefined;
  }
  return { path: at, stats };
}

/**
 * The file of a member: its name, its name in another case, with the usual extension of the library
 * type, and at last with any extension, which is a guess. These are the rules of memberTarget in the
 * files package, which can neither be synchronous nor tell why a folder cannot be read. Folders are
 * no members.
 */
function* findMember(folder: string, member: string, extensions: LibraryConfig['extensions'], key: Key): Search<{ asked: string; found?: Found; guessed: boolean }> {
  const usual = member + (extname(member) ? '' : extensions[basename(folder).toUpperCase()] ?? '');
  const asked = join(folder, usual);
  const exact = (yield statOf(join(folder, member))).stats;
  if (exact && !exact.isDirectory()) return { asked: join(folder, member), found: { path: join(folder, member), stats: exact }, guessed: false };
  const { entries = [] } = yield listOf(folder);
  const names = entries.filter((entry) => !entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name);
  const named = (name: string): string | undefined => (names.includes(name) ? name : onlyOne(names.filter((entry) => key(entry) === key(name)), name, folder));
  const known = named(member) ?? named(usual);
  // notes.txt must not become notes.txt.bak.
  const name = known ?? (extname(member) ? undefined : onlyOne(names.filter((entry) => key(parse(entry).name) === key(member)), member, folder));
  const guessed = known === undefined && name !== undefined;
  if (name === undefined) return { asked, guessed };
  const { stats } = yield statOf(join(folder, name));
  return stats && !stats.isDirectory() ? { asked, found: { path: join(folder, name), stats }, guessed } : { asked, guessed: false };
}

interface DataSetName {
  readonly text: string;
  readonly quoted: boolean;
  /** Without quotes and without the member. */
  readonly base: string;
  readonly member?: string;
  readonly key: Key;
}

function parseName(written: string): DataSetName {
  const text = written.trim();
  const quoted = text.startsWith("'");
  if (quoted && (text.length < 2 || !text.endsWith("'"))) throw new NameProblem('invalid', `The quote at the end of ${show(text)} is missing`);
  const name = quoted ? text.slice(1, -1).replaceAll("''", "'") : text;
  if (!name.trim()) throw new NameProblem('invalid', 'The data set name is missing');
  if (name.includes('\0')) throw new NameProblem('invalid', `${show(name)} is not a valid name`);
  const key = keyFor(text);
  const [, base = name, inside] = /^([^]+)\(([^()]*)\)$/.exec(name) ?? [];
  // A quoted name is complete, so nothing may be taken away from it: it would become the name of another file.
  if (quoted && ([name, base, inside ?? ''].some((part) => part !== part.trim()) || name.includes('"') || /^'[^]*'$/.test(base))) {
    throw new NameProblem('invalid', `${show(text)} has blanks at the start or the end of the name, or quotes in it`);
  }
  if (inside === undefined) return { text, quoted, base, key };
  const member = inside.trim();
  try {
    checkName(member);
  } catch (error) {
    if (error instanceof CommandError) throw new NameProblem('invalid', `"${show(member)}" is not a valid member name`);
    throw error;
  }
  return { text, quoted, base, member, key };
}

type Kind = 'library' | 'path';

/** Where a name leads. */
interface Place {
  /** `missing`: neither the file nor, for a member, its folder. `noMember`: the folder exists, the member does not. */
  readonly state: 'file' | 'folder' | 'device' | 'missing' | 'noMember';
  /** What was found, else where a new one belongs. */
  readonly path: string;
  /** The same in the case of the operand, for a new name. */
  readonly asked: string;
  /** The folder of a member, otherwise the same as `path`. */
  readonly dataSet: string;
  readonly kind: Kind;
  readonly stats?: BigIntStats;
  readonly member?: string;
  /** See Allocation. */
  readonly guessed: boolean;
  readonly key: Key;
}

const stateOf = (stats: BigIntStats): Place['state'] => (stats.isFile() ? 'file' : stats.isDirectory() ? 'folder' : 'device');

/** The places that a name can stand for, in order. */
function placesOf(name: DataSetName, { cwd, library }: FileHost): { kind: Kind; path: string }[] {
  const path = { kind: 'path' as const, path: pathTarget(name.base, cwd).path };
  const dataSet = parseDataSet(name.text);
  if (!dataSet) return [path];
  try {
    const inLibrary = { kind: 'library' as const, path: resolve(libraryPath(library, dataSet)) };
    return name.quoted ? [inLibrary, path] : [path, inLibrary];
  } catch (error) {
    // A qualifier that Windows cannot store.
    if (error instanceof CommandError) return [path];
    throw error;
  }
}

/** Finds what a name stands for. `only` restricts it to one kind of place, for the second name of RENAME. */
function* locate(written: string | DataSetName, host: FileHost, only?: Kind): Search<Place> {
  const name = typeof written === 'string' ? parseName(written) : written;
  const all = placesOf(name, host);
  const some = all.filter((place) => place.kind === only);
  const places = some.length ? some : all;
  const { member, key } = name;
  for (const { kind, path } of places) {
    const found = yield* findPath(path, key);
    if (!found) continue;
    if (member === undefined) return { ...found, state: stateOf(found.stats), asked: path, dataSet: found.path, kind, key, guessed: false };
    if (!found.stats.isDirectory()) throw new NameProblem('notPartitioned', `${show(found.path)} is a file, not a folder, so it has no members`);
    const result = yield* findMember(found.path, member, host.library.extensions, key);
    const common = { asked: result.asked, dataSet: found.path, kind, member, key, guessed: result.guessed };
    return result.found ? { ...result.found, ...common, state: stateOf(result.found.stats) } : { ...common, path: result.asked, state: 'noMember' };
  }
  const first = places[0];
  if (!first) throw new Error('Internal error: a name has no place');
  if (member !== undefined) {
    // An ordinary file can have parentheses in its name, such as notes(2).
    const path = pathTarget(`${name.base}(${member})`, host.cwd).path;
    const { stats } = yield statOf(path);
    if (stats) return { state: stateOf(stats), path, asked: path, dataSet: path, kind: 'path', stats, key, guessed: false };
  }
  return { state: 'missing', path: first.path, asked: first.path, dataSet: first.path, kind: first.kind, key, guessed: false, ...(member !== undefined && { member }) };
}

/** The path for a new file. Its folder must exist, but can be written in another case. */
async function pathForNew(place: Place): Promise<string> {
  if (place.state === 'missing' && place.member !== undefined) throw new Refused(`The folder ${show(place.path)} does not exist`);
  const folder = await searchLater(findPath(dirname(place.asked), place.key));
  if (!folder?.stats.isDirectory()) {
    const hint = place.kind === 'library' ? '. A name in quotes is complete; without quotes it starts in the current folder' : '';
    throw new Refused(`The folder ${show(dirname(place.asked))} does not exist${hint}`);
  }
  return join(folder.path, basename(place.asked));
}

/**
 * Refuses a file that the name does not really mean, before it is changed: one that was found with a
 * guessed extension, and one with other letters. Some disks, that of macOS for example, take masse
 * and maße for the same name, so there even the first look finds the wrong file.
 */
async function checkCertain({ path, guessed, key }: Pick<Place, 'path' | 'guessed' | 'key'>): Promise<void> {
  if (guessed) throw new NameProblem('guessed', guessMessage(path));
  if (key === upperKey || lowerKey(await realpath(path)) === lowerKey(path)) return;
  // There is a link on the way, or other letters. Each folder tells how it writes the name.
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    const names = await readdir(dirname(at)).catch(() => undefined);
    if (!names || names.some((name) => lowerKey(name) === lowerKey(basename(at)))) continue;
    const real = names.find((name) => upperKey(name) === upperKey(basename(at)));
    throw new NameProblem('guessed', guessMessage(join(dirname(at), real ?? basename(at))));
  }
}

/** The real path, also of what does not exist yet, and of a link that leads to nothing: then it is the path that would be created. */
async function realPathOf(path: string): Promise<string> {
  let links = 0;
  let missing: string[] = [];
  for (let at = resolve(path); ;) {
    const real = await realpath(at).catch(() => undefined);
    if (real !== undefined) return join(real, ...missing);
    const target = links < 40 ? await readlink(at).catch(() => undefined) : undefined;
    if (target !== undefined) {
      links++;
      // The folder can be a link itself, and .. in the target starts from where it really is.
      const folder = await realpath(dirname(at)).catch(() => dirname(at));
      at = join(resolve(folder, target), ...missing);
      missing = [];
      continue;
    }
    if (dirname(at) === at) return join(at, ...missing);
    missing.unshift(basename(at));
    at = dirname(at);
  }
}

/** The device and the number of a file, as text. Some network disks have no numbers; then the real path has to do. */
async function numberOf(path: string): Promise<string | undefined> {
  const stats = await stat(path, { bigint: true }).catch(() => undefined);
  if (!stats) return undefined;
  return stats.ino ? `${stats.dev}:${stats.ino}` : `path:${upperKey(await realpath(path).catch(() => path))}`;
}

/**
 * Tells which file or folder a path means. Even the real path is not unique: on macOS a file below
 * /Users has another one below /System/Volumes/Data, and realpath leaves both as they are. For what
 * does not exist yet it is the nearest folder that does, with the rest of the path.
 */
export async function fileId(path: string): Promise<string> {
  return (await idsOf(path, (name) => name.normalize('NFC')))[0];
}

/** The identity of a path, and after it those of all folders above it. */
async function idsOf(path: string, key: Key): Promise<[string, ...string[]]> {
  const ids: string[] = [];
  /** Names that do not exist, the last one first. */
  const missing: string[] = [];
  for (let at = await realPathOf(path); ; at = dirname(at)) {
    const number = await numberOf(at);
    if (number === undefined) {
      missing.push(key(basename(at)));
    } else {
      // The folder in which the missing ones would be. Now they get their identities.
      while (missing.length) {
        ids.push([number, ...missing.toReversed()].join('/'));
        missing.shift();
      }
      ids.push(number);
    }
    if (dirname(at) === at) break;
  }
  const [first = `path:${path}`, ...rest] = ids;
  return [first, ...rest];
}

/** Whether two paths are the same name of the same file. Hard links are different names. */
async function isSamePath(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  if (await fileId(a) !== await fileId(b)) return false;
  return upperKey(basename(await realPathOf(a))) === upperKey(basename(await realPathOf(b)));
}

/** Whether `path` is `folder` or below it, by the text. Without case, because many disks ignore it; on others that protects a little more than necessary. */
function isWithin(path: string, folder: string): boolean {
  const way = relative(upperKey(folder), upperKey(path));
  return way === '' || !(way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way));
}

/**
 * For a file that no CLIST may change, one sentence that says so. It is one of the protected files,
 * or below one, or it would take the place of a folder that a protected path needs. The identities
 * find every spelling of a path; the text also works when the disk gives no identities. The editor
 * asks it too, for ISREDIT commands that write files.
 */
export async function whyProtected(host: Pick<FileHost, 'protectedPaths'>, path: string): Promise<string | undefined> {
  const real = await realPathOf(path);
  const ids = await idsOf(real, upperKey);
  for (const each of host.protectedPaths) {
    if (!each.trim()) continue;
    const theirs = await realPathOf(each);
    const theirIds = await idsOf(theirs, upperKey);
    if (ids.includes(theirIds[0]) || theirIds.includes(ids[0]) || isWithin(real, theirs) || isWithin(theirs, real)) {
      return `${show(path)} belongs to the editor or to a program that it starts. A CLIST cannot change it`;
    }
  }
  return undefined;
}

const whyBusy = async (host: FileHost, path: string): Promise<string | undefined> => host.busy?.(path, await fileId(path));

/** Why a file must not be created, changed or removed now, or undefined. Expects the real path. */
const whyNot = async (host: FileHost, path: string): Promise<string | undefined> => (await whyProtected(host, path)) ?? whyBusy(host, path);

// ------------------------------------------------------------- reading

/** Opens an ordinary file. It never waits for a pipe or a terminal, and the attributes are those of exactly this file. */
async function openForReading(path: string): Promise<{ handle: FileHandle; stats: BigIntStats }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat({ bigint: true });
    if (stats.isDirectory()) throw notOpened(`${show(path)} is a folder. Allocate one of its members, as in DATASET(name(member))`);
    if (!stats.isFile()) throw notOpened(`${show(path)} is not an ordinary file`);
    return { handle, stats };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Reads a part of a file. The result is shorter than asked only at the end of the file. */
async function readPart(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  // A new buffer each time, because parts of it are kept as records.
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

interface FileRecord {
  readonly text: string;
  /** Where its text is in the file, in bytes, without the line end. */
  readonly start: number;
  readonly end: number;
}

/** Splits a file into records, which end with LF or CRLF. Only the current part of the file is in memory. */
class RecordReader {
  private chunk: Buffer = Buffer.alloc(0);
  /** Position of `chunk` in the file, and of the next byte in `chunk`. */
  private base = 0;
  private at = 0;
  private count = 0;
  /** Bytes before the first record: the byte order mark. */
  start = 0;
  /** What new records get: the first line end of the file, if it is near the start, else that of the system. */
  lineEnd = EOL;
  /** The file has no records at all. */
  empty = false;

  constructor(private readonly handle: FileHandle, private readonly path: string) {}

  /** Reads the first part, so that OPENFILE already finds out whether the file can be read. */
  async begin(): Promise<this> {
    await this.fill();
    if (this.chunk.subarray(0, BOM.length).equals(BOM)) this.start = this.at = BOM.length;
    this.empty = this.at === this.chunk.length;
    const newline = this.chunk.indexOf(LF);
    if (newline >= 0) this.lineEnd = this.chunk[newline - 1] === CR ? '\r\n' : '\n';
    // Not text at all: better to say so before the program has started to work with it.
    if (this.chunk.includes(0)) throw this.bad('has a NUL byte, so it is not a text file');
    return this;
  }

  /** The next record, or undefined at the end of the file. */
  async next(): Promise<FileRecord | undefined> {
    const start = this.base + this.at;
    const parts: Buffer[] = [];
    let length = 0;
    while (true) {
      if (this.at === this.chunk.length && !(await this.fill())) {
        // The last line can be without a line end.
        return length ? this.record(Buffer.concat(parts, length), start) : undefined;
      }
      const newline = this.chunk.indexOf(LF, this.at);
      const end = newline < 0 ? this.chunk.length : newline;
      parts.push(this.chunk.subarray(this.at, end));
      length += end - this.at;
      this.at = newline < 0 ? end : end + 1;
      // A character has at most four bytes, so what is longer cannot be a record that is short enough.
      if (length > 4 * MAX_TEXT + 1) throw this.bad(`has a record longer than ${MAX_TEXT} characters: record ${this.count + 1}`);
      if (newline < 0) continue;
      const bytes = parts.length === 1 && parts[0] ? parts[0] : Buffer.concat(parts, length);
      return this.record(bytes[length - 1] === CR ? bytes.subarray(0, length - 1) : bytes, start);
    }
  }

  private async fill(): Promise<boolean> {
    this.base += this.chunk.length;
    this.at = 0;
    this.chunk = await readPart(this.handle, this.base, CHUNK);
    return this.chunk.length > 0;
  }

  private record(bytes: Buffer, start: number): FileRecord {
    this.count++;
    if (bytes.includes(0)) throw this.bad(`has a NUL byte in record ${this.count}, so it is not a text file`);
    let text: string;
    try {
      text = DECODER.decode(bytes);
    } catch {
      throw this.bad(`is not UTF-8 text: record ${this.count} cannot be read`);
    }
    if (isTooLong(text)) throw this.bad(`has a record longer than ${MAX_TEXT} characters: record ${this.count}`);
    return { text, start, end: start + bytes.length };
  }

  private bad(what: string): ClistError {
    return notOpened(`${show(this.path)} ${what}`);
  }
}

/** Longer than a variable can be. Characters are counted only when their number can matter. */
const isTooLong = (text: string): boolean => text.length > MAX_TEXT && (text.length > 2 * MAX_TEXT || Array.from(text).length > MAX_TEXT);

function encodeRecord(record: string): Buffer {
  if (/[\n\0]/.test(record)) throw notOpened('The record has a line end or a NUL character in it, so it cannot be one line of a file. Nothing was written.');
  if (isTooLong(record)) throw notOpened(`The record is longer than ${MAX_TEXT} characters. Nothing was written.`);
  if (record.endsWith('\r')) throw notOpened('The record ends with a carriage return, which would become a part of the line end. Nothing was written.');
  // It would silently become a replacement character.
  if (!record.isWellFormed()) throw notOpened('The record has half of a character pair, which UTF-8 cannot store. Nothing was written.');
  return Buffer.from(record, 'utf8');
}

// ------------------------------------------------------------- writing

/** The file that is to be replaced. */
interface Target {
  /** The real path, so that a link to the file stays a link. */
  readonly path: string;
  /** Undefined when the file does not exist yet. */
  readonly stats: BigIntStats | undefined;
}

/** Whether a file is still the same one with the same contents. Nothing but reading leaves all of these alone. */
const isUnchanged = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

/** The next contents of a file: a temporary file in the same folder, which takes its place at the end. */
class Replacement {
  private parts: Buffer[] = [];
  private waiting = 0;
  private open = true;

  private constructor(private readonly target: Target, private readonly temp: string, private readonly handle: FileHandle, private readonly host: FileHost) {}

  static async create(target: Target, host: FileHost): Promise<Replacement> {
    const { path, stats } = target;
    if (stats) {
      // A rename needs no permission for the old file, so a protected one has to be asked for.
      await access(path, constants.W_OK);
      if (stats.nlink > 1n) throw notOpened(`${show(path)} has other names (hard links), which would keep the old contents. It was not opened for writing.`);
      const user = process.getuid?.();
      if (user !== undefined && user !== 0 && stats.uid !== BigInt(user)) throw notOpened(`${show(path)} belongs to another user. It was not opened for writing.`);
    }
    if (host.signal.aborted) throw notOpened('The CLIST was stopped');
    await removeOldTemps(dirname(path));
    const temp = join(dirname(path), `.${randomBytes(8).toString('hex')}.ispf.tmp`);
    return new Replacement(target, temp, await open(temp, 'wx', stats ? 0o600 : 0o666), host);
  }

  async write(bytes: Buffer): Promise<void> {
    this.parts.push(bytes);
    this.waiting += bytes.length;
    if (this.waiting >= CHUNK) await this.flush();
  }

  /** Copies the bytes from `from` up to `to`, or up to the end of the file. */
  async copy(source: FileHandle, from: number, to = Infinity): Promise<void> {
    for (let at = from; at < to;) {
      this.checkAbort();
      const part = await readPart(source, at, Math.min(CHUNK, to - at));
      if (!part.length) return;
      await this.write(part);
      at += part.length;
    }
  }

  /** Puts the new contents in place. Whatever goes wrong, the old file stays and the temporary one goes. */
  commit(): Promise<void> {
    return this.finish(() => this.place(this.target));
  }

  /** The same, but when the place is not free the new contents go next to the file, and nothing is lost. */
  commitOrBeside(): Promise<{ readonly path: string; readonly reason: string } | undefined> {
    return this.finish(async () => {
      try {
        await this.place(this.target);
        return undefined;
      } catch (error) {
        if (!(error instanceof Displaced)) throw error;
        return { path: await this.placeBeside(), reason: error.reason };
      }
    });
  }

  /** Leaves the old file alone, and gives the new contents a free name next to it, such as report.new.txt. */
  commitBeside(): Promise<string> {
    return this.finish(() => this.placeBeside());
  }

  private async placeBeside(): Promise<string> {
    const { dir, name, ext } = parse(this.target.path);
    for (let number = 1; number <= 100; number++) {
      const path = join(dir, `${name}.new${number === 1 ? '' : number}${ext}`);
      if (await whyNot(this.host, path)) continue;
      this.checkAbort();
      try {
        await moveToFreeName(this.temp, path);
        return path;
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
    }
    throw notOpened(`There is no free name next to ${show(this.target.path)} for the new records, so they are lost`);
  }

  private async finish<T>(place: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      await this.flush();
      if (this.target.stats) await this.takeAttributes(this.target.stats);
      await syncData(this.handle);
      await this.close();
      result = await place();
    } catch (error) {
      await this.discard();
      throw error;
    }
    await syncFolder(dirname(this.target.path));
    return result;
  }

  async discard(): Promise<void> {
    await this.close().catch(() => undefined);
    await rm(this.temp, { force: true }).catch(() => undefined);
  }

  private async flush(): Promise<void> {
    if (!this.waiting) return;
    this.checkAbort();
    const bytes = Buffer.concat(this.parts, this.waiting);
    this.parts = [];
    this.waiting = 0;
    // On a handle this writes all of it, after what was written before.
    await this.handle.writeFile(bytes);
  }

  private async close(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    await this.handle.close();
  }

  private async takeAttributes(old: BigIntStats): Promise<void> {
    const own = await this.handle.stat({ bigint: true });
    let mode = Number(old.mode) & 0o777;
    if (own.uid !== old.uid || own.gid !== old.gid) {
      // Without the group, its permissions must not go to another one.
      if (!(await this.handle.chown(Number(old.uid), Number(old.gid)).then(() => true, () => false))) mode &= ~0o070;
    }
    // Not when it is right already: some network disks refuse every chmod.
    if ((Number(own.mode) & 0o777) !== mode) await this.handle.chmod(mode);
  }

  /**
   * On Windows the rename can fail while the same file is also open for INPUT, under another file
   * name or in another program. Then the old file stays too, and CLOSFILE says so.
   */
  private async place({ path, stats }: Target): Promise<void> {
    const refusal = await whyProtected(this.host, path);
    if (refusal) throw notOpened(refusal);
    // Again, as the user can have changed it in the editor since OPENFILE.
    const busy = await whyBusy(this.host, path);
    if (busy) throw new Displaced(busy);
    if (!stats) {
      this.checkAbort();
      // Unlike a rename, a link never replaces a file that appeared just now.
      const linked = await link(this.temp, path).then(() => true, () => false);
      if (linked) {
        await rm(this.temp, { force: true }).catch(() => undefined);
        return;
      }
      // There is a file, which the check below finds, or the disk has no links.
    }
    for (let tries = 1; ; tries++) {
      const now = await lstat(path, { bigint: true }).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (stats ? !now || !isUnchanged(stats, now) : now) throw new Displaced(`${show(path)} was changed by another program while it was open`);
      this.checkAbort();
      try {
        return await rename(this.temp, path);
      } catch (error) {
        // On Windows a virus scanner that has the old file open for a moment makes a rename fail.
        if (platform() !== 'win32' || tries === 6 || !['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? '')) throw error;
        await new Promise((done) => setTimeout(done, tries * 30));
      }
    }
  }

  private checkAbort(): void {
    if (this.host.signal.aborted) throw notOpened('The CLIST was stopped');
  }
}

/** Some disks, mostly of the network, cannot write through at once. The data are written all the same. */
async function syncData(handle: FileHandle): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(codeOf(error) ?? '')) throw error;
  }
}

const cleanedFolders = new Set<string>();
/** Removes the temporary files that crashes left, once for each folder. They are nobody's data: every OPENFILE makes its own. */
async function removeOldTemps(folder: string): Promise<void> {
  if (cleanedFolders.has(folder)) return;
  cleanedFolders.add(folder);
  try {
    for (const path of (await readdir(folder)).filter((name) => TEMP_NAME.test(name)).map((name) => join(folder, name))) {
      const stats = await lstat(path);
      if (stats.isFile() && Date.now() - stats.mtimeMs > OLD_TEMP_MS) await rm(path, { force: true });
    }
  } catch { /* they do no harm */ }
}

/** Gives a file a name, or fails with EEXIST when the name is taken. A rename alone would replace the other file. */
async function moveToFreeName(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    const code = codeOf(error);
    if (code === undefined || code === 'EEXIST' || isMissing(error) || code === 'EXDEV' || code === 'ENAMETOOLONG' || code === 'ENOSPC') throw error;
    // The disk has no hard links, or not for this file. An empty file then keeps the name until the
    // rename. Another program could write into that one in this short time, and would lose it.
    await (await open(to, 'wx')).close();
    try {
      return await rename(from, to);
    } catch (second) {
      // Only when it is still the empty one.
      if ((await lstat(to).catch(() => undefined))?.size === 0) await unlink(to).catch(() => undefined);
      throw second;
    }
  }
  try {
    // Another program can have saved the old name again as a new file, which must not go.
    const [old, now] = await Promise.all([from, to].map((path) => lstat(path, { bigint: true })));
    if (!old || !isSameFile(old, now)) throw notOpened(`${show(from)} was replaced by another program`);
    await unlink(from);
  } catch (error) {
    await unlink(to).catch(() => undefined);
    throw error;
  }
}

/** Makes the rename itself survive a power failure. Not every system can do it, and the file is in place anyway. */
async function syncFolder(folder: string): Promise<void> {
  try {
    const handle = await open(folder, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch { /* Windows, some network disks */ }
}

// ------------------------------------------------------------- open files

/** How a file is closed: with CLOSFILE or a good end of the CLIST, after an error of the CLIST, or after an abort, when nothing is saved. */
type End = 'good' | 'failed' | 'aborted';

/** A file between OPENFILE and CLOSFILE. Its methods never run at the same time, see ClistFileRun. */
abstract class OpenFile {
  /** The first error of the disk or of the contents. After it nothing works any more, and nothing is replaced. */
  protected failure: ClistError | undefined;

  constructor(protected readonly name: string, protected readonly path: string) {}

  abstract get(): Promise<string>;
  abstract put(record: string): Promise<void>;
  /** Closes the file. Throws a ClistError when what was written is not in the file afterwards, except after an abort. */
  abstract close(end: End): Promise<void>;

  /** For what can fail for another reason than a mistake in the program. */
  protected async work<T>(act: () => Promise<T>): Promise<T> {
    if (this.failure) throw this.failure;
    try {
      return await act();
    } catch (error) {
      // First without the reason: for a bug reasonOf throws, and the file must not be used after that either.
      this.failure = error instanceof ClistError ? error : notOpened(`${show(this.path)}: an internal error`);
      if (!(error instanceof ClistError)) this.failure = notOpened(`${show(this.path)}: ${reasonOf(error)}`);
      throw this.failure;
    }
  }

  /** Finishes the new contents. A ClistError is kept in `failure`; the caller closes the rest first and throws then. */
  protected async finish(output: Replacement, act: () => Promise<void>): Promise<void> {
    try {
      await this.work(act);
    } catch (error) {
      await output.discard();
      if (!(error instanceof ClistError)) throw error;
    }
  }

  protected notChanged(): ClistError {
    return notOpened(`${show(this.path)} was not changed. ${this.failure?.reason ?? ''}`.trimEnd());
  }
}

class InputFile extends OpenFile {
  constructor(name: string, path: string, private readonly handle: FileHandle, private readonly reader: RecordReader) {
    super(name, path);
  }

  override async get(): Promise<string> {
    const record = await this.work(() => this.reader.next());
    if (!record) throw new ClistError(400, 0, `The end of file ${this.name} was reached`);
    return record.text;
  }

  override async put(): Promise<void> {
    throw new ClistError(404, 0, `PUTFILE cannot write to ${this.name}, which is open for INPUT`);
  }

  override async close(): Promise<void> {
    await this.handle.close().catch(() => undefined);
  }
}

/** OUTPUT. With the disposition MOD the records go after those that are there. */
class OutputFile extends OpenFile {
  private written = false;

  /** `old` is there for MOD, when the file exists. */
  constructor(name: string, target: Target, private readonly output: Replacement, private readonly lineEnd: string, private readonly old: { handle: FileHandle; reader: RecordReader; size: number } | undefined, /** The file had contents, which only a good end may replace. */ private readonly precious: boolean) {
    super(name, target.path);
  }

  override async get(): Promise<string> {
    throw new ClistError(408, 0, `GETFILE cannot read from ${this.name}, which is open for OUTPUT`);
  }

  override async put(record: string): Promise<void> {
    if (this.failure) throw this.failure;
    // Outside work(), because a record that cannot be written does not end the use of the file.
    const bytes = encodeRecord(record);
    await this.append(Buffer.concat([bytes, Buffer.from(this.lineEnd)]));
  }

  private append(bytes: Buffer): Promise<void> {
    return this.work(async () => {
      const { old } = this;
      if (!this.written && old) {
        await this.output.copy(old.handle, 0, old.size);
        // The last line may be without a line end, and must not grow together with the new one.
        if (!old.reader.empty && (await readPart(old.handle, old.size - 1, 1))[0] !== LF) await this.output.write(Buffer.from(this.lineEnd));
      }
      this.written = true;
      await this.output.write(bytes);
    });
  }

  override async close(end: End): Promise<void> {
    const { output, old } = this;
    let beside: string | undefined;
    let displaced: string | undefined;
    const keepOld = end === 'failed' && this.precious;
    try {
      // MOD without a PUTFILE changes nothing. Without MOD the file becomes empty, as on z/OS.
      if (end === 'aborted' || this.failure || (!this.written && (old || keepOld))) await output.discard();
      else {
        await this.finish(output, async () => {
          // Windows may not replace a file that is still open here.
          await old?.handle.close();
          if (keepOld) beside = await output.commitBeside();
          else if (this.written) {
            const other = await output.commitOrBeside();
            beside = other?.path;
            displaced = other?.reason;
          } else await output.commit();
        });
      }
    } finally {
      await old?.handle.close().catch(() => undefined);
    }
    if (end === 'aborted') return;
    if (this.failure) throw this.notChanged();
    if (displaced !== undefined) {
      throw notOpened(`${show(this.path)} was not changed. ${displaced}. ${old ? 'Its old contents with the new records' : 'The new records'} are in ${show(beside ?? '')}`);
    }
    if (keepOld) {
      throw notOpened(`${show(this.path)} keeps its old contents, because the CLIST ended before CLOSFILE. ${beside === undefined ? 'No records had been written.' : `The new records are in ${show(beside)}`}`);
    }
  }
}

/**
 * UPDATE: GETFILE reads as for INPUT, and PUTFILE replaces the record that was read last, by one of
 * any length. The records only go forward, so the new file can be written on the way: each PUTFILE
 * copies the bytes between the last changed record and this one. The rest follows at CLOSFILE. So
 * everything that was not changed keeps its bytes, line ends included, the size of the file does
 * not matter, and without a PUTFILE nothing is written at all.
 */
class UpdateFile extends OpenFile {
  private record: FileRecord | undefined;
  private atEnd = false;
  private output: Replacement | undefined;
  /** The last change. It waits, because another PUTFILE can replace the same record again. */
  private change: { readonly start: number; readonly end: number; bytes: Buffer } | undefined;
  /** How much of the old file has been copied or replaced. */
  private done = 0;

  constructor(name: string, private readonly target: Target, private readonly handle: FileHandle, private readonly reader: RecordReader, private readonly host: FileHost) {
    super(name, target.path);
  }

  override async get(): Promise<string> {
    this.record = await this.work(() => this.reader.next());
    if (this.record) return this.record.text;
    this.atEnd = true;
    throw new ClistError(400, 0, `The end of file ${this.name} was reached`);
  }

  override async put(text: string): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.reader.empty) throw new ClistError(416, 0, `The file ${this.name} is empty, so there is no record to update`);
    if (this.atEnd) throw new ClistError(412, 0, `The end of file ${this.name} was reached, so there is no record to update`);
    const { record } = this;
    if (!record) throw new ClistError(372, 0, `PUTFILE updates the record that GETFILE has read, but there was no GETFILE for ${this.name}`);
    const bytes = encodeRecord(text);
    if (this.change?.start === record.start) {
      this.change.bytes = bytes;
      return;
    }
    await this.work(() => this.writeChange());
    this.change = { start: record.start, end: record.end, bytes };
  }

  private async writeChange(): Promise<void> {
    this.output ??= await Replacement.create(this.target, this.host);
    if (!this.change) return;
    await this.output.copy(this.handle, this.done, this.change.start);
    await this.output.write(this.change.bytes);
    this.done = this.change.end;
    this.change = undefined;
  }

  override async close(end: End): Promise<void> {
    const { output } = this;
    try {
      if (end === 'aborted' || this.failure) await output?.discard();
      else if (output) {
        await this.finish(output, async () => {
          await this.writeChange();
          await output.copy(this.handle, this.done);
          // Windows may not replace a file that is still open here.
          await this.handle.close();
          await output.commit();
        });
      }
    } finally {
      await this.handle.close().catch(() => undefined);
    }
    // Without a PUTFILE nothing was lost, and GETFILE has told the error already.
    if (end !== 'aborted' && this.failure && output) throw notOpened(`${this.notChanged().reason.replace(/\.$/, '')}. The changes were not saved`);
  }
}

// ------------------------------------------------------------- allocations

/** What is open for writing, by fileId, in all screens of this process. Two writers would each replace the file. */
const writers = new Map<string, { readonly owner: Allocations; readonly file: string }>();

/**
 * The file names of ALLOCATE, one object for each split screen: they stay after the CLIST ends,
 * until FREE. It also knows which files are open, in all CLISTs of the screen.
 */
export class Allocations {
  private readonly files = new Map<string, Allocation>();
  /** By file name. The path is not known until the file is really open. */
  private readonly opened = new Map<string, { id?: string }>();

  get(file: string): Allocation | undefined {
    return this.files.get(file);
  }

  list(): readonly Allocation[] {
    return [...this.files.values()];
  }

  set(allocation: Allocation): void {
    this.files.set(allocation.file, allocation);
  }

  remove(file: string): void {
    this.files.delete(file);
  }

  isOpen(file: string): boolean {
    return this.opened.has(file);
  }

  /** The name under which a file, given by its fileId, is open here, or in another screen for writing. */
  openAs(id: string): string | undefined {
    const writer = writers.get(id);
    if (writer) return writer.owner === this ? writer.file : `${writer.file} in another screen`;
    for (const [file, entry] of this.opened) if (entry.id === id) return file;
    return undefined;
  }

  /** Called before anything waits, so that two CLISTs cannot open the same name. */
  reserve(file: string): void {
    this.opened.set(file, {});
  }

  claim(file: string, path: string, id: string, writes: boolean): void {
    if (writes) {
      const other = writers.get(id);
      if (other) throw notOpened(`${show(path)} is already open for writing, as file ${other.file}${other.owner === this ? '' : ' in another screen'}`);
      writers.set(id, { owner: this, file });
    }
    this.opened.set(file, { id });
  }

  release(file: string): void {
    const id = this.opened.get(file)?.id;
    this.opened.delete(file);
    const writer = id === undefined ? undefined : writers.get(id);
    if (id !== undefined && writer?.owner === this && writer.file === file) writers.delete(id);
  }
}

/**
 * The file names whose last ALLOCATE failed. When it is not certain which name a failed one was
 * for, every name counts as failed until it is allocated again: else the CLIST could write to the
 * file of an earlier ALLOCATE.
 */
class FailedNames {
  private readonly names = new Set<string>();
  private all = false;
  /** Those that are fine although `all` is set. */
  private readonly good = new Set<string>();

  has(file: string): boolean {
    return this.all ? !this.good.has(file) : this.names.has(file);
  }

  add(files: readonly string[] | undefined): void {
    if (!files) {
      this.all = true;
      this.good.clear();
      return;
    }
    for (const file of files) {
      this.names.add(file);
      this.good.delete(file);
    }
  }

  delete(file: string): void {
    this.names.delete(file);
    this.good.add(file);
  }
}

/** ClistFiles whose `closeAll` can be told that the CLIST did not come to a good end. */
export interface ClistRunFiles extends ClistFiles {
  closeAll(failed?: boolean): Promise<void>;
}

/** The files of one run of a CLIST. */
class ClistFileRun implements ClistRunFiles {
  private readonly files = new Map<string, OpenFile>();
  /** The end of the last call. After an abort the interpreter can call closeAll while another call still works. */
  private tail: Promise<unknown> = Promise.resolve();

  /** `failed` has the names whose last ALLOCATE failed. */
  constructor(private readonly allocations: Allocations, private readonly host: FileHost, private readonly failed: FailedNames) {}

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }

  open(file: string, mode: 'INPUT' | 'OUTPUT' | 'UPDATE'): Promise<void> {
    return this.inTurn(async () => {
      if (this.host.signal.aborted) throw notOpened('The CLIST was stopped');
      if (this.allocations.isOpen(file)) throw new ClistError(336, 0, `The file ${file} is already open`);
      // Else the CLIST would read or write the file of an earlier ALLOCATE.
      if (this.failed.has(file)) throw notOpened(`The last ALLOCATE failed, so the file ${file} cannot be used until it is allocated again`);
      const allocation = this.allocations.get(file);
      if (!allocation) throw notOpened(`The file ${file} is not allocated. Use ALLOCATE FILE(${file}) DATASET(name) first`);
      this.allocations.reserve(file);
      try {
        this.files.set(file, await this.openFile(allocation, mode));
      } catch (error) {
        this.allocations.release(file);
        if (error instanceof ClistError) throw error;
        if (error instanceof NameProblem) throw notOpened(error.message);
        throw notOpened(`${show(allocation.path)} cannot be opened: ${reasonOf(error)}`);
      }
    });
  }

  private async openFile({ file, path: allocated, disposition, missing, guessed, name }: Allocation, mode: 'INPUT' | 'OUTPUT' | 'UPDATE'): Promise<OpenFile> {
    const { host } = this;
    /** Before a file is created or changed. */
    const checkAllowed = async (real: string): Promise<void> => {
      const refusal = await whyNot(host, real);
      if (refusal) throw notOpened(refusal);
    };
    let path = await realpath(allocated).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (path === undefined) {
      // Only a new member is created here. Any other file existed at ALLOCATE and was removed since.
      if (mode !== 'OUTPUT' || !missing) throw notOpened(`${show(allocated)} does not exist`);
      path = join(await realpath(dirname(allocated)), basename(allocated));
      this.allocations.claim(file, path, await fileId(path), true);
      await checkAllowed(path);
      return new OutputFile(file, { path, stats: undefined }, await Replacement.create({ path, stats: undefined }, host), EOL, undefined, false);
    }
    if (mode !== 'INPUT') await checkCertain({ path: allocated, guessed, key: keyFor(name) });
    this.allocations.claim(file, path, await fileId(path), mode !== 'INPUT');
    if (mode !== 'INPUT') await checkAllowed(path);
    const { handle, stats } = await openForReading(path);
    let output: Replacement | undefined;
    let kept = false;
    try {
      const target: Target = { path, stats };
      const append = disposition === 'MOD';
      // This also refuses files with binary data. OUTPUT over one of them is almost always a mistake.
      const reader = await new RecordReader(handle, path).begin();
      if (mode === 'OUTPUT') output = await Replacement.create(target, host);
      // Asks for the permission now, not at the first PUTFILE.
      if (mode === 'UPDATE') await (await Replacement.create(target, host)).discard();
      if (!output) {
        kept = true;
        return mode === 'INPUT' ? new InputFile(file, path, handle, reader) : new UpdateFile(file, target, handle, reader, host);
      }
      if (!append && reader.start) await output.write(BOM);
      kept = append;
      return new OutputFile(file, target, output, reader.lineEnd, append ? { handle, reader, size: Number(stats.size) } : undefined, !append && !reader.empty);
    } catch (error) {
      await output?.discard();
      throw error;
    } finally {
      if (!kept) await handle.close().catch(() => undefined);
    }
  }

  get(file: string): Promise<string> {
    return this.inTurn(() => this.opened(file, 352, 'GETFILE').get());
  }

  put(file: string, record: string): Promise<void> {
    return this.inTurn(() => this.opened(file, 360, 'PUTFILE').put(record));
  }

  close(file: string): Promise<void> {
    return this.inTurn(() => this.closeFile(file, this.opened(file, 368, 'CLOSFILE'), 'good'));
  }

  /** A file that another CLIST has opened does not count: all four statements must be in the same CLIST. */
  private opened(file: string, code: number, statement: string): OpenFile {
    const open = this.files.get(file);
    if (!open) throw new ClistError(code, 0, `${statement}: the file ${file} is not open`);
    return open;
  }

  /** The file counts as closed whatever happens, so it is never closed twice. */
  private async closeFile(file: string, open: OpenFile, end: End): Promise<void> {
    this.files.delete(file);
    try {
      await open.close(this.host.signal.aborted ? 'aborted' : end);
    } finally {
      this.allocations.release(file);
    }
  }

  /**
   * Closes every file that is open, after the calls that still work. `failed` says that the CLIST
   * did not come to a good end: then a file that had contents and was opened for OUTPUT without MOD
   * stays, because the new one is probably not complete. The ClistError tells where the new records
   * are, so its message must be shown. After an abort nothing is saved. A file that cannot be saved
   * does not keep the others from being saved. A second call finds nothing that is open.
   */
  closeAll(failed = false): Promise<void> {
    return this.inTurn(async () => {
      const reasons: string[] = [];
      const bugs: unknown[] = [];
      for (const [file, open] of [...this.files]) {
        try {
          await this.closeFile(file, open, failed ? 'failed' : 'good');
        } catch (error) {
          if (error instanceof ClistError) reasons.push(error.reason);
          else bugs.push(error);
        }
      }
      if (bugs.length) throw bugs[0];
      if (reasons.length) throw notOpened(reasons.join(' '));
    });
  }
}

// ------------------------------------------------------------- operands

interface Word {
  /** In uppercase. */
  readonly name: string;
  /** What is in the parentheses after it, as written. */
  readonly value?: string;
}

/** Splits at blanks and commas, but not in quotes or parentheses. Null operands are left out. */
const split = (text: string): string[] => splitValues(FlaggedText.source(text), true).map((value) => value.text.toString()).filter((value) => value !== '');

/** Operands such as FILE(IN) DA('a b.txt') SHR. There can be blanks before a parenthesis. */
function wordsOf(values: readonly string[]): Word[] {
  const words: Word[] = [];
  for (const value of values) {
    const last = words.at(-1);
    if (value.startsWith('(') && value.endsWith(')') && last && last.value === undefined) {
      words[words.length - 1] = { name: last.name, value: value.slice(1, -1).trim() };
      continue;
    }
    const [, name, inside] = /^([A-Za-z0-9#$@]+)(?:\(([^]*)\))?$/.exec(value) ?? [];
    if (name === undefined) throw new Refused(`"${show(value.slice(0, 60))}" is not a valid operand`);
    words.push({ name: name.toUpperCase(), ...(inside !== undefined && { value: inside.trim() }) });
  }
  return words;
}

const FILE_WORDS: ReadonlySet<string> = new Set(['FILE', 'FIL', 'FI', 'F', 'DDNAME', 'DD']);
const DATASET_WORDS: ReadonlySet<string> = new Set(['DATASET', 'DA', 'DS', 'DSNAME', 'DSN']);
const DISPOSITIONS: ReadonlySet<string> = new Set<Disposition>(['OLD', 'SHR', 'NEW', 'MOD']);
const isDisposition = (word: string): word is Disposition => DISPOSITIONS.has(word);
/** Space operands, which make NEW the default. They have no meaning for files. */
const SPACE_WORDS: ReadonlySet<string> = new Set(['SPACE', 'SP', 'TRACKS', 'TRACK', 'TR', 'CYLINDERS', 'CYLINDER', 'CYL', 'BLOCK', 'BL', 'BLKSIZE', 'BLK', 'AVBLOCK', 'AVBLK', 'LIKE']);
/** Others that have no meaning for files. An operand that is in no list is refused: it could ask for something that does not happen. */
const IGNORED_WORDS: ReadonlySet<string> = new Set([
  'LRECL', 'LR', 'RECFM', 'REC', 'UNIT', 'UN', 'UCOUNT', 'VOLUME', 'VOL', 'VO', 'RELEASE', 'REL', 'ROUND', 'BUFNO', 'BUFL', 'DSNTYPE', 'KEEP', 'KE', 'CATALOG', 'CAT',
  'STORCLAS', 'DATACLAS', 'MGMTCLAS', 'RETPD', 'EXPDT', 'MAXVOL', 'PARALLEL', 'AVGREC', 'INPUT', 'OUTPUT', 'HOLD', 'NOHOLD',
]);
const DELETE_WORDS: ReadonlySet<string> = new Set(['PURGE', 'PRG', 'NOPURGE', 'NPRG', 'NOERASE', 'NERAS', 'SCRATCH', 'SCR', 'NONVSAM', 'NVSAM']);

function fileNameOf(text: string): string {
  const name = text.toUpperCase();
  if (!FILE_NAME.test(name)) throw new Refused(`"${show(text.slice(0, 60))}" is not a file name of 1 to 8 letters and digits`);
  return name;
}

function onlyName(value: string | undefined, operand: string): string {
  const [name, more] = split(value ?? '');
  if (name === undefined) throw new Refused(`${operand} needs a name in parentheses`);
  if (more !== undefined) throw new Refused(`${operand} takes one name here. A name with blanks or commas needs quotes, as in ${operand}('my notes.txt')`);
  return name;
}

/** The names in FILE(name) of an ALLOCATE, also when the rest of it is wrong. Undefined when they are not certain. */
function allocatedNames(operands: string): string[] | undefined {
  try {
    const names = wordsOf(split(operands)).filter((word) => FILE_WORDS.has(word.name)).flatMap((word) => split(word.value ?? '')).map((name) => name.toUpperCase());
    return names.length && names.every((name) => FILE_NAME.test(name)) ? names : undefined;
  } catch (error) {
    if (error instanceof Refused) return undefined;
    throw error;
  }
}

/** Files are only removed or renamed one at a time, by their full name. */
function refusePattern(name: string, command: string): string {
  if (name.includes('*')) throw new Refused(`${command} works on one file with its full name, not on a pattern such as ${show(name.slice(0, 60))}`);
  return name;
}

// ------------------------------------------------------------- facts about files

/** yyyy/ddd in local time. */
function julianDate(time: Date): string {
  const day = Math.round((Date.UTC(time.getFullYear(), time.getMonth(), time.getDate()) - Date.UTC(time.getFullYear(), 0, 1)) / 86_400_000) + 1;
  return `${time.getFullYear()}/${String(day).padStart(3, '0')}`;
}

/** The longest line in characters. It counts bytes and decodes nothing: every byte that does not continue a character starts one. */
async function longestLine(handle: FileHandle, signal: AbortSignal): Promise<number> {
  let longest = 0;
  let length = 0;
  let previous = 0;
  for (let position = 0; ;) {
    signal.throwIfAborted();
    const chunk = await readPart(handle, position, CHUNK);
    if (!chunk.length) break;
    const from = position === 0 && chunk.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0;
    for (let i = from; i < chunk.length; i++) {
      const byte = chunk[i] ?? 0;
      if (byte === LF) {
        longest = Math.max(longest, previous === CR ? length - 1 : length);
        length = 0;
      } else if ((byte & 0xc0) !== 0x80) {
        length++;
      }
      previous = byte;
    }
    position += chunk.length;
  }
  return Math.max(longest, length);
}

async function membersOf(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
}

/** Variables of LISTDSI that mean nothing for files, with the question marks that IBM uses for unknown values. */
const UNKNOWN_FACTS: readonly (readonly [string, string])[] = [
  ['SYSVOLUME', '??????'], ['SYSUNIT', '????????'], ['SYSUNITS', '????????'], ['SYSEADSCB', '???'], ['SYSVOLUMES', '??????'],
  ...['SYSALLOC', 'SYSUSED', 'SYSPRIMARY', 'SYSSECONDS', 'SYSEXTENTS', 'SYSUSEDEXTENTS', 'SYSUSEDPAGES', 'SYSALLOCPAGES', 'SYSUSEDPERCENT', 'SYSTRKSCYL',
    'SYSBLKSTRK', 'SYSADIRBLK', 'SYSUDIRBLK', 'SYSNUMVOLS'].map((name) => [name, '?????'] as const),
  // Null: no storage management class, and no attribute for extended addresses.
  ...['SYSDATACLASS', 'SYSSTORCLASS', 'SYSMGMTCLASS', 'SYSEATTR'].map((name) => [name, ''] as const),
];
/** Operands of LISTDSI that do nothing here. */
const LISTDSI_WORDS: ReadonlySet<string> = new Set([
  'VOLUME', 'PREALLOC', 'NOPREALLOC', 'NOFILE', 'NODIRECTORY', 'SMSINFO', 'NOSMSINFO', 'RECALL', 'NORECALL', 'MULTIVOL', 'NOMULTIVOL', 'RACF', 'NORACF',
]);

/** LISTDSI fails with a reason code. */
class NoFacts extends Error {
  constructor(readonly reason: number, message: string) {
    super(message);
  }
}

// ------------------------------------------------------------- commands

/**
 * Everything that a CLIST does with files, for one host: one run of a CLIST, or one command. The
 * allocations are shared by all of them. Operands come after substitution, without the name of the
 * command and in their original case. The commands never throw for a mistake or a disk error: they
 * give a return code and a line. RC 12 means that nothing was done, except for FREE with several names.
 */
export class DataSets implements ClistFileService {
  /** File names whose last ALLOCATE failed. OPENFILE refuses them until one succeeds. */
  private readonly failed = new FailedNames();
  /** The user has agreed to all further DELETEs. */
  private deleteAll = false;

  constructor(private readonly allocations: Allocations, private readonly host: FileHost) {}

  /** The files for one run: a new object for each CLIST, also for one that another CLIST calls. */
  files(): ClistRunFiles {
    return new ClistFileRun(this.allocations, this.host, this.failed);
  }

  /** One of the commands for the engine: shows its lines and gives the return code. */
  async command(command: ClistFileCommand): Promise<number> {
    const { operands } = command;
    const commands = {
      ALLOCATE: () => this.allocate(operands), FREE: () => this.free(operands), DELETE: () => this.delete(operands),
      RENAME: () => this.rename(operands), LISTDS: () => this.listds(operands),
    };
    const { rc, lines } = await commands[command.name]();
    for (const line of lines) if (command.messages || line.kind !== 'information') command.show(line.text);
    return rc;
  }

  /**
   * &SYSDSN. It blocks the editor while it asks the disk: two calls for a name that exists, and a
   * few more with a list of one folder for one that does not. On a network folder that does not
   * answer, that lasts until the system gives up, and a very large folder also takes its time.
   */
  sysdsn(name: string): SysdsnResult {
    if (!name.trim() || name.trim() === "''") return 'MISSING DATA SET NAME';
    try {
      const { state, path } = searchNow(locate(name, this.host));
      if (state === 'missing') return 'DATASET NOT FOUND';
      if (state === 'noMember') return 'MEMBER NOT FOUND';
      if (state === 'device') return 'ERROR PROCESSING REQUESTED DATASET';
      accessSync(path, constants.R_OK);
      return 'OK';
    } catch (error) {
      if (error instanceof NameProblem) {
        if (error.why === 'invalid') return `INVALID DATASET NAME, ${name}`;
        return error.why === 'notPartitioned' ? 'MEMBER SPECIFIED, BUT DATASET IS NOT PARTITIONED' : 'ERROR PROCESSING REQUESTED DATASET';
      }
      if (isDenied(error)) return 'PROTECTED DATASET';
      if (codeOf(error) === 'ENAMETOOLONG') return `INVALID DATASET NAME, ${name}`;
      if (codeOf(error) === undefined) throw error;
      return 'ERROR PROCESSING REQUESTED DATASET';
    }
  }

  /**
   * LISTDSI. RC 0, 4 when only a part is known, or 16. For a member it describes the library, as on
   * z/OS. After RC 16 only the reason and the messages are set.
   */
  async listdsi(operands: string): Promise<HostResult> {
    try {
      return await this.facts(operands);
    } catch (error) {
      const failed = (reason: number, message: string): HostResult => ({ rc: 16, set: explain(reason, message) });
      if (error instanceof NoFacts) return failed(error.reason, error.message);
      if (error instanceof Refused || error instanceof NameProblem) return failed(1, error.message);
      if (error instanceof ClistError) return failed(13, error.reason);
      if (this.host.signal.aborted) throw error;
      return failed(13, `The data set cannot be read: ${reasonOf(error)}`);
    }
  }

  private async facts(operands: string): Promise<HostResult> {
    const [name, ...rest] = split(operands);
    if (name === undefined) throw new NoFacts(29, 'LISTDSI needs a data set name or a file name');
    const words = wordsOf(rest);
    const wrong = words.find((word) => !LISTDSI_WORDS.has(word.name) && word.name !== 'FILE' && word.name !== 'DIRECTORY');
    if (wrong) throw new NoFacts(1, `LISTDSI does not know the operand ${wrong.name}`);
    const has = (word: string): boolean => words.some((each) => each.name === word);

    let path: string;
    if (has('FILE')) {
      const file = name.toUpperCase();
      if (!FILE_NAME.test(file)) throw new NoFacts(28, `"${show(name.slice(0, 60))}" is not a file name of 1 to 8 letters and digits`);
      const allocation = this.allocations.get(file);
      if (!allocation) throw new NoFacts(2, `The file ${file} is not allocated`);
      path = allocation.dataSet;
    } else {
      const place = await searchLater(locate(name, this.host));
      if (place.state === 'missing') throw new NoFacts(5, `${show(place.path)} does not exist`);
      path = place.dataSet;
    }
    const stats = await stat(path, { bigint: true }).catch((error: unknown) => {
      if (isMissing(error)) throw new NoFacts(5, `${show(path)} does not exist`);
      throw error;
    });
    const state = stateOf(stats);
    if (state === 'device') throw new NoFacts(3, `${show(path)} is neither a file nor a folder`);

    const set = explain(0, '');
    const folder = state === 'folder';
    for (const [variable, value] of UNKNOWN_FACTS) set.set(variable, value);
    for (const [variable, value] of [
      ['SYSDSNAME', path], ['SYSDSORG', folder ? 'PO' : 'PS'], ['SYSRECFM', 'V'], ['SYSLRECL', '?????'], ['SYSBLKSIZE', '0'], ['SYSKEYLEN', '0'],
      ['SYSMEMBERS', '?????'], ['SYSCREATE', julianDate(stats.birthtime)], ['SYSREFDATE', julianDate(stats.atime)], ['SYSEXDATE', '0/000'],
      ['SYSUPDATED', 'NO'], ['SYSRACFA', 'NONE'], ['SYSPASSWORD', 'NONE'], ['SYSDSSMS', folder ? 'PDS' : 'SEQ'], ['SYSSEQDSNTYPE', folder ? '' : 'BASIC'],
    ] as const) set.set(variable, value);

    const partial = (reason: number, message: string): HostResult => ({ rc: 4, set: new Map([...set, ...explain(reason, message)]) });
    if (!folder) {
      if (stats.size > LARGEST_SCAN) return partial(18, `${show(path)} is too large to look for its longest line`);
      set.set('SYSLRECL', String(await this.longest(path)));
    } else if (has('DIRECTORY')) {
      try {
        set.set('SYSMEMBERS', String((await membersOf(path)).length));
      } catch (error) {
        return partial(11, `The folder ${show(path)} cannot be listed: ${reasonOf(error)}`);
      }
    }
    return { rc: 0, set };
  }

  private async longest(path: string): Promise<number> {
    const { handle } = await openForReading(path);
    try {
      return await longestLine(handle, this.host.signal);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Turns what stops a command into its return code and an error line. */
  private async attempt(work: (lines: FileCommandLine[]) => Promise<number | void>): Promise<FileCommandResult> {
    const lines: FileCommandLine[] = [];
    try {
      return { rc: (await work(lines)) ?? 0, lines };
    } catch (error) {
      if (error instanceof Refused) return { rc: error.rc, lines: [...lines, { kind: 'error', text: error.message }] };
      const text = error instanceof NameProblem ? error.message : error instanceof ClistError ? error.reason : `The command failed: ${reasonOf(error)}`;
      return { rc: 12, lines: [...lines, { kind: 'error', text }] };
    }
  }

  /**
   * ALLOCATE FILE(name) DATASET(name) OLD, SHR, NEW or MOD, and REUSE. NEW, and MOD for a file that
   * does not exist, create an empty file, which is never one that exists. OLD and SHR accept a
   * member that does not exist, as on z/OS; OPENFILE OUTPUT creates it.
   *
   * REUSE frees the name first, also when the rest fails then. After any failure OPENFILE refuses
   * the name, because a CLIST that does not look at the return code would write to an old file.
   */
  async allocate(operands: string): Promise<FileCommandResult> {
    const result = await this.allocateNow(operands);
    const files = allocatedNames(operands);
    if (result.rc) this.failed.add(files);
    else for (const file of files ?? []) this.failed.delete(file);
    return result;
  }

  private allocateNow(operands: string): Promise<FileCommandResult> {
    return this.attempt(async (lines) => {
      const words = wordsOf(split(operands));
      if (words.some((word) => word.name === 'REUSE' || word.name === 'REU')) {
        for (const each of allocatedNames(operands) ?? []) if (!this.allocations.isOpen(each)) this.allocations.remove(each);
      }
      let file: string | undefined;
      let name: string | undefined;
      let disposition: Disposition | undefined;
      let space = false;
      let partitioned = false;
      for (const { name: word, value } of words) {
        if (FILE_WORDS.has(word)) {
          if (file !== undefined) throw new Refused('FILE is there twice');
          file = fileNameOf(onlyName(value, word));
        } else if (DATASET_WORDS.has(word)) {
          if (name !== undefined) throw new Refused('DATASET is there twice');
          name = onlyName(value, word);
        } else if (isDisposition(word)) {
          if (disposition !== undefined) throw new Refused(`${disposition} and ${word} exclude each other`);
          disposition = word;
        } else if (word === 'REUSE' || word === 'REU') {
          // Done above.
        } else if (word === 'DIR' || (word === 'DSORG' && value?.toUpperCase().startsWith('PO'))) {
          partitioned = true;
          space ||= word === 'DIR';
        } else if (SPACE_WORDS.has(word)) {
          space = true;
        } else if (word !== 'DSORG' && !IGNORED_WORDS.has(word)) {
          throw new Refused(`ALLOCATE does not support the operand ${word}`);
        }
      }
      if (file === undefined) throw new Refused('ALLOCATE needs FILE(name), the name for OPENFILE');
      if (name === undefined) throw new Refused('ALLOCATE needs DATASET(name)');
      if (name === '*') throw new Refused('The terminal cannot be allocated. Use READ and WRITE');
      disposition ??= space ? 'NEW' : 'OLD';
      if (partitioned && disposition === 'NEW') throw new Refused('ALLOCATE can create files, but no folders (partitioned data sets)');

      const place = await searchLater(locate(name, this.host));
      let { path } = place;
      let missing = place.state === 'missing' || place.state === 'noMember';
      if (place.state === 'device') throw new Refused(`${show(path)} is neither a file nor a folder`);
      const old = this.allocations.get(file);
      if (old) {
        const again = old.disposition === disposition && await isSamePath(old.path, path);
        if (again && disposition !== 'NEW' && (!missing || (old.missing && place.state === 'noMember'))) {
          // The name can be complete now, where it was a guess before.
          this.allocations.set({ ...old, name, guessed: place.guessed });
          return;
        }
        if (this.allocations.isOpen(file)) throw new Refused(`The file ${file} is open. Use CLOSFILE first`);
        if (!again) throw new Refused(`The file ${file} is already allocated. Use REUSE, or FREE FILE(${file}) first`);
        // The same once more, but the file is gone or has to be NEW: as if it had been freed.
        this.allocations.remove(file);
      }
      if (disposition === 'NEW' && !missing) throw new Refused(`${show(path)} already exists, so it cannot be NEW`);
      // OPENFILE asks for every disposition, but MOD can only mean writing.
      if (disposition === 'MOD' && !missing) {
        const refusal = await whyProtected(this.host, await realPathOf(path));
        if (refusal) throw new Refused(refusal);
      }
      if (missing) {
        const create = disposition === 'NEW' || disposition === 'MOD';
        if (!create && place.state === 'missing') throw new Refused(`${show(path)} does not exist`);
        path = await pathForNew(place);
        if (create) {
          await this.checkNew(path);
          this.checkAbort();
          // Fails when the file appeared just now. It never empties one.
          const handle = await open(path, 'wx').catch((error: unknown) => {
            throw new Refused(codeOf(error) === 'EEXIST' ? `${show(path)} already exists` : `${show(path)} cannot be created: ${reasonOf(error)}`);
          });
          await handle.close();
          missing = false;
          lines.push({ kind: 'information', text: `${show(path)} was created` });
        }
      }
      // Another CLIST can have opened it while this one waited.
      if (this.allocations.isOpen(file)) throw new Refused(`The file ${file} is open. Use CLOSFILE first`);
      this.allocations.set({ file, path, dataSet: place.member === undefined ? path : place.dataSet, disposition, missing, name, guessed: place.guessed });
    });
  }

  /** FREE FILE(names), DATASET(names) or ALL. It never deletes a file. RC 12 when one of the names could not be freed; the others are. */
  free(operands: string): Promise<FileCommandResult> {
    return this.attempt(async (lines) => {
      const files = new Set<string>();
      const names: string[] = [];
      let all = false;
      // First all operands, so that a mistake in the last one does not leave half of the work done.
      for (const { name, value } of wordsOf(split(operands))) {
        if (FILE_WORDS.has(name)) for (const file of split(value ?? '')) files.add(fileNameOf(file));
        else if (DATASET_WORDS.has(name)) names.push(...split(value ?? ''));
        else if (name === 'ALL') all = true;
        else if (name !== 'KEEP' && name !== 'CATALOG') throw new Refused(`FREE does not support the operand ${name}. Nothing was freed`);
      }
      if (!all && !files.size && !names.length) throw new Refused('FREE needs FILE(name), DATASET(name) or ALL');
      let rc = 0;
      const fail = (text: string): void => {
        rc = 12;
        lines.push({ kind: 'error', text });
      };
      for (const name of names) {
        const place = await searchLater(locate(name, this.host));
        const allocated: Allocation[] = [];
        for (const each of this.allocations.list()) if (await isSamePath(each.path, place.path)) allocated.push(each);
        // The file can be gone, and then the name can lead to another place than it did.
        if (!allocated.length) allocated.push(...this.allocations.list().filter((each) => lowerKey(each.name) === lowerKey(name)));
        if (!allocated.length) fail(`${show(place.path)} is not allocated`);
        for (const { file } of allocated) files.add(file);
      }
      for (const file of files) {
        if (!this.allocations.get(file)) fail(`The file ${file} is not allocated`);
        else if (this.allocations.isOpen(file)) fail(`The file ${file} is open and was not freed. Use CLOSFILE first`);
        else {
          this.allocations.remove(file);
          this.failed.delete(file);
        }
      }
      // Like on z/OS, what is in use stays allocated, and that is no error.
      if (all) for (const { file } of this.allocations.list()) if (!this.allocations.isOpen(file)) this.allocations.remove(file);
      return rc;
    });
  }

  /**
   * DELETE name: one file, one member, or one folder that is empty. RC 8 when it does not exist, as
   * IBM's DELETE has it, and 12 when it was refused. The file is gone, it does not go to a trash.
   */
  delete(operands: string): Promise<FileCommandResult> {
    return this.attempt(async (lines) => {
      const [first, ...rest] = split(operands);
      if (first === undefined) throw new Refused('DELETE needs the name of a file');
      for (const { name } of wordsOf(rest)) {
        // NOSCRATCH, for example, means that the data stay. It must not delete them.
        if (!DELETE_WORDS.has(name)) throw new Refused(`DELETE does not support the operand ${name}. Nothing was deleted`);
      }
      const list = first.startsWith('(') && first.endsWith(')') ? split(first.slice(1, -1)) : [first];
      const [name, more] = list;
      if (name === undefined || more !== undefined) throw new Refused('DELETE works on one file. Nothing was deleted');
      const place = await searchLater(locate(refusePattern(name, 'DELETE'), this.host));
      const { path, stats } = place;
      if (!stats) throw new Refused(place.state === 'noMember' ? `${show(place.dataSet)} has no member ${show(place.member ?? '')}` : `${show(path)} does not exist`, 8);
      if (place.state === 'device') throw new Refused(`${show(path)} is neither a file nor a folder. Nothing was deleted`);
      const folder = place.state === 'folder';
      /** Everything that must hold, before the question and again after it: the user can take any time to answer. */
      const check = async (): Promise<string> => {
        await this.checkChangeable(place);
        const now = await lstat(path, { bigint: true });
        if (!isUnchanged(now, stats)) throw new Refused(`${show(path)} was changed by another program. Nothing was deleted`);
        if (folder && (await readdir(path)).length) throw new Refused(`${show(path)} is a folder with files in it. Nothing was deleted`);
        const real = await realpath(path);
        for (const root of [this.host.cwd, this.host.library.root, homedir()]) {
          if (folder && await fileId(root) === await fileId(real)) throw new Refused(`${show(path)} is a folder that the editor works in. Nothing was deleted`);
        }
        return real;
      };
      const real = await check();
      if (!this.deleteAll) {
        const answer = await this.ask({ path: real, shown: show(real), folder });
        if (answer !== 'yes' && answer !== 'all') throw new Refused(`${show(path)} was not deleted`);
        await check();
        if (answer === 'all') this.deleteAll = true;
      }
      this.checkAbort();
      // rmdir fails when something is in the folder now.
      await (folder ? rmdir(path) : unlink(path));
      lines.push({ kind: 'information', text: `${show(path)} was deleted` });
    });
  }

  /** The answer of the user. An abort counts as no answer, even if the application does not end its question then. */
  private async ask(question: DeleteQuestion): Promise<'yes' | 'no' | 'all' | undefined> {
    const { signal } = this.host;
    if (signal.aborted) return undefined;
    let stop = (): void => undefined;
    const aborted = new Promise<undefined>((done) => { stop = () => done(undefined); });
    signal.addEventListener('abort', stop, { once: true });
    try {
      const answer = await Promise.race([this.host.confirm(question), aborted]);
      return signal.aborted ? undefined : answer;
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** RENAME old new, for one file or member. It never replaces a file. `new` can be only a member in parentheses. */
  rename(operands: string): Promise<FileCommandResult> {
    return this.attempt(async (lines) => {
      const [from, to, ...rest] = split(operands);
      if (from === undefined || to === undefined) throw new Refused('RENAME needs the old and the new name');
      if (rest.length) throw new Refused(`RENAME does not support ${show(rest.join(' ').slice(0, 60))}. Nothing was renamed`);
      const old = await searchLater(locate(refusePattern(from, 'RENAME'), this.host));
      if (old.state === 'noMember') throw new Refused(`${show(old.dataSet)} has no member ${show(old.member ?? '')}`);
      if (!old.stats) throw new Refused(`${show(old.path)} does not exist`);
      if (old.state !== 'file') throw new Refused(`${show(old.path)} is not a file. RENAME works on one file or member`);
      await this.checkChangeable(old);
      const target = await this.newPath(refusePattern(to, 'RENAME'), old);
      if (target === old.path) throw new Refused('The old and the new name are the same');
      const throughLink = await this.linkIn(target, false);
      if (throughLink !== undefined) throw new Refused(`${show(target)} is behind the link ${show(throughLink)}. Nothing was renamed`);
      await this.checkNew(target);
      this.checkAbort();
      await moveFile({ path: old.path, stats: old.stats }, target);
      lines.push({ kind: 'information', text: `${show(old.path)} was renamed to ${show(target)}` });
    });
  }

  /**
   * Where the new name of RENAME leads. A member that is given without an extension keeps the one of
   * the old file, whatever is usual in the library: A, which is a.txt, becomes b.txt. The new name of
   * an ordinary file is complete.
   */
  private async newPath(written: string, old: Place): Promise<string> {
    const only = /^\(([^()]*)\)$/.test(written);
    if (only && old.member === undefined) throw new Refused(`${show(written)} is a member, but ${show(old.path)} was not given as a member`);
    // With any name before it, a member alone is checked like every other one. The text is empty, so that the library is not searched.
    const parsed = parseName(only ? `x${written}` : written);
    const name: DataSetName = only ? { ...parsed, text: '', quoted: true, base: old.dataSet, key: keyFor(written) } : parsed;
    const member = name.member === undefined || extname(name.member) ? name.member : name.member + extname(old.path);
    // In the same kind of place as the old name: 'notes.txt' that was found in the current folder does not move to the library.
    const place = await searchLater(locate(member === undefined ? name : { ...name, member }, this.host, only ? undefined : old.kind));
    // It also counts when only the case differs: later one of the two could be found for the other.
    if (place.stats && !(place.path === old.path || isSameFile(place.stats, old.stats))) throw new Refused(`${show(place.path)} already exists. Nothing was renamed`);
    const path = await pathForNew(place);
    // Not the usual extension of the library either, when the old file had none.
    return member === undefined || place.state === 'missing' ? path : join(dirname(path), member);
  }

  /** Before a file is created. Its folder exists. */
  private async checkNew(path: string): Promise<void> {
    const refusal = await whyNot(this.host, await realPathOf(path));
    if (refusal) throw new Refused(refusal);
  }

  /** For DELETE and RENAME: refuses names that were guessed, links, protected files, files that are open, and those that the editor needs. */
  private async checkChangeable(place: Place): Promise<void> {
    const { path } = place;
    await checkCertain(place);
    const throughLink = await this.linkIn(path, true);
    if (throughLink === path) throw new Refused(`${show(path)} is a link to another place. It was not changed`);
    if (throughLink !== undefined) throw new Refused(`${show(path)} is behind the link ${show(throughLink)}. It was not changed`);
    const real = await realpath(path);
    const file = this.allocations.openAs(await fileId(real));
    if (file !== undefined) throw new Refused(`${show(path)} is open as file ${file}. Use CLOSFILE first`);
    const refusal = await whyNot(this.host, real);
    if (refusal) throw new Refused(refusal);
    // The system asks only for the permission of the folder, so a protected file has to be asked for.
    await access(path, constants.W_OK).catch(() => {
      throw new Refused(`${show(path)} is protected. It was not changed`);
    });
  }

  /**
   * The first link on the way to a file. Links above the current folder, the library or the home
   * folder do not count, and neither do those at the top of the disk, such as /tmp on macOS: the
   * user works there anyway. `last` says whether the file itself counts.
   */
  private async linkIn(path: string, last: boolean): Promise<string | undefined> {
    const { root } = parse(path);
    const [top = ''] = path.slice(root.length).split(sep);
    const contains = (folder: string): boolean => {
      const way = relative(folder, path);
      return way !== '' && way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
    };
    const start = [this.host.cwd, this.host.library.root, homedir(), join(root, top)].map((folder) => resolve(folder)).filter(contains)
      .reduce((longest, folder) => (folder.length > longest.length ? folder : longest), root);
    const names = relative(start, path).split(sep);
    if (!last) names.pop();
    let at = start;
    for (const name of names) {
      at = join(at, name);
      if ((await lstat(at)).isSymbolicLink()) return at;
    }
    return undefined;
  }

  private checkAbort(): void {
    if (this.host.signal.aborted) throw new Refused('The CLIST was stopped');
  }

  /** LISTDS name or (names), with MEMBERS, STATUS and HISTORY. RC 12 when one of them could not be listed. */
  listds(operands: string): Promise<FileCommandResult> {
    return this.attempt(async (lines) => {
      const [first, ...rest] = split(operands);
      if (first === undefined) throw new Refused('LISTDS needs a data set name');
      const words = wordsOf(rest).map((word) => word.name);
      const wrong = words.find((word) => !['MEMBERS', 'MEM', 'STATUS', 'ST', 'HISTORY', 'HIST'].includes(word));
      if (wrong) throw new Refused(`LISTDS does not support the operand ${wrong}`);
      const names = first.startsWith('(') && first.endsWith(')') ? split(first.slice(1, -1)) : [first];
      let rc = 0;
      for (const name of names) {
        const result = await this.attempt((own) => this.listOne(refusePattern(name, 'LISTDS'), words, own));
        lines.push(...result.lines);
        rc = Math.max(rc, result.rc);
      }
      return rc;
    });
  }

  private async listOne(name: string, words: readonly string[], lines: FileCommandLine[]): Promise<void> {
    const place = await searchLater(locate(name, this.host));
    if (place.state === 'missing') throw new Refused(`${show(place.path)} does not exist`);
    const path = place.dataSet;
    const stats = await stat(path, { bigint: true });
    const state = stateOf(stats);
    if (state === 'device') throw new Refused(`${show(path)} is neither a file nor a folder`);
    const print = (...texts: string[]): void => { for (const text of texts) lines.push({ kind: 'output', text }); };
    const folder = state === 'folder';
    // IBM prints two asterisks for a value that is not known.
    const longest = folder || stats.size > LARGEST_SCAN ? '**' : String(await this.longest(path));
    print(show(path), '--RECFM-LRECL-BLKSIZE-DSORG', `  V     ${longest.padEnd(5)} **      ${folder ? 'PO' : 'PS'}`);
    if (words.includes('HISTORY') || words.includes('HIST')) {
      print('--CREATED----EXPIRES----SECURITY', `  ${julianDate(stats.birthtime)}   0/000      NONE`);
    }
    if (words.includes('STATUS') || words.includes('ST')) {
      const allocated: Allocation[] = [];
      for (const each of this.allocations.list()) if (await isSamePath(each.dataSet, path)) allocated.push(each);
      if (allocated.length) print('--DDNAME---DISP--', ...allocated.map((each) => `  ${each.file.padEnd(8)} ${each.disposition}`));
    }
    if (words.includes('MEMBERS') || words.includes('MEM')) {
      if (!folder) throw new Refused(`${show(path)} is a file, not a folder, so it has no members`);
      print('--MEMBERS--', ...(await membersOf(path)).map((member) => `  ${show(member)}`));
    }
  }
}

/** The variables that explain the outcome of LISTDSI. */
const explain = (reason: number, message: string): Map<string, string> => new Map([
  ['SYSREASON', String(reason)], ['SYSMSGLVL1', message], ['SYSMSGLVL2', reason ? `LISTDSI ended with reason code ${reason}` : ''],
]);

const isSameFile = (a: BigIntStats, b: BigIntStats | undefined): boolean => a.dev === b?.dev && a.ino === b.ino;

/**
 * Gives a file another name and never replaces one. A rename would do that, and a check before it
 * leaves a moment in which a file can appear. So the file first gets the new name as a second one,
 * which the system refuses when the name is taken, and then loses the old one.
 */
async function moveFile(old: Found, to: string): Promise<void> {
  // Another program can have saved the old name again as a new file.
  if (!isSameFile(await lstat(old.path, { bigint: true }), old.stats)) throw new Refused(`${show(old.path)} was replaced by another program. Nothing was renamed`);
  try {
    await moveToFreeName(old.path, to);
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
    const there = await lstat(to, { bigint: true });
    // On a disk that ignores case, notes.txt and NOTES.TXT are one entry, and a rename only changes how it is written.
    const sameEntry = isSameFile(there, old.stats) && there.nlink === 1n && upperKey(to) === upperKey(old.path);
    if (!sameEntry) throw new Refused(`${show(to)} already exists. Nothing was renamed`);
    await rename(old.path, to);
  }
}
