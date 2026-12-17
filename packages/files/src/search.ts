import * as fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { availableParallelism } from 'node:os';
import { sep } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { CommandError } from '@ispf/core';
import { patternRegExp } from './library.ts';
import { createKernel, type KernelSetup, type Needle, type SearchHit, type SearchTask, type Skipped, type TaskResult } from './searchworker.ts';

export type { SearchHit, Skipped } from './searchworker.ts';

/** Lines, or files, that one search lists. */
export const MAX_HITS = 5000;
/** Larger files are skipped, unless the search has a limit for the size of its own. */
export const USUAL_SIZE_LIMIT = 20_000_000;
/** More threads did not make searches faster: most of the time goes into opening files, where they wait for each other. */
const MAX_THREADS = 4;
/** Milliseconds of work before a thread reports. Short while others have nothing to do yet. */
const SHARE = 2;
const TURN = 15;

export interface SearchOptions {
  readonly root: string;
  /** Empty lists the files themselves. */
  readonly text: string;
  readonly exactCase?: boolean;
  /** Name patterns. None takes every file. */
  readonly names?: readonly string[];
  /** Name patterns of files and folders that are left out. */
  readonly excludeNames?: readonly string[];
  /** Lines with this text are not listed. */
  readonly excludeText?: string;
  readonly changedFrom?: number;
  /** The first moment that is too late. */
  readonly changedTo?: number;
  readonly sizeFrom?: number;
  readonly sizeTo?: number;
  readonly maxHits?: number;
  /** 0 searches in the thread of the caller. */
  readonly threads?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (files: number, hits: number) => void;
}

export interface SearchResult {
  /** By path and line. */
  readonly hits: readonly SearchHit[];
  /** There are more hits than the limit, and the search stopped there. */
  readonly more: boolean;
  readonly files: number;
  /** Lines that have the text, but also the excluded text. */
  readonly hidden: number;
  readonly skipped: Readonly<Skipped>;
}

// ---------------------------------------------------------- search strings

let everyUnit: string | undefined;

/** All characters that FIND takes for this one when it ignores case. */
function sameLetters(ch: string): string[] {
  // One text with every UTF-16 unit but the halves of pairs. JavaScript itself then tells which are equal.
  everyUnit ??= Array.from({ length: 0x10000 }, (_, i) => (i >= 0xd800 && i < 0xe000 ? '' : String.fromCharCode(i))).join('');
  return everyUnit.match(new RegExp(literal(ch), 'gi')) ?? [ch];
}

const literal = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** Prepares a text like FIND does, but for files that are not decoded yet. */
function needle(text: string, exactCase: boolean): Needle {
  const plain = new RegExp(literal(text), exactCase ? 'g' : 'gi');
  // ASCII has the same bytes in UTF-8, and no other letter is equal to an ASCII letter.
  if (/^[\0-\x7f]*$/.test(text)) return { utf8: plain, latin1: plain, utf16: plain };
  // In UTF-8, upper and lower case can even differ in length, so each letter lists the bytes of all its forms.
  const bytes = [...text].map((ch) => {
    const forms = exactCase || ch.length > 1 ? [ch] : sameLetters(ch);
    return `(?:${forms.map((f) => [...Buffer.from(f, 'utf8')].map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('')).join('|')})`;
  });
  return { utf8: new RegExp(bytes.join(''), 'g'), latin1: plain, utf16: plain };
}

// ------------------------------------------------------------- the results

/**
 * A piece of the result: work that waits or runs, or its hits. The steps are linked in the
 * order of the result, although the threads finish them in any order.
 */
interface Step {
  before?: Step;
  after?: Step;
  readonly task?: SearchTask;
  hits: readonly SearchHit[];
  /** It comes after enough hits, so nobody needs it. */
  dropped: boolean;
}

class Steps {
  private readonly first: Step = { hits: [], dropped: false };
  /** The next step is at the end. */
  private waiting: Step[] = [];
  private open = 0;
  private found = 0;
  files = 0;
  hidden = 0;
  more = false;
  readonly skipped: Skipped = { large: 0, unreadable: 0, binary: 0, folders: 0 };

  constructor(private readonly maxHits: number) {
    this.insert(this.first, [{ folder: '' }]);
  }

  get done(): boolean {
    return this.open === 0;
  }
  get waits(): number {
    return this.waiting.length;
  }
  get hitCount(): number {
    return Math.min(this.found, this.maxHits);
  }

  private insert(after: Step, tasks: readonly SearchTask[]): void {
    const added = tasks.map((task): Step => ({ task, hits: [], dropped: false }));
    let last = after;
    for (const step of added) {
      step.before = last;
      step.after = last.after;
      if (last.after) last.after.before = step;
      last.after = step;
      last = step;
    }
    this.open += added.length;
    // The earliest work comes first, so that a search that reaches the limit ends soon.
    for (const step of added.reverse()) this.waiting.push(step);
  }

  /** Takes a share of the waiting work for one of `threads` threads. */
  take(threads: number): Step[] {
    const count = Math.min(32, Math.ceil(this.waiting.length / (2 * threads)));
    return this.waiting.splice(this.waiting.length - count, count).reverse();
  }

  /** Returns work that a thread has not done, to the place where it was. */
  putBack(steps: readonly Step[]): void {
    for (const step of [...steps].reverse()) if (!step.dropped) this.waiting.push(step);
  }

  finish(step: Step, result: TaskResult): void {
    if (step.dropped) return;
    this.open--;
    this.files += result.files;
    this.hidden += result.hidden;
    for (const key of ['large', 'unreadable', 'binary', 'folders'] as const) this.skipped[key] += result.skipped[key];
    step.hits = result.hits;
    this.found += result.hits.length;
    this.insert(step, result.rest);
    // Steps without hits are not kept, so the memory does not grow with the number of files.
    if (!step.hits.length) {
      step.before!.after = step.after;
      if (step.after) step.after.before = step.before;
    }
    if (this.found > this.maxHits) this.prune();
  }

  /** Forgets everything, also waiting and running work, that comes after enough hits. */
  private prune(): void {
    let count = 0;
    let at: Step | undefined = this.first;
    while (at && count <= this.maxHits) {
      count += at.hits.length;
      if (count > this.maxHits) break;
      at = at.after;
    }
    if (!at) return;
    for (let late = at.after; late; late = late.after) {
      late.dropped = true;
      // A step without hits that is still in the list is work that is not finished.
      if (!late.hits.length) this.open--;
    }
    at.after = undefined;
    this.waiting = this.waiting.filter((s) => !s.dropped);
    this.found = count;
    this.more = true;
  }

  hits(): SearchHit[] {
    const all: SearchHit[] = [];
    for (let s: Step | undefined = this.first; s; s = s.after) all.push(...s.hits);
    const { compare } = new Intl.Collator();
    return all.slice(0, this.maxHits).sort((a, b) => (a.path === b.path ? a.line - b.line : compare(a.path, b.path) || (a.path < b.path ? -1 : 1)));
  }
}

// ------------------------------------------------------------- the threads

/**
 * Runs in each thread. It is source text, because no packaging of the editor has a file for it.
 * Some bundlers wrap functions in a helper of theirs, __name, which does not exist in the
 * thread. With any other helper the thread ends with an error, and the search goes on without.
 */
const threadProgram = (): string => `
const __name = (f) => f;
const { parentPort, workerData } = require('node:worker_threads');
const kernel = (${createKernel.toString()})(workerData, require('node:fs'), require('node:buffer').isUtf8);
parentPort.on('message', ({ tasks, milliseconds }) => parentPort.postMessage(kernel(tasks, milliseconds)));
`;

/**
 * Works through the steps with several threads. False when none of them is left: what they
 * have not done then waits in `steps` for the caller's thread.
 * The caller's thread never waits for a disk, so it can show progress and stop at any time.
 */
async function withThreads(setup: KernelSetup, steps: Steps, threads: number, signal: AbortSignal | undefined, progress: () => void): Promise<boolean> {
  const alive = new Set<Worker>();
  const idle = new Set<Worker>();
  const working = new Map<Worker, Step[]>();
  let answered = false;
  /** No more threads are started after one has failed: the system has no room for them. */
  let enough = false;
  let over = false;
  let stop = (): void => undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      stop = () => reject(stopped());
      signal?.addEventListener('abort', stop, { once: true });

      /** A thread can fail when it is created and at any time later. Both events can come for one failure. */
      const lost = (worker: Worker): void => {
        if (over || !alive.delete(worker)) return;
        enough = true;
        idle.delete(worker);
        // Its results come all at once, so none of this work is in the result yet.
        steps.putBack(working.get(worker) ?? []);
        working.delete(worker);
        if (!alive.size) resolve(false);
        else feed();
      };
      const start = (): void => {
        let worker: Worker;
        try {
          worker = new Worker(threadProgram(), { eval: true, workerData: setup, execArgv: [] });
        } catch {
          enough = true;
          return;
        }
        alive.add(worker);
        idle.add(worker);
        worker.on('message', (results: TaskResult[]) => {
          if (over || !alive.has(worker)) return;
          answered = true;
          working.get(worker)?.forEach((step, i) => steps.finish(step, results[i]!));
          working.delete(worker);
          idle.add(worker);
          if (steps.done) { resolve(true); return; }
          feed();
          progress();
        });
        worker.on('error', () => lost(worker));
        worker.on('exit', () => lost(worker));
      };
      const feed = (): void => {
        for (const worker of idle) {
          const share = steps.take(threads);
          if (!share.length) break;
          idle.delete(worker);
          working.set(worker, share);
          worker.postMessage({ tasks: share.map((s) => s.task), milliseconds: working.size < threads && !steps.waits ? SHARE : TURN });
          // The first thread shows how much there is to do: a small search needs no others.
          if (answered && !enough && !idle.size && alive.size < threads && steps.waits > 0) start();
        }
      };
      start();
      if (alive.size) feed();
      else resolve(false);
    });
  } finally {
    over = true;
    signal?.removeEventListener('abort', stop);
    // Also ends threads in the middle of a file.
    for (const worker of alive) void worker.terminate();
  }
}

/** The same in the caller's thread, with short breaks for keys and the screen. */
async function withoutThreads(setup: KernelSetup, steps: Steps, signal: AbortSignal | undefined, progress: () => void): Promise<void> {
  const kernel = createKernel(setup, fs, isUtf8);
  while (!steps.done) {
    for (const step of steps.take(1)) steps.finish(step, kernel([step.task!], TURN)[0]!);
    progress();
    await nextTurn();
    if (signal?.aborted) throw stopped();
  }
}

const stopped = (): CommandError => new CommandError('Search stopped', 'The search was interrupted');

/** Finds lines with a text, or files, in a folder and the folders in it. */
export async function searchFiles(options: SearchOptions): Promise<SearchResult> {
  const { root, text, excludeText, exactCase = false, signal, maxHits = MAX_HITS } = options;
  try {
    await (await fs.promises.opendir(root)).close();
  } catch {
    throw new CommandError('Folder not found', `${root} does not exist or cannot be read`);
  }
  if (signal?.aborted) throw stopped();
  const { changedFrom, changedTo, sizeFrom, sizeTo } = options;
  const ownLimit = sizeFrom !== undefined || sizeTo !== undefined;
  const setup: KernelSetup = {
    root: root.endsWith(sep) ? root : root + sep, separator: sep,
    // AB* also finds AB.X.JCL by its name without the extension, but *.ts must not find a.ts.bak.
    names: (options.names ?? []).map((name) => ({ pattern: patternRegExp(name), stem: !name.includes('.') })),
    exclude: (options.excludeNames ?? []).map(patternRegExp),
    ...(text && { find: needle(text, exactCase) }),
    ...(text && excludeText && { hide: needle(excludeText, exactCase) }),
    changedFrom, changedTo, sizeFrom, sizeTo,
    ...(!ownLimit && { sizeLimit: USUAL_SIZE_LIMIT }),
    // One more than is shown, to know whether there are more.
    maxHits: maxHits + 1,
  };
  const steps = new Steps(maxHits);
  const progress = (): void => options.onProgress?.(steps.files, steps.hitCount);
  const threads = options.threads ?? Math.max(2, Math.min(MAX_THREADS, availableParallelism() - 1));
  if (!threads || !(await withThreads(setup, steps, threads, signal, progress))) await withoutThreads(setup, steps, signal, progress);
  return { hits: steps.hits(), more: steps.more, files: steps.files, hidden: steps.hidden, skipped: steps.skipped };
}
