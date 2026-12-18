import { isUtf8 } from 'node:buffer';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CommandError, NO_FILE_TIME, NO_NEWLINE, compareLines, groupHunks, hunkHeader, patchBody, patchName, patchTime, splitLines, visitGroup, withoutEnd, type HunkGroup } from '@ispf/core';
import { patternRegExp } from './library.ts';

/**
 * Compares two files or two folders for option 3.12, and makes a listing or a patch from
 * the differences. Folders are compared through all their folders, in the order of the
 * bytes of the names, as `diff -r` with LC_ALL=C does. Links are never followed, so nothing
 * outside the folders is read; they are counted and left out.
 */

export interface TreeCompareOptions {
  /** A file or a folder; both are the same kind. */
  readonly newPath: string;
  readonly oldPath: string;
  /** Equal lines around each difference. */
  readonly context: number;
  readonly ignoreCase?: boolean;
  readonly ignoreBlanks?: boolean;
  /** Name patterns of files and folders that are left out, such as .git. */
  readonly exclude?: readonly string[];
  /** Files that are never compared, such as the patch file itself. */
  readonly skip?: readonly string[];
  /** Makes a patch; otherwise a listing. */
  readonly patch: boolean;
  /** Lines of the listing; what comes after them is counted but not listed. */
  readonly maxListing?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (files: number) => void;
}

export interface CompareCounts {
  /** Files that were looked at, also those only on one side. */
  files: number;
  changed: number;
  added: number;
  removed: number;
  /** Files with a zero byte that differ. They are named in a patch, but it does not change them. */
  binary: number;
  inserted: number;
  deleted: number;
  /** Links and other entries that are neither files nor folders. */
  links: number;
  excluded: number;
  unreadable: number;
  /** Empty files that were added or removed: only git apply and GNU patch create or delete them. */
  empty: number;
}

/** The listing: lines, and for each the file and line that EDIT from the listing opens. */
export class Listing {
  readonly lines: string[] = [];
  readonly files: string[] = [];
  /** Index into `files`, or -1 for a line that belongs to no file. */
  readonly fileOf: number[] = [];
  readonly lineOf: number[] = [];
  cut = false;
  constructor(private readonly max: number) {}

  push(text: string, file = -1, line = 1): void {
    if (this.lines.length >= this.max) { this.cut = true; return; }
    this.lines.push(text);
    this.fileOf.push(file);
    this.lineOf.push(Math.max(1, line));
  }

  /** The file and line of a line of the listing. */
  place(index: number): { path: string; line: number } | undefined {
    const file = this.fileOf[index] ?? -1;
    return file < 0 ? undefined : { path: this.files[file]!, line: this.lineOf[index]! };
  }
}

export interface TreeCompareResult {
  readonly folders: boolean;
  readonly counts: CompareCounts;
  readonly listing: Listing;
  /** The bytes of the patch, in pieces. Empty without the patch option. */
  readonly patch: Buffer[];
}

/** Larger files are not read. */
const MAX_FILE = 512 * 1024 * 1024;
/** As in git: a zero byte in the first 8000 makes a file binary. */
const BINARY_PROBE = 8000;
const MAX_LISTING = 1_000_000;
/** Milliseconds of work between two looks at the keys and the screen. */
const TURN = 15;

type Kind = 'file' | 'folder' | 'other';
interface Side {
  readonly path: string;
  readonly bytes: Buffer;
  readonly time: bigint;
  readonly mode: number;
}

const stopped = (): CommandError => new CommandError('Compare stopped', 'The compare was interrupted; nothing was written');

/** The entries of a folder by name, or none when the folder is not there on this side. */
async function entries(path: string | undefined): Promise<Map<string, Kind>> {
  const out = new Map<string, Kind>();
  if (path === undefined) return out;
  for (const e of await readdir(path, { withFileTypes: true })) out.set(e.name, e.isSymbolicLink() ? 'other' : e.isDirectory() ? 'folder' : e.isFile() ? 'file' : 'other');
  return out;
}

/** The order of `diff -r` and of git: by the UTF-16 units, which for names is the order of their code points. */
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A name as a disk that ignores case and the form of accents sees it, near enough to find candidates. */
const foldName = (name: string): string => name.normalize('NFC').toLowerCase();

/** How the lines of a side end, when that is worth telling. */
function lineEnds(lines: readonly string[]): 'CRLF' | 'LF' | 'mixed' | '' {
  let crlf = 0;
  let lf = 0;
  for (const l of lines) {
    if (l.endsWith('\r\n')) crlf++;
    else if (l.endsWith('\n')) lf++;
  }
  return crlf && lf ? 'mixed' : crlf ? 'CRLF' : lf ? 'LF' : '';
}

export async function compareTrees(options: TreeCompareOptions): Promise<TreeCompareResult> {
  const { context, patch, signal } = options;
  const exclude = (options.exclude ?? []).map(patternRegExp);
  // The patch file is skipped by its real path, and when it exists also by device and inode:
  // on a disk that ignores case, PATCH FILE may be typed in another case than the file has.
  const skip = new Set<string>();
  const skipIds = new Set<string>();
  /** Names that might be a skipped file: only these are looked at by inode. */
  const skipNames = new Set<string>();
  for (const p of options.skip ?? []) {
    skip.add(join(await realpath(dirname(p)).catch(() => dirname(resolve(p))), basename(p)));
    const st = await lstat(p, { bigint: true }).catch(() => undefined);
    if (!st) continue;
    skipIds.add(`${st.dev}:${st.ino}`);
    skipNames.add(foldName(basename(p)));
    const real = await realpath(p).catch(() => undefined);
    if (real) { skip.add(real); skipNames.add(foldName(basename(real))); }
  }
  /** True when `path` is a file to skip, as named or as the same file under another spelling. */
  const skipped = async (path: string): Promise<boolean> => {
    if (skip.has(path)) return true;
    if (!skipNames.has(foldName(basename(path)))) return false;
    const st = await lstat(path, { bigint: true }).catch(() => undefined);
    return !!st && skipIds.has(`${st.dev}:${st.ino}`);
  };
  const [newRoot, oldRoot] = await Promise.all([realpath(options.newPath), realpath(options.oldPath)]);
  const folders = (await lstat(newRoot)).isDirectory();
  const counts: CompareCounts = { files: 0, changed: 0, added: 0, removed: 0, binary: 0, inserted: 0, deleted: 0, links: 0, excluded: 0, unreadable: 0, empty: 0 };
  const listing = new Listing(options.maxListing ?? MAX_LISTING);
  const chunks: Buffer[] = [];
  let pause = performance.now();

  /** Lets keys and the screen in now and then, and ends the work after Escape. */
  const breathe = async (): Promise<void> => {
    if (performance.now() - pause < TURN) return;
    options.onProgress?.(counts.files);
    await nextTurn();
    if (signal?.aborted) throw stopped();
    pause = performance.now();
  };

  const read = async (path: string): Promise<Side | undefined> => {
    try {
      const st = await lstat(path, { bigint: true });
      if (st.size > MAX_FILE) throw new Error('too large');
      return { path, bytes: await readFile(path), time: st.mtimeNs, mode: Number(st.mode) };
    } catch {
      counts.unreadable++;
      return undefined;
    }
  };

  /**
   * Compares one file, which may be on one side only. `newName` is the name in the patch;
   * `shownNew` is the name in the listing, which differs for two single files.
   */
  const compareFile = async (oldName: string, newName: string, oldPath: string | undefined, newPath: string | undefined, shownNew = newName): Promise<void> => {
    counts.files++;
    const [o, n] = await Promise.all([oldPath === undefined ? undefined : read(oldPath), newPath === undefined ? undefined : read(newPath)]);
    if ((oldPath !== undefined && !o) || (newPath !== undefined && !n)) {
      listing.push(`Not read: ${oldPath !== undefined && !o ? oldPath : newPath}`);
      return;
    }
    if (o && n && o.bytes.equals(n.bytes)) return;
    const a = o ? `a/${oldName}` : '/dev/null';
    const b = n ? `b/${newName}` : '/dev/null';
    const shownB = n ? `b/${shownNew}` : '/dev/null';
    const file = listing.files.push((n ?? o)!.path) - 1;
    const intro = `diff ${folders ? '-ruN' : '-u'} ${patchName(`a/${oldName}`)} ${patchName(`b/${newName}`)}\n`;
    const isBinary = (s: Side | undefined): boolean => !!s && s.bytes.subarray(0, BINARY_PROBE).includes(0);
    if (isBinary(o) || isBinary(n)) {
      counts.binary++;
      listing.push(`Binary files ${a} and ${shownB} differ`, file);
      if (patch) chunks.push(Buffer.from(`${intro}Binary files ${a} and ${b} differ\n`, 'utf8'));
      return;
    }
    // Lines are compared as text only when both sides are UTF-8. Latin-1 keeps every other byte as it is.
    const encoding: BufferEncoding = (!o || isUtf8(o.bytes)) && (!n || isUtf8(n.bytes)) ? 'utf8' : 'latin1';
    const aLines = o ? splitLines(o.bytes.toString(encoding)) : [];
    const bLines = n ? splitLines(n.bytes.toString(encoding)) : [];
    if (!o || !n) counts[o ? 'removed' : 'added']++;
    if (!aLines.length && !bLines.length) {
      // An empty file that is new or gone has no lines for a @@ section; git's header says it.
      counts.empty++;
      listing.push(n ? `New empty file ${shownB}` : `Empty file ${a} removed`, file);
      if (patch) chunks.push(Buffer.from(`diff --git ${patchName(`a/${n ? newName : oldName}`)} ${patchName(`b/${n ? newName : oldName}`)}\n${n ? 'new' : 'deleted'} file mode ${((n ?? o)!.mode & 0o111) ? '100755' : '100644'}\n`, 'utf8'));
      return;
    }
    await breathe();
    const hunks = compareLines(aLines, bLines, options);
    if (!hunks.length) return;
    if (o && n) counts.changed++;
    for (const h of hunks) {
      counts.deleted += h.aEnd - h.aStart;
      counts.inserted += h.bEnd - h.bStart;
    }
    const groups = groupHunks(hunks, aLines.length, context);
    if (patch) {
      const time = (s: Side | undefined): string => (s ? patchTime(s.time) : NO_FILE_TIME);
      chunks.push(Buffer.from(`${intro}--- ${o ? patchName(a) : a}\t${time(o)}\n+++ ${n ? patchName(b) : b}\t${time(n)}\n`, 'utf8'));
      chunks.push(Buffer.from(patchBody(aLines, bLines, groups), encoding));
    } else list(file, a, shownB, o, n, aLines, bLines, groups, encoding);
  };

  /** The differences of one file in the listing: as in the patch, without line ends. */
  const list = (file: number, a: string, b: string, o: Side | undefined, n: Side | undefined, aLines: readonly string[], bLines: readonly string[], groups: readonly HunkGroup[], encoding: BufferEncoding): void => {
    const time = (s: Side | undefined): string => (s ? `  ${patchTime(s.time).slice(0, 19)}` : '');
    listing.push(`--- ${a}${time(o)}`, file);
    listing.push(`+++ ${b}${time(n)}`, file);
    const [oldEnds, newEnds] = [lineEnds(aLines), lineEnds(bLines)];
    if (o && n && oldEnds && newEnds && oldEnds !== newEnds) listing.push(`Line ends: OLD ${oldEnds}, NEW ${newEnds}`, file);
    if (encoding === 'latin1') listing.push('Not UTF-8: shown as Latin-1', file);
    // Lines of a file that is gone lead to the old file, others to the new one.
    const lineIn = (ai: number, bi: number): number => (n ? bi + 1 : ai + 1);
    for (const g of groups) {
      if (listing.cut) return;
      listing.push(hunkHeader(g), file, lineIn(g.aStart, g.bStart));
      visitGroup(g, aLines, bLines, (mark, line, ai, bi) => {
        listing.push(mark + withoutEnd(line), file, lineIn(ai, bi));
        if (!line.endsWith('\n')) listing.push(NO_NEWLINE, file, lineIn(ai, bi));
      });
    }
  };

  /** Compares a folder that exists on one side or both. */
  const walk = async (rel: string, oldFolder: string | undefined, newFolder: string | undefined): Promise<void> => {
    let o: Map<string, Kind>;
    let n: Map<string, Kind>;
    try {
      [o, n] = await Promise.all([entries(oldFolder), entries(newFolder)]);
    } catch {
      counts.unreadable++;
      listing.push(`Not read: ${newFolder ?? oldFolder}`);
      return;
    }
    const names = [...new Set([...o.keys(), ...n.keys()])].sort(byName);
    for (const name of names) {
      await breathe();
      const path = rel ? `${rel}/${name}` : name;
      const oldPath = oldFolder === undefined ? undefined : join(oldFolder, name);
      const newPath = newFolder === undefined ? undefined : join(newFolder, name);
      if (exclude.some((p) => p.test(name.normalize('NFC'))) || (oldPath !== undefined && (await skipped(oldPath))) || (newPath !== undefined && (await skipped(newPath)))) { counts.excluded++; continue; }
      const [ok, nk] = [o.get(name), n.get(name)];
      if (ok === 'other' || nk === 'other') { counts.links++; continue; }
      // A file on one side and a folder on the other: the file is removed or added, and so is the folder.
      if (ok === 'file' || nk === 'file') await compareFile(path, path, ok === 'file' ? oldPath : undefined, nk === 'file' ? newPath : undefined);
      if (ok === 'folder' || nk === 'folder') await walk(path, ok === 'folder' ? oldPath : undefined, nk === 'folder' ? newPath : undefined);
    }
  };

  if (folders) await walk('', oldRoot, newRoot);
  // Two files: the patch names OLD on both sides, so that patch and git apply in the folder of
  // OLD change OLD, whatever NEW is called. The listing shows the real name of NEW.
  else await compareFile(basename(options.oldPath), basename(options.oldPath), oldRoot, newRoot, basename(options.newPath));
  return { folders, counts, listing, patch: chunks };
}

/** True when the counts have any difference. */
export const differs = (c: CompareCounts): boolean => c.changed + c.added + c.removed + c.binary > 0;
