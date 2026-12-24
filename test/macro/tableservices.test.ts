import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandError } from '@ispf/core';
import { TableFiles } from '../../packages/macro/src/tablefiles.ts';
import { TBDISPL_OPERANDS, TableServices, isTableService, rowOutputs, type FunctionPool, type TableLibraries, type TableServiceResult } from '../../packages/macro/src/tableservices.ts';
import type { TableValues } from '../../packages/macro/src/tables.ts';

/** The function pool of a program, with a shared pool behind it. */
class Pool implements FunctionPool {
  readonly shared = new Map<string, string>();
  readonly vars = new Map<string, string>();
  readonly reads: string[][] = [];
  /** Makes the next write fail. */
  failure: CommandError | undefined;
  /** Runs while the program is asked for variables. */
  onRead: (() => Promise<void>) | undefined;

  async read(names: readonly string[]): Promise<(string | undefined)[]> {
    this.reads.push([...names]);
    await this.onRead?.();
    return names.map((name) => this.vars.get(name) ?? this.shared.get(name));
  }
  write(values: TableValues): void {
    const { failure } = this;
    this.failure = undefined;
    if (failure) throw failure;
    for (const [name, value] of values) this.vars.set(name, value);
  }
  clear(names: readonly string[]): void {
    for (const name of names) this.vars.set(name, '');
  }
  set(values: Readonly<Record<string, string>>): this {
    for (const [name, value] of Object.entries(values)) this.vars.set(name, value);
    return this;
  }
}

let root: string;
let user: string;
let project: string;
let files: TableFiles;
let libraries: TableLibraries;
let dialog: TableServices;
let pool: Pool;

const options = { user: 'MOE', now: () => new Date(2026, 0, 2, 3, 4, 5) };
/** Runs a service as it is written in a program, without ISPEXEC. */
const run = (statement: string, on = dialog, vars = pool, libs = libraries): Promise<TableServiceResult> => {
  const at = statement.search(/\s|$/);
  return on.execute(statement.slice(0, at), statement.slice(at), vars, libs);
};
const rc = async (statement: string, on = dialog, vars = pool): Promise<number> => (await run(statement, on, vars)).rc;
/** Sets variables and runs the service. */
const withVars = (values: Readonly<Record<string, string>>, statement: string): Promise<number> => {
  pool.set(values);
  return rc(statement);
};
const v = (name: string): string | undefined => pool.vars.get(name);
/** The rows as text, K:V. */
const rows = (name = 'T'): string[] => {
  const table = dialog.table(name);
  return Array.from({ length: table?.rowCount ?? 0 }, (_, i) => {
    const row = table?.row(i + 1);
    return `${row?.keys.get('K') ?? row?.names.get('K')}:${row?.names.get('V')}`;
  });
};
/** Table T with key K and name V, and rows A:1, B:2, C:3. The CRP is at the last one. */
const makeT = async (more = ''): Promise<void> => {
  expect(await rc(`TBCREATE T KEYS(K) NAMES(V) ${more}`)).toBe(0);
  for (const [K, V] of [['A', '1'], ['B', '2'], ['C', '3']] as const) expect(await withVars({ K, V }, 'TBADD T')).toBe(0);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ispf-services-'));
  user = join(root, 'user');
  project = join(root, 'project');
  mkdirSync(user);
  mkdirSync(project);
  files = new TableFiles();
  libraries = { input: [user], output: user, named: new Map([['PROJ', [project]]]) };
  dialog = new TableServices(files, options);
  pool = new Pool();
});
afterEach(async () => {
  await dialog.endDialog();
  rmSync(root, { recursive: true, force: true });
});

describe('operands', () => {
  it('accepts blanks, commas, any case and any order', async () => {
    expect(await rc('tbcreate  t , write  names ( v,w  x ) keys(k)')).toBe(0);
    expect(dialog.table('T')?.keys).toEqual(['K']);
    expect(dialog.table('T')?.names).toEqual(['V', 'W', 'X']);
  });

  it('uses the last of duplicate and conflicting keywords', async () => {
    expect(await rc('TBCREATE T KEYS(A) NOWRITE KEYS(B) WRITE')).toBe(0);
    expect(dialog.table('T')?.keys).toEqual(['B']);
    expect(dialog.table('T')?.write).toBe(true);
    expect(await rc('TBCREATE U WRITE NOWRITE')).toBe(0);
    expect(dialog.table('U')?.write).toBe(false);
  });

  it.each([
    ['TBOPEN', 'ISPS107'], ['TBOPEN LIBRARY(PROJ)', 'ISPS107'], ['TBOPEN ../X', 'ISPV000'], ['TBCREATE CON', 'ISPV000'], ['TBCREATE TOOLONGNAME', 'ISPV000'],
    ['TBADD T SAEV(X)', 'ISPS105'], ['TBADD T KEYS(X)', 'ISPS105'], ['TBADD T CONSTRUCTOR', 'ISPS105'], ['TBTOP T NOREAD', 'ISPS103'], ['TBEND T U', 'ISPS103'],
    ['TBADD T SAVE', 'ISPS106'], ['TBADD T ORDER(X)', 'ISPS104'], ['TBGET T ROWID()', 'ISPS106'], ['TBGET T ROWID(A B)', 'ISPS109'],
    ['TBGET T ROWID(1A)', 'ISPV000'], ['TBGET T POSITION(&X)', 'ISPV000'], ['TBADD T SAVE(X', 'ISRZ002'], ['TBADD T )', 'ISRZ002'], ['TBADD T (X)', 'ISPS107'],
    ['TBADD T SAVE((A) (B))', 'ISPS104'], ['TBSKIP T NUMBER(X)', 'ISPS104'], ['TBSKIP T NUMBER(1.5)', 'ISPS104'], ['TBSKIP T NUMBER()', 'ISPS106'],
    ['TBSKIP T NUMBER(99999999999)', 'ISPS104'],
    ['TBSCAN T ARGLIST(K,V) CONDLIST(,GE)', 'ISPS104'], ['TBSCAN T ARGLIST(K,V) CONDLIST(GE, )', 'ISPS104'], ['TBSCAN T ARGLIST(K,,V)', 'ISPS104'],
    ['TBSORT T FIELDS(V,,D)', 'ISPS104'], ['TBSARG T NAMECOND(K,,V,EQ)', 'ISPS104'], ['TBADD T SAVE(,)', 'ISPS104'], ['TBSKIP T ROW(-1)', 'ISPS104'], ['TBSCAN T ARGLIST()', 'ISPS106'], ['TBSORT T', 'ISPS107'], ['TBSORT T FIELDS()', 'ISPS106'],
    ['TBADD T MULT(0)', 'ISPT202'], ['TBADD T MULT(32768)', 'ISPT202'], ['TBSAVE T PAD(-1)', 'ISPS104'], ['TBSAVE T NAME(NUL)', 'ISPV000'],
  ])('gives RC 20 for %s', async (statement, id) => {
    await makeT();
    const result = await run(statement);
    expect(result).toMatchObject({ rc: 20, id });
    expect(result.long).toBeTruthy();
    expect(v('ZERRMSG')).toBe(id);
    expect(rows()).toEqual(['A:1', 'B:2', 'C:3']);
    expect(readdirSync(user)).toEqual(['T.ispt.lock']);
  });

  it('names the operands that exist when one is misspelled', async () => {
    expect((await run('TBADD T ODER')).long).toBe('ODER is not an operand of TBADD. Its operands are SAVE, ORDER, MULT.');
  });

  it('allows 254 names in a list, and no more', async () => {
    const names = (n: number): string => Array.from({ length: n }, (_, i) => `N${i}`).join(' ');
    expect(await rc(`TBCREATE T NAMES(${names(254)}) NOWRITE`)).toBe(0);
    expect(await run(`TBCREATE U NAMES(${names(255)}) NOWRITE`)).toMatchObject({ rc: 20, id: 'ISPS110' });
  });

  it('refuses a name that is a key and a name', async () => {
    expect(await run('TBCREATE T KEYS(A) NAMES(B A)')).toMatchObject({ rc: 20, id: 'ISRZ002', short: 'Duplicate name' });
  });

  it('accepts a list with parentheses of its own, and a null one', async () => {
    await makeT();
    await withVars({ K: 'D', E1: 'x', E2: 'y' }, 'TBADD T SAVE(E1,E2)');
    expect(await rc('TBGET T SAVENAME(LIST)')).toBe(0);
    expect(v('LIST')).toBe('(E1 E2)');
    expect(await rc(`TBPUT T SAVE(${v('LIST')})`)).toBe(0);
    expect(dialog.table('T')?.row(4)?.extensions).toEqual(new Map([['E1', 'x'], ['E2', 'y']]));
    expect(await rc('TBPUT T SAVE()')).toBe(0);
    expect(dialog.table('T')?.row(4)?.extensions.size).toBe(0);
  });

  it('knows which services it has', async () => {
    expect(isTableService('TBSCAN')).toBe(true);
    expect(isTableService('TBDISPL')).toBe(false);
    expect(isTableService('toString')).toBe(false);
    expect(await run('TBFOO T')).toMatchObject({ rc: 20, id: 'ISPS102' });
  });
});

describe('values are only data', () => {
  it.each(["O'Brien", '"Smith & Sons"', 'a) SAVE(X', '(A B)', '&K', 'José 😀 日本', 'NOWRITE', ' leading, trailing  ', "'", 'line\nbreak'])('keeps %j', async (text) => {
    await makeT();
    expect(await withVars({ K: 'D', V: text }, 'TBADD T')).toBe(0);
    pool.set({ V: '' });
    expect(await rc('TBGET T')).toBe(0);
    expect(v('V')).toBe(text);
    // Also as a key, as a search argument, and through a file.
    expect(await withVars({ K: `k${text}`, V: 'found' }, 'TBADD T')).toBe(0);
    expect(await rc('TBCLOSE T')).toBe(0);
    expect(await rc('TBOPEN T NOWRITE')).toBe(0);
    pool.set({ V: '' });
    expect(await rc('TBGET T')).toBe(0);
    expect(v('V')).toBe('found');
    expect(await rc('TBTOP T')).toBe(0);
    pool.set({ K: '', V: text });
    expect(await rc('TBSCAN T ARGLIST(V)')).toBe(0);
    expect(v('K')).toBe('D');
  });
});

describe('error variables', () => {
  it('sets them for RC 12 and more', async () => {
    const result = await run('TBGET NONE');
    expect(result).toEqual({ rc: 12, id: 'ISPT034', short: 'Table not open', long: 'Table NONE is not open in this dialog' });
    expect(Object.fromEntries(pool.vars)).toEqual({ ZERRMSG: 'ISPT034', ZERRSM: result.short, ZERRLM: result.long, ZERRHM: '', ZERRALRM: 'YES' });
  });

  it('leaves them alone for RC 8 and less', async () => {
    await makeT();
    pool.set({ ZERRMSG: 'OLD', ZERRSM: 'OLD', ZERRLM: 'OLD' });
    expect(await withVars({ K: 'Z' }, 'TBGET T')).toBe(8);
    expect(await rc('TBOPEN NONE')).toBe(8);
    expect([v('ZERRMSG'), v('ZERRSM'), v('ZERRLM')]).toEqual(['OLD', 'OLD', 'OLD']);
  });

  it('returns the code of a pool that cannot store a value', async () => {
    await makeT();
    pool.failure = new CommandError('Data truncation occurred', 'V is too long', 16);
    expect(await run('TBGET T')).toMatchObject({ rc: 16, long: 'V is too long' });
    expect(v('ZERRLM')).toBe('V is too long');
    expect(dialog.table('T')?.statistics()).toMatchObject({ lastService: 'TBGET', lastReturnCode: 16 });
  });

  it('does not hide a bug', async () => {
    await makeT();
    pool.onRead = () => Promise.reject(new TypeError('bug'));
    await expect(run('TBGET T')).rejects.toThrow('bug');
  });
});

describe('rows', () => {
  it('adds after the current row, which is the top after TBOPEN', async () => {
    await makeT();
    await rc('TBCLOSE T');
    await rc('TBOPEN T');
    await withVars({ K: 'X', V: '9' }, 'TBADD T');
    await withVars({ K: 'Y', V: '8' }, 'TBADD T');
    expect(rows()).toEqual(['X:9', 'Y:8', 'A:1', 'B:2', 'C:3']);
  });

  it('gives RC 8 for a duplicate key, and the CRP is at the top', async () => {
    await makeT();
    expect(await withVars({ K: 'A' }, 'TBADD T')).toBe(8);
    expect(dialog.table('T')?.position).toBe(0);
  });

  it('reads a shared variable when the function pool has none', async () => {
    await rc('TBCREATE T NAMES(K V)');
    pool.shared.set('V', 'shared');
    await withVars({ K: 'A' }, 'TBADD T');
    expect(rows()).toEqual(['A:shared']);
    // TBVCLEAR makes the variable null, so that the shared one is hidden.
    await rc('TBVCLEAR T');
    await rc('TBADD T');
    expect(rows()).toEqual(['A:shared', ':']);
  });

  it('puts, modifies and deletes', async () => {
    await makeT();
    expect(await withVars({ K: 'C', V: '33' }, 'TBPUT T')).toBe(0);
    expect(await withVars({ K: 'A', V: '11' }, 'TBPUT T')).toBe(8);
    expect(await withVars({ K: 'A', V: '11' }, 'TBMOD T')).toBe(0);
    expect(await withVars({ K: 'D', V: '4' }, 'TBMOD T')).toBe(8);
    expect(rows()).toEqual(['A:11', 'B:2', 'C:33', 'D:4']);
    expect(await withVars({ K: 'B' }, 'TBDELETE T')).toBe(0);
    expect(await withVars({ K: 'B' }, 'TBDELETE T')).toBe(8);
    expect(rows()).toEqual(['A:11', 'C:33', 'D:4']);
  });

  it('loses extension variables that SAVE does not name again', async () => {
    await makeT();
    await withVars({ K: 'C', EMAIL: 'x@y' }, 'TBPUT T SAVE(EMAIL)');
    pool.set({ EMAIL: '' });
    await rc('TBGET T SAVENAME(LIST)');
    expect([v('EMAIL'), v('LIST')]).toEqual(['x@y', '(EMAIL)']);
    await rc('TBPUT T');
    await rc('TBGET T SAVENAME(LIST)');
    expect(v('LIST')).toBe('');
  });

  it('reads only the variables that a service needs', async () => {
    await makeT();
    pool.reads.length = 0;
    await rc('TBGET T');
    await rc('TBSCAN T ARGLIST(V)');
    await rc('TBADD T SAVE(X V)');
    await rc('TBTOP T');
    expect(pool.reads).toEqual([['K'], ['V'], ['K', 'V', 'X']]);
  });

  it('retrieves with ROWID, POSITION and NOREAD', async () => {
    await makeT();
    pool.set({ K: 'B', V: 'mine' });
    expect(await rc('TBGET T NOREAD ROWID(R) POSITION(P)')).toBe(0);
    expect([v('V'), v('R'), v('P')]).toEqual(['mine', '00000002', '00000002']);
    expect(await rc('TBTOP T')).toBe(0);
    expect(await rc(`TBSKIP T ROW(${v('R')})`)).toBe(0);
    expect([v('K'), v('V')]).toEqual(['B', '2']);
    expect(await rc(`TBSKIP T ROW(${v('R')}) NUMBER(-1) POSITION(P)`)).toBe(0);
    expect([v('K'), v('P')]).toEqual(['A', '00000001']);
  });

  it('sets POSITION to 0 and keeps ROWID and the values when there is no row', async () => {
    await makeT();
    pool.set({ R: 'old', S: 'old', K: 'mine' });
    expect(await rc('TBSKIP T NUMBER(+1) ROWID(R) POSITION(P) SAVENAME(S)')).toBe(8);
    expect([v('R'), v('S'), v('K'), v('P')]).toEqual(['old', 'old', 'mine', '00000000']);
  });

  it('lets an operand win over a column of the same name', async () => {
    await makeT();
    await rc('TBBOTTOM T POSITION(V)');
    expect(v('V')).toBe('00000003');
  });

  it('skips one row by default and no row for 0', async () => {
    await makeT();
    await rc('TBTOP T');
    expect(await rc('TBSKIP T')).toBe(0);
    expect(v('K')).toBe('A');
    expect(await rc('TBSKIP T NUMBER(0)')).toBe(0);
    expect(v('K')).toBe('A');
    await rc('TBTOP T');
    expect(await rc('TBSKIP T NUMBER(0)')).toBe(8);
  });

  it('finds rows by key only in a table with keys', async () => {
    await makeT();
    expect(await withVars({ K: 'A' }, 'TBEXIST T')).toBe(0);
    expect(dialog.table('T')?.position).toBe(1);
    await rc('TBCREATE U NAMES(K) NOWRITE');
    await rc('TBADD U');
    expect(await rc('TBEXIST U')).toBe(8);
    expect(dialog.table('U')?.position).toBe(0);
    expect(await rc('TBGET U')).toBe(8);
  });
});

describe('searching and sorting', () => {
  it('scans with ARGLIST and CONDLIST in both directions', async () => {
    await makeT();
    await rc('TBTOP T');
    expect(await withVars({ V: '2' }, 'TBSCAN T ARGLIST(V) CONDLIST(GE) POSITION(P)')).toBe(0);
    expect([v('K'), v('P')]).toEqual(['B', '00000002']);
    await rc('TBTOP T');
    expect(await withVars({ V: '2' }, 'TBSCAN T ARGLIST(V) CONDLIST(GE) PREVIOUS NOREAD POSITION(P)')).toBe(0);
    expect([v('K'), v('P')]).toEqual(['B', '00000003']);
    expect(await run('TBSCAN T ARGLIST(V) CONDLIST(GE,LE)')).toMatchObject({ rc: 20, id: 'ISPT201' });
    expect(await run('TBSCAN T ARGLIST(V) CONDLIST(XX)')).toMatchObject({ rc: 20, id: 'ISPT109' });
  });

  it('needs an argument from somewhere', async () => {
    await makeT();
    expect(await run('TBSCAN T')).toMatchObject({ rc: 20, id: 'ISPT032' });
  });

  it('uses the argument, conditions and direction of TBSARG', async () => {
    await makeT();
    await rc('TBVCLEAR T');
    expect(await rc('TBSARG T')).toBe(8);
    expect(await withVars({ V: '3' }, 'TBSARG T PREVIOUS NAMECOND(V,LT)')).toBe(0);
    await rc('TBTOP T');
    expect(await rc('TBSCAN T')).toBe(0);
    expect(v('K')).toBe('B');
    // The direction of the call wins, and CONDLIST without ARGLIST is ignored.
    await rc('TBTOP T');
    expect(await rc('TBSCAN T NEXT CONDLIST(GT)')).toBe(0);
    expect(v('K')).toBe('A');
    expect(await run('TBSARG T NAMECOND(V)')).toMatchObject({ rc: 20, id: 'ISPT200' });
  });

  it('keeps the sort record only with ORDER', async () => {
    await makeT();
    expect(await rc('TBSORT T FIELDS(V,N,D)')).toBe(0);
    expect(rows()).toEqual(['C:3', 'B:2', 'A:1']);
    await withVars({ K: 'X', V: '2' }, 'TBADD T ORDER MULT(10)');
    expect(rows()).toEqual(['C:3', 'B:2', 'X:2', 'A:1']);
    await rc('TBQUERY T SORTFLDS(S)');
    expect(v('S')).toBe('(V N D)');
    expect(await withVars({ K: 'Y', V: 'text' }, 'TBADD T ORDER')).toBe(16);
    expect(v('ZERRMSG')).toBe('ISPT107');
    await withVars({ K: 'Y', V: 'text' }, 'TBADD T');
    await rc('TBQUERY T SORTFLDS(S)');
    expect(v('S')).toBe('');
  });

  it.each([['FIELDS(NONE)', 'ISPT103'], ['FIELDS(V,Q)', 'ISPT105'], ['FIELDS(V,C,X)', 'ISPT104']])('refuses to sort by %s', async (fields, id) => {
    await makeT();
    expect(await run(`TBSORT T ${fields}`)).toMatchObject({ rc: 20, id });
  });
});

describe('TBQUERY and TBSTATS', () => {
  it('describes a table', async () => {
    await makeT();
    await withVars({ K: 'B', V: '', X: 'x' }, 'TBSARG T ARGLIST(X) NAMECOND(K,GE) PREVIOUS');
    expect(await rc('TBQUERY T KEYS(A1) NAMES(A2) ROWNUM(A3) KEYNUM(A4) NAMENUM(A5) POSITION(A6) SARGLIST(A7) SARGCOND(A8) SARGDIR(A9)')).toBe(0);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => v(`A${n}`))).toEqual(['(K)', '(V)', '00000003', '00000001', '00000001', '00000003', '(X)', '(K GE)', 'PREVIOUS']);
    await rc('TBCREATE U NOWRITE');
    expect(await rc('TBQUERY U KEYS(A1) NAMES(A2) SARGDIR(A9)')).toBe(0);
    expect([v('A1'), v('A2'), v('A9')]).toEqual(['', '', 'NEXT']);
    expect(await rc('TBQUERY U')).toBe(0);
  });

  const ALL = 'CDATE(S1) CTIME(S2) UDATE(S3) UTIME(S4) USER(S5) ROWCREAT(S6) ROWCURR(S7) ROWUPD(S8) TABLEUPD(S9) SERVICE(S10) RETCODE(S11) STATUS1(S12) STATUS2(S13) STATUS3(S14) VIRTSIZE(S15) CDATE4D(S16) UDATE4D(S17)';
  const all = (): (string | undefined)[] => Array.from({ length: 17 }, (_, i) => v(`S${i + 1}`));

  it('gives RC 0 for a table that does not exist', async () => {
    expect(await rc(`TBSTATS NONE ${ALL}`)).toBe(0);
    expect(all()).toEqual(['', '', '', '', '', '', '', '', '', '', '', '2', '1', '1', '', '', '']);
  });

  it('describes an open table, and the same table when it is closed', async () => {
    await makeT();
    await withVars({ K: 'A' }, 'TBADD T');
    expect(await rc(`TBSTATS T ${ALL}`)).toBe(0);
    const open = all();
    expect(open.slice(0, 14)).toEqual(['26/01/02', '03.04.05', '26/01/02', '03.04.05', 'MOE', '00000003', '00000003', '00000000', '00000000', 'TBADD', '8', '2', '3', '2']);
    expect(open.slice(15)).toEqual(['2026/01/02', '2026/01/02']);
    // It only looks, so the last service is still TBADD.
    await rc('TBSTATS T SERVICE(S10)');
    expect(v('S10')).toBe('TBADD');
    await rc('TBCLOSE T');
    expect(await rc(`TBSTATS T ${ALL}`)).toBe(0);
    const closed = [...open];
    closed.splice(9, 5, '', '', '1', '1', '1');
    expect(all()).toEqual(closed);
    expect(Number(v('S15'))).toBe(statSync(join(user, 'T.ispt')).size);
  });

  it('knows the status of shared and NOWRITE tables, and a missing library', async () => {
    await rc('TBCREATE A NOWRITE');
    await rc('TBCREATE B NOWRITE SHARE');
    await rc('TBCREATE C SHARE');
    const status: (string | undefined)[] = [];
    for (const name of ['A', 'B', 'C']) {
      await rc(`TBSTATS ${name} STATUS2(S)`);
      status.push(v('S'));
    }
    expect(status).toEqual(['2', '4', '5']);
    expect(await rc('TBSTATS C LIBRARY(NONE) STATUS1(S) STATUS3(S3)')).toBe(0);
    expect([v('S'), v('S3')]).toEqual(['3', '2']);
  });

  it('reads a damaged file only when it has to', async () => {
    writeFileSync(join(user, 'BAD.ispt'), 'not a table');
    expect(await rc('TBSTATS BAD STATUS1(S)')).toBe(0);
    expect(v('S')).toBe('1');
    expect(await run('TBSTATS BAD CDATE(S)')).toMatchObject({ rc: 20, id: 'ISPT037' });
  });

  it('remembers failures that were found in the operands', async () => {
    await makeT();
    await rc('TBADD T SAEV(X)');
    await rc('TBSTATS T SERVICE(S) RETCODE(C)');
    expect([v('S'), v('C')]).toEqual(['TBADD', '20']);
  });
});

describe('files', () => {
  it('creates, replaces and erases', async () => {
    await makeT();
    expect(await rc('TBCREATE T')).toBe(8);
    expect(await rc('TBERASE T')).toBe(12);
    expect(await rc('TBCLOSE T')).toBe(0);
    expect(await rc('TBCREATE T')).toBe(8);
    expect(await rc('TBCREATE T REPLACE')).toBe(4);
    expect(dialog.table('T')?.rowCount).toBe(0);
    expect(await rc('TBCREATE T REPLACE')).toBe(4);
    expect(await rc('TBEND T')).toBe(0);
    expect(await rc('TBEND T')).toBe(12);
    // The file is the one from before, because TBEND never saves.
    expect(await rc('TBOPEN T NOWRITE')).toBe(0);
    expect(rows()).toEqual(['A:1', 'B:2', 'C:3']);
    expect(await run('TBSAVE T')).toMatchObject({ rc: 20, id: 'ISPT029' });
    expect(await rc('TBCLOSE T')).toBe(0);
    expect(await rc('TBERASE T')).toBe(0);
    expect(await rc('TBERASE T')).toBe(8);
    expect(await rc('TBOPEN T')).toBe(8);
  });

  it('reads and writes the folder of LIBRARY', async () => {
    await makeT();
    expect(await rc('TBSAVE T NAME(COPY) LIBRARY(PROJ) NEWCOPY PAD(10)')).toBe(0);
    expect(existsSync(join(project, 'COPY.ispt'))).toBe(true);
    expect(await rc('TBOPEN COPY NOWRITE')).toBe(8);
    expect(await rc('TBOPEN COPY NOWRITE LIBRARY(PROJ)')).toBe(0);
    expect(rows('COPY')).toEqual(['A:1', 'B:2', 'C:3']);
    expect(await rc('TBCLOSE COPY')).toBe(0);
    // The table itself is not saved yet: LIBRARY and NAME write copies.
    expect(await rc('TBSAVE T LIBRARY(PROJ)')).toBe(0);
    expect(dialog.openTables()).toEqual([{ name: 'T', unsaved: true, rows: 3 }]);
    expect(await rc('TBERASE COPY LIBRARY(PROJ)')).toBe(0);
    expect(existsSync(join(project, 'COPY.ispt'))).toBe(false);
  });

  it.each(['TBCREATE X LIBRARY(NONE)', 'TBOPEN X LIBRARY(NONE)', 'TBSAVE T LIBRARY(NONE)', 'TBCLOSE T LIBRARY(NONE)', 'TBERASE X LIBRARY(NONE)'])('gives RC 16 for %s', async (statement) => {
    await makeT();
    expect(await run(statement)).toMatchObject({ rc: 16, id: 'ISPT035' });
    expect(dialog.table('T')).toBeDefined();
  });

  it('gives RC 16 without an output folder, and keeps the table open', async () => {
    await makeT();
    expect((await run('TBCLOSE T', dialog, pool, { input: [user] })).rc).toBe(16);
    expect(rows()).toHaveLength(3);
  });

  it('tells about a conflict, and overwrites the file only with replace', async () => {
    await makeT();
    await rc('TBSAVE T');
    const path = join(user, 'T.ispt');
    writeFileSync(path, 'changed by somebody else');
    expect((await run('TBSAVE T')).conflict).toEqual({ name: 'T', path });
    const result = await run('TBCLOSE T');
    expect(result.rc).toBe(20);
    expect(result.conflict).toEqual({ name: 'T', path });
    expect(readFileSync(path, 'utf8')).toBe('changed by somebody else');
    expect(dialog.openTables()).toEqual([{ name: 'T', unsaved: false, rows: 3 }]);
    expect(await dialog.execute('TBCLOSE', 'T', pool, libraries, { replace: true })).toEqual({ rc: 0 });
    expect(await rc('TBOPEN T NOWRITE')).toBe(0);
    expect(rows()).toEqual(['A:1', 'B:2', 'C:3']);
  });

  it('names the file of NAME and LIBRARY in a conflict', async () => {
    await makeT();
    const path = join(project, 'COPY.ispt');
    writeFileSync(path, '{"format":"ispf-table","version":2}');
    const text = 'T NAME(COPY) LIBRARY(PROJ)';
    expect(await run(`TBSAVE ${text}`)).toMatchObject({ rc: 20, conflict: { name: 'COPY', path, library: 'PROJ' } });
    expect((await dialog.execute('TBSAVE', text, pool, libraries, { replace: true })).rc).toBe(0);
    expect(await rc('TBOPEN COPY NOWRITE LIBRARY(PROJ)')).toBe(0);
  });

  it.each(['TBSAVE', 'TBCLOSE'])('gives RC 12 for %s with the name of a table that is in use', async (service) => {
    await makeT();
    await rc('TBCREATE U');
    expect(await run(`${service} T NAME(U)`)).toMatchObject({ rc: 12, id: 'ISPT036' });
    expect(readdirSync(user).filter((file) => file.endsWith('.ispt'))).toEqual([]);
    expect(rows()).toHaveLength(3);
  });

  it('looks up LIBRARY only for WRITE tables', async () => {
    expect(await rc('TBCREATE X NOWRITE LIBRARY(NONE)')).toBe(0);
    expect(await run('TBSAVE X LIBRARY(NONE)')).toMatchObject({ rc: 20, id: 'ISPT029' });
    expect(await rc('TBCLOSE X LIBRARY(NONE)')).toBe(0);
    expect(dialog.table('X')).toBeUndefined();
    // TBOPEN reads a file, so it needs the library in any case.
    expect(await rc('TBOPEN X NOWRITE LIBRARY(NONE)')).toBe(16);
  });
});

describe('dialogs', () => {
  let other: TableServices;
  let its: Pool;
  beforeEach(() => {
    other = new TableServices(files, options);
    its = new Pool();
  });
  afterEach(() => other.endDialog());

  it('hides a table from other dialogs', async () => {
    await makeT();
    for (const statement of ['TBTOP T', 'TBEND T', 'TBCLOSE T', 'TBQUERY T', 'TBOPEN T', 'TBOPEN T SHARE', 'TBCREATE T REPLACE']) expect(await rc(statement, other, its), statement).toBe(12);
    expect(rows()).toHaveLength(3);
  });

  it('does not replace a table that another dialog is opening', async () => {
    await makeT();
    await rc('TBCLOSE T');
    const opening = rc('TBOPEN T');
    const replacing = rc('TBCREATE T REPLACE', other, its);
    expect(await Promise.all([opening, replacing])).toEqual([0, 12]);
    expect(rows()).toHaveLength(3);
  });

  it('shares a table with SHARE until the last use ends', async () => {
    await makeT('SHARE');
    expect(await rc('TBTOP T', other, its)).toBe(12);
    expect(await rc('TBSAVE T')).toBe(0);
    expect(await rc('TBOPEN T SHARE', other, its)).toBe(0);
    expect(await rc('TBCREATE T SHARE REPLACE', other, its)).toBe(8);
    its.set({ K: 'D', V: '4' });
    expect(await rc('TBADD T', other, its)).toBe(0);
    expect(dialog.openTables()).toEqual([{ name: 'T', unsaved: false, rows: 4 }]);
    expect(await rc('TBEND T')).toBe(0);
    expect(await rc('TBTOP T')).toBe(12);
    expect(other.openTables()).toEqual([{ name: 'T', unsaved: true, rows: 4 }]);
    expect(await rc('TBCLOSE T', other, its)).toBe(0);
    expect(await rc('TBOPEN T NOWRITE')).toBe(0);
    expect(rows()).toHaveLength(4);
  });

  it('ends one of two uses with TBCLOSE', async () => {
    await makeT('SHARE');
    expect(await rc('TBOPEN T SHARE')).toBe(0);
    expect(await rc('TBCLOSE T')).toBe(0);
    expect(dialog.table('T')?.uses).toBe(1);
    expect(await rc('TBTOP T')).toBe(0);
    expect(await rc('TBCLOSE T')).toBe(0);
    expect(await rc('TBTOP T')).toBe(12);
    expect([...files.tables]).toEqual([]);
  });

  it('ends all tables at the end of the dialog without saving them', async () => {
    await makeT();
    await rc('TBSAVE T');
    await withVars({ K: 'D' }, 'TBADD T');
    await rc('TBCREATE TEMP NOWRITE');
    expect(await dialog.endDialog()).toEqual([{ name: 'T', unsaved: true, rows: 4 }, { name: 'TEMP', unsaved: false, rows: 0 }]);
    expect([...files.tables]).toEqual([]);
    expect(readdirSync(user)).toEqual(['T.ispt']);
    expect(await run('TBOPEN T')).toMatchObject({ rc: 20, short: 'Dialog has ended' });
    expect(await rc('TBOPEN T', other, its)).toBe(0);
    expect(other.table('T')?.rowCount).toBe(3);
  });

  it('ends every use of a shared table, but not those of others', async () => {
    await makeT('SHARE');
    await rc('TBSAVE T');
    await rc('TBOPEN T SHARE');
    await rc('TBOPEN T SHARE', other, its);
    await Promise.all([dialog.endDialog(), dialog.endDialog()]);
    expect(other.table('T')?.uses).toBe(1);
  });

  it('ends a table whose TBOPEN was still running', async () => {
    await makeT();
    await rc('TBCLOSE T');
    const opening = run('TBOPEN T');
    await dialog.endDialog();
    await opening;
    expect([...files.tables]).toEqual([]);
    expect(readdirSync(user)).toEqual(['T.ispt']);
  });

  it('waits for a running TBCLOSE, and leaves the table of a dialog that opens it next', async () => {
    await makeT();
    const closing = rc('TBCLOSE T');
    const opening = rc('TBOPEN T', other, its);
    expect(await dialog.endDialog()).toEqual([]);
    expect(await Promise.all([closing, opening])).toEqual([0, 0]);
    expect(other.table('T')?.rowCount).toBe(3);
  });

  it('ends a table whose TBCREATE was still running', async () => {
    const creating = run('TBCREATE T KEYS(K)');
    expect(await dialog.endDialog()).toEqual([{ name: 'T', unsaved: true, rows: 0 }]);
    await creating;
    expect([...files.tables]).toEqual([]);
    expect(readdirSync(user)).toEqual([]);
  });

  it('tells the state after the running work when it has settled', async () => {
    await makeT();
    const saving = run('TBSAVE T');
    expect(dialog.openTables()).toEqual([{ name: 'T', unsaved: true, rows: 3 }]);
    await dialog.settled();
    expect(dialog.openTables()).toEqual([{ name: 'T', unsaved: false, rows: 3 }]);
    expect((await saving).rc).toBe(0);
  });

  it('does not wait for a program that never answers', async () => {
    await makeT();
    pool.onRead = () => new Promise(() => undefined);
    void run('TBADD T');
    await dialog.endDialog();
    expect([...files.tables]).toEqual([]);
  });

  it('gives RC 12 when the dialog ended while the program was asked for variables', async () => {
    await makeT();
    pool.onRead = async () => { pool.onRead = undefined; await dialog.endDialog(); };
    expect(await rc('TBADD T')).toBe(12);
  });
});

describe('TBDISPL', () => {
  it('can be run by another module in the same frame', async () => {
    await makeT();
    await rc('TBTOP T');
    const result = await dialog.run('TBDISPL', 'T PANEL(ROLOLIST) AUTOSEL(NO) CSRROW(2) POSITION(P) ROWID(R)', TBDISPL_OPERANDS, pool, (name, operands) => {
      expect([name, operands.word('PANEL'), operands.word('AUTOSEL'), operands.number('CSRROW')]).toEqual(['T', 'ROLOLIST', 'NO', 2]);
      return { rc: 4, values: rowOutputs(dialog.opened(name).tbskip({ number: 2 }), operands) };
    });
    expect(result.rc).toBe(4);
    expect([v('K'), v('P'), v('R')]).toEqual(['B', '00000002', '00000002']);
    expect(dialog.table('T')?.statistics()).toMatchObject({ lastService: 'TBDISPL', lastReturnCode: 4 });
    expect((await dialog.run('TBDISPL', 'T AUTOSEL(MAYBE)', TBDISPL_OPERANDS, pool, () => ({ rc: 0 }))).id).toBe('ISPT066');
  });
});

describe('the ROLODEX example', () => {
  /** The table calls of the CLIST, without ISPEXEC. A plus sign at the end of a line continues it. */
  const statements = [...new Set([...readFileSync(new URL('../../examples/rolodex/rolodex.clist', import.meta.url), 'utf8').replace(/\r/g, '').replace(/\+\n/g, '').matchAll(/ISPEXEC (TB\w+ .*)/g)]
    .map((m) => m[1]!.trim()).filter((text) => !text.startsWith('TBDISPL')))];
  const used = new Set<string>();
  /** Runs the call of the CLIST for a service, with its &VARIABLES replaced. */
  const call = async (service: string, values: Readonly<Record<string, string>> = {}): Promise<number> => {
    const found = statements.filter((text) => text.startsWith(`${service} `));
    // If the CLIST gets two different calls of one service, this test must say which one it means.
    expect(found, service).toHaveLength(1);
    used.add(found[0]!);
    return rc(found[0]!.replace(/&(\w+)/g, (all, name: string) => values[name] ?? all));
  };
  /** The part of the CLIST that saves a new card. ROLOEDIT sets RSORT. */
  const addCard = async (RLAST: string, RFIRST = ''): Promise<void> => {
    expect(await call('TBVCLEAR')).toBe(0);
    pool.set({ RID: '', RLAST, RFIRST, RSORT: RLAST.toUpperCase() });
    expect(await call('TBQUERY')).toBe(0);
    let code: number;
    do {
      pool.set({ RID: String(Number(v('RID')) + 1) });
      code = await call('TBADD');
    } while (code === 8);
    expect(code).toBe(0);
    expect(await call('TBSAVE')).toBe(0);
    expect(await call('TBSORT')).toBe(0);
  };
  const names = (): (string | undefined)[] => Array.from({ length: dialog.table('ROLODEX')?.rowCount ?? 0 }, (_, i) => dialog.table('ROLODEX')?.row(i + 1)?.names.get('RLAST'));

  it('does every table call of the CLIST', async () => {
    expect(await call('TBOPEN')).toBe(8);
    expect(await call('TBCREATE')).toBe(0);
    expect(await call('TBSORT')).toBe(0);
    expect(await call('TBTOP')).toBe(0);
    expect(await call('TBSKIP', { TOPROW: '0' })).toBe(8);

    await addCard('Dixon', '"Al"');
    await addCard('de Vries', 'José');
    await addCard('Smith & Sons', '(Shop)');
    await addCard("O'Brien");
    await addCard('Day');
    expect(names()).toEqual(['Day', 'de Vries', 'Dixon', "O'Brien", 'Smith & Sons']);

    // LOCATE DE: the first card with this last name or a later one.
    await call('TBTOP');
    await call('TBVCLEAR');
    pool.set({ RSORT: 'DE' });
    expect(await call('TBSCAN')).toBe(0);
    expect([v('ROWNO'), v('RLAST'), v('RFIRST')]).toEqual(['00000002', 'de Vries', 'José']);
    await call('TBTOP');
    expect(await call('TBSKIP', { TOPROW: v('ROWNO') ?? '' })).toBe(0);
    expect(v('RLAST')).toBe('de Vries');

    pool.set({ RPHONE: '555' });
    expect(await call('TBPUT')).toBe(0);
    expect(await call('TBSAVE')).toBe(0);
    await call('TBSORT');
    expect(dialog.table('ROLODEX')?.row(2)?.names.get('RPHONE')).toBe('555');

    // Deletes card 2 of 5. The next number would be 5, which is taken, so the new card gets 6.
    expect(await call('TBDELETE')).toBe(0);
    expect(await call('TBSAVE')).toBe(0);
    expect(names()).toEqual(['Day', 'Dixon', "O'Brien", 'Smith & Sons']);
    await addCard('Baker');
    expect(v('RID')).toBe('6');
    expect(await call('TBCLOSE')).toBe(0);
    expect(readdirSync(user)).toEqual(['ROLODEX.ispt']);
    expect(await call('TBOPEN')).toBe(0);
    expect(names()).toEqual(['Baker', 'Day', 'Dixon', "O'Brien", 'Smith & Sons']);
    expect([...used].sort()).toEqual([...statements].sort());
  });
});
