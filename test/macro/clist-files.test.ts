import {
  appendFileSync, chmodSync, utimesSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { EOL, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClistError } from '../../packages/macro/src/clist/errors.ts';
import { Allocations, DataSets, fileId, type ClistRunFiles, type DeleteQuestion, type FileCommandResult, type FileHost } from '../../packages/macro/src/clist/files.ts';

const windows = platform() === 'win32';
/** Root may read and write everything, so permissions cannot be tested. */
const noPermissions = windows || process.getuid?.() === 0;

let top: string;
let cwd: string;
let root: string;
let allocations: Allocations;
let files: ClistRunFiles;
let sets: DataSets;

const makeHost = (more: Partial<FileHost> = {}): FileHost => ({ cwd, library: { root, extensions: { JCL: '.jcl' } }, signal: new AbortController().signal, protectedPaths: [], confirm: () => Promise.resolve('yes'), ...more });
const at = (...names: string[]): string => join(cwd, ...names);
const put = (name: string, content: string | Uint8Array): void => writeFileSync(at(name), content);
const read = (name: string): string => readFileSync(at(name), 'utf8');
const names = (folder = cwd): string[] => readdirSync(folder).sort();
/** None of the temporary files may stay. */
const temps = (folder = cwd): string[] => names(folder).filter((name) => name.endsWith('.ispf.tmp'));
const text = (result: FileCommandResult): string => result.lines.map((line) => line.text).join('\n');

async function allocate(operands: string): Promise<void> {
  const result = await sets.allocate(operands);
  expect(result.rc, text(result)).toBe(0);
}
async function failure(work: Promise<unknown>): Promise<ClistError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ClistError) return error;
    throw error;
  }
  throw new Error('It did not fail');
}
const code = async (work: Promise<unknown>): Promise<number | undefined> => (await failure(work)).code;
async function readAll(file: string): Promise<string[]> {
  const records: string[] = [];
  while (true) {
    try {
      records.push(await files.get(file));
    } catch (error) {
      if (error instanceof ClistError && error.code === 400) return records;
      throw error;
    }
  }
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'clist-files-')));
  cwd = join(top, 'work');
  root = join(top, 'library');
  mkdirSync(cwd);
  mkdirSync(root);
  allocations = new Allocations();
  sets = new DataSets(allocations, makeHost());
  files = sets.files();
});
afterEach(async () => {
  await files.closeAll().catch(() => undefined);
  rmSync(top, { recursive: true, force: true });
});

describe('OPENFILE INPUT', () => {
  it('reads the records and then gives 400 each time', async () => {
    put('in.txt', 'one\ntwo\n\nfour');
    await allocate("FILE(IN) DATASET('in.txt') SHR");
    await files.open('IN', 'INPUT');
    expect(await readAll('IN')).toEqual(['one', 'two', '', 'four']);
    expect(await code(files.get('IN'))).toBe(400);
  });

  it('reads CRLF, a byte order mark and characters of all lengths', async () => {
    put('in.txt', '\ufeffä€😀\r\nnext\r\n');
    await allocate('F(IN) DA(in.txt) SHR');
    await files.open('IN', 'INPUT');
    expect(await readAll('IN')).toEqual(['ä€😀', 'next']);
  });

  it('reads records that cross the parts in which the file is read', async () => {
    const records = Array.from({ length: 400 }, (_, i) => `${i}${'é😀x'.repeat(i)}`);
    put('in.txt', records.join('\n'));
    await allocate('F(IN) DA(in.txt) SHR');
    await files.open('IN', 'INPUT');
    expect(await readAll('IN')).toEqual(records);
  });

  it('finds no record in an empty file and in one with only a byte order mark', async () => {
    put('a.txt', '');
    put('b.txt', '\ufeff');
    await allocate('F(A) DA(a.txt) SHR');
    await allocate('F(B) DA(b.txt) SHR');
    await files.open('A', 'INPUT');
    await files.open('B', 'INPUT');
    expect(await code(files.get('A'))).toBe(400);
    expect(await code(files.get('B'))).toBe(400);
  });

  it('names the record that is not UTF-8, after the good ones', async () => {
    put('in.txt', Buffer.concat([Buffer.from('good\n'), Buffer.from([0x61, 0xe9, 0x0a])]));
    await allocate('F(IN) DA(in.txt) SHR');
    await files.open('IN', 'INPUT');
    expect(await files.get('IN')).toBe('good');
    const error = await failure(files.get('IN'));
    expect(error.code).toBe(348);
    expect(error.reason).toMatch(/not UTF-8.*record 2/);
  });

  it('refuses NUL bytes when it opens the file', async () => {
    put('in.txt', 'a\0b\n');
    await allocate('F(IN) DA(in.txt) SHR');
    expect(await code(files.open('IN', 'INPUT'))).toBe(348);
    expect(await code(files.get('IN'))).toBe(352);
  });

  it('has a limit for the length of a record', async () => {
    put('good.txt', 'x'.repeat(1_000_000));
    put('bad.txt', 'x'.repeat(1_000_001));
    await allocate('F(G) DA(good.txt) SHR');
    await allocate('F(B) DA(bad.txt) SHR');
    await files.open('G', 'INPUT');
    await files.open('B', 'INPUT');
    expect(await files.get('G')).toHaveLength(1_000_000);
    expect((await failure(files.get('B'))).reason).toMatch(/longer than/);
  });
});

describe('error codes', () => {
  it('has the codes of IBM for files in the wrong state', async () => {
    put('in.txt', 'one\n');
    expect(await code(files.open('IN', 'INPUT'))).toBe(348);
    expect(await code(files.get('IN'))).toBe(352);
    expect(await code(files.put('IN', 'x'))).toBe(360);
    expect(await code(files.close('IN'))).toBe(368);
    await allocate('F(IN) DA(in.txt) SHR');
    await files.open('IN', 'INPUT');
    expect(await code(files.open('IN', 'INPUT'))).toBe(336);
    expect(await code(files.put('IN', 'x'))).toBe(404);
    await files.close('IN');
    expect(await code(files.close('IN'))).toBe(368);
    await files.open('IN', 'OUTPUT');
    expect(await code(files.get('IN'))).toBe(408);
  });

  it('does not open a folder, or a file that was removed after ALLOCATE', async () => {
    mkdirSync(at('lib'));
    put('gone.txt', 'x');
    await allocate('F(LIB) DA(lib) SHR');
    await allocate('F(GONE) DA(gone.txt) OLD');
    rmSync(at('gone.txt'));
    expect(await code(files.open('LIB', 'INPUT'))).toBe(348);
    expect(await code(files.open('GONE', 'OUTPUT'))).toBe(348);
    expect(existsSync(at('gone.txt'))).toBe(false);
  });

  it('keeps the files of two CLISTs apart, but not their names', async () => {
    put('in.txt', 'one\n');
    await allocate('F(IN) DA(in.txt) SHR');
    await files.open('IN', 'INPUT');
    const other = sets.files();
    expect(await code(other.get('IN'))).toBe(352);
    expect(await code(other.open('IN', 'INPUT'))).toBe(336);
    await other.closeAll();
    expect(await files.get('IN')).toBe('one');
  });
});

describe('OPENFILE OUTPUT', () => {
  it('changes the file only at CLOSFILE', async () => {
    put('out.txt', 'old\n');
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', 'new ä😀');
    await files.put('OUT', '');
    expect(read('out.txt')).toBe('old\n');
    await files.close('OUT');
    expect(read('out.txt')).toBe('new ä😀\n\n');
    expect(temps()).toEqual([]);
    // Without MOD it starts again from the first record.
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', 'again');
    await files.close('OUT');
    expect(read('out.txt')).toBe('again\n');
  });

  it('keeps CRLF and the byte order mark', async () => {
    put('out.txt', '\ufeffold\r\n');
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', 'new');
    await files.close('OUT');
    expect(read('out.txt')).toBe('\ufeffnew\r\n');
  });

  it('makes the file empty when nothing is written', async () => {
    put('out.txt', 'old\n');
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    await files.close('OUT');
    expect(read('out.txt')).toBe('');
  });

  it('appends with MOD, and never to the last line', async () => {
    put('log.txt', 'a\r\nb');
    await allocate('F(LOG) DA(log.txt) MOD');
    for (const record of ['c', 'd']) {
      await files.open('LOG', 'OUTPUT');
      await files.put('LOG', record);
      await files.close('LOG');
    }
    expect(read('log.txt')).toBe('a\r\nb\r\nc\r\nd\r\n');
    const before = statSync(at('log.txt')).ino;
    await files.open('LOG', 'OUTPUT');
    await files.close('LOG');
    expect(statSync(at('log.txt')).ino).toBe(before);
    expect(temps()).toEqual([]);
  });

  it('writes more than fits in one part', async () => {
    put('out.txt', '');
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    const records = Array.from({ length: 5000 }, (_, i) => `${i} ${'x'.repeat(50)}`);
    for (const record of records) await files.put('OUT', record);
    await files.close('OUT');
    expect(read('out.txt')).toBe(records.map((record) => record + EOL).join(''));
  });

  it('refuses a record that cannot be a line, and goes on', async () => {
    put('out.txt', 'old\n');
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    for (const record of ['a\nb', 'a\0b', '\ud83d']) expect(await code(files.put('OUT', record))).toBe(348);
    await files.put('OUT', 'good');
    await files.close('OUT');
    expect(read('out.txt')).toBe('good\n');
  });

  it.each(['OLD', 'MOD'])('puts the records next to a file that another program changed (%s)', async (disposition) => {
    put('out.txt', 'old\n');
    await allocate(`F(OUT) DA(out.txt) ${disposition}`);
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', 'mine');
    appendFileSync(at('out.txt'), 'theirs\n');
    const error = await failure(files.close('OUT'));
    expect(error.code).toBe(348);
    expect(error.reason).toMatch(/was not changed.*another program/);
    expect(error.reason).toContain(at('out.new.txt'));
    expect(read('out.txt')).toBe('old\ntheirs\n');
    expect(read('out.new.txt')).toBe(disposition === 'MOD' ? 'old\nmine\n' : 'mine\n');
    expect(temps()).toEqual([]);
    expect(await code(files.close('OUT'))).toBe(368);
  });

  it('puts the records next to a file that disappeared, and next to one that appeared', async () => {
    put('out.txt', 'old\n');
    mkdirSync(at('lib'));
    await allocate('F(OUT) DA(out.txt) OLD');
    await allocate('F(NEW) DA(lib(m.txt)) SHR');
    for (const file of ['OUT', 'NEW']) {
      await files.open(file, 'OUTPUT');
      await files.put(file, 'mine');
    }
    rmSync(at('out.txt'));
    put(join('lib', 'm.txt'), 'theirs');
    for (const file of ['OUT', 'NEW']) expect(await code(files.close(file))).toBe(348);
    expect(names()).toEqual(['lib', 'out.new.txt']);
    expect([read(join('lib', 'm.txt')), read(join('lib', 'm.new.txt'))]).toEqual(['theirs', `mine${EOL}`]);
  });

  it('says that UPDATE saved nothing when the file changed', async () => {
    put('a.txt', 'old\n');
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'UPDATE');
    await files.get('A');
    await files.put('A', 'mine');
    appendFileSync(at('a.txt'), 'theirs\n');
    expect((await failure(files.close('A'))).reason).toMatch(/not saved/);
    expect(names()).toEqual(['a.txt']);
    expect(read('a.txt')).toBe('old\ntheirs\n');
  });

  it('refuses a second writer of the same file', async () => {
    put('out.txt', 'old\n');
    await allocate('F(A) DA(out.txt) SHR');
    await allocate('F(B) DA(out.txt) SHR');
    await files.open('A', 'OUTPUT');
    expect((await failure(files.open('B', 'UPDATE'))).reason).toMatch(/already open for writing, as file A/);
    await files.open('B', 'INPUT');
    expect(await files.get('B')).toBe('old');
  });

  it('asks the application first', async () => {
    put('out.txt', 'old\n');
    const asked: string[] = [];
    sets = new DataSets(allocations, makeHost({ busy: (path) => { asked.push(path); return 'It has unsaved changes in the editor'; } }));
    files = sets.files();
    await allocate('F(OUT) DA(out.txt) OLD');
    expect((await failure(files.open('OUT', 'OUTPUT'))).reason).toBe('It has unsaved changes in the editor');
    expect(asked).toEqual([at('out.txt')]);
    await files.open('OUT', 'INPUT');
    expect(await files.get('OUT')).toBe('old');
  });

  it.skipIf(noPermissions)('keeps the permissions, and refuses a protected file', async () => {
    put('out.txt', 'old\n');
    chmodSync(at('out.txt'), 0o640);
    await allocate('F(OUT) DA(out.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    await files.close('OUT');
    expect(statSync(at('out.txt')).mode & 0o777).toBe(0o640);
    chmodSync(at('out.txt'), 0o440);
    expect(await code(files.open('OUT', 'OUTPUT'))).toBe(348);
    expect(temps()).toEqual([]);
  });

  it.skipIf(windows)('writes through a link and refuses hard links', async () => {
    put('real.txt', 'old\n');
    symlinkSync(at('real.txt'), at('link.txt'));
    await allocate('F(OUT) DA(link.txt) OLD');
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', 'new');
    await files.close('OUT');
    expect(lstatSync(at('link.txt')).isSymbolicLink()).toBe(true);
    expect(read('real.txt')).toBe('new\n');
    linkSync(at('real.txt'), at('second.txt'));
    expect((await failure(files.open('OUT', 'OUTPUT'))).reason).toMatch(/hard links/);
  });
});

describe('OPENFILE UPDATE', () => {
  it('replaces only the last record that was read, by one of any length', async () => {
    put('data.txt', '\ufeffone\r\ntwo\nthree\r\nfour');
    await allocate('F(D) DA(data.txt) OLD');
    await files.open('D', 'UPDATE');
    await files.get('D');
    await files.get('D');
    await files.put('D', 'first try');
    await files.put('D', 'a much longer record');
    await files.get('D');
    await files.get('D');
    await files.put('D', '4');
    expect(read('data.txt')).toBe('\ufeffone\r\ntwo\nthree\r\nfour');
    await files.close('D');
    expect(read('data.txt')).toBe('\ufeffone\r\na much longer record\nthree\r\n4');
    expect(temps()).toEqual([]);
  });

  it('keeps the rest of a file that is larger than one part', async () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i}`);
    put('data.txt', lines.join('\n'));
    await allocate('F(D) DA(data.txt) OLD');
    await files.open('D', 'UPDATE');
    const changed = (i: number): boolean => i <= 15_000 && i % 5000 === 10;
    for (let i = 0; i <= 15_000; i++) {
      await files.get('D');
      if (changed(i)) await files.put('D', `changed ${i}`);
    }
    await files.close('D');
    expect(read('data.txt')).toBe(lines.map((line, i) => (changed(i) ? `changed ${i}` : line)).join('\n'));
  });

  it('writes nothing without a PUTFILE', async () => {
    put('data.txt', 'one\n');
    const before = statSync(at('data.txt'));
    await allocate('F(D) DA(data.txt) OLD');
    await files.open('D', 'UPDATE');
    await files.get('D');
    await files.close('D');
    const after = statSync(at('data.txt'));
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  });

  it('has the codes 372, 412 and 416', async () => {
    put('data.txt', 'one\n');
    put('empty.txt', '');
    await allocate('F(D) DA(data.txt) OLD');
    await allocate('F(E) DA(empty.txt) OLD');
    await files.open('D', 'UPDATE');
    await files.open('E', 'UPDATE');
    expect(await code(files.put('D', 'x'))).toBe(372);
    await readAll('D');
    expect(await code(files.put('D', 'x'))).toBe(412);
    expect(await code(files.put('E', 'x'))).toBe(416);
  });

  it('leaves the old file when a later record is damaged', async () => {
    const old = Buffer.concat([Buffer.from('one\n'), Buffer.from([0xff, 0x0a])]);
    put('data.txt', old);
    await allocate('F(D) DA(data.txt) OLD');
    await files.open('D', 'UPDATE');
    await files.get('D');
    await files.put('D', 'changed');
    expect(await code(files.get('D'))).toBe(348);
    expect((await failure(files.close('D'))).reason).toMatch(/was not changed/);
    expect(readFileSync(at('data.txt')).equals(old)).toBe(true);
    expect(temps()).toEqual([]);
  });
});

describe('closeAll', () => {
  it('keeps what was written and closes once', async () => {
    put('a.txt', 'old\n');
    put('b.txt', 'old\n');
    await allocate('F(A) DA(a.txt) OLD');
    await allocate('F(B) DA(b.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.open('B', 'UPDATE');
    await files.put('A', 'new');
    await files.get('B');
    await files.put('B', 'new');
    await files.closeAll();
    expect([read('a.txt'), read('b.txt')]).toEqual(['new\n', 'new\n']);
    put('a.txt', 'later\n');
    await files.closeAll();
    expect(read('a.txt')).toBe('later\n');
    expect(allocations.isOpen('A')).toBe(false);
  });

  it('saves the others when one fails', async () => {
    put('a.txt', 'old\n');
    put('b.txt', 'old\n');
    await allocate('F(A) DA(a.txt) OLD');
    await allocate('F(B) DA(b.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.open('B', 'OUTPUT');
    await files.put('B', 'new');
    truncateSync(at('a.txt'), 0);
    expect((await failure(files.closeAll())).reason).toContain('a.txt');
    expect(read('b.txt')).toBe('new\n');
    await files.closeAll();
  });

  it('leaves the old files after an abort, also when an OPENFILE is still going on', async () => {
    put('a.txt', 'old\n');
    put('b.txt', 'old\n');
    const abort = new AbortController();
    sets = new DataSets(allocations, makeHost({ signal: abort.signal }));
    files = sets.files();
    await allocate('F(A) DA(a.txt) OLD');
    await allocate('F(B) DA(b.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.put('A', 'new');
    const pending = files.open('B', 'OUTPUT').catch(() => undefined);
    abort.abort();
    await files.closeAll();
    await pending;
    expect([read('a.txt'), read('b.txt')]).toEqual(['old\n', 'old\n']);
    expect(temps()).toEqual([]);
    expect([allocations.isOpen('A'), allocations.isOpen('B')]).toEqual([false, false]);
  });
});

describe('ALLOCATE and FREE', () => {
  it('accepts the usual ways to write it', async () => {
    put('my file.txt', 'x');
    await allocate("FILE (IN) , DSNAME ( 'my file.txt' ) shr LRECL(80) RECFM(F B) UNIT(SYSDA)");
    expect(allocations.get('IN')).toMatchObject({ path: at('my file.txt'), disposition: 'SHR' });
    await allocate("f(in) da('my file.txt') reuse");
    expect(allocations.get('IN')).toMatchObject({ disposition: 'OLD' });
  });

  it('creates a file for NEW, and never replaces one', async () => {
    await allocate('F(N) DA(new.txt) NEW SPACE(1 1) TRACKS');
    expect(read('new.txt')).toBe('');
    put('new.txt', 'data');
    expect((await sets.allocate('F(X) DA(new.txt) NEW')).rc).toBe(12);
    expect((await sets.allocate('F(X) DA(NEW.TXT) NEW')).rc).toBe(12);
    expect(read('new.txt')).toBe('data');
    expect(allocations.get('X')).toBeUndefined();
  });

  it('creates a missing file for MOD, but not for OLD and SHR', async () => {
    await allocate('F(M) DA(log.txt) MOD');
    expect(existsSync(at('log.txt'))).toBe(true);
    for (const disposition of ['OLD', 'SHR', '']) expect((await sets.allocate(`F(X) DA(none.txt) ${disposition}`)).rc).toBe(12);
    expect(existsSync(at('none.txt'))).toBe(false);
  });

  it('lets OPENFILE OUTPUT create a new member', async () => {
    mkdirSync(at('jcl'));
    await allocate('F(OUT) DA(jcl(job)) SHR');
    expect(await code(files.open('OUT', 'INPUT'))).toBe(348);
    await files.open('OUT', 'OUTPUT');
    await files.put('OUT', '//JOB');
    expect(existsSync(at('jcl', 'job.jcl'))).toBe(false);
    await files.close('OUT');
    expect(readFileSync(at('jcl', 'job.jcl'), 'utf8')).toBe(`//JOB${EOL}`);
    expect(temps(at('jcl'))).toEqual([]);
    expect((await sets.allocate('F(X) DA(nolib(job)) SHR')).rc).toBe(12);
  });

  it.each([
    'DA(a.txt) SHR', 'F(X)', 'F(TOOLONGNAME) DA(a.txt)', 'F(1X) DA(a.txt)', 'F(X) DA(a.txt b.txt)', 'F(X) DA(*)', 'F(X) DA(a.txt) OLD SHR',
    'F(X) DA(a.txt) DELETE', 'F(X) DA(a.txt) WHATEVER', 'F(X) DA(lib2) NEW DIR(5)', "F(X) DA('a.txt)", 'F(X) DA()', 'F(X) DA(a.txt) DA(a.txt)', '',
  ])('refuses "%s"', async (operands) => {
    put('a.txt', 'x');
    const result = await sets.allocate(operands);
    expect(result.rc).toBe(12);
    expect(result.lines.some((line) => line.kind === 'error')).toBe(true);
    expect(allocations.list()).toEqual([]);
    expect(names()).toEqual(['a.txt']);
  });

  it('needs REUSE for a name in use, and refuses one that is open', async () => {
    put('a.txt', 'x');
    await allocate('F(X) DA(a.txt)');
    put('b.txt', 'x');
    expect((await sets.allocate('F(X) DA(a.txt)')).rc).toBe(0);
    expect(text(await sets.allocate('F(X) DA(b.txt)'))).toMatch(/already allocated/);
    await allocate('F(X) DA(a.txt)');
    await files.open('X', 'INPUT');
    expect(text(await sets.allocate('F(X) DA(b.txt) REUSE'))).toMatch(/is open/);
    expect(text(await sets.free('F(X)'))).toMatch(/is open/);
    expect((await sets.free('ALL')).rc).toBe(0);
    expect(allocations.get('X')).toBeDefined();
    await files.close('X');
    expect((await sets.free('F(X)')).rc).toBe(0);
    expect(allocations.get('X')).toBeUndefined();
    expect(read('a.txt')).toBe('x');
  });

  it('frees lists and data sets', async () => {
    put('a.txt', 'x');
    for (const name of ['A', 'B', 'C']) await allocate(`F(${name}) DA(a.txt) SHR`);
    expect((await sets.free('F(A NONE)')).rc).toBe(12);
    expect(allocations.list().map((each) => each.file)).toEqual(['B', 'C']);
    expect((await sets.free('F(B) DELETE')).rc).toBe(12);
    expect((await sets.free('')).rc).toBe(12);
    expect(allocations.list()).toHaveLength(2);
    expect((await sets.free('DA(a.txt)')).rc).toBe(0);
    expect(allocations.list()).toEqual([]);
    expect(existsSync(at('a.txt'))).toBe(true);
  });
});

describe('&SYSDSN', () => {
  it('has the texts of IBM', () => {
    put('a.txt', 'x');
    mkdirSync(at('lib'));
    put(join('lib', 'Member.txt'), 'x');
    expect(sets.sysdsn('a.txt')).toBe('OK');
    expect(sets.sysdsn("'a.txt'")).toBe('OK');
    expect(sets.sysdsn(`'${at('a.txt')}'`)).toBe('OK');
    expect(sets.sysdsn('lib')).toBe('OK');
    expect(sets.sysdsn('lib(Member.txt)')).toBe('OK');
    expect(sets.sysdsn('LIB(MEMBER)')).toBe('OK');
    expect(sets.sysdsn('none.txt')).toBe('DATASET NOT FOUND');
    expect(sets.sysdsn('none(member)')).toBe('DATASET NOT FOUND');
    expect(sets.sysdsn('lib(none)')).toBe('MEMBER NOT FOUND');
    expect(sets.sysdsn('a.txt(member)')).toBe('MEMBER SPECIFIED, BUT DATASET IS NOT PARTITIONED');
    expect(sets.sysdsn("'a.txt")).toBe("INVALID DATASET NAME, 'a.txt");
    expect(sets.sysdsn('lib()')).toBe('INVALID DATASET NAME, lib()');
    expect(sets.sysdsn('lib(../a.txt)')).toBe('INVALID DATASET NAME, lib(../a.txt)');
    expect(sets.sysdsn(' ')).toBe('MISSING DATA SET NAME');
  });

  it.skipIf(noPermissions)('tells that a file is protected', () => {
    put('a.txt', 'x');
    chmodSync(at('a.txt'), 0);
    expect(sets.sysdsn('a.txt')).toBe('PROTECTED DATASET');
  });

  it('looks in the library first for a quoted name', async () => {
    mkdirSync(join(root, 'MOE', 'CLIST'), { recursive: true });
    writeFileSync(join(root, 'MOE', 'CLIST', 'hello'), 'library\n');
    expect(sets.sysdsn("'MOE.CLIST'")).toBe('OK');
    expect(sets.sysdsn("'moe.clist(HELLO)'")).toBe('OK');
    expect(sets.sysdsn('MOE.CLIST(HELLO)')).toBe('OK');
    // Without quotes and without a member it is a file name.
    expect(sets.sysdsn('MOE.CLIST')).toBe('DATASET NOT FOUND');
    await allocate("F(H) DA('MOE.CLIST(HELLO)') SHR");
    await files.open('H', 'INPUT');
    expect(await files.get('H')).toBe('library');
  });

  it('finds names in another case, also of folders', () => {
    mkdirSync(at('Sub', 'Deep'), { recursive: true });
    put(join('Sub', 'Deep', 'straße.txt'), 'x');
    expect(sets.sysdsn('SUB/DEEP/STRASSE.TXT')).toBe('OK');
    expect(sets.sysdsn('SUB/DEEP/OTHER.TXT')).toBe('DATASET NOT FOUND');
  });

  it('does not guess between two members', async () => {
    mkdirSync(at('lib'));
    put(join('lib', 'a.txt'), 'x');
    put(join('lib', 'a.md'), 'x');
    expect(sets.sysdsn('lib(a)')).toBe('ERROR PROCESSING REQUESTED DATASET');
    expect(sets.sysdsn('lib(a.md)')).toBe('OK');
    expect(text(await sets.delete('lib(a)'))).toMatch(/could be/);
    expect(names(at('lib'))).toHaveLength(2);
  });
});

describe('LISTDSI', () => {
  const variables = async (operands: string): Promise<{ rc: number; get(name: string): string | undefined }> => {
    const { rc, set } = await sets.listdsi(operands);
    return { rc, get: (name) => set?.get(name) };
  };

  it('describes a file', async () => {
    put('a.txt', '\ufeffab\r\nä€😀x\r\nz');
    const result = await variables('a.txt');
    expect(result.rc).toBe(0);
    expect(result.get('SYSDSNAME')).toBe(at('a.txt'));
    expect(result.get('SYSDSORG')).toBe('PS');
    expect(result.get('SYSLRECL')).toBe('4');
    expect(result.get('SYSREASON')).toBe('0');
    expect(result.get('SYSMSGLVL1')).toBe('');
    expect(result.get('SYSCREATE')).toMatch(/^\d{4}\/\d{3}$/);
    expect(result.get('SYSVOLUME')).toBe('??????');
  });

  it('describes a folder, and counts its members only with DIRECTORY', async () => {
    mkdirSync(at('lib', 'sub'), { recursive: true });
    for (const name of ['a', 'b', '.hidden']) put(join('lib', name), 'x');
    expect((await variables('lib')).get('SYSMEMBERS')).toBe('?????');
    const result = await variables("'lib' DIRECTORY NORECALL VOLUME(X)");
    expect([result.rc, result.get('SYSDSORG'), result.get('SYSMEMBERS')]).toEqual([0, 'PO', '2']);
    await allocate('F(L) DA(lib(a)) SHR');
    expect((await variables('l FILE')).get('SYSDSNAME')).toBe(at('lib'));
  });

  it.each([
    ['', '29'], ['none.txt', '5'], ['TOOLONGNAME FILE', '28'], ['NOTALLOC FILE', '2'], ['a.txt WHATEVER', '1'], ["'a.txt", '1'],
  ])('fails for "%s" with reason %s', async (operands, reason) => {
    const result = await variables(operands);
    expect([result.rc, result.get('SYSREASON')]).toEqual([16, reason]);
    expect(result.get('SYSMSGLVL1')).not.toBe('');
    expect(result.get('SYSDSNAME')).toBeUndefined();
  });
});

describe('DELETE', () => {
  it('removes one file or member and says which', async () => {
    mkdirSync(at('lib'));
    for (const name of ['a.txt', 'b.txt', join('lib', 'm.txt'), join('lib', 'n.txt')]) put(name, 'x');
    expect(await sets.delete('a.txt PURGE')).toEqual({ rc: 0, lines: [{ kind: 'information', text: `${at('a.txt')} was deleted` }] });
    expect((await sets.delete("'lib(m)'")).rc).toBe(12);
    expect((await sets.delete("'lib(m.txt)'")).rc).toBe(0);
    expect([names(), names(at('lib'))]).toEqual([['b.txt', 'lib'], ['n.txt']]);
  });

  it('gives 8 for what does not exist', async () => {
    mkdirSync(at('lib'));
    expect((await sets.delete('none.txt')).rc).toBe(8);
    expect((await sets.delete('lib(none)')).rc).toBe(8);
    expect(existsSync(at('lib'))).toBe(true);
  });

  it('removes a folder only when it is empty', async () => {
    mkdirSync(at('empty'));
    mkdirSync(at('full'));
    put(join('full', 'a'), 'x');
    expect((await sets.delete('empty')).rc).toBe(0);
    expect(text(await sets.delete('full'))).toMatch(/files in it/);
    expect(existsSync(at('full', 'a'))).toBe(true);
    expect((await sets.delete(`'${root}'`)).rc).toBe(12);
    expect(existsSync(root)).toBe(true);
  });

  it.each(['*', 'a.*', 'lib(*)', '(a.txt b.txt)', 'a.txt NOSCRATCH', 'a.txt b.txt', 'a.txt FILE(X)', ''])('refuses "%s"', async (operands) => {
    for (const name of ['a.txt', 'b.txt']) put(name, 'x');
    mkdirSync(at('lib'));
    put(join('lib', 'm'), 'x');
    expect((await sets.delete(operands)).rc).toBe(12);
    expect([names(), names(at('lib'))]).toEqual([['a.txt', 'b.txt', 'lib'], ['m']]);
  });

  it.skipIf(windows)('follows no link', async () => {
    mkdirSync(join(top, 'elsewhere'));
    writeFileSync(join(top, 'elsewhere', 'a.txt'), 'x');
    symlinkSync(join(top, 'elsewhere'), at('folder'));
    symlinkSync(join(top, 'elsewhere', 'a.txt'), at('link.txt'));
    for (const name of ['link.txt', 'folder', 'folder/a.txt', 'folder(a.txt)']) {
      const result = await sets.delete(name);
      expect(result.rc, name).toBe(12);
      expect(text(result), name).toMatch(/ link /);
    }
    expect(names()).toEqual(['folder', 'link.txt']);
    expect(existsSync(join(top, 'elsewhere', 'a.txt'))).toBe(true);
  });

  it('refuses a file that is open, that the application needs, or that the user keeps', async () => {
    put('a.txt', 'x');
    await allocate('F(A) DA(a.txt) SHR');
    await files.open('A', 'INPUT');
    expect(text(await sets.delete('a.txt'))).toMatch(/open as file A/);
    await files.close('A');
    expect(text(await new DataSets(allocations, makeHost({ busy: () => 'In use' })).delete('a.txt'))).toBe('In use');
    const questions: DeleteQuestion[] = [];
    for (const answer of ['no', undefined] as const) {
      const asking = new DataSets(allocations, makeHost({ confirm: (question) => { questions.push(question); return Promise.resolve(answer); } }));
      expect((await asking.delete('a.txt')).rc).toBe(12);
    }
    expect(questions[0]).toEqual({ path: at('a.txt'), shown: at('a.txt'), folder: false });
    expect(existsSync(at('a.txt'))).toBe(true);
  });

  it('asks once when the user agrees to all', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt']) put(name, 'x');
    let asked = 0;
    const asking = new DataSets(allocations, makeHost({ confirm: () => Promise.resolve(++asked === 1 ? 'yes' : 'all') }));
    for (const name of ['a.txt', 'b.txt', 'c.txt']) expect((await asking.delete(name)).rc).toBe(0);
    expect(asked).toBe(2);
    expect(names()).toEqual([]);
  });

  it('checks again after the question', async () => {
    put('a.txt', 'x');
    const changing = new DataSets(allocations, makeHost({ confirm: () => { appendFileSync(at('a.txt'), 'more'); return Promise.resolve('all'); } }));
    expect(text(await changing.delete('a.txt'))).toMatch(/changed by another program/);
    let busy = false;
    const opening = new DataSets(allocations, makeHost({ busy: () => (busy ? 'In use' : undefined), confirm: () => { busy = true; return Promise.resolve('yes'); } }));
    expect(text(await opening.delete('a.txt'))).toBe('In use');
    expect(read('a.txt')).toBe('xmore');
  });

  it('takes an abort during the question as no', async () => {
    put('a.txt', 'x');
    const abort = new AbortController();
    const asking = new DataSets(allocations, makeHost({ signal: abort.signal, confirm: () => new Promise(() => { abort.abort(); }) }));
    expect((await asking.delete('a.txt')).rc).toBe(12);
    expect(existsSync(at('a.txt'))).toBe(true);
  });

  it('does not delete the current folder', async () => {
    const result = await sets.delete(`'${cwd}'`);
    expect(result.rc).toBe(12);
    expect(text(result)).toMatch(/works in/);
    expect(existsSync(cwd)).toBe(true);
  });

  it.skipIf(noPermissions)('refuses a protected file', async () => {
    put('a.txt', 'x');
    chmodSync(at('a.txt'), 0o444);
    expect(text(await sets.delete('a.txt'))).toMatch(/protected/);
    expect(existsSync(at('a.txt'))).toBe(true);
  });
});

describe('RENAME', () => {
  it('renames files and members', async () => {
    mkdirSync(at('lib'));
    put('a.txt', 'a');
    put(join('lib', 'm.txt'), 'm');
    expect((await sets.rename("'a.txt' 'b.txt'")).rc).toBe(0);
    expect((await sets.rename('lib(m.txt) (n)')).rc).toBe(0);
    expect(read('b.txt')).toBe('a');
    expect(names(at('lib'))).toEqual(['n.txt']);
    expect(names()).toEqual(['b.txt', 'lib']);
  });

  it('never replaces a file', async () => {
    put('a.txt', 'a');
    put('b.txt', 'b');
    for (const name of ['b.txt', 'B.TXT']) expect((await sets.rename(`a.txt ${name}`)).rc).toBe(12);
    expect([read('a.txt'), read('b.txt')]).toEqual(['a', 'b']);
  });

  it('can change only the case', async () => {
    put('a.txt', 'a');
    expect((await sets.rename('a.txt A.TXT')).rc).toBe(0);
    expect(names()).toEqual(['A.TXT']);
    expect(read('A.TXT')).toBe('a');
  });

  it.each(['a.txt', 'a.txt a.txt', 'none.txt x.txt', 'a.txt none/x.txt', '*.txt *.old', 'a.txt x.txt ALIAS', 'lib lib2', 'a.txt (x)'])('refuses "%s"', async (operands) => {
    put('a.txt', 'a');
    mkdirSync(at('lib'));
    expect((await sets.rename(operands)).rc).toBe(12);
    expect(names()).toEqual(['a.txt', 'lib']);
  });

  it.skipIf(windows)('refuses links on both sides', async () => {
    mkdirSync(join(top, 'elsewhere'));
    put('a.txt', 'a');
    symlinkSync(join(top, 'elsewhere'), at('folder'));
    symlinkSync(at('a.txt'), at('link.txt'));
    expect((await sets.rename('link.txt x.txt')).rc).toBe(12);
    expect((await sets.rename('a.txt folder/a.txt')).rc).toBe(12);
    expect(names()).toEqual(['a.txt', 'folder', 'link.txt']);
    expect(names(join(top, 'elsewhere'))).toEqual([]);
  });
});

describe('LISTDS and the interface of the engine', () => {
  it('lists a folder with its members', async () => {
    mkdirSync(at('lib'));
    for (const name of ['b', 'a']) put(join('lib', name), 'x');
    await allocate('F(L) DA(lib) SHR');
    const result = await sets.listds('lib MEMBERS STATUS HISTORY');
    expect(result.rc).toBe(0);
    const lines = result.lines.map((line) => line.text);
    expect(lines[0]).toBe(at('lib'));
    expect(lines.slice(lines.indexOf('--MEMBERS--'))).toEqual(['--MEMBERS--', '  a', '  b']);
    expect(lines).toContain('  L        SHR');
  });

  it('goes on after a name that fails', async () => {
    put('a.txt', 'abc\n');
    const result = await sets.listds('(none.txt a.txt)');
    expect(result.rc).toBe(12);
    expect(result.lines[0]?.kind).toBe('error');
    expect(text(result)).toMatch(/V {5}3 /);
    expect((await sets.listds('a.txt MEMBERS')).rc).toBe(12);
    expect((await sets.listds('a.txt LEVEL')).rc).toBe(12);
  });

  it('shows information only with messages, but errors always', async () => {
    const shown: string[] = [];
    const run = (name: 'DELETE' | 'ALLOCATE', operands: string, messages: boolean): Promise<number> => sets.command({
      name, operands, messages, prompt: false, show: (line) => { shown.push(line); }, ask: () => Promise.resolve(undefined),
    });
    expect(await run('ALLOCATE', 'F(N) DA(new.txt) NEW', false)).toBe(0);
    expect(shown).toEqual([]);
    expect(await run('DELETE', 'none.txt', false)).toBe(8);
    expect(shown).toHaveLength(1);
    expect(await run('DELETE', 'new.txt', true)).toBe(0);
    expect(shown[1]).toBe(`${at('new.txt')} was deleted`);
  });
});

describe('names that only seem to fit', () => {
  it('changes no member that was found by a guessed extension, but reads it', async () => {
    mkdirSync(at('lib'));
    put(join('lib', 'report.pdf'), 'text\n');
    expect(sets.sysdsn('lib(report)')).toBe('OK');
    await allocate('F(R) DA(lib(report)) SHR');
    await files.open('R', 'INPUT');
    expect(await files.get('R')).toBe('text');
    await files.close('R');
    for (const mode of ['OUTPUT', 'UPDATE'] as const) {
      const error = await failure(files.open('R', mode));
      expect(error.code).toBe(348);
      expect(error.reason).toMatch(/report\.pdf$/);
    }
    for (const result of [await sets.delete('lib(report)'), await sets.rename('lib(report) (other)')]) {
      expect(result.rc).toBe(12);
      expect(text(result)).toMatch(/report\.pdf$/);
    }
    expect(names(at('lib'))).toEqual(['report.pdf']);
    expect((await sets.delete('lib(REPORT.PDF)')).rc).toBe(0);
  });

  it('guesses no extension for a member that has one', async () => {
    mkdirSync(at('lib'));
    put(join('lib', 'notes.txt.bak'), 'x');
    expect(sets.sysdsn('lib(notes.txt)')).toBe('MEMBER NOT FOUND');
    expect((await sets.delete('lib(notes.txt)')).rc).toBe(8);
  });

  it('changes a member with the usual extension', async () => {
    mkdirSync(at('jcl'));
    put(join('jcl', 'job.jcl'), 'old\n');
    await allocate('F(J) DA(JCL(JOB)) SHR');
    await files.open('J', 'OUTPUT');
    await files.put('J', 'new');
    await files.close('J');
    expect(read(join('jcl', 'job.jcl'))).toBe('new\n');
    expect(names(at('jcl'))).toEqual(['job.jcl']);
  });

  it('takes other letters for the same only when all is in upper case', async () => {
    put('ma\u00dfe.txt', 'x\n');
    expect((await sets.delete('masse.txt')).rc).not.toBe(0);
    if ((await sets.allocate('F(M) DA(masse.txt) SHR')).rc === 0) expect(await code(files.open('M', 'OUTPUT'))).toBe(348);
    expect(names().map((name) => name.normalize('NFC'))).toEqual(['ma\u00dfe.txt']);
    expect((await sets.delete('MASSE.TXT')).rc).toBe(0);
    expect(names()).toEqual([]);
  });

  it('does not put text over binary data', async () => {
    put('photo.bin', 'a\0b');
    await allocate('F(P) DA(photo.bin) OLD');
    expect(await code(files.open('P', 'OUTPUT'))).toBe(348);
    expect(read('photo.bin')).toBe('a\0b');
    expect(temps()).toEqual([]);
  });

  it.each(["' a.txt'", "'a.txt '", "'\"a.txt\"'", "'lib( m)'", "'''a.txt'''"])('refuses %s', async (name) => {
    put('a.txt', 'x');
    expect(sets.sysdsn(name)).toBe(`INVALID DATASET NAME, ${name}`);
    expect((await sets.delete(name)).rc).toBe(12);
    expect(existsSync(at('a.txt'))).toBe(true);
  });

  it('prefers the library for a quoted name, and the current folder for an unquoted one', async () => {
    mkdirSync(join(root, 'a'));
    writeFileSync(join(root, 'a', 'txt'), 'library\n');
    put('a.txt', 'folder\n');
    await allocate("F(Q) DA('a.txt') SHR");
    await allocate('F(U) DA(a.txt) SHR');
    await files.open('Q', 'INPUT');
    await files.open('U', 'INPUT');
    expect([await files.get('Q'), await files.get('U')]).toEqual(['library', 'folder']);
    await files.closeAll();
    expect((await sets.delete("'a.txt'")).rc).toBe(0);
    expect(names()).toEqual(['a.txt']);
    expect(names(join(root, 'a'))).toEqual([]);
  });
});

describe('a failed ALLOCATE', () => {
  it.each(['F(X) DA(none.txt) SHR REUSE', 'F(X) DA(none.txt) SHR', 'F(X) DA(b.txt) SHR', 'F(X) DA(b.txt) WHATEVER', 'F(X) ?? DA(b.txt)'])('never leaves the old file for OPENFILE: %s', async (operands) => {
    put('a.txt', 'a\n');
    put('b.txt', 'b\n');
    await allocate('F(X) DA(a.txt) SHR');
    expect((await sets.allocate(operands)).rc).toBe(12);
    expect(await code(files.open('X', 'OUTPUT'))).toBe(348);
    expect([read('a.txt'), read('b.txt')]).toEqual(['a\n', 'b\n']);
    await allocate('F(X) DA(b.txt) SHR REUSE');
    await files.open('X', 'INPUT');
    expect(await files.get('X')).toBe('b');
  });

  it.each(['FIL(X) DA(none.txt) SHR', 'F(X DA(b.txt) SHR', 'F(X,) DA(none.txt) SHR', "F('X') DA(b.txt) SHR", 'DA(b.txt) SHR', ''])('blocks the name also when it is not certain: "%s"', async (operands) => {
    for (const name of ['a.txt', 'b.txt']) put(name, 'old\n');
    await allocate('F(X) DA(a.txt) SHR');
    expect((await sets.allocate(operands)).rc).toBe(12);
    expect(await code(files.open('X', 'OUTPUT'))).toBe(348);
    await allocate('FIL(X) DA(b.txt) SHR REUSE');
    await files.open('X', 'INPUT');
    expect(await files.get('X')).toBe('old');
  });

  it('repeats an ALLOCATE only when it is still true', async () => {
    mkdirSync(at('lib'));
    await allocate('F(N) DA(n.txt) NEW');
    expect(text(await sets.allocate('F(N) DA(n.txt) NEW'))).toMatch(/already exists/);
    expect(allocations.get('N')).toBeUndefined();
    await allocate('F(M) DA(m.txt) MOD');
    await allocate('F(M) DA(m.txt) MOD');
    rmSync(at('m.txt'));
    await allocate('F(M) DA(m.txt) MOD');
    expect(existsSync(at('m.txt'))).toBe(true);
    await allocate('F(L) DA(lib(new)) SHR');
    await allocate('F(L) DA(lib(new)) SHR');
    expect(allocations.get('L')?.missing).toBe(true);
    put('s.txt', 'x');
    await allocate('F(S) DA(s.txt) SHR');
    rmSync(at('s.txt'));
    expect((await sets.allocate('F(S) DA(s.txt) SHR')).rc).toBe(12);
  });

  it('frees a data set whose file is gone', async () => {
    put('a.txt', 'x');
    await allocate("F(X) DA('a.txt') SHR");
    rmSync(at('a.txt'));
    expect((await sets.free("DA('a.txt')")).rc).toBe(0);
    expect(allocations.list()).toEqual([]);
  });

  it('creates nothing after an abort', async () => {
    const stopped = new DataSets(allocations, makeHost({ signal: AbortSignal.abort() }));
    expect((await stopped.allocate('F(X) DA(new.txt) NEW')).rc).toBe(12);
    expect(names()).toEqual([]);
  });
});

describe('a CLIST that fails', () => {
  it('keeps a file with contents and puts the new records next to it', async () => {
    put('report.txt', 'old\n');
    put('report.new.txt', 'taken');
    await allocate('F(R) DA(report.txt) OLD');
    await files.open('R', 'OUTPUT');
    await files.put('R', 'half');
    const error = await failure(files.closeAll(true));
    expect(error.code).toBe(348);
    expect(error.reason).toContain(at('report.new2.txt'));
    expect([read('report.txt'), read('report.new.txt'), read('report.new2.txt')]).toEqual(['old\n', 'taken', 'half\n']);
    expect(temps()).toEqual([]);
  });

  it('keeps a file with contents when nothing was written', async () => {
    put('report.txt', 'old\n');
    await allocate('F(R) DA(report.txt) OLD');
    await files.open('R', 'OUTPUT');
    await failure(files.closeAll(true));
    expect(names()).toEqual(['report.txt']);
    expect(read('report.txt')).toBe('old\n');
  });

  it('saves UPDATE, MOD and files that were new or empty', async () => {
    for (const name of ['update.txt', 'mod.txt']) put(name, 'old\n');
    put('empty.txt', '');
    mkdirSync(at('lib'));
    await allocate('F(U) DA(update.txt) OLD');
    await allocate('F(M) DA(mod.txt) MOD');
    await allocate('F(E) DA(empty.txt) OLD');
    await allocate('F(N) DA(lib(member)) SHR');
    await files.open('U', 'UPDATE');
    await files.get('U');
    for (const file of ['M', 'E', 'N']) await files.open(file, 'OUTPUT');
    for (const file of ['U', 'M', 'E', 'N']) await files.put(file, 'new');
    await files.closeAll(true);
    expect([read('update.txt'), read('mod.txt'), read('empty.txt'), read(join('lib', 'member'))]).toEqual(['new\n', 'old\nnew\n', `new${EOL}`, `new${EOL}`]);
  });
});

describe('changes at the wrong moment', () => {
  it('asks the editor again at CLOSFILE, and takes a name for the records that nobody needs', async () => {
    put('a.txt', 'old\n');
    let open = false;
    const needed = [at('a.txt'), at('a.new.txt')];
    sets = new DataSets(allocations, makeHost({
      busy: (path) => (open && needed.includes(path) ? 'It has unsaved changes.' : undefined), protectedPaths: [at('a.new2.txt')],
    }));
    files = sets.files();
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.put('A', 'new');
    open = true;
    expect((await failure(files.close('A'))).reason).toMatch(/was not changed.*unsaved changes\. .*a\.new3\.txt$/);
    expect(names()).toEqual(['a.new3.txt', 'a.txt']);
    expect([read('a.txt'), read('a.new3.txt')]).toEqual(['old\n', 'new\n']);
  });

  it('asks the editor about new files', async () => {
    mkdirSync(at('lib'));
    put('a.txt', 'x');
    const asked: string[] = [];
    sets = new DataSets(allocations, makeHost({ busy: (path) => { asked.push(path); return path.endsWith('a.txt') ? undefined : 'In use'; } }));
    files = sets.files();
    expect((await sets.allocate('F(N) DA(new.txt) NEW')).rc).toBe(12);
    await allocate('F(M) DA(lib(member)) SHR');
    expect(await code(files.open('M', 'OUTPUT'))).toBe(348);
    expect((await sets.rename('a.txt b.txt')).rc).toBe(12);
    expect(asked).toEqual([at('new.txt'), at('lib', 'member'), at('a.txt'), at('b.txt')]);
    expect(names()).toEqual(['a.txt', 'lib']);
  });

  it('has one writer in all screens', async () => {
    put('a.txt', 'old\n');
    await allocate('F(A) DA(a.txt) SHR');
    const others = new Allocations();
    const screen = new DataSets(others, makeHost());
    expect(others.get('A')).toBeUndefined();
    await screen.allocate('F(A) DA(a.txt) SHR');
    const second = screen.files();
    await files.open('A', 'OUTPUT');
    expect((await failure(second.open('A', 'OUTPUT'))).reason).toMatch(/another screen/);
    expect(text(await screen.delete('a.txt'))).toMatch(/another screen/);
    await files.close('A');
    await second.open('A', 'OUTPUT');
    await second.closeAll();
  });

  it.skipIf(noPermissions)('keeps the old file when it cannot be replaced', async () => {
    put('a.txt', 'old\n');
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.put('A', 'new');
    chmodSync(cwd, 0o555);
    try {
      expect((await failure(files.close('A'))).reason).toMatch(/was not changed.*permission/);
      expect(read('a.txt')).toBe('old\n');
      expect(allocations.isOpen('A')).toBe(false);
    } finally {
      chmodSync(cwd, 0o755);
    }
  });

  it('removes old temporary files, but not young ones or others', async () => {
    put('a.txt', 'old\n');
    const [old, young, other] = ['.0123456789abcdef.ispf.tmp', '.fedcba9876543210.ispf.tmp', '.mine.ispf.tmp'] as const;
    for (const name of [old, young, other]) put(name, 'x');
    for (const name of [old, other]) utimesSync(at(name), 1000, 1000);
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'OUTPUT');
    await files.close('A');
    expect(temps()).toEqual([young, other].sort());
  });
});

describe('details', () => {
  it('updates records exactly at the border of two parts', async () => {
    // CR is the last byte of the first part and LF the first one of the second; then an é is cut in two.
    const content = `${'x'.repeat(65_535)}\r\n${'y'.repeat(65_534)}\u00e9z\r\nlast`;
    put('a.txt', content);
    expect(Buffer.from(content).indexOf('\n')).toBe(65_536);
    expect(Buffer.from(content).indexOf('\u00e9')).toBe(131_071);
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'UPDATE');
    expect(await files.get('A')).toBe('x'.repeat(65_535));
    await files.put('A', '\u00fcber');
    expect(await files.get('A')).toBe(`${'y'.repeat(65_534)}\u00e9z`);
    await files.put('A', '\ud83d\ude00');
    expect(await files.get('A')).toBe('last');
    await files.close('A');
    expect(read('a.txt')).toBe('\u00fcber\r\n\ud83d\ude00\r\nlast');
  });

  it('refuses a record that ends with a carriage return', async () => {
    put('a.txt', 'old\n');
    await allocate('F(A) DA(a.txt) OLD');
    await files.open('A', 'OUTPUT');
    expect(await code(files.put('A', 'x\r'))).toBe(348);
    await files.put('A', 'x\ry');
    await files.close('A');
    expect(read('a.txt')).toBe('x\ry\n');
  });

  it('keeps the extension of a member in RENAME', async () => {
    mkdirSync(at('jcl'));
    for (const name of ['a.txt', 'b.jcl', 'c']) put(join('jcl', name), 'x');
    expect((await sets.rename('jcl(a.txt) (A2)')).rc).toBe(0);
    expect((await sets.rename('jcl(b) jcl(b2)')).rc).toBe(0);
    expect((await sets.rename('jcl(c) (c2)')).rc).toBe(0);
    expect(names(at('jcl'))).toEqual(['A2.txt', 'b2.jcl', 'c2']);
  });
});

describe('protected files', () => {
  it('cannot be created, changed, renamed or deleted, but read', async () => {
    mkdirSync(at('settings', 'deep'), { recursive: true });
    mkdirSync(at('empty'));
    for (const name of ['helper', join('settings', 'deep', 'x.json'), 'settings.txt', 'a.txt']) put(name, 'old\n');
    if (!windows) symlinkSync(at('helper'), at('alias'));
    sets = new DataSets(allocations, makeHost({ protectedPaths: ['', at(windows ? 'helper' : 'alias'), at('settings'), at('empty'), at('later')] }));
    files = sets.files();
    await allocate('F(H) DA(helper) SHR');
    await allocate('F(X) DA(settings/deep/x.json) SHR');
    for (const file of ['H', 'X']) {
      await files.open(file, 'INPUT');
      expect(await files.get(file)).toBe('old');
      await files.close(file);
      for (const mode of ['OUTPUT', 'UPDATE'] as const) expect((await failure(files.open(file, mode))).reason).toMatch(/cannot change it/);
    }
    for (const operands of ['helper', 'settings/deep/x.json', 'empty']) expect(text(await sets.delete(operands)), operands).toMatch(/cannot change it/);
    for (const operands of ['helper other', 'a.txt settings/a.txt', 'a.txt LATER']) expect(text(await sets.rename(operands)), operands).toMatch(/cannot change it/);
    for (const operands of ['helper) MOD', 'settings/new) NEW', 'settings/new) MOD', 'later) NEW']) expect(text(await sets.allocate(`F(N) DA(${operands}`)), operands).toMatch(/cannot change it/);
    expect(names(at('settings'))).toEqual(['deep']);
    expect(existsSync(at('later'))).toBe(false);
    expect([read('helper'), read('a.txt')]).toEqual(['old\n', 'old\n']);
    // Only the start of the name is the same, so it is another file. A blank path protects nothing.
    expect((await sets.delete('settings.txt')).rc).toBe(0);
  });
  it.skipIf(windows)('protects the missing target of a link', async () => {
    mkdirSync(at('real'));
    symlinkSync(join('real', 'helper'), at('link'));
    symlinkSync(at('nowhere'), at('folder'));
    sets = new DataSets(allocations, makeHost({ protectedPaths: [at('link'), at('folder', 'x')] }));
    for (const name of ['real/helper', 'nowhere']) expect(text(await sets.allocate(`F(N) DA(${name}) NEW`)), name).toMatch(/cannot change it/);
    expect([names(at('real')), existsSync(at('nowhere'))]).toEqual([[], false]);
  });

  it('refuses a file in the place of a folder that a protected path needs', async () => {
    sets = new DataSets(allocations, makeHost({ protectedPaths: [at('settings', 'deep', 'x.json')] }));
    expect(text(await sets.allocate('F(N) DA(settings) NEW'))).toMatch(/cannot change it/);
    expect(names()).toEqual([]);
  });

  /** The other real path that macOS has for a file of the user. */
  const other = (path: string): string => `/System/Volumes/Data${path}`;
  it.skipIf(platform() !== 'darwin')('knows a file by its other path on macOS', async (context) => {
    if (!existsSync(other(cwd))) context.skip();
    expect(text(await sets.delete(`'${other(cwd)}'`))).toMatch(/works in/);
    put('helper', 'old\n');
    expect(await fileId(other(at('helper')))).toBe(await fileId(at('helper')));
    expect(await fileId(other(at('later')))).toBe(await fileId(at('later')));
    sets = new DataSets(allocations, makeHost({ protectedPaths: [at('helper'), at('later')] }));
    files = sets.files();
    await allocate(`F(H) DA('${other(at('helper'))}') SHR`);
    expect((await failure(files.open('H', 'OUTPUT'))).reason).toMatch(/cannot change it/);
    expect(text(await sets.delete(`'${other(at('helper'))}'`))).toMatch(/cannot change it/);
    for (const name of ['later', 'LATER']) expect(text(await sets.allocate(`F(N) DA('${other(at(name))}') NEW`))).toMatch(/cannot change it/);

    sets = new DataSets(allocations, makeHost());
    files = sets.files();
    put('a.txt', 'old\n');
    await allocate('F(A) DA(a.txt) SHR');
    await allocate(`F(B) DA('${other(at('a.txt'))}') SHR`);
    await files.open('A', 'OUTPUT');
    expect((await failure(files.open('B', 'OUTPUT'))).reason).toMatch(/already open for writing/);
    expect(text(await sets.delete(`'${other(at('a.txt'))}'`))).toMatch(/open as file A/);
  });
});
