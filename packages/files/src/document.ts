import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { EOL, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CommandError, type LoadedLine } from '@ispf/core';

export type Encoding = 'utf8' | 'utf16le' | 'latin1';

/** What is needed to write a file back exactly as it was read. */
export interface FileFormat {
  readonly encoding: Encoding;
  readonly bom: boolean;
  readonly eol: string;
  readonly finalEol: boolean;
}
export interface Fingerprint {
  readonly mtimeMs: number;
  readonly size: number;
  readonly hash: string;
}
export interface LoadedFile {
  readonly lines: readonly LoadedLine[];
  readonly format: FileFormat;
  /** Undefined for a file that does not exist yet. */
  readonly print?: Fingerprint;
}

export const NEW_FORMAT: FileFormat = { encoding: 'utf8', bom: false, eol: EOL, finalEol: true };
const hashOf = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const isMissing = (e: unknown): boolean => e instanceof Error && 'code' in e && e.code === 'ENOENT';

export function decode(bytes: Buffer): { lines: LoadedLine[]; format: FileFormat } {
  let encoding: Encoding = 'utf8';
  let bom = false;
  let text: string;
  if (bytes.length >= 2 && bytes.length % 2 === 0 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf16le';
    bom = true;
    text = bytes.subarray(2).toString('utf16le');
  } else {
    bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const body = bom ? bytes.subarray(3) : bytes;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    } catch {
      // Latin-1 gives every byte its own character, so any file survives a round trip.
      encoding = 'latin1';
      bom = false;
      text = bytes.toString('latin1');
    }
  }
  const lines: LoadedLine[] = [];
  // A lone CR ends a line only in files that have no LF at all (old Mac files).
  const breaks = text.includes('\n') ? /\r?\n/g : /\r/g;
  let start = 0;
  const counts = new Map<string, number>();
  for (let m = breaks.exec(text); m; m = breaks.exec(text)) {
    lines.push({ text: text.slice(start, m.index), eol: m[0] });
    counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
    start = m.index + m[0].length;
  }
  const finalEol = start === text.length && (lines.length > 0 || text.length === 0);
  if (start < text.length) lines.push({ text: text.slice(start) });
  const eol = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? EOL;
  return { lines, format: { encoding, bom, eol, finalEol } };
}

export function encode(lines: readonly LoadedLine[], format: FileFormat): Buffer {
  const text = lines.map((l, i) => l.text + (i === lines.length - 1 && !format.finalEol ? '' : l.eol ?? format.eol)).join('');
  if (format.encoding === 'latin1') {
    const bad = lines.findIndex((l) => /[^\0-\xff]/.test(l.text));
    if (bad >= 0) throw new CommandError('Cannot encode text', `Line ${bad + 1} has characters that do not exist in this file's encoding (Latin-1)`);
    return Buffer.from(text, 'latin1');
  }
  if (format.encoding === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  // Broken surrogate pairs would silently become replacement characters.
  if (!text.isWellFormed()) throw new CommandError('Cannot encode text', 'The text has half of a character pair, which UTF-8 cannot store');
  const body = Buffer.from(text, 'utf8');
  return format.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

export async function fingerprint(path: string): Promise<Fingerprint | undefined> {
  try {
    const [bytes, st] = [await readFile(path), await stat(path)];
    return { mtimeMs: st.mtimeMs, size: st.size, hash: hashOf(bytes) };
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

export async function loadFile(path: string): Promise<LoadedFile> {
  try {
    const st = await stat(path);
    if (st.isDirectory()) throw new CommandError('Is a folder', `${path} is a folder`);
    if (!st.isFile()) throw new CommandError('Not a file', `${path} is not an ordinary file`);
    if (st.size > 512 * 1024 * 1024) throw new CommandError('File too large', 'Files over 512 MB cannot be edited');
    const bytes = await readFile(path);
    return { ...decode(bytes), print: { mtimeMs: st.mtimeMs, size: st.size, hash: hashOf(bytes) } };
  } catch (e) {
    if (isMissing(e)) return { lines: [], format: NEW_FORMAT };
    if (e instanceof CommandError) throw e;
    throw new CommandError('Cannot read file', e instanceof Error ? e.message : String(e));
  }
}

async function changedOutside(path: string, known: Fingerprint | undefined): Promise<boolean> {
  try {
    const st = await stat(path);
    if (!known) return true;
    if (st.mtimeMs === known.mtimeMs && st.size === known.size) return false;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
  return (await fingerprint(path))?.hash !== known.hash;
}

/** Follows links, also one whose target does not exist yet, so that a link is never replaced by a file. */
async function realTarget(path: string): Promise<string> {
  let at = path;
  for (let i = 0; i < 40; i++) {
    try {
      return await realpath(at);
    } catch {
      const link = await readlink(at).catch(() => undefined);
      if (link === undefined) return at;
      at = resolve(dirname(at), link);
    }
  }
  throw new CommandError('Save failed', `${path} is a link that leads back to itself`);
}

/**
 * Writes through a temporary file and a rename, so a crash leaves either the old
 * or the new file. Files with hard links, another owner or a read-only folder are
 * written in place, because a rename would break them or fail.
 */
export async function saveFile(path: string, bytes: Buffer, known: Fingerprint | undefined, force = false): Promise<Fingerprint> {
  let temp = '';
  try {
    if (!force && (await changedOutside(path, known))) {
      throw new CommandError('File changed on disk', 'Another program changed this file. Enter SAVE FORCE to overwrite it, or CANCEL to give up your changes.');
    }
    const target = await realTarget(path);
    const st = await stat(target).catch(() => undefined);
    if (st) await access(target, constants.W_OK);
    const dir = dirname(target);
    const dirWritable = await access(dir, constants.W_OK).then(() => true, () => false);
    const foreign = st !== undefined && process.getuid !== undefined && st.uid !== process.getuid();
    if (st && (st.nlink > 1 || foreign || !dirWritable)) {
      await writeFile(target, bytes);
    } else {
      temp = join(dir, `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
      // On macOS "cp -p" keeps the extended attributes and the ACL; Node's own copy drops them.
      if (st && platform() === 'darwin') await promisify(execFile)('/bin/cp', ['-p', target, temp]);
      const handle = await open(temp, st && platform() === 'darwin' ? 'r+' : 'wx', st ? st.mode & 0o7777 : 0o666);
      let sameGroup = true;
      try {
        await handle.truncate(0);
        await handle.writeFile(bytes);
        if (st && (await handle.stat()).gid !== st.gid) sameGroup = await handle.chown(st.uid, st.gid).then(() => true, () => false);
        if (st) await handle.chmod(st.mode & 0o7777);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // An ACL can allow writing but not replacing; then, as with another group, write in place.
      if (!sameGroup || !(await rename(temp, target).then(() => true, () => false))) await writeFile(target, bytes);
    }
    const now = await stat(target);
    return { mtimeMs: now.mtimeMs, size: now.size, hash: hashOf(bytes) };
  } catch (e) {
    if (e instanceof CommandError) throw e;
    throw new CommandError('Save failed', e instanceof Error ? e.message : String(e));
  } finally {
    // After a successful rename there is nothing left to remove.
    if (temp) {
      await rm(temp, { force: true }).catch(async () => {
        // The copied ACL can forbid deleting the copy as well.
        if (platform() === 'darwin') await promisify(execFile)('/bin/chmod', ['-N', temp]).catch(() => undefined);
        await rm(temp, { force: true }).catch(() => undefined);
      });
    }
  }
}

/** True when both paths are one file, also through links or on a disk that ignores case. */
export async function sameFile(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const [x, y] = await Promise.all([a, b].map((p) => stat(p).catch(() => undefined)));
  if (x && y) return x.dev === y.dev && x.ino === y.ino;
  if (x || y) return false;
  // Neither exists yet: compare their names inside the real folder.
  const real = async (p: string): Promise<string> => join(await realpath(dirname(p)).catch(() => dirname(resolve(p))), basename(p));
  const [m, n] = [await real(a), await real(b)];
  return m === n || (platform() !== 'linux' && m.toLowerCase() === n.toLowerCase());
}
