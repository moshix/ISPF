import * as fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { compile } from '@ispf/core';
import { createKernel, type KernelSetup } from '../../packages/files/src/searchworker.ts';
import { decode, parseDay, parseDays, parsePatterns, parseSize, parseSizes, patternMatcher, patternRegExp, searchFiles, type SearchOptions } from '@ispf/files';

const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function tree(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'ispf-search-'));
  made.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
/** Each test runs with threads and without them: both must give the same. */
async function find(root: string, text: string, more: Partial<SearchOptions> = {}): Promise<string[]> {
  const a = await searchFiles({ root, text, threads: 0, ...more });
  const b = await searchFiles({ root, text, threads: 3, ...more });
  expect(b).toEqual(a);
  return a.hits.map((h) => (h.line ? `${h.path}:${h.line}:${h.text}` : h.path));
}
const utf16 = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

describe('filters', () => {
  const root = tree({
    'b.ts': 'Alpha\n  beta alpha \n', 'a.js': 'x\nALPHA // keep out', 'a.min.js': 'alpha', 'x.log': 'alpha', 'dist/c.ts': 'alpha', 'dist.ts': 'alpha',
    'sub/z.ts': 'alpha', 'sub/a.ts.bak': 'alpha', 'sub/MEMBER.jcl': 'alpha', '.git/h': 'alpha', 'node_modules/m/i.js': 'alpha', '.env': 'alpha',
  });

  it('finds lines in any case, by path and line, also in hidden files but not in hidden folders', async () => {
    expect(await find(root, 'alpha')).toEqual([
      '.env:1:alpha', 'a.js:2:ALPHA // keep out', 'a.min.js:1:alpha', 'b.ts:1:Alpha', 'b.ts:2:beta alpha', 'dist.ts:1:alpha', 'dist/c.ts:1:alpha',
      'sub/a.ts.bak:1:alpha', 'sub/MEMBER.jcl:1:alpha', 'sub/z.ts:1:alpha', 'x.log:1:alpha',
    ].map((l) => l.split('/').join(process.platform === 'win32' ? '\\' : '/')));
    expect((await searchFiles({ root, text: 'alpha' })).skipped).toEqual({ large: 0, unreadable: 0, binary: 0, folders: 2 });
  });
  it('tells exact case', async () => {
    expect(await find(root, 'Alpha', { exactCase: true })).toEqual(['b.ts:1:Alpha']);
  });
  it('takes several names, and names without their extension only for patterns without a dot', async () => {
    expect((await find(root, 'alpha', { names: ['*.ts', '*.JS'] })).map((h) => h.split(':')[0])).toEqual(['a.js', 'a.min.js', 'b.ts', 'b.ts', 'dist.ts', 'dist/c.ts', 'sub/z.ts']);
    expect(await find(root, 'alpha', { names: ['mem%er'] })).toEqual(['sub/MEMBER.jcl:1:alpha']);
  });
  it('excludes files, whole folders and lines', async () => {
    expect((await find(root, 'alpha', { names: ['*.ts', '*.js'], excludeNames: ['dist', '*.min.js', 'sub'], excludeText: 'KEEP OUT' })).map((h) => h.split(':')[0])).toEqual(['b.ts', 'b.ts', 'dist.ts']);
    // What the user excluded is not told as skipped.
    expect((await searchFiles({ root, text: 'alpha', excludeNames: ['.git', 'node_modules'] })).skipped.folders).toBe(0);
  });
  it('lists files when there is no text', async () => {
    const { hits } = await searchFiles({ root, text: '', names: ['*.log'] });
    expect(hits).toEqual([{ path: 'x.log', line: 0, text: '', size: 5, modified: statSync(join(root, 'x.log')).mtimeMs }]);
  });
  it('refuses a folder that is not there', async () => {
    await expect(searchFiles({ root: join(root, 'none'), text: 'a' })).rejects.toThrow('Folder not found');
  });
});

it('filters by day, with both days included, and by size', async () => {
  const root = tree({ first: 'a', before: 'a', last: 'a', after: 'aa', big: 'a'.repeat(3000) });
  const set = (name: string, ...t: [number, number, number, number, number, number, number]): void => utimesSync(join(root, name), new Date(...t), new Date(...t));
  set('before', 2026, 5, 27, 23, 59, 59, 999);
  set('first', 2026, 5, 28, 0, 0, 0, 0);
  set('last', 2026, 5, 30, 23, 59, 59, 999);
  set('after', 2026, 6, 1, 0, 0, 0, 0);
  set('big', 2026, 5, 29, 12, 0, 0, 0);
  const files = async (more: Partial<SearchOptions>): Promise<string[]> => find(root, '', more);
  expect(await files(parseDays('28/June/2026', '30/June/2026'))).toEqual(['big', 'first', 'last']);
  expect(await files(parseDays('', '27/June/2026'))).toEqual(['before']);
  expect(await files(parseDays('1/July/2026', ''))).toEqual(['after']);
  expect(await files({ sizeFrom: 2 })).toEqual(['after', 'big']);
  expect(await files({ sizeFrom: 2, sizeTo: 2 })).toEqual(['after']);
  expect(await files({ sizeTo: 1 })).toEqual(['before', 'first', 'last']);
  expect(await find(root, 'a', { ...parseDays('28/June/2026', ''), sizeTo: 2, excludeNames: ['l*'] })).toEqual(['after:1:aa', 'first:1:a']);
});

describe('what is typed', () => {
  const now = new Date(2026, 11, 17, 15, 30);
  const day = (text: string): string => parseDay(text, now)!.toDateString();
  it('reads days', () => {
    for (const text of ['28/June/2026', '28/Jun/2026', '28-JUNE-2026', '28 june 2026', '2026/06/28', '2026-06-28', '2026/6/28']) expect(day(text)).toBe('Sun Jun 28 2026');
    expect(day('7D')).toBe('Thu Dec 10 2026');
    expect(day('0d')).toBe('Thu Dec 17 2026');
    expect(day('1/Sept/2026')).toBe('Tue Sep 01 2026');
    expect(parseDay('7D', now)!.getHours()).toBe(0);
    expect(parseDay('  ')).toBeUndefined();
  });
  it('refuses unclear and impossible days', () => {
    for (const text of ['06/07/2026', '28/06/2026', '6-7-26', '6.7.2026']) expect(() => parseDay(text)).toThrow('Ambiguous date');
    for (const text of ['31/June/2026', '2026/02/29', '28/Juno/2026', '28/Ju/2026', '28/June/26', 'June', '2026', '7 weeks', '0026/01/01']) expect(() => parseDay(text)).toThrow('Invalid date');
    expect(() => parseDays('2/June/2026', '1/June/2026')).toThrow('FROM is after TO');
    expect(() => parseDays('1D', '7D')).toThrow('FROM is after TO');
  });
  it('ends a range at the next midnight, also when clocks change', () => {
    for (let d = 1; d < 366; d++) {
      const text = `2026/${new Date(2026, 0, d).getMonth() + 1}/${new Date(2026, 0, d).getDate()}`;
      const { changedFrom, changedTo } = parseDays(text, text);
      expect([changedFrom, changedTo]).toEqual([new Date(2026, 0, d).getTime(), new Date(2026, 0, d + 1).getTime()]);
    }
  });
  it('reads sizes', () => {
    expect(['500', '10K', '1.5m', '2 GB', '0', '7b', '.5M', ''].map(parseSize)).toEqual([500, 10240, 1572864, 2147483648, 0, 7, 524288, undefined]);
    for (const text of ['K', '-1', '1,5M', '10T', '1e3', 'ten', '.', '5.']) expect(() => parseSize(text)).toThrow('Invalid size');
    expect(() => parseSizes('1M', '10K')).toThrow('FROM is larger than TO');
    expect(parseSizes('10K', '10K')).toEqual({ sizeFrom: 10240, sizeTo: 10240 });
  });
  it('reads name patterns', () => {
    expect(parsePatterns(" *.ts, *.js dist/ 'my file.txt',,")).toEqual(['*.ts', '*.js', 'dist', 'my file.txt']);
    expect(parsePatterns("*.ts;*.js; 'a;b'")).toEqual(['*.ts', '*.js', 'a;b']);
    for (const text of ['src/dist', '/', 'a\\b']) expect(() => parsePatterns(text)).toThrow('Invalid name pattern');
  });
});

describe('encodings', () => {
  it('finds text in UTF-8, UTF-16 and Latin-1, in any case', async () => {
    const text = 'eins\nGRÖSSE Ünï\r\nzwei';
    const root = tree({ utf8: text, bom: `﻿${text}`, utf16: utf16(text), latin1: Buffer.from(text, 'latin1'), greek: 'ΣΟΦΟΣ', sharp: 'ẞ ß', kelvin: 'K ſ' });
    for (const want of ['größe', 'ÜNÏ', 'GRÖSSE', 'ünï']) {
      const spelled = want === 'größe' ? [] : ['bom', 'latin1', 'utf16', 'utf8'].map((f) => `${f}:2:GRÖSSE Ünï`);
      expect(await find(root, want)).toEqual(spelled);
    }
    expect(await find(root, 'ünï', { exactCase: true })).toEqual([]);
    expect(await find(root, 'Ünï', { exactCase: true })).toHaveLength(4);
    expect(await find(root, 'σοφοσ')).toEqual(['greek:1:ΣΟΦΟΣ']);
    expect(await find(root, 'grösse', { excludeText: 'üNÏ' })).toEqual([]);
    // The same as FIND: these letters are not equal to k and s.
    expect((await find(root, 'k')).length + (await find(root, 's', { names: ['kelvin'] })).length).toBe(0);
  });
  it('does not take half of a character for another one', async () => {
    // é is C3 A9, so the Latin-1 text Ã would match in its bytes.
    const root = tree({ a: 'é', b: Buffer.from('Ã©ÿ', 'latin1') });
    expect(await find(root, 'Ã')).toEqual(['b:1:Ã©ÿ']);
  });
  it('takes a file for Latin-1 when a single byte at its end is wrong', async () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i} é`);
    lines[5] = 'here ü';
    const utf8 = Buffer.from(`${lines.join('\n')}\n`);
    const root = tree({ good: utf8, wrong: Buffer.concat([utf8, Buffer.from([0xff])]) });
    expect(await find(root, 'here')).toEqual(['good:6:here ü', 'wrong:6:here Ã¼']);
    expect(await find(root, 'Ü', { names: ['good'] })).toEqual(['good:6:here ü']);
  });
  it('finds the lines of old Mac files and keeps a lone CR in others', async () => {
    const root = tree({ mac: 'a\rfind\rfind b', mixed: 'x\rfind\nfind' });
    expect(await find(root, 'find')).toEqual(['mac:2:find', 'mac:3:find b', 'mixed:1:x\rfind', 'mixed:2:find']);
  });
});

it('tells which files it skipped', async () => {
  const root = tree({ binary: Buffer.from([1, 0, 2]), big: `${'a\n'.repeat(10_500_000)}a`, 'big.zip': Buffer.alloc(21_000_000), secret: 'a', 'closed/x': 'a', '.hidden/x': 'a', ok: 'a' });
  symlinkSync(join(root, 'ok'), join(root, 'link'));
  symlinkSync(join(root, 'none'), join(root, 'broken'));
  symlinkSync(join(root, 'closed'), join(root, 'folderlink'));
  const locked = process.platform !== 'win32' && process.getuid?.() !== 0;
  if (locked) { chmodSync(join(root, 'secret'), 0); chmodSync(join(root, 'closed'), 0); }
  const result = await searchFiles({ root, text: 'a' });
  if (locked) {
    expect(result.hits.map((h) => h.path)).toEqual(['link', 'ok']);
    expect(result.skipped).toEqual({ large: 1, unreadable: 2, binary: 2, folders: 2 });
    chmodSync(join(root, 'closed'), 0o700);
  }
  // With a size of the user's own, the usual limit does not apply.
  const own = await searchFiles({ root, text: 'a', sizeFrom: 1_000_000, maxHits: 10 });
  expect(own.hits.map((h) => `${h.path}:${h.line}`)).toEqual(Array.from({ length: 10 }, (_, i) => `big:${i + 1}`));
  expect(own.more).toBe(true);
});

it('cuts at the limit in the same place every time', async () => {
  const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`d${i % 7}/e${i % 5}/f${i}`, 'x\n'.repeat(i % 9)]));
  const root = tree(files);
  const all = await searchFiles({ root, text: 'x' });
  expect(all.more).toBe(false);
  const first = await searchFiles({ root, text: 'x', maxHits: 100, threads: 0 });
  expect([first.hits.length, first.more]).toEqual([100, true]);
  for (let i = 0; i < 15; i++) expect((await searchFiles({ root, text: 'x', maxHits: 100, threads: 1 + (i % 6) })).hits).toEqual(first.hits);
  // Exactly as many as the limit is not more.
  const exact = await searchFiles({ root, text: 'x', maxHits: all.hits.length });
  expect([exact.hits.length, exact.more]).toEqual([all.hits.length, false]);
});

it('keeps only a part of very long lines, with whole characters', async () => {
  const root = tree({ 'min.js': `${'😀é'.repeat(100_000)}Needle${'é😀'.repeat(100_000)}\nshort needle`, wide: utf16(`${'😀'.repeat(1000)}needle${'😀'.repeat(1000)}`) });
  const { hits } = await searchFiles({ root, text: 'needle' });
  expect(hits.map((h) => `${h.path}:${h.line}`)).toEqual(['min.js:1', 'min.js:2', 'wide:1']);
  for (const h of [hits[0]!, hits[2]!]) {
    expect(h.text).toMatch(/^\.\.\..*needle/i);
    expect(h.text.length).toBeLessThan(450);
    expect(h.text.isWellFormed() && !h.text.includes('�')).toBe(true);
  }
});

it('skips and counts a file whose line is too long for the memory', async () => {
  const root = tree({ one: Buffer.alloc(40_000_000, 'ab') });
  expect((await searchFiles({ root, text: 'zz', sizeFrom: 1 })).skipped.large).toBe(1);
  // 32 MiB is the most that a line can have, also at the end of the file.
  const most = 32 * 1024 * 1024;
  const exact = tree({ fits: Buffer.alloc(most, 'ab'), last: Buffer.concat([Buffer.from('x\n'), Buffer.alloc(most, 'ab')]), over: Buffer.alloc(most + 1, 'ab') });
  const result = await searchFiles({ root: exact, text: 'ABA', sizeFrom: 1 });
  expect(result.hits.map((h) => `${h.path}:${h.line}`)).toEqual(['fits:1', 'last:2']);
  expect(result.skipped.large).toBe(1);
});

it('stops at once', async () => {
  const root = tree(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`d${i % 50}/f${i}`, 'some text\n'.repeat(50)])));
  for (const threads of [0, 4]) {
    const controller = new AbortController();
    let at = 0;
    const search = searchFiles({ root, text: 'nothing', threads, signal: controller.signal, onProgress: () => { if (!at) { at = performance.now(); controller.abort(); } } });
    await expect(search).rejects.toThrow('Search stopped');
    expect(at).toBeGreaterThan(0);
    expect(performance.now() - at).toBeLessThan(500);
  }
  await expect(searchFiles({ root, text: 'a', signal: AbortSignal.abort() })).rejects.toThrow('Search stopped');
});

/** The obvious way to search: decode each file as the editor does, and use the expression of FIND. */
function reference(root: string, text: string, more: Partial<SearchOptions>): string[] {
  const found: string[] = [];
  const has = (line: string, what: string): boolean => compile({ type: more.exactCase ? 'C' : 'plain', text: what }, 'CHARS').test(line);
  const walk = (folder: string): void => {
    for (const e of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = join(folder, e.name);
      if (more.excludeNames?.some((p) => patternRegExp(p).test(e.name))) continue;
      if (e.isDirectory()) { walk(path); continue; }
      const bytes = readFileSync(join(root, path));
      if (more.names?.length && !more.names.some((p) => patternRegExp(p).test(e.name))) continue;
      if (more.sizeTo !== undefined && bytes.length > more.sizeTo) continue;
      const { lines, format } = decode(bytes);
      if (format.encoding !== 'utf16le' && bytes.subarray(0, 4096).includes(0)) continue;
      lines.forEach((l, i) => { if (has(l.text, text) && !(more.excludeText && has(l.text, more.excludeText))) found.push(`${path}:${i + 1}:${l.text.trim()}`); });
    }
  };
  walk('');
  return found.sort();
}

it('finds the same as a simple search in random trees', async () => {
  // Few different letters, so that texts are often found. They have forms of other lengths and other encodings.
  const letter = fc.constantFrom('a', 'A', 'b', ' ', 'é', 'É', 'ß', 'ẞ', 'σ', 'ς', 'Σ', 'ⱥ', 'Ⱥ', 'µ', 'μ', 'ÿ', 'Ÿ', '😀', 'İ', 'ı', 'K', 'k', 'K', 'Ã', '©', '.', '*');
  const word = fc.array(letter, { minLength: 1, maxLength: 3 }).map((l) => l.join('')).filter((w) => w.trim() === w);
  const content = fc.tuple(fc.array(fc.oneof({ weight: 6, arbitrary: letter }, fc.constantFrom('\n', '\r\n', '\r', '\0')), { maxLength: 40 }).map((l) => l.join('')), fc.constantFrom('utf8', 'latin1', 'utf16', 'bom', 'odd'));
  const name = fc.constantFrom('a.ts', 'b.ts', 'c.js', 'd/a.ts', 'd/e/b.js', 'd/e/f', 'e/a.ts', 'e/d/c.js');
  const options = fc.record({
    exactCase: fc.boolean(), excludeText: fc.option(word, { nil: undefined }), names: fc.constantFrom([], ['*.ts'], ['*.ts', 'f']),
    excludeNames: fc.constantFrom([], ['d'], ['*.js', 'f']), sizeTo: fc.constantFrom(undefined, 20),
  });
  await fc.assert(fc.asyncProperty(fc.dictionary(name, content, { maxKeys: 8 }), word, options, async (files, text, more) => {
    const root = tree(Object.fromEntries(Object.entries(files).map(([n, [t, how]]) => [n, how === 'utf16' ? utf16(t) : how === 'latin1' ? Buffer.from(t, 'latin1') : how === 'bom' ? `﻿${t}` : how === 'odd' ? Buffer.concat([utf16(t), Buffer.from('a')]) : t])));
    const result = await searchFiles({ root, text, threads: 0, ...more });
    expect(result.hits.map((h) => `${h.path}:${h.line}:${h.text}`).sort()).toEqual(reference(root, text, more));
    rmSync(root, { recursive: true });
  }), { numRuns: 1500 });
});

it('finds the same in files of several pieces, wherever the pieces end', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 1, max: 400 }), fc.infiniteStream(fc.integer({ min: 0, max: 3000 })), fc.constantFrom('utf8', 'utf16', 'latin1'), async (extra, step, lengths, how) => {
    const lines: string[] = [];
    for (let size = 0, i = 0; size < 700_000; i++) {
      const length = lengths.next().value as number;
      lines.push(`${'é'.repeat(length)}${i % step === 0 ? 'Überall' : ''}`);
      size += length;
    }
    const text = lines.join('\n') + 'x'.repeat(extra);
    const root = tree({ f: how === 'utf16' ? utf16(text) : Buffer.from(text, how) });
    const want = lines.flatMap((l, i) => (l.includes('Überall') ? [i + 1] : []));
    expect((await searchFiles({ root, text: 'überall' })).hits.map((h) => h.line)).toEqual(want);
    expect((await searchFiles({ root, text: 'BERALL' })).hits.map((h) => h.line)).toEqual(want);
    rmSync(root, { recursive: true });
  }), { numRuns: 25 });
});

describe('name patterns', () => {
  it('match like the simplest possible matcher', () => {
    const simple = (p: string, n: string): boolean => {
      if (!p) return !n;
      if (p[0] === '*') return simple(p.slice(1), n) || (!!n && simple(p, n.slice(1)));
      return !!n && (p[0] === '%' || p[0] === n[0]) && simple(p.slice(1), n.slice(1));
    };
    const text = (letters: string[], maxLength: number): fc.Arbitrary<string> => fc.array(fc.constantFrom(...letters), { maxLength }).map((l) => l.join(''));
    fc.assert(fc.property(text(['a', 'b', '1', '.', '%', '*', '*', '\n'], 9), text(['a', 'b', '1', '.', '\n'], 10), (p, n) => {
      expect(patternRegExp(p).test(n)).toBe(simple(p, n));
    }), { numRuns: 20_000 });
  });
  it('need little time for many stars', () => {
    const start = performance.now();
    for (const stars of [5, 20, 100]) expect(patternMatcher(`${'*a'.repeat(stars)}*b`)('a'.repeat(5000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('take both spellings of accented letters, and one character for %', async () => {
    const [one, two] = ['Gr\u00fc\u00dfe.txt', 'Gru\u0308\u00dfe.txt'];
    for (const [name, pattern] of [[one, two], [two, one]] as const) {
      const root = tree({ [name]: 'needle', other: 'needle' });
      expect((await searchFiles({ root, text: 'needle', names: [pattern] })).hits.map((h) => h.path)).toEqual([name]);
      expect((await searchFiles({ root, text: 'needle', excludeNames: [pattern] })).hits.map((h) => h.path)).toEqual(['other']);
      expect(patternMatcher(pattern.toUpperCase().replace('SS', '\u00df'))(name)).toBe(true);
    }
    expect(patternMatcher('a%b')('a\u{1f600}b')).toBe(true);
  });
});

describe('the part that runs in threads', () => {
  const setup: KernelSetup = { root: '/r/', separator: '/', names: [], exclude: [], maxHits: 10 };
  const entry = (name: string, folder = false): fs.Dirent => ({ name, isFile: () => !folder, isDirectory: () => folder, isSymbolicLink: () => false }) as unknown as fs.Dirent;
  const missing = (path: unknown): never => { throw Object.assign(new Error(`ENOENT ${String(path)}`), { code: 'ENOENT' }); };
  type Calls = Parameters<typeof createKernel>[1];

  it('survives a folder with very many folders', () => {
    const many = Array.from({ length: 300_000 }, (_, i) => entry(`f${i}`, true));
    const kernel = createKernel(setup, { ...fs, readdirSync: ((path: string) => (path === '/r/' ? many : [])) as unknown as Calls['readdirSync'] }, isUtf8);
    expect(kernel([{ folder: '' }], 1)[0]!.rest.length).toBeGreaterThan(100_000);
  });
  it('counts names that are not valid UTF-8 as unreadable, but not files that have gone', () => {
    const entries: Record<string, fs.Dirent[]> = { '/r/': [entry('bad\ufffd'), entry('gone'), entry('dir\ufffd', true), entry('gonedir', true)] };
    const kernel = createKernel(setup, { ...fs, readdirSync: ((path: string) => entries[path] ?? missing(path)) as unknown as Calls['readdirSync'], statSync: missing as unknown as Calls['statSync'] }, isUtf8);
    expect(kernel([{ folder: '' }], 1000)[0]!.skipped).toEqual({ large: 0, unreadable: 2, binary: 0, folders: 0 });
  });
  it('does not report a mistake of the program as an unreadable file', () => {
    const kernel = createKernel(setup, { ...fs, readdirSync: () => { throw new ReferenceError('__helper is not defined'); } }, isUtf8);
    expect(() => kernel([{ folder: '' }], 1000)).toThrow('__helper');
  });
});

it('counts the lines that the excluded text left out, also when the encoding is found late', async () => {
  const lines = Array.from({ length: 60_000 }, (_, i) => (i % 1000 === 0 ? 'needle skip' : `line ${i}`)).join('\n');
  const root = tree({ a: lines, b: Buffer.concat([Buffer.from(lines), Buffer.from([0xff])]) });
  for (const threads of [0, 3]) expect(await searchFiles({ root, text: 'needle', excludeText: 'skip', threads })).toMatchObject({ hits: [], hidden: 120 });
});
