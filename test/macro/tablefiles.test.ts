import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TableFiles, type TableFolders } from '../../packages/macro/src/tablefiles.ts';
import type { Table } from '../../packages/macro/src/tables.ts';

/** Runs before a file operation of the module, to change files at that moment or to make it fail. */
type Hook = (call: 'open' | 'link' | 'rename', from: string, to: string) => void;
const hooks = vi.hoisted((): { before?: Hook } => ({}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      hooks.before?.('open', String(args[0]), '');
      return real.open(...args);
    },
    link: async (...args: Parameters<typeof real.link>) => {
      hooks.before?.('link', String(args[0]), String(args[1]));
      return real.link(...args);
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      hooks.before?.('rename', String(args[0]), String(args[1]));
      return real.rename(...args);
    },
  };
});
const fail = (code: string): never => {
  throw Object.assign(new Error(`${code}: made by the test`), { code });
};

const windows = process.platform === 'win32';
/** Root ignores permissions, so a test cannot make a write fail with them. */
const protects = !windows && process.getuid?.() !== 0;
const vars = (values: Readonly<Record<string, string>>): Map<string, string> => new Map(Object.entries(values));

let root: string;
let user: string;
let project: string;
let folders: TableFolders;
let files: TableFiles;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ispf-tables-'));
  user = join(root, 'user');
  project = join(root, 'project');
  mkdirSync(user);
  mkdirSync(project);
  folders = { input: [user, project], output: user };
  files = new TableFiles();
});
afterEach(() => {
  hooks.before = undefined;
  for (const child of children.splice(0)) child.kill('SIGKILL');
  chmodSync(user, 0o755);
  rmSync(root, { recursive: true, force: true });
});

const fileOf = (name: string, folder = user): string => join(folder, `${name}.ispt`);
const lockOf = (name: string, folder = user): string => `${fileOf(name, folder)}.lock`;
/** Adds a row at the end. TBADD alone adds it after the current row, which is the top after TBOPEN. */
const add = (table: Table, K: string, V = ''): void => {
  table.tbbottom();
  expect(table.tbadd(vars({ K, V })).rc).toBe(0);
};
const keysOf = (table: Table): string[] => Array.from({ length: table.rowCount }, (_, i) => table.row(i + 1)?.keys.get('K') ?? '');
/** Creates a table with these keys, open for WRITE. */
async function create(name: string, keys: readonly string[] = [], where = folders, by = files): Promise<Table> {
  const { rc, table } = await by.create(name, where, { keys: ['K'], names: ['V'] });
  expect(rc).toBe(0);
  for (const key of keys) add(table!, key);
  return table!;
}
/** Puts a table in a folder, and closes it. */
async function store(name: string, keys: readonly string[], folder = user): Promise<void> {
  const other = new TableFiles();
  await create(name, keys, { input: [folder], output: folder }, other);
  expect((await other.close(name, folder)).rc).toBe(0);
}
const onDisk = async (name: string, folder = user): Promise<string[]> => {
  const { table } = await new TableFiles().read(name, { input: [folder] });
  return keysOf(table!);
};

// ------------------------------------------------------------- other processes

let programs: string;
/** The lock file of a process that was killed on this computer. */
let deadLock: string;
const children: ChildProcess[] = [];

/** An editor that opens table T for WRITE, waits, and then adds a row and closes the table. */
interface Editor { readonly rc: number; readonly child: ChildProcess; finish: () => Promise<number> }
async function editor(key: string, folder = user): Promise<Editor> {
  const child = spawn(process.execPath, [join(programs, 'editor.mjs'), folder, key], { stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  let output = '';
  const ended = new Promise<void>((done) => child.on('close', () => done()));
  const rc = await new Promise<number>((done, failed) => {
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString();
      if (output.includes('\n')) done(Number(output.split('\n')[0]));
    });
    void ended.then(() => failed(new Error('The other editor ended too early')));
  });
  return { rc, child, finish: async () => {
    child.stdin.end();
    await ended;
    return Number(output.split('\n')[1]);
  } };
}
beforeAll(async () => {
  programs = mkdtempSync(join(tmpdir(), 'ispf-programs-'));
  buildSync({ entryPoints: [resolve('packages/macro/src/tablefiles.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(programs, 'tablefiles.mjs') });
  writeFileSync(join(programs, 'editor.mjs'), `
import { TableFiles } from './tablefiles.mjs';
const [, , folder, key] = process.argv;
const files = new TableFiles();
const { rc, table } = await files.open('T', { input: [folder], output: folder });
console.log(rc);
for await (const _ of process.stdin);
if (rc === 0) {
  table.tbbottom(); table.tbadd(new Map([['K', key]]));
  console.log((await files.close('T', folder)).rc);
}
`);
  await store('T', [], programs);
  const { rc, child } = await editor('X', programs);
  expect(rc).toBe(0);
  const ended = new Promise((done) => child.on('close', done));
  child.kill('SIGKILL');
  await ended;
  deadLock = readFileSync(lockOf('T', programs), 'utf8');
});
afterAll(() => rmSync(programs, { recursive: true, force: true }));
const lockWith = (changes: object): string => JSON.stringify({ ...(JSON.parse(deadLock) as object), ...changes });
/** Makes a file older by some seconds. */
const age = (path: string, seconds: number): void => {
  const time = Date.now() / 1000 - seconds;
  utimesSync(path, time, time);
};

describe('open and close', () => {
  it('saves a table and reads it again', async () => {
    const table = await create('telbook', ['A', 'B']);
    expect(existsSync(fileOf('TELBOOK'))).toBe(false);
    expect(existsSync(lockOf('TELBOOK'))).toBe(true);
    expect(table.changed).toBe(true);
    expect(await files.close('TELBOOK', user)).toMatchObject({ rc: 0, closed: true, path: expect.stringContaining('TELBOOK.ispt') as string });
    expect(files.tables.get('TELBOOK')).toBeUndefined();
    // No temporary file and no lock stays behind.
    expect(readdirSync(user)).toEqual(['TELBOOK.ispt']);

    const opened = await files.open('TelBook', folders);
    expect(opened).toMatchObject({ rc: 0, bytes: statSync(fileOf('TELBOOK')).size });
    expect(opened.table?.position).toBe(0);
    expect(opened.table?.changed).toBe(false);
    expect(keysOf(opened.table!)).toEqual(['A', 'B']);
  });
  it('marks the file format', async () => {
    await store('T', ['A']);
    expect(JSON.parse(readFileSync(fileOf('T'), 'utf8'))).toMatchObject({ format: 'ispf-table', version: 1, keys: ['K'], names: ['V'], rows: [{ v: ['A', ''] }] });
  });
  it('gives RC 8 for a missing table and a missing folder', async () => {
    expect((await files.open('NONE', folders)).rc).toBe(8);
    const missing = join(root, 'missing');
    expect((await files.open('NONE', { input: [missing], output: missing })).rc).toBe(8);
    expect(existsSync(missing)).toBe(false);
  });
  it('gives RC 12 for a table that is not open, and for one that is open already', async () => {
    for (const result of [files.save('T', user), files.close('T', user), files.end('T')]) expect((await result).rc).toBe(12);
    await create('T');
    expect((await files.open('T', folders)).rc).toBe(12);
  });
  it('gives RC 16 without libraries', async () => {
    const none: TableFolders = { input: ['', ' '] };
    expect((await files.open('T', none)).rc).toBe(16);
    expect((await files.create('T', none)).rc).toBe(16);
    expect((await files.exists('T', none)).rc).toBe(16);
    expect((await files.erase('T', undefined)).rc).toBe(16);
    await create('T');
    expect((await files.save('T', undefined)).rc).toBe(16);
    expect((await files.close('T', undefined))).toMatchObject({ rc: 16, closed: false });
    expect(files.tables.get('T')).toBeDefined();
  });
  it('reads from left to right and writes to the output folder', async () => {
    await store('T', ['P'], project);
    const { table } = await files.open('T', folders);
    add(table!, 'Q');
    expect((await files.close('T', user)).rc).toBe(0);
    expect(await onDisk('T', project)).toEqual(['P']);
    expect(await onDisk('T')).toEqual(['P', 'Q']);
    expect(keysOf((await files.open('T', folders)).table!)).toEqual(['P', 'Q']);
  });
  it('tells which file a save will write', async () => {
    await store('T', ['P'], project);
    expect((await files.open('T', folders)).target).toMatchObject({ own: false, exists: false });
    await files.end('T');
    await store('T', ['U']);
    expect((await files.open('T', folders)).target).toMatchObject({ own: true, exists: true });
    await files.end('T');
    expect((await files.open('T', { input: [project], output: user })).target).toMatchObject({ own: false, exists: true });
  });
  it('saves to the library that the table came from', async () => {
    await store('T', ['A'], project);
    const library: TableFolders = { input: [project], output: user };
    const { table } = await files.open('T', library);
    add(table!, 'B');
    expect((await files.save('T', project, { library: true })).rc).toBe(0);
    expect(table!.changed).toBe(false);
    add(table!, 'C');
    expect((await files.close('T', project, { library: true })).rc).toBe(0);
    expect(await onDisk('T', project)).toEqual(['A', 'B', 'C']);

    const created = await files.create('T', library, { keys: ['K'], names: ['V'], replace: true });
    expect(created.rc).toBe(4);
    add(created.table!, 'N');
    expect((await files.save('T', project, { library: true })).rc).toBe(0);
    expect((await files.close('T', project, { library: true })).rc).toBe(0);
    expect(await onDisk('T', project)).toEqual(['N']);
    expect(existsSync(fileOf('T'))).toBe(false);
  });
  it('creates a missing output folder', async () => {
    const deep = join(root, 'a', 'b');
    await create('T', ['A']);
    expect((await files.save('T', deep)).rc).toBe(0);
    expect(await onDisk('T', deep)).toEqual(['A']);
  });
  it('does not save a NOWRITE table', async () => {
    await store('T', ['A']);
    const before = readFileSync(fileOf('T'), 'utf8');
    const { table } = await files.open('T', folders, { write: false });
    expect(existsSync(lockOf('T'))).toBe(false);
    add(table!, 'B');
    expect((await files.save('T', user)).rc).toBe(20);
    expect(await files.close('T', user)).toMatchObject({ rc: 0, closed: true });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe(before);
  });
  it('ends a table without saving', async () => {
    await store('T', ['A']);
    add((await files.open('T', folders)).table!, 'B');
    expect(await files.end('T')).toMatchObject({ rc: 0, closed: true });
    expect(await onDisk('T')).toEqual(['A']);
    expect(existsSync(lockOf('T'))).toBe(false);
  });
  it('counts the uses of a shared table', async () => {
    await store('T', ['A']);
    const first = await files.open('T', folders, { share: true });
    const second = await files.open('T', folders, { share: true });
    expect(second.table).toBe(first.table);
    expect((await files.open('T', folders)).rc).toBe(12);
    expect((await files.open('T', folders, { share: true, write: false })).rc).toBe(12);
    add(first.table!, 'B');
    expect(await files.close('T', user)).toMatchObject({ rc: 0, closed: false });
    expect(await onDisk('T')).toEqual(['A', 'B']);
    add(first.table!, 'C');
    expect(await files.end('T')).toMatchObject({ rc: 0, closed: true });
    expect(await onDisk('T')).toEqual(['A', 'B']);
  });
});

describe('create', () => {
  it('needs REPLACE when the table exists', async () => {
    await store('T', ['A']);
    expect((await files.create('T', folders)).rc).toBe(8);
    expect(existsSync(lockOf('T'))).toBe(false);
    const { rc, table } = await files.create('T', folders, { keys: ['K'], names: ['V'], replace: true });
    expect(rc).toBe(4);
    expect(await onDisk('T')).toEqual(['A']);
    add(table!, 'B');
    expect((await files.save('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['B']);
  });
  it('sees a table that only the output folder has', async () => {
    await store('T', ['A']);
    expect((await files.create('T', { input: [project], output: user })).rc).toBe(8);
  });
  it('sees a table that another editor saves just before the lock', async () => {
    await store('T', ['THEIRS'], project);
    const theirs = readFileSync(fileOf('T', project), 'utf8');
    hooks.before = (call, path) => {
      if (call !== 'open' || !path.endsWith('.lock')) return;
      hooks.before = undefined;
      writeFileSync(fileOf('T'), theirs);
    };
    expect((await files.create('T', { input: [user], output: user })).rc).toBe(8);
    expect(hooks.before).toBeUndefined();
    expect(files.tables.get('T')).toBeUndefined();
    expect(readdirSync(user)).toEqual(['T.ispt']);
    expect(await onDisk('T')).toEqual(['THEIRS']);
  });
  it('keeps the lock when it replaces an open table', async () => {
    await create('T', ['OLD']);
    expect((await files.create('T', folders, { keys: ['K'], names: ['V'], replace: true })).rc).toBe(4);
    expect((await new TableFiles().open('T', folders)).rc).toBe(8);
    expect((await new TableFiles().create('T', folders)).rc).toBe(12);
    expect((await files.end('T')).rc).toBe(0);
    expect(existsSync(lockOf('T'))).toBe(false);
  });
  it('leaves no lock after RC 20', async () => {
    expect((await files.create('T', folders, { keys: ['1BAD'] })).rc).toBe(20);
    expect(existsSync(lockOf('T'))).toBe(false);
  });
  it('touches no file for NOWRITE', async () => {
    await store('T', ['A']);
    expect((await files.create('T', folders, { write: false })).rc).toBe(0);
    expect(readdirSync(user)).toEqual(['T.ispt']);
  });
});

describe('saving', () => {
  it('keeps the order of overlapping saves', async () => {
    const table = await create('T');
    // Another path of the same folder must not get past the queue.
    const alias = windows ? user : join(root, 'alias');
    if (!windows) symlinkSync(user, alias);
    const saves = Array.from({ length: 20 }, (_, i) => {
      add(table, `K${i}`);
      return files.save('T', i % 2 ? user : alias);
    });
    for (const result of await Promise.all(saves)) expect(result.rc).toBe(0);
    expect(await onDisk('T')).toHaveLength(20);
    expect(table.changed).toBe(false);
    expect(readdirSync(user).sort()).toEqual(['T.ispt', 'T.ispt.lock']);
  });
  it('still counts a change during a save as unsaved', async () => {
    const table = await create('T', ['A']);
    const save = files.save('T', user);
    add(table, 'B');
    expect((await save).rc).toBe(0);
    expect(table.changed).toBe(true);
    expect(await onDisk('T')).toEqual(['A']);
    expect((await files.close('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B']);
  });
  it('lets TBOPEN wait for a close', async () => {
    await create('T', ['A']);
    const close = files.close('T', user);
    const open = files.open('T', folders);
    expect((await close).rc).toBe(0);
    expect(keysOf((await open).table!)).toEqual(['A']);
  });
  it('does not write an old save over a newer close', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders, { share: true });
    await files.open('T', folders, { share: true });
    add(table!, 'B');
    const close = files.close('T', user);
    const save = files.save('T', user);
    // The close takes the table when its turn comes, so it has this row, and the save has not.
    add(table!, 'C');
    expect(await close).toMatchObject({ rc: 0, closed: false });
    expect((await save).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B', 'C']);
    expect(table!.changed).toBe(false);
  });
  it('writes a change that is made while a close writes a copy', async () => {
    const table = await create('T', ['A']);
    hooks.before = (call, path) => {
      if (call !== 'open' || !path.endsWith('.tmp')) return;
      hooks.before = undefined;
      add(table, 'B');
    };
    expect(await files.close('T', user, { name: 'COPY' })).toMatchObject({ rc: 0, closed: true });
    expect(await onDisk('COPY')).toEqual(['A', 'B']);
  });
  it('counts a table as unsaved after a save to another LIBRARY', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders);
    add(table!, 'B');
    expect((await files.save('T', join(root, 'other'), { library: true })).rc).toBe(0);
    expect(table!.changed).toBe(true);
    // And a close there still ends.
    expect(await files.close('T', join(root, 'other'), { library: true })).toMatchObject({ rc: 0, closed: true });
  });
  it('counts a table as saved after the output setting changed', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders);
    const other = join(root, 'other');
    add(table!, 'B');
    expect((await files.save('T', other)).rc).toBe(0);
    expect(table!.changed).toBe(false);
    // The folder is one of its own from now on, also for LIBRARY.
    add(table!, 'C');
    expect((await files.save('T', other, { library: true })).rc).toBe(0);
    expect(table!.changed).toBe(false);
    expect(await onDisk('T', other)).toEqual(['A', 'B', 'C']);
  });
  it('reports a table that is in the new output folder already', async () => {
    await store('T', ['THEIRS'], project);
    await create('T', ['A'], { input: [user], output: user });
    expect(await files.save('T', project)).toMatchObject({ rc: 20, conflict: true });
    expect(await onDisk('T', project)).toEqual(['THEIRS']);
  });
  it('replaces a table in another LIBRARY, but notices when that is changed later', async () => {
    await store('T', ['OLD'], project);
    const table = await create('T', ['A'], { input: [user], output: user });
    expect((await files.save('T', project, { library: true })).rc).toBe(0);
    expect(await onDisk('T', project)).toEqual(['A']);
    expect(table.changed).toBe(true);
    writeFileSync(fileOf('T', project), 'theirs');
    expect(await files.save('T', project, { library: true })).toMatchObject({ rc: 20, conflict: true });
    expect(await files.close('T', project, { library: true })).toMatchObject({ rc: 20, conflict: true, closed: false });
    expect(readFileSync(fileOf('T', project), 'utf8')).toBe('theirs');
    expect((await files.save('T', project, { library: true, replace: true })).rc).toBe(0);
  });
  it('does not replace a newer or a locked table in another LIBRARY', async () => {
    const newer = '{"format":"ispf-table","version":2}';
    writeFileSync(fileOf('T', project), newer);
    await create('T', ['A'], { input: [user], output: user });
    expect(await files.save('T', project, { library: true })).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('T', project), 'utf8')).toBe(newer);
    expect(existsSync(lockOf('T', project))).toBe(false);

    rmSync(fileOf('T', project));
    await store('T', ['THEIRS'], project);
    const other = await editor('B', project);
    expect(other.rc).toBe(0);
    const locked = await files.save('T', project, { library: true });
    expect(locked.rc).toBe(20);
    expect(locked.conflict).toBeUndefined();
    expect(locked.long).toContain(String(other.child.pid));
    expect(await onDisk('T', project)).toEqual(['THEIRS']);
  });
  it('writes a shared table once when others go on changing it', async () => {
    await store('T', []);
    const { table } = await files.open('T', folders, { share: true });
    await files.open('T', folders, { share: true });
    let writes = 0;
    // The limit ends the test when the close does not stop by itself.
    hooks.before = (call, path) => {
      if (call === 'open' && path.endsWith('.tmp') && ++writes <= 10) add(table!, `K${writes}`);
    };
    expect(await files.close('T', user)).toMatchObject({ rc: 0, closed: false });
    expect(writes).toBe(1);
    expect(table!.changed).toBe(true);
    // The last user takes everything along.
    expect(await files.close('T', user)).toMatchObject({ rc: 0, closed: true });
    expect(writes).toBe(11);
    expect(await onDisk('T')).toHaveLength(10);
  });
  it('notices a file that appears at the very last moment', async () => {
    await create('T', ['A']);
    let appeared = 0;
    hooks.before = (call, _, to) => {
      if (call !== 'link') return;
      appeared++;
      writeFileSync(to, 'theirs');
    };
    expect(await files.save('T', user)).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe('theirs');
    // NAME may replace it.
    expect((await files.save('T', user, { name: 'COPY' })).rc).toBe(0);
    expect(appeared).toBe(2);
    expect(await onDisk('COPY')).toEqual(['A']);
    expect(readdirSync(user).sort()).toEqual(['COPY.ispt', 'T.ispt', 'T.ispt.lock']);
  });
  it('does not write an old table over a new one of that name', async () => {
    await create('T', ['OLD']);
    const replaced = files.create('T', folders, { keys: ['K'], names: ['V'], replace: true });
    const save = files.save('T', user);
    expect((await replaced).rc).toBe(4);
    expect((await save).rc).toBe(12);
    expect(existsSync(fileOf('T'))).toBe(false);
  });
  it('saves a copy under another name and does not mark the table as saved', async () => {
    await store('COPY', ['X']);
    const table = await create('T', ['A']);
    expect((await files.save('T', user, { name: 'copy' })).rc).toBe(0);
    expect(table.changed).toBe(true);
    expect(existsSync(fileOf('T'))).toBe(false);
    expect(existsSync(lockOf('COPY'))).toBe(false);
    expect(await onDisk('COPY')).toEqual(['A']);
  });
  it('does not replace a copy that is open for WRITE', async () => {
    await create('A', ['1']);
    await create('B', ['2']);
    // Both wait for both names; this must not be a deadlock.
    const results = await Promise.all([files.save('A', user, { name: 'B' }), files.save('B', user, { name: 'A' })]);
    expect(results.map((r) => r.rc)).toEqual([20, 20]);
  });
  it('reports a file that somebody else changed', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders);
    add(table!, 'B');
    const theirs = `${readFileSync(fileOf('T'), 'utf8')}\n`;
    writeFileSync(fileOf('T'), theirs);
    expect(await files.save('T', user)).toMatchObject({ rc: 20, conflict: true });
    expect(await files.close('T', user)).toMatchObject({ rc: 20, conflict: true, closed: false });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe(theirs);
    expect(table!.changed).toBe(true);
    expect((await files.save('T', user, { replace: true })).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B']);
    expect((await files.save('T', user)).rc).toBe(0);
  });
  it('reports a file that appeared after TBCREATE', async () => {
    await create('T', ['A']);
    writeFileSync(fileOf('T'), 'theirs');
    expect(await files.save('T', user)).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe('theirs');
  });
  it('reports a change that keeps the size', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders);
    add(table!, 'B');
    const theirs = readFileSync(fileOf('T'), 'utf8').replace('"A"', '"Z"');
    writeFileSync(fileOf('T'), theirs);
    age(fileOf('T'), 5);
    expect(await files.save('T', user)).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe(theirs);
  });
  it('reports a change that is made while it writes', async () => {
    await store('T', ['A']);
    await files.open('T', folders);
    hooks.before = (call, path) => {
      if (call === 'open' && path.endsWith('.tmp')) writeFileSync(fileOf('T'), 'theirs');
    };
    expect(await files.save('T', user)).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('T'), 'utf8')).toBe('theirs');
    expect(readdirSync(user).sort()).toEqual(['T.ispt', 'T.ispt.lock']);
  });
  it('accepts a touched or restored file with the same contents', async () => {
    await store('T', ['A']);
    const { table } = await files.open('T', folders);
    age(fileOf('T'), 60);
    add(table!, 'B');
    expect((await files.save('T', user)).rc).toBe(0);
    // A new file with the same contents.
    writeFileSync(join(user, 'restored'), readFileSync(fileOf('T')));
    renameSync(join(user, 'restored'), fileOf('T'));
    add(table!, 'C');
    expect((await files.save('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B', 'C']);
  });
  it('does not replace a copy of a newer version unless it is told to', async () => {
    const newer = '{"format":"ispf-table","version":2,"new":true}';
    writeFileSync(fileOf('COPY'), newer);
    await create('T', ['A']);
    expect(await files.save('T', user, { name: 'COPY' })).toMatchObject({ rc: 20, conflict: true });
    expect(readFileSync(fileOf('COPY'), 'utf8')).toBe(newer);
    expect(existsSync(lockOf('COPY'))).toBe(false);
    expect((await files.save('T', user, { name: 'COPY', replace: true })).rc).toBe(0);
    expect(await onDisk('COPY')).toEqual(['A']);
  });
  it('releases the lock of a copy that could not be written', async () => {
    await create('T', ['A']);
    hooks.before = (call, path) => {
      if (call === 'open' && path.endsWith('.tmp')) fail('ENOSPC');
    };
    const failed = await files.save('T', user, { name: 'COPY' });
    expect(failed.rc).toBe(20);
    expect(failed.long).toContain('ENOSPC');
    expect(readdirSync(user)).toEqual(['T.ispt.lock']);
  });
  it('saves a new table on a disk without links', async () => {
    await create('T', ['A']);
    hooks.before = (call) => {
      if (call === 'link') fail('EPERM');
    };
    expect((await files.save('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A']);
  });
  it('keeps the table open when the write of a close fails', async () => {
    await store('T', ['A']);
    const before = readFileSync(fileOf('T'), 'utf8');
    const { table } = await files.open('T', folders);
    add(table!, 'B');
    hooks.before = (call) => {
      if (call === 'rename') fail('EIO');
    };
    const failed = await files.close('T', user);
    hooks.before = undefined;
    expect(failed).toMatchObject({ rc: 20, closed: false });
    expect(failed.long).toContain('EIO');
    expect(files.tables.get('T')).toBe(table);
    expect(readFileSync(fileOf('T'), 'utf8')).toBe(before);
    expect(readdirSync(user).sort()).toEqual(['T.ispt', 'T.ispt.lock']);
    expect(await files.close('T', user)).toMatchObject({ rc: 0, closed: true });
    expect(await onDisk('T')).toEqual(['A', 'B']);
  });
  it('removes old temporary files, and only those', async () => {
    const temp = (digit: string): string => join(user, `.${digit.repeat(16)}.ispt.tmp`);
    for (const path of [temp('a'), temp('b'), join(user, 'mine.tmp')]) writeFileSync(path, '');
    age(temp('a'), 7 * 86_400);
    age(join(user, 'mine.tmp'), 7 * 86_400);
    await store('T', ['A']);
    expect(readdirSync(user).sort()).toEqual([`.${'b'.repeat(16)}.ispt.tmp`, 'T.ispt', 'mine.tmp']);
  });
  it('writes a file again that was deleted', async () => {
    await store('T', ['A']);
    await files.open('T', folders);
    rmSync(fileOf('T'));
    expect((await files.save('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A']);
  });
  it.skipIf(!protects)('leaves the old file intact when the write fails', async () => {
    await store('T', ['A']);
    const before = readFileSync(fileOf('T'), 'utf8');
    const { table } = await files.open('T', folders);
    add(table!, 'B');
    chmodSync(user, 0o555);
    const failed = await files.save('T', user);
    chmodSync(user, 0o755);
    expect(failed.rc).toBe(20);
    expect(failed.long).toContain('EACCES');
    expect(failed.conflict).toBeUndefined();
    expect(readFileSync(fileOf('T'), 'utf8')).toBe(before);
    expect(table!.changed).toBe(true);
    expect(readdirSync(user).sort()).toEqual(['T.ispt', 'T.ispt.lock']);
    expect((await files.save('T', user)).rc).toBe(0);
  });
  it.skipIf(!protects)('respects and keeps permissions', async () => {
    await store('T', ['A']);
    chmodSync(fileOf('T'), 0o640);
    await files.open('T', folders);
    expect((await files.save('T', user)).rc).toBe(0);
    expect(statSync(fileOf('T')).mode & 0o777).toBe(0o640);
    chmodSync(fileOf('T'), 0o440);
    expect((await files.save('T', user)).rc).toBe(20);
  });
});

describe('locks', () => {
  beforeEach(() => store('T', ['A']));
  const openRc = async (): Promise<number> => (await files.open('T', folders)).rc;

  it('gives RC 12 while another process has the table', async () => {
    const other = await editor('B');
    expect(other.rc).toBe(0);
    expect(await openRc()).toBe(12);
    expect((await files.erase('T', user)).rc).toBe(12);
    expect(await files.exists('T', folders)).toMatchObject({ rc: 0, inUse: true });
    expect((await files.open('T', folders, { write: false })).rc).toBe(0);
    await files.end('T');
    expect(await other.finish()).toBe(0);
    const { rc, table } = await files.open('T', folders);
    expect(rc).toBe(0);
    add(table!, 'C');
    expect((await files.close('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B', 'C']);
  });
  it('gives RC 12 for a second TableFiles in the same process', async () => {
    const other = new TableFiles();
    const results = await Promise.all([files.open('T', folders), other.open('T', folders)]);
    expect(results.map((r) => r.rc)).toEqual([0, 12]);
    add(results[0].table!, 'B');
    const [close, open] = await Promise.all([files.close('T', user), other.open('T', folders)]);
    expect([close.rc, open.rc]).toEqual([0, 0]);
    add(open.table!, 'C');
    expect((await other.close('T', user)).rc).toBe(0);
    expect(await onDisk('T')).toEqual(['A', 'B', 'C']);
  });
  it('takes over the lock of a process that is gone', async () => {
    // With our own number, but not one of our locks: an earlier process had that number.
    for (const dead of [deadLock, lockWith({ pid: process.pid })]) {
      writeFileSync(lockOf('T'), dead);
      expect(await openRc()).toBe(0);
      expect((await files.end('T')).rc).toBe(0);
      expect(readdirSync(user)).toEqual(['T.ispt']);
    }
  });
  it('gives a dead lock to only one of two processes', async () => {
    for (let round = 0; round < 5; round++) {
      writeFileSync(lockOf('T'), deadLock);
      const both = await Promise.all([editor(`A${round}`), editor(`B${round}`)]);
      expect(both.map((e) => e.rc).sort()).toEqual([0, 12]);
      for (const e of both) await e.finish();
      expect(readdirSync(user)).toEqual(['T.ispt']);
    }
    expect(await onDisk('T')).toHaveLength(6);
  });
  it('brings back a living lock that it moved away, also on a disk without links', async () => {
    await store('T', [], project);
    await editor('X', project);
    const living = readFileSync(lockOf('T', project), 'utf8');
    for (const links of [true, false]) {
      writeFileSync(lockOf('T'), deadLock);
      let moved = false;
      hooks.before = (call, from) => {
        if (call === 'link' && !links) fail('EPERM');
        if (call !== 'rename' || moved || !from.endsWith('.lock')) return;
        // Another editor was faster.
        moved = true;
        rmSync(from);
        writeFileSync(from, living);
      };
      expect(await openRc()).toBe(12);
      expect(moved).toBe(true);
      expect(readFileSync(lockOf('T'), 'utf8')).toBe(living);
      expect(readdirSync(user).sort()).toEqual(['T.ispt', 'T.ispt.lock']);
    }
  });
  it('knows a lock from before a restart', async () => {
    // The process number is in use now, by the process that started this one.
    writeFileSync(lockOf('T'), lockWith({ pid: process.ppid, ...(process.platform === 'linux' ? { boot: 'another' } : { uptime: 1e12 }) }));
    expect(await openRc()).toBe(0);
  });
  it('respects the lock of another computer', async () => {
    writeFileSync(lockOf('T'), lockWith({ host: 'other.example', machine: 'f'.repeat(32) }));
    const result = await files.open('T', folders);
    expect(result.rc).toBe(12);
    expect(result.long).toContain('other.example');
    expect(result.long).toContain('T.ispt.lock');
  });
  it.skipIf(process.platform !== 'darwin')('knows this Mac after its host name changed', async () => {
    writeFileSync(lockOf('T'), lockWith({ host: 'old-name.local' }));
    expect(await openRc()).toBe(0);
  });
  it.each<[string, () => string, number, number]>([
    ['empty', () => '', 12, 0],
    ['cut off', () => deadLock.slice(0, 60), 12, 0],
    ['foreign', () => 'locked by hand', 12, 12],
    ['newer', () => lockWith({ version: 2 }), 12, 12],
  ])('respects a lock that is %s', async (_, contents, fresh, old) => {
    writeFileSync(lockOf('T'), contents());
    expect(await openRc()).toBe(fresh);
    age(lockOf('T'), 3600);
    expect(await openRc()).toBe(old);
  });
});

describe('names', () => {
  it('refuses names that leave the folder or are reserved', async () => {
    await create('T', ['A']);
    const before = readdirSync(root, { recursive: true }).sort();
    for (const name of ['../X', '..', '', '/etc/x', 'A/B', 'A\\B', 'C:X', 'X.Y', 'CON', 'nul', 'COM1', 'TOOLONGNAME']) {
      const results = [files.create(name, folders), files.open(name, folders), files.save('T', user, { name }), files.close('T', user, { name }), files.erase(name, user), files.exists(name, folders), files.read(name, folders)];
      for (const result of results) expect((await result).rc, name).toBe(20);
    }
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });
  it('finds a file whose name is in lower case, and makes no second one', async () => {
    await store('OTHER', ['A']);
    writeFileSync(join(user, 'telbook.ispt'), readFileSync(fileOf('OTHER')));
    const { table } = await files.open('TELBOOK', folders);
    add(table!, 'B');
    expect((await files.close('TELBOOK', user)).rc).toBe(0);
    expect(readdirSync(user).filter((file) => /^telbook/i.test(file))).toHaveLength(1);
    expect(await onDisk('TELBOOK')).toEqual(['A', 'B']);
  });
  it.skipIf(windows)('does not follow a link', async () => {
    await store('REAL', ['A'], project);
    symlinkSync(fileOf('REAL', project), fileOf('T'));
    expect((await files.open('T', folders)).rc).toBe(20);
    expect((await files.erase('T', user)).rc).toBe(20);
    await create('A', ['1']);
    expect((await files.save('A', user, { name: 'T' })).rc).toBe(20);
    expect(await onDisk('REAL', project)).toEqual(['A']);
  });
});

describe('bad files', () => {
  const good = { format: 'ispf-table', version: 1, keys: ['K'], names: [], stats: { created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z', user: '', rowsCreated: 0, tableUpdates: 0 }, rows: [] };
  it.each<[string, string | Buffer]>([
    ['empty', ''],
    ['cut off', JSON.stringify(good).slice(0, -5)],
    ['not UTF-8', Buffer.from([0x7b, 0xff, 0xfe, 0x7d])],
    ['foreign JSON', '{"version":1}'],
    ['a list', '[]'],
    ['newer', JSON.stringify({ ...good, version: 2 })],
    ['a bad row', JSON.stringify({ ...good, rows: [{ v: ['A'] }, { v: ['B', 'C'] }] })],
  ])('gives RC 20 with the file name: %s', async (_, contents) => {
    writeFileSync(fileOf('BAD'), contents);
    const result = await files.open('BAD', folders);
    expect(result.rc).toBe(20);
    expect(result.long).toContain('BAD.ispt');
    expect(result.table).toBeUndefined();
    expect(files.tables.get('BAD')).toBeUndefined();
    expect(existsSync(lockOf('BAD'))).toBe(false);
    expect((await files.erase('BAD', user)).rc).toBe(0);
  });
  it('accepts a byte order mark', async () => {
    writeFileSync(fileOf('T'), `\ufeff${JSON.stringify(good)}`);
    expect((await files.open('T', folders)).rc).toBe(0);
  });
  it('refuses a file that is too large, and a folder', async () => {
    writeFileSync(fileOf('BIG'), '');
    truncateSync(fileOf('BIG'), 64 * 1024 * 1024 + 1);
    mkdirSync(fileOf('DIR'));
    for (const name of ['BIG', 'DIR']) {
      const result = await files.open(name, folders);
      expect(result.rc).toBe(20);
      expect(result.long).toContain(`${name}.ispt`);
    }
  });
});

describe('Unicode', () => {
  it('keeps every value', async () => {
    const values = ['Zoë 日本語 שלום', '👩‍👩‍👧 𝒳', 'e\u0301', '\0\n\r\t"\\\u2028', '\ud800', '  blanks  '];
    const table = await create('U');
    values.forEach((V, i) => add(table, `K${i}`, V));
    table.tbadd(vars({ K: 'X', NOTE: '÷∞' }), { save: ['NOTE'] });
    expect((await files.close('U', user)).rc).toBe(0);
    const again = (await files.open('U', folders)).table!;
    expect(values.map((_, i) => again.row(i + 1)?.names.get('V'))).toEqual(values);
    expect(again.row(values.length + 1)?.extensions.get('NOTE')).toBe('÷∞');
  });
});

describe('erase, exists and list', () => {
  it('erases a table', async () => {
    await store('T', ['A']);
    await files.open('T', folders);
    expect((await files.erase('T', user)).rc).toBe(12);
    await files.end('T');
    expect((await files.erase('T', user)).rc).toBe(0);
    expect((await files.erase('T', user)).rc).toBe(8);
    expect((await files.erase('T', join(root, 'missing'))).rc).toBe(8);
    expect(readdirSync(user)).toEqual([]);
  });
  it.skipIf(!protects)('does not erase a protected table', async () => {
    await store('T', ['A']);
    chmodSync(fileOf('T'), 0o444);
    const refused = await files.erase('T', user);
    expect(refused.rc).toBe(20);
    expect(refused.long).toContain('EACCES');
    expect(readdirSync(user)).toEqual(['T.ispt']);
  });
  it('erases all spellings of a name', async () => {
    await store('T', ['A']);
    // The same file on a disk that ignores case.
    writeFileSync(join(user, 't.ispt'), readFileSync(fileOf('T')));
    expect((await files.erase('T', user)).rc).toBe(0);
    expect(readdirSync(user)).toEqual([]);
  });
  it.skipIf(windows)('reports links and folders in the list', async () => {
    await store('LINK', ['A'], project);
    symlinkSync(fileOf('LINK', project), fileOf('LINK'));
    mkdirSync(fileOf('DIR'));
    const { tables, problems } = await files.list([user, project]);
    // TBOPEN fails for LINK, so the one in the second folder is not offered.
    expect(tables).toEqual([]);
    expect(problems).toHaveLength(2);
    expect(problems.join()).toContain(fileOf('LINK'));
    expect(problems.join()).toContain(fileOf('DIR'));
  });
  it('tells whether a table exists', async () => {
    await store('T', ['A'], project);
    expect(await files.exists('T', folders)).toMatchObject({ rc: 0, path: fileOf('T', project), inUse: false });
    expect((await files.exists('NONE', folders)).rc).toBe(8);
  });
  it('lists each table once, from the first folder that has it', async () => {
    await store('B', ['1']);
    await store('B', ['2'], project);
    await store('A', ['3'], project);
    for (const name of ['notes.txt', 'CON.ispt', 'TOOLONGNAME.ispt', '.x.ispt.tmp']) writeFileSync(join(user, name), '');
    const { tables, problems } = await files.list([user, '', project, join(root, 'missing')]);
    expect(tables.map((t) => [t.name, t.folder])).toEqual([['A', project], ['B', user]]);
    expect(problems).toEqual([]);
  });
});
