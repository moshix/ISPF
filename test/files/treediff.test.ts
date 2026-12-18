import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { compareLines, groupHunks, patchBody, patchName, patchTime, splitLines, unifiedRange } from '@ispf/core';
import { compareTrees, differs, type TreeCompareOptions } from '@ispf/files';

const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ispf-treediff-'));
  made.push(dir);
  return dir;
};

/** Writes files; undefined leaves one out. */
function tree(root: string, files: Record<string, string | Buffer | undefined>): string {
  mkdirSync(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (content === undefined) continue;
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

/** All files under a folder with their bytes, without .git. */
function contents(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === '.git') continue;
      if (e.isDirectory()) walk(path);
      else out.set(path, readFileSync(join(root, path)).toString('latin1'));
    }
  };
  walk('');
  return out;
}

const hasPatch = spawnSync('patch', ['--version']).status === 0 || spawnSync('patch', ['-v']).status === 0;
const hasGit = spawnSync('git', ['--version']).status === 0;

async function makePatch(options: Partial<TreeCompareOptions> & { newPath: string; oldPath: string }): Promise<Buffer> {
  const result = await compareTrees({ context: 3, patch: true, ...options });
  return Buffer.concat(result.patch);
}

/** Applies a patch with git in a repository of its own, so that no other repository is touched. */
function gitApply(dir: string, patchFile: string, zero: boolean): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', ...(zero ? ['--unidiff-zero'] : []), patchFile], { cwd: dir, stdio: 'pipe' });
}

describe('unified difference pieces', () => {
  it('splits lines with their ends', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a')).toEqual(['a']);
    expect(splitLines('a\n')).toEqual(['a\n']);
    expect(splitLines('a\r\nb\n\nc')).toEqual(['a\r\n', 'b\n', '\n', 'c']);
    expect(splitLines('\r')).toEqual(['\r']);
  });

  it('writes ranges as GNU diff does', () => {
    expect(unifiedRange(0, 0)).toBe('0,0');
    expect(unifiedRange(4, 0)).toBe('4,0');
    expect(unifiedRange(0, 1)).toBe('1');
    expect(unifiedRange(9, 1)).toBe('10');
    expect(unifiedRange(2, 5)).toBe('3,5');
  });

  it('groups differences that share context', () => {
    const a = splitLines('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n');
    const b = splitLines('1\nX\n3\n4\n5\n6\n7\n8\n9\n10\nY\n12\n');
    const hunks = compareLines(a, b);
    expect(hunks).toHaveLength(2);
    expect(groupHunks(hunks, a.length, 3)).toHaveLength(2);
    expect(groupHunks(hunks, a.length, 4)).toHaveLength(1);
    expect(patchBody(a, b, groupHunks(hunks, a.length, 1))).toBe('@@ -1,3 +1,3 @@\n 1\n-2\n+X\n 3\n@@ -10,3 +10,3 @@\n 10\n-11\n+Y\n 12\n');
    expect(patchBody(a, b, groupHunks(hunks, a.length, 0))).toBe('@@ -2 +2 @@\n-2\n+X\n@@ -11 +11 @@\n-11\n+Y\n');
  });

  it('marks a missing line end on either side', () => {
    const a = splitLines('x\ny');
    const b = splitLines('x\ny\n');
    expect(patchBody(a, b, groupHunks(compareLines(a, b), a.length, 3))).toBe('@@ -1,2 +1,2 @@\n x\n-y\n\\ No newline at end of file\n+y\n');
    expect(patchBody([], splitLines('z'), groupHunks(compareLines([], ['z']), 0, 3))).toBe('@@ -0,0 +1 @@\n+z\n\\ No newline at end of file\n');
    const same = splitLines('p\nq');
    const c = splitLines('P\nq');
    expect(patchBody(same, c, groupHunks(compareLines(same, c), 2, 3))).toBe('@@ -1,2 +1,2 @@\n-p\n+P\n q\n\\ No newline at end of file\n');
  });

  it('ignores case and blanks only when asked', () => {
    const a = splitLines('Hello  world\nx \r\n');
    const b = splitLines('hello world\nx\n');
    expect(compareLines(a, b)).toHaveLength(1);
    expect(compareLines(a, b, { ignoreBlanks: true })).toHaveLength(1);
    expect(compareLines(a, b, { ignoreCase: true })).toHaveLength(1);
    expect(compareLines(a, b, { ignoreCase: true, ignoreBlanks: true })).toEqual([]);
    // A blank at the start is not the same as none.
    expect(compareLines([' x\n'], ['x\n'], { ignoreBlanks: true })).toHaveLength(1);
  });

  it('quotes names as git does, only when needed', () => {
    expect(patchName('a/b c/ü 漢.txt')).toBe('a/b c/ü 漢.txt');
    expect(patchName('a/x\ty')).toBe('"a/x\\ty"');
    expect(patchName('a/q"\\')).toBe('"a/q\\"\\\\"');
    expect(patchName('a/\x01')).toBe('"a/\\001"');
  });

  it('writes times as GNU diff does', () => {
    expect(patchTime(1_700_000_000_123_456_789n)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.123456789 [+-]\d{4}$/);
  });
});

describe('patches that patch and git apply take', () => {
  // Pieces of lines that make up random texts, with and without line ends.
  const piece = fc.constantFrom('a\n', 'b\n', 'a\r\n', 'c', 'é\n', '漢字\n', '😀 x\n', '\n', '\r\n', '  a\n', 'A\n', 'z', '\t-- y\n', '+++ q\n', '--- r\n');
  const text = fc.array(piece, { maxLength: 30 }).map((parts) => parts.join(''));

  it.skipIf(!hasPatch || !hasGit)('turns OLD into NEW byte for byte, for single files', async () => {
    await fc.assert(fc.asyncProperty(text, text, fc.integer({ min: 0, max: 4 }), async (before, after, context) => {
      const dir = temp();
      tree(join(dir, 'old'), { 'f.txt': before });
      tree(join(dir, 'new'), { 'f.txt': after });
      const bytes = await makePatch({ oldPath: join(dir, 'old', 'f.txt'), newPath: join(dir, 'new', 'f.txt'), context });
      if (before === after) { expect(bytes.length).toBe(0); return; }
      writeFileSync(join(dir, 'p.diff'), bytes);
      // patch with the name of the file to change.
      tree(join(dir, 'p'), { 'f.txt': before });
      execFileSync('patch', ['-s', '-f', join(dir, 'p', 'f.txt'), join(dir, 'p.diff')], { stdio: 'pipe' });
      expect(readFileSync(join(dir, 'p', 'f.txt')).toString('latin1')).toBe(Buffer.from(after).toString('latin1'));
      // git apply in the folder of the file.
      tree(join(dir, 'g'), { 'f.txt': before });
      gitApply(join(dir, 'g'), join(dir, 'p.diff'), context === 0);
      expect(existsSync(join(dir, 'g', 'f.txt'))).toBe(true);
      expect(readFileSync(join(dir, 'g', 'f.txt')).toString('latin1')).toBe(Buffer.from(after).toString('latin1'));
    }), { numRuns: 40 });
  });

  it.skipIf(!hasPatch || !hasGit)('names OLD on both sides for two files with other names, so the patch changes OLD', async () => {
    const dir = temp();
    tree(dir, { 'v1.txt': 'one\ntwo\n', 'v2.txt': 'one\nTWO\n' });
    const bytes = await makePatch({ oldPath: join(dir, 'v1.txt'), newPath: join(dir, 'v2.txt'), context: 3 });
    expect(bytes.toString('utf8')).toMatch(/^diff -u a\/v1\.txt b\/v1\.txt\n--- a\/v1\.txt\t.*\n\+\+\+ b\/v1\.txt\t/);
    writeFileSync(join(dir, 'p.diff'), bytes);
    tree(join(dir, 'g'), { 'v1.txt': 'one\ntwo\n' });
    gitApply(join(dir, 'g'), join(dir, 'p.diff'), false);
    expect(readFileSync(join(dir, 'g', 'v1.txt'), 'utf8')).toBe('one\nTWO\n');
    // The listing shows the real names.
    const listing = await compareTrees({ oldPath: join(dir, 'v1.txt'), newPath: join(dir, 'v2.txt'), context: 3, patch: false });
    expect(listing.listing.lines.slice(0, 2).map((l) => l.replace(/ {2}\d{4}-.*$/, ''))).toEqual(['--- a/v1.txt', '+++ b/v2.txt']);
  });

  it.skipIf(!hasPatch || !hasGit)('keeps the bytes of files that are not UTF-8', async () => {
    const dir = temp();
    const before = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0d, 0x0a, 0xff, 0xfe, 0x41]);
    const after = Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a, 0x78, 0x0a, 0xff, 0xfe, 0x41, 0x0a]);
    tree(join(dir, 'old'), { 'l.txt': before });
    tree(join(dir, 'new'), { 'l.txt': after });
    const bytes = await makePatch({ oldPath: join(dir, 'old', 'l.txt'), newPath: join(dir, 'new', 'l.txt') });
    writeFileSync(join(dir, 'p.diff'), bytes);
    tree(join(dir, 'p'), { 'l.txt': before });
    execFileSync('patch', ['-s', '-f', join(dir, 'p', 'l.txt'), join(dir, 'p.diff')], { stdio: 'pipe' });
    expect(readFileSync(join(dir, 'p', 'l.txt')).equals(after)).toBe(true);
    tree(join(dir, 'g'), { 'l.txt': before });
    gitApply(join(dir, 'g'), join(dir, 'p.diff'), false);
    expect(readFileSync(join(dir, 'g', 'l.txt')).equals(after)).toBe(true);
  });

  // Each name is a file, a missing file or an empty file on each side.
  const names = ['a.txt', 'b/c.txt', 'b/d e.txt', 'ü 漢.txt', 'z/y/x.txt', 'e', 'z/q'] as const;
  const side = fc.record(Object.fromEntries(names.map((n) => [n, fc.option(fc.oneof(text, fc.constant('')), { nil: undefined })])) as Record<(typeof names)[number], fc.Arbitrary<string | undefined>>);

  it.skipIf(!hasGit)('turns an OLD folder into the NEW one with git apply, also adding and removing files', async () => {
    await fc.assert(fc.asyncProperty(side, side, fc.integer({ min: 1, max: 3 }), async (before, after, context) => {
      const dir = temp();
      tree(join(dir, 'old'), before);
      tree(join(dir, 'new'), after);
      const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context, patch: true });
      writeFileSync(join(dir, 'p.diff'), Buffer.concat(result.patch));
      cpSync(join(dir, 'old'), join(dir, 'g'), { recursive: true });
      if (result.patch.length) gitApply(join(dir, 'g'), join(dir, 'p.diff'), false);
      expect(contents(join(dir, 'g'))).toEqual(contents(join(dir, 'new')));
      expect(differs(result.counts)).toBe(!!result.patch.length);
    }), { numRuns: 30 });
  });

  it.skipIf(!hasPatch)('turns an OLD folder into the NEW one with patch -p1', async () => {
    await fc.assert(fc.asyncProperty(side, side, async (before, after) => {
      const dir = temp();
      tree(join(dir, 'old'), before);
      tree(join(dir, 'new'), after);
      const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: true });
      writeFileSync(join(dir, 'p.diff'), Buffer.concat(result.patch));
      cpSync(join(dir, 'old'), join(dir, 'p'), { recursive: true });
      // BSD patch finds nothing in a patch that only adds or removes empty files, which only git's header lines can do.
      const { changed, added, removed, empty } = result.counts;
      if (changed + added + removed > empty) execFileSync('sh', ['-c', `patch -p1 -s -f < '${join(dir, 'p.diff')}'`], { cwd: join(dir, 'p'), stdio: 'pipe' });
      const got = contents(join(dir, 'p'));
      const want = contents(join(dir, 'new'));
      for (const [name, bytes] of want) {
        // A patch tool that does not read git's header lines does not make new empty files.
        if (bytes === '' && !got.has(name)) continue;
        expect([name, got.get(name)]).toEqual([name, bytes]);
      }
      // Without -E, BSD patch leaves a removed file empty.
      for (const [name, bytes] of got) if (!want.has(name)) expect([name, bytes]).toEqual([name, '']);
    }), { numRuns: 25 });
  });
  it.skipIf(!hasPatch || !hasGit)('is still right when the line difference stops early and counts a block as replaced', async () => {
    // Two lines only, so there are no anchors, and Myers runs out of work in so many differences.
    let seed = 7;
    const random = (): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const lines = (n: number): string => Array.from({ length: n }, () => (random() < 0.5 ? 'a\n' : 'b\r\n')).join('');
    const [before, after] = [lines(9000), lines(9000)];
    const dir = temp();
    tree(join(dir, 'old'), { 'f.txt': before });
    tree(join(dir, 'new'), { 'f.txt': after });
    const bytes = await makePatch({ oldPath: join(dir, 'old', 'f.txt'), newPath: join(dir, 'new', 'f.txt') });
    // One section from the first difference to the last: the work ran out.
    expect(bytes.toString('latin1').match(/^@@ /gm)).toHaveLength(1);
    writeFileSync(join(dir, 'p.diff'), bytes);
    tree(join(dir, 'p'), { 'f.txt': before });
    execFileSync('patch', ['-s', '-f', join(dir, 'p', 'f.txt'), join(dir, 'p.diff')], { stdio: 'pipe' });
    expect(readFileSync(join(dir, 'p', 'f.txt'), 'latin1')).toBe(after);
    tree(join(dir, 'g'), { 'f.txt': before });
    gitApply(join(dir, 'g'), join(dir, 'p.diff'), false);
    expect(readFileSync(join(dir, 'g', 'f.txt'), 'latin1')).toBe(after);
  });
});

describe('comparing folders', () => {
  it('counts, sorts, excludes, skips links and binary files', async () => {
    const dir = temp();
    tree(join(dir, 'old'), { 'a.txt': 'one\ntwo\n', 'gone.txt': 'x\n', 'bin.dat': Buffer.from([1, 0, 2]), '.git/config': 'old', 'node_modules/m/i.js': 'a', 'same.txt': 's\n' });
    tree(join(dir, 'new'), { 'a.txt': 'one\nTWO\nthree\n', 'B/new.txt': 'n\n', 'bin.dat': Buffer.from([1, 0, 3]), '.git/config': 'new', 'node_modules/m/i.js': 'b', 'same.txt': 's\n', 'patch.diff': 'x' });
    symlinkSync('/etc', join(dir, 'new', 'outside'));
    const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: false, exclude: ['.git', 'node_modules'], skip: [join(dir, 'new', 'patch.diff')] });
    expect(result.counts).toEqual({ files: 5, changed: 1, added: 1, removed: 1, binary: 1, inserted: 3, deleted: 2, links: 1, excluded: 3, unreadable: 0, empty: 0 });
    const lines = result.listing.lines.map((l) => l.replace(/ {2}\d{4}-.*$/, ''));
    expect(lines).toEqual([
      '--- /dev/null', '+++ b/B/new.txt', '@@ -0,0 +1 @@', '+n',
      '--- a/a.txt', '+++ b/a.txt', '@@ -1,2 +1,3 @@', ' one', '-two', '+TWO', '+three',
      'Binary files a/bin.dat and b/bin.dat differ',
      '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
    ]);
    // EDIT from the listing goes to the line of the new file, or of the old one for a removed file.
    expect(result.listing.place(9)).toEqual({ path: join(realDir(dir), 'new', 'a.txt'), line: 2 });
    expect(result.listing.place(15)).toEqual({ path: join(realDir(dir), 'old', 'gone.txt'), line: 1 });
  });

  it('skips the patch file also when PATCH FILE has another case', async () => {
    const dir = temp();
    tree(join(dir, 'old'), { 'a.txt': 'a\n' });
    tree(join(dir, 'new'), { 'a.txt': 'a\n', 'Out.patch': 'diff old\n' });
    // Only a disk that ignores case has the file under the other spelling.
    if (!existsSync(join(dir, 'new', 'out.PATCH'))) return;
    const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: true, skip: [join(dir, 'new', 'out.PATCH')] });
    expect(result.counts.excluded).toBe(1);
    expect(result.patch.length).toBe(0);
  });

  it('tells about line ends and Latin-1 in the listing', async () => {
    const dir = temp();
    tree(join(dir, 'old'), { 'w.txt': 'a\r\nb\r\n', 'l.txt': Buffer.from([0xe9, 0x0a]) });
    tree(join(dir, 'new'), { 'w.txt': 'a\nb\n', 'l.txt': Buffer.from([0xe8, 0x0a]) });
    const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: false });
    expect(result.listing.lines.map((l) => l.replace(/ {2}\d{4}-.*$/, ''))).toEqual([
      '--- a/l.txt', '+++ b/l.txt', 'Not UTF-8: shown as Latin-1', '@@ -1 +1 @@', '-é', '+è',
      '--- a/w.txt', '+++ b/w.txt', 'Line ends: OLD CRLF, NEW LF', '@@ -1,2 +1,2 @@', '-a', '-b', '+a', '+b',
    ]);
  });

  it('stops after Escape', async () => {
    const dir = temp();
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) files[`f${i}.txt`] = `${i}\n`;
    tree(join(dir, 'old'), files);
    tree(join(dir, 'new'), files);
    const signal = AbortSignal.abort();
    await expect(compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: false, signal, onProgress: () => undefined })).rejects.toThrow(/stopped/);
  });

  it('is fast for a long file and for many files', async () => {
    const dir = temp();
    const lines = Array.from({ length: 100_000 }, (_, i) => `line ${i} ${'x'.repeat(i % 40)}\n`);
    const changed = lines.map((l, i) => (i % 997 === 0 ? `changed ${l}` : l));
    changed.splice(50_000, 0, 'inserted\n');
    const files: Record<string, string> = { 'big.txt': lines.join('') };
    for (let i = 0; i < 3000; i++) files[`many/${i % 30}/f${i}.txt`] = `file ${i}\n`;
    tree(join(dir, 'old'), files);
    tree(join(dir, 'new'), { ...files, 'big.txt': changed.join(''), 'many/3/f3.txt': 'other\n' });
    const start = performance.now();
    const result = await compareTrees({ oldPath: join(dir, 'old'), newPath: join(dir, 'new'), context: 3, patch: true });
    expect(performance.now() - start).toBeLessThan(5000);
    expect(result.counts).toMatchObject({ files: 3001, changed: 2, inserted: 103, deleted: 102 });
  });
});

const realDir = (dir: string): string => execFileSync('pwd', ['-P'], { cwd: dir }).toString().trim();
