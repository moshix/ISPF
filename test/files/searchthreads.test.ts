import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerOptions } from 'node:worker_threads';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchFiles, type SearchResult } from '@ispf/files';

/** Says for each thread that is started how its program is changed, or that it cannot be created. */
const control = vi.hoisted(() => ({ started: 0, change: (_n: number, code: string): string | undefined => code, options: {} as object }));

vi.mock('node:worker_threads', async (original) => {
  const real = await original<typeof import('node:worker_threads')>();
  class Worker extends real.Worker {
    constructor(code: string, options: WorkerOptions) {
      const changed = control.change(control.started++, code);
      if (changed === undefined) throw Object.assign(new Error('no more threads'), { code: 'ERR_WORKER_INIT_FAILED' });
      super(changed, { ...options, ...control.options });
    }
  }
  return { ...real, Worker };
});

const root = mkdtempSync(join(tmpdir(), 'ispf-threads-'));
for (let i = 0; i < 200; i++) {
  mkdirSync(join(root, `d${i}/sub`), { recursive: true });
  for (let k = 0; k < 10; k++) writeFileSync(join(root, `d${i}`, k % 2 ? `f${k}` : `sub/f${k}`), k === 7 ? '\0' : 'some text\n'.repeat(200) + (k < 3 ? 'needle\n' : ''));
}
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { control.started = 0; control.options = {}; control.change = (_n, code) => code; });

const search = (threads = 4): Promise<SearchResult> => searchFiles({ root, text: 'needle', threads });
/** The program of a thread that does its work `turns` times and then does `end` instead. */
const until = (turns: number, end: string) => (code: string): string => {
  const at = "parentPort.on('message', ({ tasks, milliseconds }) => ";
  expect(code).toContain(at);
  return code.replace(at, `let turns = ${turns}; ${at}turns-- <= 0 ? (() => { ${end} })() : `);
};
const THROW = "throw new Error('broken')";

describe('threads that fail', () => {
  it.each<[string, (n: number, code: string) => string | undefined, number]>([
    ['cannot be created', () => undefined, 1],
    ['fail at their start', () => THROW, 1],
    ['end at their start', () => 'process.exit(0)', 1],
    ['fail at their first work', (_n, code) => until(0, THROW)(code), 1],
    ['fail after some work', (_n, code) => until(1, THROW)(code), 1],
    ['end after some work', (_n, code) => until(2, 'process.exit(1)')(code), 1],
    ['use a function of a bundler that is not there', (_n, code) => code.replace('const PIECE', '__helper(); const PIECE'), 1],
    ['use it only when they search', (_n, code) => code.replace('const before = hits.length', '__helper(); const before = hits.length'), 1],
    ['cannot be created after the first one', (n, code) => (n ? undefined : code), 2],
    ['fail at their start after the first one', (n, code) => (n ? THROW : code), 2],
    ['end at their start after the first one', (n, code) => (n ? 'process.exit(0)' : code), 2],
    ['fail at different times', (n, code) => (n === 3 ? code : until(n, THROW)(code)), 1],
    ['fail one after another until none is left', (n, code) => until(n + 1, n % 2 ? THROW : 'process.exit(0)')(code), 1],
  ])('find the same: %s', async (_name, change, least) => {
    const expected = await search(0);
    expect(expected.hits).toHaveLength(600);
    expect(control.started).toBe(0);
    control.change = change;
    for (let i = 0; i < 3; i++) {
      control.started = 0;
      expect(await search()).toEqual(expected);
      expect(control.started).toBeGreaterThanOrEqual(least);
    }
  });

  it('find the same without enough memory', async () => {
    const expected = await search(0);
    control.options = { resourceLimits: { maxOldGenerationSizeMb: 1, maxYoungGenerationSizeMb: 1 } };
    expect(await search()).toEqual(expected);
  });

  it('are not needed for the helper __name of a bundler', async () => {
    const expected = await search(0);
    control.change = (_n, code) => code.replace('const PIECE', "__name(() => 1, 'x'); const PIECE");
    expect(await search(1)).toEqual(expected);
    expect(control.started).toBe(1);
  });

  it('stop at Esc while they fail', async () => {
    control.change = () => THROW;
    const controller = new AbortController();
    const running = searchFiles({ root, text: 'needle', threads: 4, signal: controller.signal, onProgress: () => controller.abort() });
    await expect(running).rejects.toThrow('Search stopped');
  });
});
