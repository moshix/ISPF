import { createHash, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { access, link, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import { hostname, platform, uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { CommandError } from '@ispf/core';
import { OpenTables, Table, checkedTableName, type CreateOptions, type OpenOptions, type TableSave, type TableSnapshot } from './tables.ts';

/**
 * ISPF tables on disk: what TBCREATE, TBOPEN, TBSAVE, TBCLOSE, TBEND and TBERASE do with files.
 *
 * - A table is the file NAME.ispt: the snapshot of the table as UTF-8 JSON, with a mark that says
 *   what kind of file it is.
 * - A table that is open for WRITE has a lock file NAME.ispt.lock in the output folder, so that
 *   another editor gets RC 12. TBOPEN with NOWRITE needs no lock and works all the same: it reads
 *   the table as it was last saved, and does not see what is saved after that.
 * - All work on one table name is done one after another, in the order of the calls. So an older
 *   save never lands after a newer one, and TBOPEN waits for a save that is still being written.
 * - Nothing here throws for a wrong name, a bad file or a disk error: it becomes RC 20 with a message.
 *
 * A save replaces the file by a new one with the same permissions, and the same group if the system
 * allows it. Access control lists and extended attributes of the old file are lost, and other hard
 * links to it keep the old contents.
 *
 * saveFile of the files package is not used, because it is made for the user's own files: it follows
 * links, and writes in place when it cannot rename, which can leave half a file after an error.
 */

/** The table libraries of one service call. A blank folder counts as not given. */
export interface TableFolders {
  /** Where tables are read, from left to right (ISPTLIB, or LIBRARY). */
  readonly input: readonly string[];
  /** Where they are written (ISPTABL). */
  readonly output?: string;
}

/** The outcome of a table service as far as files are concerned. */
export interface TableFileResult {
  readonly rc: 0 | 4 | 8 | 12 | 16 | 20;
  /** Message for the return codes from 8 on. */
  readonly short?: string;
  readonly long?: string;
  /** The open table, for RC 0 and 4 of open, create and read. */
  readonly table?: Table;
  /** The file that was read, written, erased or found. */
  readonly path?: string;
  /** Size of the file, for VIRTSIZE. */
  readonly bytes?: number;
  /** For exists: somebody has the table open for WRITE (STATUS3 of TBSTATS). */
  readonly inUse?: boolean;
  /**
   * For close and end: whether the table is closed now. It is false when other screens still use a
   * shared table, and when anything went wrong. Not there for RC 12, as the table was not open.
   */
  readonly closed?: boolean;
  /**
   * With RC 20: the file on disk is not the one that was read, or a save with NAME or LIBRARY
   * would replace a table that a newer editor wrote. Saving with `replace` overwrites it.
   */
  readonly conflict?: true;
  /** For open with WRITE and an output library, unless the shared table was open already: the file that a save will write. */
  readonly target?: SaveTarget;
}

/**
 * As in ISPF, a table is saved in the output library, also when it was read from another one. The
 * copy there can hide the original from then on, or replace a table that was not read. A panel that
 * saves without being told to can ask first when `own` is false.
 */
export interface SaveTarget {
  readonly path: string;
  /** It is the file that the table was read from. */
  readonly own: boolean;
  /** There is a table file now, which a save replaces. */
  readonly exists: boolean;
}

export interface SaveOptions {
  /** NAME: writes a copy under this name, and replaces a table that has it, unless a newer editor wrote that. */
  readonly name?: string;
  /**
   * The output folder comes from LIBRARY, not from the settings. In a folder that is not one of the
   * table's own, the save then follows the rules of NAME: it replaces a table there without asking,
   * unless a newer editor wrote that, and the table still counts as unsaved. A file there that this
   * table read or wrote before is still checked for changes.
   */
  readonly library?: boolean;
  /** Overwrites whatever is there: see `conflict`. */
  readonly replace?: boolean;
}

export interface TableFile {
  readonly name: string;
  readonly folder: string;
  readonly path: string;
  readonly bytes: number;
  readonly modified: Date;
}
export interface TableList {
  /** By name. Of tables with the same name only the first is there: the one that TBOPEN reads. */
  readonly tables: readonly TableFile[];
  /** Messages about folders that could not be read, and about links and folders with the name of a table file. */
  readonly problems: readonly string[];
}

/** The contents of a file. */
interface FileData extends TableSnapshot {
  readonly format: typeof FORMAT;
}

const FORMAT = 'ispf-table';
const SUFFIX = '.ispt';
/** Without the u flag, i makes no other letter equal to an ASCII one. */
const FILE_NAME = /^([A-Z@#$][A-Z0-9@#$]{0,7})\.ispt$/i;
/** JSON is read and written in one piece on the main thread, so a table cannot be of any size. */
const LARGEST_FILE = 64 * 1024 * 1024;
/** After this time a lock file that is empty or cut off is what a crash left, not one that is being written. */
const LOCK_WRITE_MS = 10_000;
/** The name of a temporary file, and the age at which no save can still be writing it, even if the clocks of two computers differ. */
const TEMP_NAME = /^\.[0-9a-f]{16}\.ispt\.tmp$/;
const OLD_TEMP_MS = 2 * 24 * 60 * 60_000;
/** The start of every table file. Later versions must keep it, so that this editor knows them without reading all. */
const FILE_START = /^\ufeff?\s*\{\s*"format"\s*:\s*"ispf-table"\s*,\s*"version"\s*:\s*(\d+)/;

const severe = (short: string, long: string): CommandError => new CommandError(short, long, 20);
/** Nothing was saved, but `replace` can do it. */
class ConflictError extends CommandError {
  constructor(short: string, long: string) {
    super(short, long, 20);
  }
}
const codeOf = (e: unknown): string | undefined => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined);
/** ENOTDIR: a part of the folder's path is a file, so there is no such folder. */
const isMissing = (e: unknown): boolean => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR';
/** The result of `work`, or undefined when the file or folder does not exist. */
const unlessMissing = <T>(work: Promise<T>): Promise<T | undefined> => work.catch((e: unknown) => {
  if (isMissing(e)) return undefined;
  throw e;
});
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const notOpen = (name: string): TableFileResult => ({ rc: 12, short: 'Table not open', long: `Table ${name} is not open` });
const noTable = (name: string): TableFileResult => ({ rc: 8, short: 'Table not found', long: `Table ${name} is not in the table library` });
const noLibrary = (kind: 'input' | 'output'): TableFileResult => ({ rc: 16, short: 'No table library', long: `No table ${kind} library is defined` });

// ------------------------------------------------------------- order of work

/** The end of the last work on each table name, for all instances in this process. */
const tails = new Map<string, Promise<void>>();

/**
 * Does the work after all earlier work on these names. The key is the name alone, not the path: the
 * same folder can be given in several ways, and finding its real path takes time in which a later
 * save could overtake. All names are taken in one step, so two saves with NAME cannot wait for each other.
 */
function inTurn<T>(names: readonly string[], work: () => Promise<T>): Promise<T> {
  const run = Promise.all(names.map((name) => tails.get(name))).then(work);
  const tail: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
    for (const name of names) if (tails.get(name) === tail) tails.delete(name);
  });
  for (const name of names) tails.set(name, tail);
  return run;
}

/** Turns errors into results. It calls `work` at once, before anything else can run. */
async function attempt(title: string, name: string, work: () => Promise<TableFileResult>): Promise<TableFileResult> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof CommandError) return { rc: e.rc === 16 ? 16 : 20, short: e.short, long: e.long, ...(e instanceof ConflictError && { conflict: true as const }) };
    // Only errors of the system have a code; others are bugs, which must not be hidden.
    if (e instanceof Error && codeOf(e)) return { rc: 20, short: title, long: `Table ${name.trim().toUpperCase()}: ${e.message}` };
    throw e;
  }
}

// ------------------------------------------------------------- finding and reading

/**
 * Tells without reading a file that it is still the same one. Every save makes a new file, so the
 * inode number changes even when the clock of the disk is too coarse to show it. A different stamp
 * proves nothing: a touch, a restore, a cloud folder or a network disk can change it. Then the
 * contents decide.
 */
interface Stamp {
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
}
const stampOf = ({ ino, mtimeNs, size }: BigIntStats): Stamp => ({ ino, mtimeNs, size });
const same = (a: Stamp, b: Stamp): boolean => a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;

/** A file as this process last read or wrote it. */
interface KnownFile {
  /** Renewed when only the stamp changed. */
  stamp: Stamp;
  /** Not there when the file could not be read; then a different stamp counts as a change. */
  readonly hash?: string;
  /** The revision of the table that this process wrote there. */
  readonly revision?: number;
}
type Bytes = Buffer<ArrayBuffer>;

/** Unlike createHash, this works on another thread. */
const hashOf = async (bytes: Bytes): Promise<string> => Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');

interface Found {
  readonly folder: string;
  readonly path: string;
  readonly stats: BigIntStats;
}

const given = (folder: string | undefined): folder is string => folder !== undefined && folder.trim() !== '';
const inputOf = (folders: TableFolders): string[] => folders.input.filter(given).map((folder) => resolve(folder));

/** The table name of a file name, or undefined for a file that is not a table. */
function tableNameOf(file: string): string | undefined {
  const name = FILE_NAME.exec(file)?.[1];
  try {
    return name && checkedTableName(name);
  } catch {
    return undefined;
  }
}

/** Refuses a link, which could lead out of the folder, and anything else that is not an ordinary file. */
function checkedFile(found: Found): Found {
  if (!found.stats.isFile()) throw severe('Not a table file', `${found.path} is a link, a folder or a device, not an ordinary file`);
  return found;
}

/**
 * All files of a table in one folder: on a disk where case matters, a file that somebody named
 * telbook.ispt is table TELBOOK too. The name in upper case comes first.
 */
async function locateAll(folder: string, name: string): Promise<Found[]> {
  const files = ((await unlessMissing(readdir(folder))) ?? []).filter((file) => tableNameOf(file) === name).sort();
  const all: Found[] = [];
  for (const path of files.map((file) => join(folder, file))) {
    const stats = await unlessMissing(lstat(path, { bigint: true }));
    if (stats) all.push(checkedFile({ folder, path, stats }));
  }
  return all;
}

/** The file of a table in one folder. */
async function locate(folder: string, name: string): Promise<Found | undefined> {
  const path = join(folder, `${name}${SUFFIX}`);
  const stats = await unlessMissing(lstat(path, { bigint: true }));
  return stats ? checkedFile({ folder, path, stats }) : (await locateAll(folder, name))[0];
}

/** The first folder that has the table wins. A folder that cannot be read is an error, else an older table could be used unnoticed. */
async function locateFirst(folders: readonly string[], name: string): Promise<Found | undefined> {
  for (const folder of folders) {
    const found = await locate(folder, name);
    if (found) return found;
  }
  return undefined;
}

/** Opens a file for reading. It can be another one than locate() saw: do not follow a link, and do not wait for a pipe. */
async function openFile(path: string): Promise<{ file: FileHandle; stats: BigIntStats }> {
  // Windows has neither flag; undefined counts as 0 there.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await file.stat({ bigint: true });
    if (!stats.isFile()) throw severe('Not a table file', `${path} is not an ordinary file`);
    return { file, stats };
  } catch (e) {
    await file.close();
    throw e;
  }
}

/** The contents of a file, with the stamp that belongs to exactly these contents. */
async function readBytes(path: string): Promise<{ bytes: Bytes; stamp: Stamp }> {
  const { file, stats } = await openFile(path);
  try {
    if (stats.size > LARGEST_FILE) throw severe('Table too large', `${path} is larger than ${LARGEST_FILE / 1024 / 1024} MB`);
    const stamp = stampOf(stats);
    const bytes = Buffer.alloc(Number(stats.size));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    // Another program can write in place, and then this may be half of the old and half of the new file.
    if (length < bytes.length || !same(stamp, stampOf(await file.stat({ bigint: true })))) throw severe('Table is changing', `${path} was changed while it was read. Try again.`);
    return { bytes, stamp };
  } finally {
    await file.close();
  }
}

/** Whether a file still has the contents that are known. */
async function isUnchanged(known: KnownFile, { path, stats }: Found): Promise<boolean> {
  if (same(known.stamp, stampOf(stats))) return true;
  if (known.hash === undefined || known.stamp.size !== stats.size) return false;
  const { bytes, stamp } = await readBytes(path);
  if ((await hashOf(bytes)) !== known.hash) return false;
  // So that the next look needs no reading.
  known.stamp = stamp;
  return true;
}

/** Whether a newer editor wrote the file. Only its start is read, so a file that is damaged or no table is not newer. */
async function isNewer(path: string): Promise<boolean> {
  const { file } = await openFile(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(256), 0, 256, 0);
    return Number(FILE_START.exec(buffer.toString('utf8', 0, bytesRead))?.[1] ?? 0) > 1;
  } finally {
    await file.close();
  }
}

async function readTable({ path }: Found, name: string, options: OpenOptions): Promise<{ table: Table; known: KnownFile }> {
  const { bytes, stamp } = await readBytes(path);
  const damaged = (why: string): CommandError => severe('Table format error', `${path} cannot be read: ${why}`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw damaged('it is not UTF-8 text');
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw damaged('it is damaged or is not a table');
  }
  if (!isRecord(data) || data.format !== FORMAT) throw damaged('it is not an ISPF table');
  if (typeof data.version === 'number' && data.version > 1) throw damaged(`a newer editor wrote it (version ${data.version})`);
  try {
    return { table: Table.restore(name, data, options), known: { stamp, hash: await hashOf(bytes) } };
  } catch (e) {
    throw e instanceof CommandError ? severe(e.short, `${path}: ${e.long}`) : e;
  }
}

// ------------------------------------------------------------- writing

function toBytes(name: string, data: TableSnapshot): Bytes {
  const tooLarge = (): CommandError => severe('Table too large', `Table ${name} needs more than ${LARGEST_FILE / 1024 / 1024} MB and cannot be saved`);
  let text: string;
  try {
    // JSON writes half of a surrogate pair as an escape, so every value survives UTF-8.
    text = `${JSON.stringify({ format: FORMAT, ...data } satisfies FileData)}\n`;
  } catch (e) {
    // Longer than a string can be.
    throw e instanceof RangeError ? tooLarge() : e;
  }
  const bytes = Buffer.from(text, 'utf8');
  // A file that could not be read again must not replace a good one.
  if (bytes.length > LARGEST_FILE) throw tooLarge();
  return bytes;
}

/**
 * Writes a temporary file next to the table and renames it, so that the old file stays whole until
 * the new one is complete on disk. `check` runs right before every try to put it in place, and can
 * stop that by throwing.
 */
async function writeTable(folder: string, path: string, bytes: Bytes, old: BigIntStats | undefined, check: () => Promise<unknown>): Promise<Stamp> {
  // A rename needs no permission for the old file, so a protected one has to be asked for.
  if (old) await access(path, constants.W_OK);
  const temp = join(folder, `.${randomBytes(8).toString('hex')}${SUFFIX}.tmp`);
  const file = await open(temp, 'wx', old ? 0o600 : 0o666);
  try {
    try {
      await file.writeFile(bytes);
      if (old) {
        const own = await file.stat({ bigint: true });
        let mode = Number(old.mode) & 0o777;
        if (own.uid !== old.uid || own.gid !== old.gid) {
          // Only root can keep the owner; others keep at least the group. When not even that works,
          // the permissions of the old group must not go to another one.
          const group = Number(old.gid);
          const kept = await file.chown(Number(old.uid), group).catch(() => file.chown(Number(own.uid), group)).then(() => true, () => false);
          if (!kept) mode &= ~0o070;
        }
        // Not when it is right already: some network disks refuse every chmod.
        if ((Number(own.mode) & 0o777) !== mode) await file.chmod(mode);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    // Before the rename, which changes none of it: after it, the file could be somebody else's already.
    const stamp = stampOf(await lstat(temp, { bigint: true }));
    await putInPlace(temp, path, old === undefined, check);
    await syncFolder(folder);
    return stamp;
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** Gives a finished temporary file the name of the table. */
async function putInPlace(temp: string, path: string, isNew: boolean, check: () => Promise<unknown>): Promise<void> {
  if (isNew) {
    await check();
    // Unlike a rename, a link never replaces a file that appeared just now.
    const linked = await link(temp, path).then(() => true, () => false);
    if (linked) {
      await rm(temp, { force: true }).catch(() => undefined);
      return;
    }
    // There is a file, which the check will find, or the disk has no links.
  }
  for (let tries = 1; ; tries++) {
    await check();
    try {
      return await rename(temp, path);
    } catch (e) {
      // On Windows a virus scanner or indexer that has the old file open for a moment makes a rename fail.
      if (platform() !== 'win32' || tries === 6 || !['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(e) ?? '')) throw e;
      await new Promise((done) => setTimeout(done, tries * 30));
    }
  }
}

const cleanedFolders = new Set<string>();
/** Removes the temporary files that crashes left, once for each folder. They are nobody's data: every save makes its own. */
async function removeOldTemps(folder: string): Promise<void> {
  if (cleanedFolders.has(folder)) return;
  cleanedFolders.add(folder);
  try {
    for (const path of (await readdir(folder)).filter((file) => TEMP_NAME.test(file)).map((file) => join(folder, file))) {
      const stats = await lstat(path);
      if (stats.isFile() && Date.now() - stats.mtimeMs > OLD_TEMP_MS) await rm(path, { force: true });
    }
  } catch { /* they do no harm */ }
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

/** The real path of the output folder, which is created if necessary. */
async function outputFolder(folder: string): Promise<string> {
  const path = resolve(folder);
  await mkdir(path, { recursive: true });
  return realpath(path);
}

// ------------------------------------------------------------- locks

interface Lock {
  readonly path: string;
  readonly id: string;
}
interface LockFile {
  readonly text: string;
  readonly ino: bigint;
  /** Who has the table, for a message; undefined when it is certain that nobody has. */
  readonly holder?: string;
}
/** What tells this computer from others and from itself before a restart. Each part is missing where the system does not have it. */
interface Machine {
  readonly machine?: string;
  /** Linux: a new one with every start of the system. */
  readonly boot?: string;
  /** Linux: process numbers mean the same only within one of these, which a container has for itself. */
  readonly pids?: string;
}
interface LockData extends Machine {
  readonly format: typeof LOCK_FORMAT;
  readonly version: 1;
  readonly pid: number;
  readonly host: string;
  readonly id: string;
  /** Seconds since the start of the system. */
  readonly uptime: number;
  /** Linux: when the process started, as the system counts it. */
  readonly started?: string;
}
const LOCK_FORMAT = 'ispf-table-lock';
const LOCK_START = `{"format":"${LOCK_FORMAT}",`;

/** The locks of this process. One with our process number that is not here is from an earlier process with that number. */
const heldLocks = new Set<string>();
const lockPath = (folder: string, name: string): string => join(folder, `${name}${SUFFIX}.lock`);

const systemText = (path: string): Promise<string | undefined> => readFile(path, 'utf8').then((text) => text.trim() || undefined, () => undefined);
/** The identity of a computer is private, so other people who can read the lock file get only a hash of it. */
const anonymous = (id: string | undefined): string | undefined => id && createHash('sha256').update(`${LOCK_FORMAT} ${id}`).digest('hex').slice(0, 32);

/**
 * The host name is not enough: macOS changes it with the network, and two computers can have the
 * same one. macOS has no file with an identity, but the file that marks the end of its installation
 * is never replaced. Windows has nothing without running a command, but its host name is stable.
 */
async function identify(): Promise<Machine> {
  if (platform() === 'linux') {
    const [machine, boot, pids] = await Promise.all([systemText('/etc/machine-id'), systemText('/proc/sys/kernel/random/boot_id'), readlink('/proc/self/ns/pid').catch(() => undefined)]);
    return { machine: anonymous(machine), boot, pids };
  }
  if (platform() === 'darwin') {
    const mark = await lstat('/private/var/db/.AppleSetupDone', { bigint: true }).catch(() => undefined);
    return { machine: anonymous(mark && `${mark.ino} ${mark.birthtimeNs}`) };
  }
  return {};
}
let identity: Promise<Machine> | undefined;
const thisMachine = (): Promise<Machine> => (identity ??= identify());

/** Linux only. The name of the program comes before the numbers, in parentheses, and can have blanks and parentheses itself. */
async function startOf(pid: number): Promise<string | undefined> {
  if (platform() !== 'linux') return undefined;
  const text = await systemText(`/proc/${pid}/stat`);
  return text?.slice(text.lastIndexOf(')') + 2).split(' ')[19];
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return codeOf(e) === 'EPERM';
  }
}

/**
 * Whether the process that wrote a lock may still be there. False only when it is certainly gone.
 * So these locks stay until the user deletes them: one of another computer that crashed; on Linux
 * and Windows, one from before a change of the host name; on Linux without a
 * machine identity, one from before a restart; on macOS and Windows, one whose process
 * number another program has now, unless the system was clearly restarted; and one of a container
 * that was started again.
 */
async function mayBeAlive(data: LockData): Promise<boolean> {
  const here = await thisMachine();
  // Containers and cloned systems can have the identity of their image, so on Linux the host name
  // has to be right as well. Clones that also have the same host name look like one computer. Then
  // a living lock can be taken for a dead one, and only the check for a changed file is left.
  const thisComputer = data.machine === here.machine && (data.host === hostname() || (platform() === 'darwin' && here.machine !== undefined));
  if (!thisComputer) return true;
  // Another boot identity means a restart only if this is certainly the same computer; without a
  // machine identity it could be another one with the same host name.
  if (data.boot !== here.boot) return data.boot === undefined || here.boot === undefined || here.machine === undefined;
  // Without a boot identity: the system was restarted if it has been up for less time than it had
  // then. Dates would not prove it, as a clock can be set. A minute more, because of rounding.
  if (here.boot === undefined && uptime() + 60 < data.uptime) return false;
  if (data.pids !== here.pids) return true;
  if (data.pid === process.pid) return heldLocks.has(data.id);
  if (!isRunning(data.pid)) return false;
  const started = await startOf(data.pid);
  return started === undefined || data.started === undefined || started === data.started;
}

function isLockData(data: unknown): data is LockData {
  const isOptional = (value: unknown): boolean => value === undefined || typeof value === 'string';
  return isRecord(data) && data.format === LOCK_FORMAT && data.version === 1 && Number.isSafeInteger(data.pid) && Number(data.pid) > 0 && typeof data.host === 'string'
    && typeof data.id === 'string' && typeof data.uptime === 'number' && [data.started, data.machine, data.boot, data.pids].every(isOptional);
}

async function readLock(path: string): Promise<LockFile | undefined> {
  const stats = await unlessMissing(lstat(path, { bigint: true }));
  if (!stats) return undefined;
  const ino = stats.ino;
  const unknown = `an unknown or newer program (lock file ${path})`;
  if (!stats.isFile() || stats.size > 4096) return { text: '', ino, holder: unknown };
  const text = await unlessMissing(readFile(path, 'utf8'));
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Being written, or left by a crash, when the text ends before its time. A loss of power can
    // leave zero bytes for the part that is missing. Anything else is not ours.
    const start = text.replace(/\0+$/, '');
    const cutOff = LOCK_START.startsWith(start) || start.startsWith(LOCK_START);
    if (cutOff && Date.now() - Number(stats.mtimeMs) > LOCK_WRITE_MS) return { text, ino };
    return { text, ino, holder: cutOff ? `another process (lock file ${path})` : unknown };
  }
  if (!isLockData(data)) return { text, ino, holder: unknown };
  if (!(await mayBeAlive(data))) return { text, ino };
  // The message has the path, because the user has to delete the file when it is one that stays.
  const own = data.pid === process.pid && heldLocks.has(data.id);
  return { text, ino, holder: own ? 'this editor' : `process ${data.pid} on ${data.host.slice(0, 64)} (lock file ${path})` };
}

/** Takes the lock of a table, or returns who has it. */
async function takeLock(folder: string, name: string): Promise<Lock | string> {
  const path = lockPath(folder, name);
  // Before the file is there, so that it is empty for a moment only.
  const [here, started] = await Promise.all([thisMachine(), startOf(process.pid)]);
  for (let tries = 0; tries < 5; tries++) {
    const id = randomUUID();
    try {
      const file = await open(path, 'wx');
      try {
        await file.writeFile(JSON.stringify({ format: LOCK_FORMAT, version: 1, pid: process.pid, host: hostname(), id, uptime: uptime(), started, ...here } satisfies LockData));
      } catch (e) {
        await rm(path, { force: true }).catch(() => undefined);
        throw e;
      } finally {
        await file.close();
      }
      heldLocks.add(id);
      return { path, id };
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
    }
    const lock = await readLock(path);
    if (lock?.holder) return lock.holder;
    if (lock) await removeDeadLock(path, lock);
  }
  return 'another process';
}

/**
 * Removes the lock of a process that is gone. Two editors can find it at the same time, and the
 * slower one must not delete the new lock of the faster one. So the file is first moved away, and
 * put back if it is not the dead one. If a third editor is quicker than that, two have the table;
 * then the check for a changed file still keeps them from overwriting each other.
 */
async function removeDeadLock(path: string, dead: LockFile): Promise<void> {
  const aside = `${path}.${randomBytes(8).toString('hex')}`;
  try {
    await rename(path, aside);
  } catch (e) {
    if (isMissing(e)) return;
    throw e;
  }
  const moved = await readLock(aside);
  if (moved && (moved.ino !== dead.ino || moved.text !== dead.text)) {
    try {
      // This does not replace a file, as a rename would.
      await link(aside, path);
    } catch (e) {
      // On a disk without links only a rename can bring the living lock back. If that fails too, the
      // file stays under the other name, and the caller gets the error.
      if (codeOf(e) !== 'EEXIST') return await rename(aside, path);
    }
  }
  await rm(aside, { force: true }).catch(() => undefined);
}

/** A lock that cannot be removed does no harm for long: it is dead when this process ends. */
async function releaseLock(lock: Lock | undefined): Promise<void> {
  if (!lock) return;
  try {
    // The user may have deleted it, and another process may have its own there now.
    const data: unknown = JSON.parse(await readFile(lock.path, 'utf8'));
    if (isRecord(data) && data.id === lock.id) await rm(lock.path, { force: true });
  } catch { /* gone, or the folder is */ }
  heldLocks.delete(lock.id);
}

// ------------------------------------------------------------- services

/** What is known about the files of an open table. */
interface FileState {
  lock?: Lock;
  /**
   * The files of the table as they were when it was opened or created, or when it last wrote them;
   * also its copies. The key is the real folder with the table name. Any other file with the name
   * of the table is a conflict, except with LIBRARY (see SaveOptions). That includes files that
   * appear later, so their absence needs no note.
   */
  readonly files: Map<string, KnownFile>;
  /**
   * The real folders in which a save makes the table equal to its file: where it was read, the
   * output folder of that time, and every one that it was saved in since without LIBRARY and NAME,
   * because the user can change the output folder. If there are none, the first save decides.
   */
  readonly homes: Set<string>;
}
const newState = (): FileState => ({ files: new Map(), homes: new Set() });

/**
 * The tables of one application instance with their files. Open and close tables only through this
 * class, not through OpenTables, or their locks are lost. The folders are given with each call,
 * because the user can change them at any time.
 */
export class TableFiles {
  private readonly states = new WeakMap<Table, FileState>();

  constructor(readonly tables: OpenTables = new OpenTables()) {}

  /**
   * TBCREATE. No file is written, but for WRITE the table gets its lock. RC 4 when it replaced a
   * table, open or on disk; 8 when it exists; 12 when it is in use; 16 without an input library.
   */
  create(name: string, folders: TableFolders, options: CreateOptions = {}): Promise<TableFileResult> {
    return attempt('Cannot create table', name, () => {
      const table = checkedTableName(name);
      return inTurn([table], () => this.createNow(table, folders, options));
    });
  }

  private async createNow(name: string, folders: TableFolders, options: CreateOptions): Promise<TableFileResult> {
    const write = options.write ?? true;
    const input = inputOf(folders);
    if (write && !input.length) return noLibrary('input');
    const old = this.tables.get(name);
    const oldState = old && this.states.get(old);
    const state = newState();
    let inUse = options.inUse ?? false;
    // The output folder too: a save would overwrite the table there, even if it is no input folder.
    const places = given(folders.output) ? [...input, resolve(folders.output)] : input;
    let found = write ? await locateFirst(places, name) : undefined;
    // Otherwise RC 8 is certain, so do not lock or create a folder first.
    if (write && (options.replace || !(old || found))) {
      try {
        if (given(folders.output)) {
          const folder = await outputFolder(folders.output);
          state.homes.add(folder);
          if (oldState?.lock?.path === lockPath(folder, name)) {
            state.lock = oldState.lock;
          } else {
            const lock = await takeLock(folder, name);
            if (typeof lock === 'string') inUse = true;
            else state.lock = lock;
          }
          // Again, as another editor may have saved it before we got the lock.
          found = await locateFirst(places, name);
        }
        // With REPLACE the user agreed to lose what is there now, in whichever of the folders the table is saved.
        if (options.replace) for (const place of new Set(places)) await this.remember(state, place, name);
        // TBOPEN finds it there first, so for LIBRARY that is a home as well.
        const first = await unlessMissing(realpath(input[0]!));
        if (first !== undefined) state.homes.add(first);
      } catch (e) {
        if (state.lock !== oldState?.lock) await releaseLock(state.lock);
        throw e;
      }
    }
    // From here to the end of the bookkeeping nothing waits, so no other screen sees a half-done change.
    const result = this.tables.create(name, { ...options, inUse }, found !== undefined);
    const unused = result.table ? oldState?.lock : state.lock;
    const shared = state.lock === oldState?.lock;
    if (result.table) {
      this.states.set(result.table, state);
      if (oldState) oldState.lock = undefined;
    }
    if (!shared) await releaseLock(unused);
    return result;
  }

  /**
   * TBOPEN. `target` says which file a save will write. A shared table that is open already, with
   * the same WRITE or NOWRITE, gets one more use; its CRP stays, because the other screens use the
   * same one. RC 8 when there is no such table, 12 when it is in use, 16 without an input library,
   * 20 for a file that is not a good table.
   */
  open(name: string, folders: TableFolders, options: OpenOptions = {}): Promise<TableFileResult> {
    return attempt('Cannot open table', name, () => {
      const table = checkedTableName(name);
      return inTurn([table], () => this.openNow(table, folders, options));
    });
  }

  private async openNow(name: string, folders: TableFolders, options: OpenOptions): Promise<TableFileResult> {
    const write = options.write ?? true;
    const already = this.tables.get(name);
    if (already) {
      if (!already.shared || !options.share || already.write !== write) return { rc: 12, short: 'Table in use', long: `Table ${name} is already open${already.shared && options.share ? ` with ${already.write ? 'WRITE' : 'NOWRITE'}` : ''}` };
      already.uses++;
      return { rc: 0, table: already };
    }
    const input = inputOf(folders);
    if (!input.length) return noLibrary('input');
    let found = await locateFirst(input, name);
    if (!found) return noTable(name);
    const state = newState();
    try {
      let folder: string | undefined;
      // Without an output library the table can be opened, but not saved.
      if (write && given(folders.output)) {
        let lock: Lock | string;
        try {
          folder = await outputFolder(folders.output);
          lock = await takeLock(folder, name);
        } catch (e) {
          if (!codeOf(e)) throw e;
          throw severe('Cannot lock table', `The output library cannot be written, so table ${name} can only be opened with NOWRITE: ${e instanceof Error ? e.message : ''}`);
        }
        if (typeof lock === 'string') return { rc: 12, short: 'Table in use', long: `Table ${name} is in use by ${lock}` };
        state.lock = lock;
        // Again, as another editor may have saved it before we got the lock.
        found = await locateFirst(input, name);
        if (!found) {
          await releaseLock(state.lock);
          return noTable(name);
        }
      }
      const { table, known } = await readTable(found, name, options);
      const home = await realpath(found.folder);
      state.files.set(join(home, name), known);
      state.homes.add(home);
      let target: SaveTarget | undefined;
      if (folder !== undefined) {
        const own = home === folder;
        const existing = own ? found.path : await this.remember(state, folder, name);
        state.homes.add(folder);
        target = { path: existing ?? join(folder, `${name}${SUFFIX}`), own, exists: existing !== undefined };
      }
      this.tables.add(table);
      this.states.set(table, state);
      return { rc: 0, table, path: found.path, bytes: Number(known.stamp.size), ...(target && { target }) };
    } catch (e) {
      await releaseLock(state.lock);
      // Erased by another program after we found it.
      if (isMissing(e)) return noTable(name);
      throw e;
    }
  }

  /** Reads a table without opening it, for TBSTATS and for lists. It is NOWRITE, needs no lock, and is in no list of open tables. */
  read(name: string, folders: TableFolders): Promise<TableFileResult> {
    return attempt('Cannot read table', name, () => {
      const checked = checkedTableName(name);
      return inTurn([checked], async () => {
        const input = inputOf(folders);
        if (!input.length) return noLibrary('input');
        const found = await locateFirst(input, checked);
        const loaded = found && await unlessMissing(readTable(found, checked, { write: false }));
        return found && loaded ? { rc: 0, table: loaded.table, path: found.path, bytes: Number(loaded.known.stamp.size) } : noTable(checked);
      });
    });
  }

  /**
   * TBSAVE: writes the table as it is at the moment of the call. RC 12 when it is not open, 16
   * without an output library, 20 for a NOWRITE table or a failed write, which leaves the old file
   * as it was. RC 20 with `conflict` when the file is not the one that was read. A save that waited
   * while a later state of the table was written to the same file writes nothing and gives RC 0.
   */
  save(name: string, output: string | undefined, options: SaveOptions = {}): Promise<TableFileResult> {
    return attempt('Table not saved', name, () => {
      const checked = checkedTableName(name);
      const target = options.name === undefined ? checked : checkedTableName(options.name);
      const table = this.tables.get(checked);
      if (!table) return Promise.resolve(notOpen(checked));
      if (!table.write) return Promise.resolve<TableFileResult>({ rc: 20, short: 'Table is NOWRITE', long: `Table ${checked} was opened with NOWRITE and cannot be saved` });
      const snapshot = table.snapshot();
      return inTurn([...new Set([checked, target])], async () => {
        // Closed or replaced by earlier work: this data must not go over the file of the new table.
        if (this.tables.get(checked) !== table) return notOpen(checked);
        return this.saveNow(table, snapshot, target, output, options);
      });
    });
  }

  private async saveNow(table: Table, snapshot: TableSave, target: string, output: string | undefined, { library = false, replace = false }: SaveOptions): Promise<TableFileResult> {
    if (!given(output)) return noLibrary('output');
    const copy = target !== table.name;
    const state = this.stateOf(table);
    const folder = await outputFolder(output);
    const key = join(folder, target);
    // The table has the lock of its own file. For NAME or another library, lock that file for the write.
    let lock: Lock | undefined;
    if (state.lock?.path !== lockPath(folder, target)) {
      const taken = await takeLock(folder, target);
      if (typeof taken === 'string') return { rc: 20, short: 'Table in use', long: `Table ${table.name} was not saved: ${target} in ${folder} is in use by ${taken}` };
      lock = taken;
    }
    /** The file that is there now, if it may be overwritten. A file that is gone cannot be lost, so it is just written again. */
    const check = async (): Promise<Found | undefined> => {
      const now = await locate(folder, target);
      if (!now || replace) return now;
      const known = state.files.get(key);
      if (copy || (library && !known && !state.homes.has(folder))) {
        // Such a save replaces a table without asking, but this editor cannot know what a newer one stored.
        if (await isNewer(now.path)) throw new ConflictError('Newer table', `${now.path} was written by a newer editor. Nothing was saved.`);
        return now;
      }
      if (!known || !(await isUnchanged(known, now))) throw new ConflictError('Table changed on disk', `${now.path} was changed by another program since table ${target} was opened. Nothing was saved.`);
      return now;
    };
    try {
      const old = await check();
      const written = state.files.get(key);
      // A close that was called before this save, but ran after a later change, wrote more than this has.
      if (old && written?.revision !== undefined && written.revision > snapshot.revision && (await isUnchanged(written, old))) return { rc: 0, path: old.path, bytes: Number(old.stats.size) };
      const path = old?.path ?? join(folder, `${target}${SUFFIX}`);
      const bytes = toBytes(target, snapshot.data);
      const hash = await hashOf(bytes);
      const stamp = await writeTable(folder, path, bytes, old?.stats, check);
      state.files.set(key, { stamp, hash, revision: snapshot.revision });
      if (!copy) {
        if (!library || !state.homes.size) state.homes.add(folder);
        // With LIBRARY, a file in another folder is a copy, like one with another name.
        if (state.homes.has(folder)) table.markSaved(snapshot.revision);
      }
      await removeOldTemps(folder);
      return { rc: 0, path, bytes: bytes.length };
    } finally {
      await releaseLock(lock);
    }
  }

  /**
   * TBCLOSE: saves a WRITE table and closes it; a NOWRITE table is only closed. When the save fails,
   * the table stays open with its changes, and the return codes are those of save. A shared table
   * that others use is saved and stays open.
   */
  async close(name: string, output: string | undefined, options: SaveOptions = {}): Promise<TableFileResult> {
    const result = await attempt('Table not closed', name, () => {
      const checked = checkedTableName(name);
      const target = options.name === undefined ? checked : checkedTableName(options.name);
      return inTurn([...new Set([checked, target])], async () => {
        const table = this.tables.get(checked);
        if (!table) return notOpen(checked);
        let saved: TableFileResult = { rc: 0 };
        if (table.write) {
          // Closing discards the table, so a change that was made during the write needs another one.
          // Not while others use it: it stays open then, and they could go on changing it for ever.
          let revision: number;
          do {
            const snapshot = table.snapshot();
            revision = snapshot.revision;
            saved = await this.saveNow(table, snapshot, target, output, options);
            if (saved.rc !== 0) return saved;
          } while (table.uses === 1 && table.revision !== revision);
        }
        return { ...saved, closed: await this.leave(table) };
      });
    });
    return result.rc === 0 || result.rc === 12 ? result : { ...result, closed: false };
  }

  /** TBEND: closes a table without saving it. For a shared table that others use, it only ends one use. */
  end(name: string): Promise<TableFileResult> {
    return attempt('Table not closed', name, () => {
      const checked = checkedTableName(name);
      return inTurn([checked], async () => {
        const table = this.tables.get(checked);
        return table ? { rc: 0, closed: await this.leave(table) } : notOpen(checked);
      });
    });
  }

  /**
   * TBERASE: deletes the table from the output library, without reading it, so that a damaged one
   * can go too. RC 8 when it is not there, 12 while anybody has it open for WRITE.
   */
  erase(name: string, output: string | undefined): Promise<TableFileResult> {
    return attempt('Table not erased', name, () => {
      const checked = checkedTableName(name);
      return inTurn([checked], async (): Promise<TableFileResult> => {
        if (!given(output)) return noLibrary('output');
        if (this.tables.get(checked)?.write) return { rc: 12, short: 'Table in use', long: `Table ${checked} is open for WRITE and cannot be erased` };
        const folder = await unlessMissing(realpath(resolve(output)));
        if (folder === undefined || !(await locateAll(folder, checked)).length) return noTable(checked);
        const lock = await takeLock(folder, checked);
        if (typeof lock === 'string') return { rc: 12, short: 'Table in use', long: `Table ${checked} is in use by ${lock}` };
        try {
          // All spellings: if telbook.ispt stayed, table TELBOOK would still be there.
          const all = await locateAll(folder, checked);
          if (!all.length) return noTable(checked);
          // Deleting needs no permission for the file, so a protected one has to be asked for. First all of them, then delete.
          for (const { path } of all) await access(path, constants.W_OK);
          for (const { path } of all) await rm(path, { force: true });
          await syncFolder(folder);
          return { rc: 0, path: all[0]!.path };
        } finally {
          await releaseLock(lock);
        }
      });
    });
  }

  /** Whether the input library has the table: RC 0 or 8, and 16 without a library. It does not read the file. */
  exists(name: string, folders: TableFolders): Promise<TableFileResult> {
    return attempt('Cannot find table', name, () => {
      const checked = checkedTableName(name);
      return inTurn([checked], async (): Promise<TableFileResult> => {
        const input = inputOf(folders);
        if (!input.length) return noLibrary('input');
        const found = await locateFirst(input, checked);
        const folder = given(folders.output) ? await unlessMissing(realpath(resolve(folders.output))) : undefined;
        const lock = folder === undefined ? undefined : await readLock(lockPath(folder, checked));
        const inUse = this.tables.get(checked)?.write === true || lock?.holder !== undefined;
        return found ? { rc: 0, path: found.path, bytes: Number(found.stats.size), inUse } : { ...noTable(checked), inUse };
      });
    });
  }

  /** The tables in the folders. A missing folder has none; one that cannot be read is reported, and the others still count. */
  async list(folders: readonly string[]): Promise<TableList> {
    const tables = new Map<string, TableFile>();
    const problems: string[] = [];
    // With the names of the problems: TBOPEN stops there too, and does not look in later folders.
    const seen = new Set<string>();
    for (const folder of new Set(folders.filter(given).map((item) => resolve(item)))) {
      try {
        // Sorted, so that TELBOOK.ispt comes before telbook.ispt, as in locate().
        const files = ((await unlessMissing(readdir(folder))) ?? []).filter((file) => tableNameOf(file)).sort();
        const stats = await Promise.all(files.map((file) => unlessMissing(lstat(join(folder, file)))));
        files.forEach((file, i) => {
          const found = stats[i];
          const name = tableNameOf(file);
          if (!name || !found || seen.has(name)) return;
          seen.add(name);
          if (!found.isFile()) {
            problems.push(`${join(folder, file)} is a link, a folder or a device, not an ordinary file`);
            return;
          }
          tables.set(name, { name, folder, path: join(folder, file), bytes: found.size, modified: found.mtime });
        });
      } catch (e) {
        if (!(e instanceof Error) || !codeOf(e)) throw e;
        problems.push(`${folder}: ${e.message}`);
      }
    }
    return { tables: [...tables.values()].sort((a, b) => (a.name < b.name ? -1 : 1)), problems };
  }

  /** Ends one use of a table. True when it was the last one, so that the table is closed. */
  private async leave(table: Table): Promise<boolean> {
    if (table.uses > 1) {
      table.uses--;
      return false;
    }
    const lock = this.states.get(table)?.lock;
    this.tables.remove(table.name);
    this.states.delete(table);
    await releaseLock(lock);
    return true;
  }

  private stateOf(table: Table): FileState {
    let state = this.states.get(table);
    if (!state) this.states.set(table, state = newState());
    return state;
  }

  /**
   * Notes the table's file in a folder as one that a save may overwrite, and returns its path. What
   * cannot be looked at is left out, so that a save reports it.
   */
  private async remember(state: FileState, folder: string, name: string): Promise<string | undefined> {
    try {
      const found = await locate(folder, name);
      if (!found) return undefined;
      const key = join(await realpath(folder), name);
      if (!state.files.has(key)) state.files.set(key, await this.knownOf(found));
      return found.path;
    } catch (e) {
      if (e instanceof CommandError || codeOf(e)) return undefined;
      throw e;
    }
  }

  private async knownOf({ path, stats }: Found): Promise<KnownFile> {
    try {
      const { bytes, stamp } = await readBytes(path);
      return { stamp, hash: await hashOf(bytes) };
    } catch (e) {
      // Too large or not readable, but REPLACE can still replace it.
      if (e instanceof CommandError || codeOf(e)) return { stamp: stampOf(stats) };
      throw e;
    }
  }
}
