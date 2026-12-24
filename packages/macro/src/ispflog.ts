import { closeSync, linkSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { clusterEnd, columnMap, keepStart, padColumns } from '@ispf/core';
import { startOf, type TraceContext, type TraceLog } from './dialogtrace.ts';

/**
 * The ISPF log: what the LOG service and the traces of Dialog Test write, for option 7.5.
 *
 * Every running editor has a file of its own, SPFLOG0.LIST to SPFLOG9.LIST, which it makes with its
 * first record. When all ten are there, the one that was written longest ago is replaced, but never
 * one of an editor that still runs. The first line tells which process that is.
 *
 * A trace can have confidential data in it, so only the user can read the files. Each record is
 * written at once, so that nothing is lost when the editor ends badly. An error of the log never
 * stops a dialog: `takeProblem` has a text about it for the user, once.
 *
 *   Time                *** ISPF transaction log ***                        Userid: MOSHE
 *
 *   09:03   DISPLAY. BEGIN... TEST   - DISPLAY PANEL(XYZ)
 *
 * The time is in columns 1-5, the summary in 9-32 and the detail in 36-113.
 */

const SUMMARY_WIDTH = 24;
const DETAIL_WIDTH = 78;
/** Traces cut calls and values after so many lines. */
const TRACE_LINES = 2;
/** A long message has up to 512 characters. */
const MESSAGE_LINES = 8;
const SLOTS = 10;
const LARGEST = 10 * 1024 * 1024;
/** Kept free for the record that says that the log is full. */
const RESERVE = 1024;
/** The process of another computer cannot be looked up. After this time without a record its file can be replaced. */
const OTHER_HOST_MS = 24 * 60 * 60_000;
/** After this time a file without its first line is what a crash left, and not one that is being made. */
const NEW_FILE_MS = 10_000;

/** The first line of a file is never longer. */
const FIRST_LINE = 1024;

const OWNER = /Process: (\d+) (\S+)\s*$/;

export interface IspfLogOptions {
  /** Bytes of one file. */
  readonly limit?: number;
  readonly user?: string;
  readonly now?: () => Date;
}

interface OpenFile {
  readonly handle: number;
  readonly path: string;
  size: number;
}

export class IspfLog implements TraceLog {
  private file: OpenFile | undefined;
  /** Full or not writable: nothing is written any more. */
  private stopped = false;
  private problem: string | undefined;
  /** The context of the last trace record. */
  private context = '';
  private readonly now: () => Date;

  constructor(private readonly folder: string, private readonly options: IspfLogOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** The file of this editor; undefined until something was logged. */
  get path(): string | undefined {
    return this.file?.path;
  }

  /** A text for the user when the log is full or cannot be written. It is given only once. */
  takeProblem(): string | undefined {
    const { problem } = this;
    this.problem = undefined;
    return problem;
  }

  /** The LOG service, and messages with .LOG=YES: the short text is the summary, the long one the detail. */
  message(short: string, long: string): void {
    this.write(short, detailLines(long, MESSAGE_LINES));
  }

  /** Trace records, after a header when they belong to another function than the ones before. */
  trace(context: TraceContext, records: readonly (readonly [summary: string, detail: string])[]): void {
    const { application, program, screen } = context;
    const where = `APPLICATION(${application})  FUNCTION(${program.toUpperCase()})  SCREEN(${screen})`;
    if (where !== this.context) {
      this.context = where;
      this.write('DIALOG TRACE -----------', detailLines(where, TRACE_LINES));
    }
    for (const [summary, detail] of records) this.write(summary, detailLines(detail, TRACE_LINES));
  }

  /** All lines of the log, for option 7.5. Empty when nothing was logged. */
  async lines(): Promise<string[]> {
    if (!this.file) return [];
    const text = await readFile(this.file.path, 'utf8');
    return text.replace(/\n$/, '').split('\n');
  }

  /** The end of the editor. The file stays. */
  close(): void {
    if (this.file) closeSync(this.file.handle);
    this.file = undefined;
    this.stopped = true;
  }

  /** One entry: the time is only on its first line. */
  private write(summary: string, details: readonly string[]): void {
    if (this.stopped) return;
    const time = this.now().toTimeString().slice(0, 5);
    const rows = details.map((detail, i) => `${(i ? '' : time).padEnd(8)}${padColumns(i ? '' : keepStart(clean(startOf(summary)), SUMMARY_WIDTH), SUMMARY_WIDTH)} - ${detail}`.trimEnd());
    try {
      this.file ??= this.create(time);
      const text = `${rows.join('\n')}\n`;
      if (this.file.size + Buffer.byteLength(text) > (this.options.limit ?? LARGEST) - RESERVE) {
        this.append(this.file, `${time}   ${'***** Log is full *****'.padEnd(SUMMARY_WIDTH)} - Nothing more is logged until the editor is started again\n`);
        this.stop('The ISPF log is full. Nothing more is logged until the editor is started again.');
        return;
      }
      this.append(this.file, text);
    } catch (e) {
      this.stop(`The ISPF log cannot be written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private stop(problem: string): void {
    this.stopped = true;
    this.problem = problem;
  }

  private append(file: OpenFile, text: string): void {
    const bytes = Buffer.from(text, 'utf8');
    // A write can take less than all of it.
    for (let done = 0; done < bytes.length;) done += writeSync(file.handle, bytes, done);
    file.size += bytes.length;
  }

  private create(time: string): OpenFile {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const { path, slot, handle } = this.claim();
    const file = { path, handle, size: 0 };
    const user = this.options.user ?? userName();
    const title = `Time                *** ISPF transaction log ***                        Userid: ${user}`;
    this.append(file, `${title}  Process: ${process.pid} ${hostname()}\n\n${time}   ${`Start of ISPF Log - - -  - Session # ${slot} `.padEnd(80, '-')}\n`);
    return file;
  }

  /**
   * Makes a file under the first free name. `wx` fails when the file is there, so two editors never
   * get the same one. Without a free name the oldest file is taken away, and then all begins again.
   */
  private claim(): { path: string; slot: number; handle: number } {
    for (let attempt = 0; attempt < 20; attempt++) {
      for (let slot = 0; slot < SLOTS; slot++) {
        const path = this.pathOf(slot);
        try {
          return { path, slot, handle: openSync(path, 'ax', 0o600) };
        } catch (e) {
          if (codeOf(e) !== 'EEXIST') throw e;
        }
      }
      this.removeOldest();
    }
    throw new Error('no log file could be made');
  }

  private pathOf(slot: number): string {
    return join(this.folder, `SPFLOG${slot}.LIST`);
  }

  private removeOldest(): void {
    const files = Array.from({ length: SLOTS }, (_, slot) => this.pathOf(slot)).flatMap((path) => {
      const found = statusOf(path);
      return found ? [{ path, ...found }] : [];
    });
    // Another editor has just removed one.
    if (files.length < SLOTS) return;
    const oldest = files.filter((f) => !this.isInUse(f.path, f.changed)).sort((a, b) => a.changed - b.changed)[0];
    if (!oldest) throw new Error('all ten log files are used by running editors');
    // Between the look at the file and its removal another editor can have replaced it by its own new
    // log. So it gets another name first, which only one editor can do, and then its identity tells.
    const away = join(this.folder, `.SPFLOG.${randomBytes(8).toString('hex')}.tmp`);
    try {
      renameSync(oldest.path, away);
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return;
      throw e;
    }
    if (statusOf(away)?.id !== oldest.id) {
      // It is the log of a running editor, which goes on writing to it. It gets its name back, unless that is taken again.
      try { linkSync(away, oldest.path); } catch { return; }
    }
    unlinkSync(away);
  }

  private isInUse(path: string, changed: number): boolean {
    let owner: RegExpExecArray | null;
    try {
      owner = OWNER.exec(firstLine(path));
    } catch {
      return false;
    }
    const age = Date.now() - changed;
    if (!owner) return age < NEW_FILE_MS;
    if (owner[2] !== hostname()) return age < OTHER_HOST_MS;
    const pid = Number(owner[1]);
    // An earlier process can have had our number. This editor has no file yet.
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // EPERM: it runs, but belongs to somebody else.
      return codeOf(e) === 'EPERM';
    }
  }
}

const logs = new Map<string, IspfLog>();

/** The log of this process in a folder. All parts of the application share it, on every logical screen. */
export function ispfLog(folder: string): IspfLog {
  let log = logs.get(folder);
  if (!log) logs.set(folder, log = new IspfLog(folder));
  return log;
}

const codeOf = (e: unknown): string | undefined => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined);

function firstLine(path: string): string {
  const handle = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(FIRST_LINE);
    return buffer.toString('utf8', 0, readSync(handle, buffer, 0, FIRST_LINE, 0)).split('\n', 1)[0] ?? '';
  } finally {
    closeSync(handle);
  }
}

function statusOf(path: string): { id: string; changed: number } | undefined {
  try {
    const { dev, ino, mtimeMs } = statSync(path, { bigint: true });
    return { id: `${dev} ${ino}`, changed: Number(mtimeMs) };
  } catch {
    return undefined;
  }
}

function userName(): string {
  try { return userInfo().username.toUpperCase(); } catch { return ''; /* no account entry */ }
}

/** Without control characters, so that a record can neither begin another line nor look like another record. */
const clean = (text: string): string => text.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, '.');

/** A text in lines of the width of the detail, at most so many. The rest is left out. */
function detailLines(text: string, most: number): string[] {
  const lines: string[] = [];
  let rest = clean(startOf(text));
  while (rest && lines.length < most) {
    // At least one character, and never a part of one.
    const at = Math.max(clusterEnd(rest, 1), columnMap(rest).toIndex(DETAIL_WIDTH));
    lines.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return lines.length ? lines : [''];
}
