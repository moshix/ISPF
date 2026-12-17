import { lstat, readdir, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { extname, isAbsolute, join, parse, resolve } from 'node:path';
import { CommandError } from '@ispf/core';

/** A data set name such as P53.WORK.JCL(TEST) that stands for a folder and a file. */
export interface DataSet {
  readonly qualifiers: readonly string[];
  readonly member?: string;
}
export interface Target {
  readonly path: string;
  /** Name shown in the title line. */
  readonly name: string;
  /** File type, which selects the edit profile. */
  readonly type: string;
}
export interface FileEntry {
  readonly name: string;
  readonly path: string;
  readonly folder: boolean;
  /** A symbolic link, to a file or to a folder. */
  readonly link: boolean;
  readonly size: number;
  readonly modified: Date;
}
export interface LibraryConfig {
  readonly root: string;
  /** Optional extension for members of a type, for example JCL: ".jcl". */
  readonly extensions: Readonly<Record<string, string>>;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Rejects names that would leave the library folder or that the system cannot store. */
export function checkName(name: string): string {
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new CommandError('Invalid name', `"${name}" is not a valid name`);
  if (platform() === 'win32' && (RESERVED.test(name) || /[<>:"|?*]|[. ]$/.test(name))) throw new CommandError('Invalid name', `Windows does not allow the name "${name}"`);
  return name;
}

export function parseDataSet(text: string): DataSet | undefined {
  const m = /^'?([\w@#$-]+(?:\.[\w@#$-]+)+)(?:\(([^()/\\]*)\))?'?$/.exec(text.trim());
  if (!m || (m[2] === undefined && !text.trim().startsWith("'"))) return undefined;
  return { qualifiers: m[1]!.split('.'), ...(m[2] ? { member: m[2] } : {}) };
}

export function libraryPath(lib: LibraryConfig, ds: DataSet): string {
  return join(lib.root, ...ds.qualifiers.map(checkName));
}

/** Finds a member with or without an extension, ignoring case; a new one gets the type's extension. */
export async function memberTarget(lib: LibraryConfig, ds: DataSet, member: string): Promise<Target> {
  checkName(member);
  const folder = libraryPath(lib, ds);
  const type = (ds.qualifiers.at(-1) ?? 'DATA').toUpperCase();
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => !e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  const usual = member + (extname(member) ? '' : lib.extensions[type] ?? '');
  const same = (name: string): string | undefined => files.find((f) => f === name) ?? files.find((f) => f.toLowerCase() === name.toLowerCase());
  const others = files.filter((f) => parse(f).name.toLowerCase() === member.toLowerCase());
  const found = same(member) ?? same(usual) ?? others[0];
  if (found !== undefined && !same(member) && !same(usual) && others.length > 1) {
    throw new CommandError('Ambiguous member', `${member} could be ${others.slice(0, 4).join(', ')}. Type the name with its extension.`);
  }
  const file = found ?? usual;
  return { path: join(folder, file), name: `${ds.qualifiers.join('.')}(${member.toUpperCase()})`, type };
}

export function pathTarget(text: string, cwd: string): Target {
  let p = text.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (p === '~' || /^~[/\\]/.test(p)) p = join(homedir(), p.slice(1));
  return fileTarget(isAbsolute(p) ? p : resolve(cwd, p));
}

/** The target of an exact path, for example from a folder list. */
export function fileTarget(path: string): Target {
  const home = homedir();
  const name = path.startsWith(home + '/') || path.startsWith(home + '\\') ? `~${path.slice(home.length)}` : path;
  return { path, name, type: (extname(path).slice(1) || 'DATA').toUpperCase().slice(0, 8) };
}

/** Accepts a data set name with a member in parentheses, or any ordinary path. */
export async function resolveTarget(text: string, lib: LibraryConfig, cwd: string): Promise<Target> {
  const ds = parseDataSet(text);
  if (ds?.member) return memberTarget(lib, ds, ds.member);
  if (ds) return pathTarget(libraryPath(lib, ds), cwd);
  return pathTarget(text, cwd);
}

export async function listFolder(path: string): Promise<FileEntry[]> {
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    throw new CommandError('Folder not found', `${path} does not exist or cannot be read`);
  }
  const entries = await Promise.all(names.map(async (name): Promise<FileEntry | undefined> => {
    const full = join(path, name);
    const st = await stat(full).catch(() => undefined);
    const link = await lstat(full).then((l) => l.isSymbolicLink(), () => false);
    return st && { name, path: full, folder: st.isDirectory(), link, size: st.size, modified: st.mtime };
  }));
  return entries.filter((e) => e !== undefined).sort((a, b) => a.name.localeCompare(b.name));
}

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** Columns of the longest date and time: 17/September/2026 08:05. */
export const TIME_WIDTH = 23;

/**
 * A local date and time such as 28/June/2026 08:05. With the name of the month, nobody can
 * take the day for the month. The times line up below each other.
 */
export function showTime(t: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  const date = `${two(t.getDate())}/${MONTHS[t.getMonth()]}/${t.getFullYear()}`;
  return `${date.padEnd(TIME_WIDTH - 6)} ${two(t.getHours())}:${two(t.getMinutes())}`;
}

/** An ISPF name pattern (* for any text, % for one character) for a whole name, in any case. */
export function patternRegExp(pattern: string): RegExp {
  const parts = pattern.normalize('NFC').split(/\*+/).map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/[%?]/g, '[^]'));
  const [first = '', ...middle] = parts;
  const last = middle.pop();
  if (last === undefined) return new RegExp(`^${first}$`, 'iu');
  // Each part between two stars is taken at the first place where it occurs, which is always
  // right. A lookahead never tries another place later, and its group then takes the text.
  // With plain `.*` the expression would try all combinations, for seconds in a long name.
  const found = middle.map((part, i) => `(?=([^]*?${part}))\\${i + 1}`).join('');
  return new RegExp(`^${first}${found}[^]*${last}$`, 'iu');
}

/** The system can spell an accented letter as one character or as two; patterns see them all as one. */
export const patternName = (name: string): string => name.normalize('NFC');

/** Turns an ISPF name pattern into a matcher, which also takes names without their extension. */
export function patternMatcher(pattern: string): (name: string) => boolean {
  const re = patternRegExp(pattern);
  return (name) => re.test(patternName(name)) || re.test(patternName(parse(name).name));
}
