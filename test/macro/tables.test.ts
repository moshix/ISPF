import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { OpenTables, Table, checkedTableName, compareText, nameList, type TableOptions, type TableResult } from '../../packages/macro/src/tables.ts';

const vars = (values: Readonly<Record<string, string>>): Map<string, string> => new Map(Object.entries(values));
const telbook = (options: TableOptions = {}): Table => {
  const t = new Table('TELBOOK', { keys: ['LNAME'], names: ['FNAME', 'PHONE'], ...options });
  t.tbadd(vars({ LNAME: 'ADAMS', FNAME: 'JOHN', PHONE: '1' }));
  t.tbadd(vars({ LNAME: 'BAKER', FNAME: 'JANE', PHONE: '2', EMAIL: 'b@x' }), { save: ['EMAIL'] });
  t.tbadd(vars({ LNAME: 'CLARK', FNAME: 'JIM', PHONE: '3' }));
  return t;
};
/** One column of all rows. */
const column = (t: Table, name: string): string[] => Array.from({ length: t.rowCount }, (_, i) => {
  const row = t.row(i + 1)!;
  return row.keys.get(name) ?? row.names.get(name) ?? '';
});
const single = (values: readonly string[]): Table => {
  const t = new Table('T', { names: ['V'] });
  for (const V of values) t.tbadd(vars({ V }));
  return t;
};
const rcs = (r: TableResult): [number, number] => [r.rc, r.position];
/** The snapshot as it comes back from a JSON file. */
const saved = (t: Table): unknown => JSON.parse(JSON.stringify(t.snapshot().data));

describe('names', () => {
  it('refuses names that are no table names', () => {
    for (const name of ['../X', 'CON', 'nul', 'COM1', 'LPT9', 'CONIN$', 'conout$', '', '1A', 'TOOLONGNAME', 'A.B', 'É']) expect(() => checkedTableName(name)).toThrow();
    expect(checkedTableName('telbook')).toBe('TELBOOK');
    expect(checkedTableName('CONS')).toBe('CONS');
  });
  it('refuses a column that is there twice', () => {
    expect(() => new Table('T', { keys: ['A'], names: ['B', 'a'] })).toThrow();
  });
  it('makes name lists', () => {
    expect(nameList(['A', 'B', 'C'])).toBe('(A B C)');
    expect(nameList([])).toBe('');
  });
});

describe('TBCREATE', () => {
  it('returns 0, 4, 8 and 20', () => {
    const tables = new OpenTables();
    expect(tables.create('A').rc).toBe(0);
    expect(tables.create('a').rc).toBe(8);
    const first = tables.get('A');
    expect(tables.create('A', { replace: true }).rc).toBe(4);
    expect(tables.get('A')).not.toBe(first);
    expect(tables.create('../X').rc).toBe(20);
    expect([...tables].map((t) => t.name)).toEqual(['A']);
    expect(tables.remove('a')).toBe(true);
    expect(tables.get('A')).toBeUndefined();
  });
  it('looks at the library only for WRITE', () => {
    expect(new OpenTables().create('A', {}, true).rc).toBe(8);
    expect(new OpenTables().create('A', { replace: true }, true).rc).toBe(4);
    expect(new OpenTables().create('A', { write: false }, true).rc).toBe(0);
  });
  it('gives RC 12 when the table is in use elsewhere', () => {
    const tables = new OpenTables();
    const held = tables.create('A').table;
    expect(tables.create('A', { inUse: true }).rc).toBe(8);
    expect(tables.create('A', { replace: true, inUse: true }).rc).toBe(12);
    expect(tables.get('A')).toBe(held);
    expect(tables.create('A', { replace: true }).rc).toBe(4);
    expect(tables.get('A')).not.toBe(held);
  });
  it('never replaces a shared table, nor with one', () => {
    const tables = new OpenTables();
    tables.create('S', { share: true });
    tables.create('P');
    expect(tables.create('S', { share: true, replace: true }).rc).toBe(8);
    expect(tables.create('S', { replace: true }).rc).toBe(8);
    expect(tables.create('P', { share: true, replace: true }).rc).toBe(8);
  });
});

describe('TBADD', () => {
  it('adds after the current row and moves the CRP', () => {
    const t = single(['A', 'C']);
    t.moveTo(1);
    expect(rcs(t.tbadd(vars({ V: 'B' })))).toEqual([0, 2]);
    t.tbtop();
    expect(rcs(t.tbadd(vars({ V: '0' })))).toEqual([0, 1]);
    expect(column(t, 'V')).toEqual(['0', 'A', 'B', 'C']);
  });
  it('refuses a duplicate key, with the CRP at TOP', () => {
    const t = telbook();
    expect(rcs(t.tbadd(vars({ LNAME: 'ADAMS' })))).toEqual([8, 0]);
    expect(t.rowCount).toBe(3);
  });
  it('keeps keys of more than one part apart', () => {
    const t = new Table('T', { keys: ['A', 'B'] });
    expect(t.tbadd(vars({ A: 'X', B: 'YZ' })).rc).toBe(0);
    expect(t.tbadd(vars({ A: 'XY', B: 'Z' })).rc).toBe(0);
    expect(t.tbadd(vars({ A: 'X', B: 'YZ' })).rc).toBe(8);
  });
  it('with ORDER goes after equal rows and keeps the sort record', () => {
    const t = new Table('T', { names: ['V', 'N'] });
    for (const [V, N] of [['B', '1'], ['A', '1'], ['C', '1']] as const) t.tbadd(vars({ V, N }));
    t.tbsort(['V']);
    expect(rcs(t.tbadd(vars({ V: 'B', N: '2' }), { order: true }))).toEqual([0, 3]);
    expect(column(t, 'N')).toEqual(['1', '1', '2', '1']);
    expect(t.tbquery().sortFields).toEqual(['V']);
  });
  it('without ORDER deletes the sort record', () => {
    const t = telbook();
    t.tbsort(['LNAME', 'C', 'D']);
    t.tbadd(vars({ LNAME: 'ZZ' }));
    expect(t.tbquery().sortFields).toBeUndefined();
    expect(column(t, 'LNAME')[0]).toBe('ZZ');
  });
  it('ignores ORDER for a table that was never sorted', () => {
    const t = single(['B', 'C']);
    t.moveTo(1);
    expect(rcs(t.tbadd(vars({ V: 'A' }), { order: true }))).toEqual([0, 2]);
  });
  it('gives RC 16 for a value that is not numeric and changes nothing', () => {
    const t = single(['2', '1']);
    t.tbsort(['V', 'N']);
    t.moveTo(2);
    const r = t.tbadd(vars({ V: 'X' }), { order: true });
    expect(rcs(r)).toEqual([16, 2]);
    expect(r.long).toContain('X');
    expect(t.rowCount).toBe(2);
    expect(t.sorted).toBe(true);
  });
  it('gives RC 20 for a bad name in SAVE', () => {
    const t = telbook();
    expect(t.tbadd(vars({ LNAME: 'D' }), { save: ['1X'] }).rc).toBe(20);
    expect(t.rowCount).toBe(3);
  });
});

describe('TBPUT and TBMOD', () => {
  it('TBPUT without SAVE loses the extension variables', () => {
    const t = telbook();
    expect(t.tbget(vars({ LNAME: 'BAKER' })).extensions).toEqual(['EMAIL']);
    expect(rcs(t.tbput(vars({ LNAME: 'BAKER', FNAME: 'NEW' })))).toEqual([0, 2]);
    const got = t.tbget(vars({ LNAME: 'BAKER' }));
    expect(got.extensions).toEqual([]);
    expect(Object.fromEntries(got.values!)).toEqual({ LNAME: 'BAKER', FNAME: 'NEW', PHONE: '' });
  });
  it('TBPUT compares with the current row only', () => {
    const t = telbook();
    t.moveTo(1);
    expect(rcs(t.tbput(vars({ LNAME: 'BAKER' })))).toEqual([8, 0]);
    expect(t.tbput(vars({ LNAME: 'BAKER' })).rc).toBe(8);
    const u = single(['A']);
    u.tbtop();
    expect(rcs(u.tbput(vars({ V: 'B' })))).toEqual([8, 0]);
    u.moveTo(1);
    expect(rcs(u.tbput(vars({ V: 'B' })))).toEqual([0, 1]);
    expect(column(u, 'V')).toEqual(['B']);
  });
  it('TBPUT with ORDER moves the row and the CRP stays on it', () => {
    const t = telbook();
    t.tbsort(['PHONE', 'N', 'A']);
    t.moveTo(1);
    expect(rcs(t.tbput(vars({ LNAME: 'ADAMS', PHONE: '3' }), { order: true }))).toEqual([0, 3]);
    expect(column(t, 'LNAME')).toEqual(['BAKER', 'CLARK', 'ADAMS']);
    expect(t.sorted).toBe(true);
    expect(t.tbput(vars({ LNAME: 'ADAMS', PHONE: '?' }), { order: true }).rc).toBe(16);
    expect(column(t, 'PHONE')).toEqual(['2', '3', '3']);
  });
  it('TBPUT with ORDER leaves a row that is in place', () => {
    const t = telbook();
    t.tbsort(['LNAME']);
    t.moveTo(2);
    expect(rcs(t.tbput(vars({ LNAME: 'BAKER', PHONE: '9' }), { order: true }))).toEqual([0, 2]);
  });
  it('TBMOD updates, or adds at the end with RC 8', () => {
    const t = telbook();
    t.tbtop();
    expect(rcs(t.tbmod(vars({ LNAME: 'BAKER', PHONE: '9' })))).toEqual([0, 2]);
    t.tbtop();
    expect(rcs(t.tbmod(vars({ LNAME: 'AAA' })))).toEqual([8, 4]);
    t.tbsort(['LNAME']);
    expect(rcs(t.tbmod(vars({ LNAME: 'AAB' }), { order: true }))).toEqual([8, 2]);
    expect(t.sorted).toBe(true);
  });
  it('TBMOD without keys is TBADD', () => {
    const t = single(['A', 'B']);
    t.moveTo(1);
    expect(rcs(t.tbmod(vars({ V: 'X' })))).toEqual([0, 2]);
    expect(t.rowCount).toBe(3);
  });
});

describe('TBDELETE, TBGET and TBEXIST', () => {
  it('TBDELETE leaves the CRP on the row before', () => {
    const t = telbook();
    expect(rcs(t.tbdelete(vars({ LNAME: 'BAKER' })))).toEqual([0, 1]);
    expect(rcs(t.tbdelete(vars({ LNAME: 'BAKER' })))).toEqual([8, 0]);
    expect(rcs(t.tbdelete(vars({ LNAME: 'ADAMS' })))).toEqual([0, 0]);
    expect(t.tbadd(vars({ LNAME: 'ADAMS' })).rc).toBe(0);
    const u = single(['A', 'B']);
    expect(rcs(u.tbdelete())).toEqual([0, 1]);
    u.tbtop();
    expect(rcs(u.tbdelete())).toEqual([8, 0]);
  });
  it('TBGET finds by key, wherever the CRP is', () => {
    const t = telbook();
    const got = t.tbget(vars({ LNAME: 'BAKER' }));
    expect(rcs(got)).toEqual([0, 2]);
    expect(Object.fromEntries(got.values!)).toEqual({ LNAME: 'BAKER', FNAME: 'JANE', PHONE: '2', EMAIL: 'b@x' });
    expect(t.tbget(vars({ LNAME: 'BAKER' }), { noread: true }).values).toBeUndefined();
    const none = t.tbget(vars({ LNAME: 'NOBODY' }));
    expect(rcs(none)).toEqual([8, 0]);
    expect(none.rowid).toBeUndefined();
  });
  it('TBEXIST gives RC 8 without keys, with the CRP at TOP', () => {
    expect(rcs(telbook().tbexist(vars({ LNAME: 'CLARK' })))).toEqual([0, 3]);
    expect(rcs(single(['A']).tbexist(vars({ V: 'A' })))).toEqual([8, 0]);
  });
});

describe('TBTOP, TBBOTTOM and TBSKIP', () => {
  it('moves by a number of rows', () => {
    const t = telbook();
    expect(rcs(t.tbtop())).toEqual([0, 0]);
    expect(rcs(t.tbskip())).toEqual([0, 1]);
    expect(rcs(t.tbskip({ number: 2 }))).toEqual([0, 3]);
    expect(rcs(t.tbskip({ number: 0 }))).toEqual([0, 3]);
    expect(rcs(t.tbskip({ number: -2 }))).toEqual([0, 1]);
    expect(rcs(t.tbskip({ number: -1 }))).toEqual([8, 0]);
    expect(rcs(t.tbskip({ number: 4 }))).toEqual([8, 0]);
    expect(rcs(t.tbbottom())).toEqual([0, 3]);
    expect(rcs(t.tbskip())).toEqual([8, 0]);
    expect(t.tbskip({ number: 1.5 }).rc).toBe(20);
    expect(rcs(new Table('E').tbbottom())).toEqual([8, 0]);
  });
  it('finds a row by its rowid, also after a sort', () => {
    const t = telbook();
    const { rowid } = t.tbget(vars({ LNAME: 'BAKER' }));
    t.tbsort(['LNAME', 'C', 'D']);
    t.tbdelete(vars({ LNAME: 'CLARK' }));
    expect(rcs(t.tbskip({ rowid }))).toEqual([0, 1]);
    expect(rcs(t.tbskip({ rowid, number: 1 }))).toEqual([0, 2]);
    t.tbdelete(vars({ LNAME: 'BAKER' }));
    expect(rcs(t.tbskip({ rowid }))).toEqual([8, 0]);
  });
});

describe('TBSARG and TBSCAN', () => {
  it('gives RC 20 when no argument is set', () => {
    const t = telbook();
    expect(t.tbscan().rc).toBe(20);
    expect(t.tbsarg(vars({ FNAME: 'JIM' })).rc).toBe(0);
    expect(rcs(t.tbsarg(vars({ FNAME: '' })))).toEqual([8, 3]);
    expect(t.tbscan().rc).toBe(20);
  });
  it('scans with a generic argument from the row after the CRP', () => {
    const t = telbook();
    t.tbsarg(vars({ FNAME: 'J*' }));
    t.tbtop();
    expect([t.tbscan(), t.tbscan(), t.tbscan(), t.tbscan()].map(rcs)).toEqual([[0, 1], [0, 2], [0, 3], [8, 0]]);
  });
  it('scans backward, from TOP beginning at the last row', () => {
    const t = telbook();
    t.tbsarg(vars({ FNAME: 'J*' }), { direction: 'PREVIOUS' });
    t.tbtop();
    expect([t.tbscan(), t.tbscan(), t.tbscan(), t.tbscan()].map(rcs)).toEqual([[0, 3], [0, 2], [0, 1], [8, 0]]);
    expect(t.tbquery().direction).toBe('PREVIOUS');
  });
  it('takes only the last asterisk as generic', () => {
    const t = single(['DATA12', 'DATA*12X', 'DATA*1']);
    t.tbtop();
    const scan = (V: string): [number, number] => { t.tbtop(); return rcs(t.tbscan(vars({ V }), { args: ['V'] })); };
    expect(scan('DATA*12*')).toEqual([0, 2]);
    expect(scan('DATA*1')).toEqual([0, 3]);
    expect(scan('DATA1*  ')).toEqual([0, 1]);
  });
  it('compares as text and combines arguments with AND', () => {
    const t = single(['9', '10', '200']);
    t.tbtop();
    expect(rcs(t.tbscan(vars({ V: '10' }), { args: ['V'], conditions: ['LT'] }))).toEqual([8, 0]);
    expect(rcs(t.tbscan(vars({ V: '10' }), { args: ['V'], conditions: ['GT'] }))).toEqual([0, 1]);
    const u = telbook();
    u.tbtop();
    expect(rcs(u.tbscan(vars({ FNAME: 'J*', PHONE: '2' }), { args: ['FNAME', 'PHONE'], conditions: ['EQ', 'GT'] }))).toEqual([0, 3]);
  });
  it('takes null as an argument in ARGLIST, and skips rows without the extension variable', () => {
    const t = single(['A', '']);
    t.tbtop();
    expect(rcs(t.tbscan(vars({}), { args: ['V'] }))).toEqual([0, 2]);
    const u = telbook();
    u.tbtop();
    expect(rcs(u.tbscan(vars({}), { args: ['EMAIL'], conditions: ['NE'] }))).toEqual([0, 2]);
    u.tbtop();
    expect(rcs(u.tbscan(vars({}), { args: ['EMAIL'] }))).toEqual([8, 0]);
  });
  it('puts the century before two-digit years', () => {
    const t = single(['98/05/05', '99/01/31', '01/02/03']);
    t.tbtop();
    t.tbsarg(vars({ V: '99/01/31' }), { conditions: ['V', 'GTY1'] });
    expect(rcs(t.tbscan())).toEqual([0, 3]);
  });
  it('takes a generic argument with a year', () => {
    const t = single(['98/05/05', '99/12/31', '01/02/03', '01/01/09']);
    t.tbtop();
    t.tbsarg(vars({ V: '01/01*' }), { conditions: ['V', 'GTY1'] });
    expect(rcs(t.tbscan())).toEqual([0, 3]);
    t.tbtop();
    t.tbsarg(vars({ V: '01/01*' }), { conditions: ['V', 'GEY1'], direction: 'PREVIOUS' });
    expect(rcs(t.tbscan())).toEqual([0, 4]);
  });
  it('keeps the direction of TBSARG for its own argument only', () => {
    const t = single(['A', 'B', 'A', 'B', 'A']);
    t.tbsarg(vars({ V: 'A' }), { direction: 'PREVIOUS' });
    t.moveTo(3);
    expect(rcs(t.tbscan(vars({ V: 'A' }), { args: ['V'] }))).toEqual([0, 5]);
    expect(rcs(t.tbscan())).toEqual([0, 3]);
    expect(rcs(t.tbscan(undefined, { direction: 'NEXT' }))).toEqual([0, 5]);
  });
  it('lets columns win over extension variables of the same name', () => {
    const t = telbook();
    t.replaceRow(1, { columns: vars({ LNAME: 'ADAMS', FNAME: 'COLUMN' }), extensions: vars({ FNAME: 'EXTENSION' }) });
    const got = t.tbget(vars({ LNAME: 'ADAMS' }));
    expect([got.values!.get('FNAME'), got.extensions]).toEqual(['COLUMN', ['FNAME']]);
  });
  it('gives RC 20 for conditions that do not fit', () => {
    const t = telbook();
    const v = vars({ LNAME: 'A' });
    expect(t.tbscan(v, { args: ['LNAME'], conditions: ['EQ', 'EQ'] }).rc).toBe(20);
    expect(t.tbscan(v, { args: ['LNAME'], conditions: ['EQY1'] }).rc).toBe(20);
    expect(t.tbscan(v, { args: ['LNAME'], conditions: ['GTY8'] }).rc).toBe(20);
    expect(t.tbsarg(v, { conditions: ['OTHER', 'EQ'] }).rc).toBe(20);
    expect(t.tbsarg(v, { conditions: ['LNAME'] }).rc).toBe(20);
    expect(t.position).toBe(3);
  });
});

describe('trailing blanks', () => {
  it('do not count in keys, and are stored', () => {
    const t = new Table('T', { keys: ['K'], names: ['V'] });
    expect(t.tbadd(vars({ K: 'A  ', V: 'x ' })).rc).toBe(0);
    expect(rcs(t.tbadd(vars({ K: 'A' })))).toEqual([8, 0]);
    const got = t.tbget(vars({ K: 'A ' }));
    expect([got.rc, got.values!.get('K'), got.values!.get('V')]).toEqual([0, 'A  ', 'x ']);
    expect(t.tbput(vars({ K: 'A' })).rc).toBe(0);
    expect(t.tbmod(vars({ K: 'A ' })).rc).toBe(0);
    expect(t.addRow(0, { columns: vars({ K: 'A ' }) }).rc).toBe(8);
    expect(t.tbdelete(vars({ K: 'A   ' })).rc).toBe(0);
    const two = new Table('T', { keys: ['A', 'B'] });
    two.tbadd(vars({ A: 'X ', B: '' }));
    expect(two.tbexist(vars({ A: 'X', B: '  ' })).rc).toBe(0);
    expect(two.tbexist(vars({ A: '', B: 'X' })).rc).toBe(8);
  });
  it('make no difference between null and blank', () => {
    const t = telbook();
    expect(t.tbsarg(vars({ FNAME: '  ' })).rc).toBe(8);
    const u = single(['A', '  ']);
    u.tbtop();
    expect(rcs(u.tbscan(vars({}), { args: ['V'] }))).toEqual([0, 2]);
  });
  it('do not count in EQ, NE and generic arguments', () => {
    const t = single(['A  ', 'A B', 'AB']);
    const all = (V: string, condition: string): number[] => {
      const found: number[] = [];
      t.tbtop();
      while (t.tbscan(vars({ V }), { args: ['V'], conditions: [condition] }).rc === 0) found.push(t.position);
      return found;
    };
    expect(all('A', 'EQ')).toEqual([1]);
    expect(all('A ', 'EQ')).toEqual([1]);
    expect(all('A', 'NE')).toEqual([2, 3]);
    expect(all('A ', 'LE')).toEqual([1]);
    expect(all('A *', 'EQ')).toEqual([1, 2]);
    expect(all('A*  ', 'EQ')).toEqual([1, 2, 3]);
    expect(all('*', 'EQ')).toEqual([1, 2, 3]);
  });
  it('are only U+0020: a tab or a no-break space counts', () => {
    const t = single(['A\t', 'A\u00A0', 'A']);
    t.tbtop();
    expect(rcs(t.tbscan(vars({ V: 'A ' }), { args: ['V'] }))).toEqual([0, 3]);
    t.tbtop();
    expect(rcs(t.tbscan(vars({ V: 'A*\t' }), { args: ['V'] }))).toEqual([8, 0]);
  });
  it('do not change the order of a sort', () => {
    const t = new Table('T', { names: ['V', 'N'] });
    for (const [V, N] of [['A ', '1'], ['A', '2'], ['A  ', '3'], ['', '4']] as const) t.tbadd(vars({ V, N }));
    t.tbsort(['V']);
    expect(column(t, 'N')).toEqual(['4', '1', '2', '3']);
    t.tbadd(vars({ V: 'A', N: '5' }), { order: true });
    expect(column(t, 'N')).toEqual(['4', '1', '2', '3', '5']);
  });
});

describe('TBSORT', () => {
  it('sorts on more fields and puts the CRP at TOP', () => {
    const t = new Table('MODSIZES', { names: ['NAME', 'SIZE'] });
    for (const [NAME, SIZE] of [['B', '9'], ['A', '9'], ['A', '10'], ['A', '- 1.5']] as const) t.tbadd(vars({ NAME, SIZE }));
    expect(rcs(t.tbsort(['NAME', 'C', 'A', 'SIZE', 'N', 'D']))).toEqual([0, 0]);
    expect(column(t, 'SIZE')).toEqual(['10', '9', '- 1.5', '9']);
  });
  it('sorts by code point: digits, upper case, lower case, and characters above U+FFFF last', () => {
    const t = single(['😀', '\uFF21', 'é', 'a', 'B', '1']);
    t.tbsort(['V']);
    expect(column(t, 'V')).toEqual(['1', 'B', 'a', 'é', '\uFF21', '😀']);
    expect(compareText('😀', '\uFF21')).toBeGreaterThan(0);
    expect(compareText('A', 'AB')).toBeLessThan(0);
  });
  it('compares text as arrays of code points', () => {
    const text = fc.string({ unit: fc.constantFrom('A', 'B', '\uD7FF', '\uE000', '\uFF21', '\uFFFF', '\u{10000}', '😀', '\u{10FFFF}') });
    const points = (s: string): number[] => Array.from(s, (c) => c.codePointAt(0)!);
    fc.assert(fc.property(fc.oneof(text, fc.string({ unit: 'binary' })), fc.oneof(text, fc.string({ unit: 'binary' })), (a, b) => {
      const [x, y] = [points(a), points(b)];
      const at = x.findIndex((c, i) => c !== y[i]);
      const expected = at < 0 ? x.length - y.length : (x[at] ?? -1) - (y[at] ?? -1);
      expect(Math.sign(compareText(a, b))).toBe(Math.sign(expected));
      expect(compareText(a, b) === 0).toBe(a === b);
    }), { numRuns: 2000 });
  });
  it('sorts years over the century', () => {
    const t = single(['01/01/01', '99/12/31']);
    t.tbsort(['V', 'Y1', 'A']);
    expect(column(t, 'V')).toEqual(['99/12/31', '01/01/01']);
  });
  it('gives RC 16 for what is not numeric and leaves the table', () => {
    for (const bad of ['', 'X', '1,2', '2147483648', '12345678901234567', '1 ', '1.2.3']) {
      const t = single(['2', bad]);
      expect(t.tbsort(['V', 'N']).rc).toBe(16);
      expect(column(t, 'V')).toEqual(['2', bad]);
      expect(t.position).toBe(2);
    }
    expect(single(['-2147483647', ' + 5', '5.', '.5']).tbsort(['V', 'N']).rc).toBe(0);
  });
  it('gives RC 20 for a wrong field list', () => {
    const t = telbook();
    for (const list of [[], ['EMAIL'], ['LNAME', 'X'], ['LNAME', 'C', 'B'], ['LNAME', 'FNAME'], ['LNAME', 'Y8']]) expect(t.tbsort(list).rc).toBe(20);
  });
  it('sorts an empty table', () => {
    const t = new Table('T', { names: ['V'] });
    expect(t.tbsort(['V']).rc).toBe(0);
    t.tbadd(vars({ V: 'B' }), { order: true });
    t.tbadd(vars({ V: 'A' }), { order: true });
    expect(column(t, 'V')).toEqual(['A', 'B']);
  });
});

describe('TBQUERY, TBVCLEAR and statistics', () => {
  it('tells the structure and the search argument', () => {
    const t = telbook();
    t.tbsarg(vars({ LNAME: 'A*', EMAIL: '' }), { args: ['email'], conditions: ['lname', 'ge'] });
    expect(t.tbquery()).toEqual({
      keys: ['LNAME'], names: ['FNAME', 'PHONE'], rows: 3, position: 3, sortFields: undefined, args: ['EMAIL'], conditions: ['LNAME', 'GE'], direction: 'NEXT',
    });
  });
  it('clears keys and names', () => {
    expect(Object.fromEntries(telbook().tbvclear())).toEqual({ LNAME: '', FNAME: '', PHONE: '' });
  });
  it('counts updated rows and update processes', () => {
    const t = telbook({ now: () => new Date(2026, 0, 2, 3, 4, 5), user: 'ANN' });
    expect(t.statistics()).toMatchObject({ rowsCreated: 3, rowsUpdated: 0, tableUpdates: 0, cdate: '26/01/02', cdate4d: '2026/01/02', ctime: '03.04.05', user: 'ANN', status2: 3 });
    const u = Table.restore('TELBOOK', saved(t), { user: 'BOB', share: true });
    expect(u.statistics()).toMatchObject({ rowsCreated: 3, rowsUpdated: 0, tableUpdates: 0, user: 'ANN', status2: 5, lastService: 'TBOPEN' });
    u.tbmod(vars({ LNAME: 'ADAMS' }));
    u.tbmod(vars({ LNAME: 'ADAMS' }));
    u.tbmod(vars({ LNAME: 'NEW' }));
    expect(u.statistics()).toMatchObject({ rowsCreated: 3, rowsCurrent: 4, rowsUpdated: 2, tableUpdates: 1, user: 'BOB', lastService: 'TBMOD', lastReturnCode: 8 });
    u.tbdelete(vars({ LNAME: 'NEW' }));
    expect(u.statistics().rowsUpdated).toBe(1);
    expect(Table.restore('TELBOOK', saved(u)).statistics()).toMatchObject({ rowsUpdated: 1, tableUpdates: 1 });
  });
});

describe('rows by number', () => {
  it('reads and changes rows without moving the CRP or the last service', () => {
    const t = telbook();
    t.moveTo(3);
    const before = t.statistics();
    const row = t.row(2)!;
    expect([row.position, [...row.keys], [...row.names], [...row.extensions]]).toEqual([2, [['LNAME', 'BAKER']], [['FNAME', 'JANE'], ['PHONE', '2']], [['EMAIL', 'b@x']]]);
    const replaced = t.replaceRow(2, { columns: vars({ LNAME: 'BLACK' }), extensions: vars({ FNAME: 'EXT' }) });
    expect(replaced).toMatchObject({ rc: 0, position: 2, rowid: row.rowid });
    expect(t.row(2)!.extensions.get('FNAME')).toBe('EXT');
    expect(t.row(2)!.names.get('FNAME')).toBe('');
    expect(t.addRow(0, { columns: vars({ LNAME: 'FIRST' }) })).toMatchObject({ rc: 0, position: 1 });
    expect(t.position).toBe(4);
    expect(t.deleteRow(1).rc).toBe(0);
    expect(t.position).toBe(3);
    expect(t.statistics()).toMatchObject({ lastService: before.lastService, lastReturnCode: before.lastReturnCode });
    expect(t.tbget(vars({ LNAME: 'BAKER' })).rc).toBe(8);
    expect(t.tbget(vars({ LNAME: 'BLACK' })).rc).toBe(0);
  });
  it('refuses keys of another row and rows outside the table', () => {
    const t = telbook();
    expect(t.replaceRow(2, { columns: vars({ LNAME: 'ADAMS' }) }).rc).toBe(8);
    expect(t.addRow(1, { columns: vars({ LNAME: 'ADAMS' }) }).rc).toBe(8);
    expect(column(t, 'LNAME')).toEqual(['ADAMS', 'BAKER', 'CLARK']);
    expect(t.position).toBe(3);
    expect(t.replaceRow(4, { columns: vars({}) }).rc).toBe(20);
    expect(t.addRow(4, { columns: vars({}) }).rc).toBe(20);
    expect(t.deleteRow(0).rc).toBe(8);
    expect(t.row(0)).toBeUndefined();
    expect([t.moveTo(4), t.moveTo(-1), t.moveTo(1.5), t.position]).toEqual([false, false, false, 3]);
  });
  it('keeps the order of a sorted table (scenario 47)', () => {
    const t = telbook();
    t.tbsort(['LNAME']);
    expect(t.addRow(3, { columns: vars({ LNAME: 'ALLEN' }) }).position).toBe(2);
    expect(t.replaceRow(1, { columns: vars({ LNAME: 'ZORN' }) }).position).toBe(4);
    expect(column(t, 'LNAME')).toEqual(['ALLEN', 'BAKER', 'CLARK', 'ZORN']);
    expect(t.sorted).toBe(true);
  });
  it('deleting the current row moves the CRP to the row before', () => {
    const t = telbook();
    t.moveTo(2);
    t.deleteRow(2);
    expect(t.position).toBe(1);
  });
  it('finds rows for the row identification fields', () => {
    const t = telbook();
    expect(t.findRow(0, [['LNAME', 'B*']])).toEqual({ rc: 0, position: 2, rowid: t.row(2)!.rowid });
    expect(t.findRow(2, [['LNAME', 'B*']]).rc).toBe(8);
    expect(t.findRow(0, [['FNAME', 'J*'], ['email', 'b@x']]).position).toBe(2);
    expect(t.findRow(0).rc).toBe(8);
    expect(t.findRow(0, []).rc).toBe(8);
    expect(t.findRow(0, [['1X', 'A']]).rc).toBe(20);
    t.tbsarg(vars({ PHONE: '1' }), { conditions: ['PHONE', 'GT'] });
    expect([t.findRow(0).position, t.findRow(2).position, t.position]).toEqual([2, 3, 3]);
  });
});

describe('snapshot and restore', () => {
  it('keeps everything through JSON, in full Unicode', () => {
    const t = telbook();
    t.tbmod(vars({ LNAME: '日本😀', FNAME: 'e\u0301', X: '"\n' }), { save: ['X'] });
    t.tbsort(['LNAME', 'C', 'D']);
    const u = Table.restore('telbook', saved(t));
    expect(saved(u)).toEqual(saved(t));
    expect([u.name, u.position, u.changed, u.sorted]).toEqual(['TELBOOK', 0, false, true]);
    expect(u.tbget(vars({ LNAME: '日本😀' })).values!.get('X')).toBe('"\n');
  });
  it('does not change when the table goes on', () => {
    const t = telbook();
    const s = t.snapshot().data;
    const text = JSON.stringify(s);
    t.tbmod(vars({ LNAME: 'ADAMS', FNAME: 'CHANGED' }));
    t.tbdelete(vars({ LNAME: 'CLARK' }));
    expect(JSON.stringify(s)).toBe(text);
  });
  it('tells whether something changed', () => {
    const t = Table.restore('T', saved(telbook()));
    t.tbget(vars({ LNAME: 'ADAMS' }));
    t.tbsarg(vars({ LNAME: 'A' }));
    t.tbadd(vars({ LNAME: 'ADAMS' }));
    expect(t.changed).toBe(false);
    t.tbsort(['LNAME']);
    expect(t.changed).toBe(true);
    t.markSaved(t.snapshot().revision);
    expect(t.changed).toBe(false);
    t.tbsort(['LNAME']);
    expect(t.changed).toBe(false);
    t.tbsort(['LNAME', 'C', 'D']);
    expect(t.changed).toBe(true);
    t.markSaved(t.snapshot().revision);
    t.deleteRow(1);
    expect(t.changed).toBe(true);
  });
  it('still counts a change that was made while the save was running', () => {
    const t = telbook();
    expect(t.changed).toBe(true);
    const { revision } = t.snapshot();
    t.tbmod(vars({ LNAME: 'ADAMS', FNAME: 'LATE' }));
    t.markSaved(revision);
    expect(t.changed).toBe(true);
    t.markSaved(t.snapshot().revision);
    expect(t.changed).toBe(false);
  });
  it('does not take a new table for saved when the save of a replaced one ends', () => {
    const fill = (): Table => {
      const t = new Table('T', { keys: ['K'], names: ['V'] });
      for (const K of ['A', 'B', 'C']) t.tbadd(vars({ K, V: '' }));
      return t;
    };
    const { revision } = fill().snapshot();
    const replaced = fill();
    replaced.markSaved(revision);
    expect(replaced.changed).toBe(true);
  });
  it('sorts again when the rows of a file are not in the order of its sort record', () => {
    const t = single(['A', 'C', 'B']);
    const u = Table.restore('T', { ...t.snapshot().data, sort: ['V'] });
    u.tbadd(vars({ V: 'BB' }), { order: true });
    expect(column(u, 'V')).toEqual(['A', 'B', 'BB', 'C']);
  });
  it('refuses damaged data', () => {
    const good = telbook().snapshot().data;
    const row = good.rows[0]!;
    const bad: unknown[] = [
      null, [], 'x', {}, { ...good, version: 2 }, JSON.parse('{"version":{"toString":null}}'), { ...good, rows: [{ ...row, x: JSON.parse('{"__proto__":"A"}') }] }, { ...good, rows: [row, { v: ['ADAMS  ', '', ''] }] }, { ...good, keys: 'LNAME' }, { ...good, names: ['LNAME', 'B'] }, { ...good, names: ['a b', 'C'] },
      { ...good, rows: {} }, { ...good, rows: [null] }, { ...good, rows: [{ v: ['A'] }] }, { ...good, rows: [{ v: ['A', 'B', 3] }] }, { ...good, rows: [row, row] },
      { ...good, rows: [{ ...row, x: { 'bad name': '' } }] }, { ...good, rows: [{ ...row, x: { A: 1 } }] }, { ...good, rows: [{ ...row, x: ['A'] }] },
      { ...good, sort: ['NOPE'] }, { ...good, sort: [] }, { ...good, sort: ['LNAME', 'N'] },
      { ...good, stats: undefined }, { ...good, stats: { ...good.stats, created: 'x' } }, { ...good, stats: { ...good.stats, rowsCreated: -1 } },
    ];
    for (const data of bad) {
      let rc: unknown;
      try { Table.restore('T', data); } catch (e) { rc = (e as { rc?: unknown }).rc; }
      expect(rc, JSON.stringify(data)?.slice(0, 200)).toBe(20);
    }
  });
  it('shortens what it shows from the file', () => {
    const long = '😀'.repeat(5000);
    for (const data of [{ version: long }, { ...telbook().snapshot().data, names: [long, 'B'] }]) {
      let text = '';
      try { Table.restore('T', data); } catch (e) { text = String((e as { long?: unknown }).long); }
      expect(text).toContain('😀');
      expect(text.length).toBeLessThan(250);
    }
  });
});

/**
 * The rules once more in the simplest way: a plain array, linear searches and no indexes. Any
 * difference in a return code, the CRP, the rows, the sort record or the changed flag is a mistake.
 */
interface ModelRow { cells: string[]; ext: Record<string, string>; id?: number }
class Model {
  rows: ModelRow[] = [];
  /** The CRP: 0 is TOP. */
  at = 0;
  sort: readonly string[] | undefined;
  changed = false;
  constructor(readonly keyed: boolean) {}

  private static readonly points = new Map<string, number[]>();
  static text(s: string): number[] {
    let p = Model.points.get(s);
    if (!p) Model.points.set(s, p = Array.from(s.replace(/ +$/, ''), (c) => c.codePointAt(0)!));
    return p;
  }
  static compare(a: string, b: string): number {
    const [x, y] = [Model.text(a), Model.text(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? -1) - (y[i] ?? -1);
    return 0;
  }
  static numeric(s: string): boolean {
    return s.trim() !== '' && !s.endsWith(' ') && !Number.isNaN(Number(s));
  }
  order(a: string[], b: string[]): number {
    const f = this.sort!;
    for (let i = 0; i < f.length; i += 3) {
      const c = COLUMNS.indexOf(f[i]!);
      const d = f[i + 1] === 'N' ? Number(a[c]) - Number(b[c]) : Model.compare(a[c]!, b[c]!);
      if (d) return f[i + 2] === 'D' ? -d : d;
    }
    return 0;
  }
  sortable(cells: string[], sort: readonly string[] = this.sort!): boolean {
    return sort.every((f, i) => i % 3 !== 1 || f !== 'N' || Model.numeric(cells[COLUMNS.indexOf(sort[i - 1]!)]!));
  }
  byKey(cells: string[]): number {
    return this.rows.findIndex((row) => Model.compare(row.cells[0]!, cells[0]!) === 0);
  }
  /** Inserts and returns the row number, or 0 when a sort field is not numeric. */
  insert(row: ModelRow, after: number, order: boolean): number {
    let place = after;
    if (order && this.sort) {
      if (!this.sortable(row.cells)) return 0;
      place = this.rows.filter((other) => this.order(other.cells, row.cells) <= 0).length;
    }
    if (!order) this.sort = undefined;
    this.rows.splice(place, 0, row);
    if (this.at > place) this.at++;
    this.changed = true;
    return place + 1;
  }
  /** Writes row number n and returns where it is then, or 0 when a sort field is not numeric. */
  rewrite(n: number, data: ModelRow, order: boolean): number {
    if (order && this.sort && !this.sortable(data.cells)) return 0;
    const row = this.rows[n - 1]!;
    const current = this.rows[this.at - 1];
    row.cells = data.cells;
    row.ext = data.ext;
    this.changed = true;
    if (!order) this.sort = undefined;
    else if (this.sort) {
      const [before, after] = [this.rows[n - 2], this.rows[n]];
      if ((before && this.order(before.cells, row.cells) > 0) || (after && this.order(row.cells, after.cells) > 0)) {
        this.rows.splice(n - 1, 1);
        this.rows.splice(this.rows.filter((other) => this.order(other.cells, row.cells) <= 0).length, 0, row);
      }
    }
    this.at = current ? this.rows.indexOf(current) + 1 : 0;
    return this.rows.indexOf(row) + 1;
  }
  delete(n: number): void {
    this.rows.splice(n - 1, 1);
    if (this.at >= n) this.at--;
    this.changed = true;
  }
}
const COLUMNS = ['K', 'V', 'N'];

type Op =
  | { readonly op: 'tbadd' | 'tbput' | 'tbmod'; readonly cells: string[]; readonly save: boolean; readonly order: boolean }
  | { readonly op: 'putCurrent' | 'replace'; readonly cells: string[]; readonly save: boolean; readonly order: boolean; readonly where: number }
  | { readonly op: 'tbdelete' | 'tbexist' | 'tbget'; readonly cells: string[] }
  | { readonly op: 'tbskip'; readonly number: number }
  | { readonly op: 'tbscan'; readonly value: string; readonly generic: boolean; readonly condition: string; readonly previous: boolean }
  | { readonly op: 'tbsort'; readonly fields: readonly string[] }
  | { readonly op: 'delete' | 'moveTo' | 'burst' | 'purge'; readonly where: number }
  | { readonly op: 'save' };

const TEXTS = ['', ' ', 'A', 'A ', 'A  ', 'AB', 'A B', 'B', 'b', 'é', '\uFF21', '😀', '😀 '];
const cells = fc.tuple(fc.constantFrom(...TEXTS), fc.constantFrom(...TEXTS), fc.constantFrom('1', '2', '10', '-3', ' 2', '2.0', '5', 'X', '')).map((t): string[] => [...t]);
const where = fc.double({ min: 0, max: 1, noNaN: true });
const flags = { cells, save: fc.boolean(), order: fc.boolean() };
const operation: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ op: fc.constantFrom('tbadd' as const, 'tbput' as const, 'tbmod' as const), ...flags }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constantFrom('putCurrent' as const, 'replace' as const), ...flags, where }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom('tbdelete' as const, 'tbexist' as const, 'tbget' as const), cells }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('tbskip' as const), number: fc.oneof(fc.integer({ min: -3, max: 3 }), fc.integer({ min: -1500, max: 1500 })) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('tbscan' as const), value: fc.constantFrom(...TEXTS), generic: fc.boolean(), condition: fc.constantFrom('EQ', 'NE', 'LT', 'LE', 'GT', 'GE'), previous: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('tbsort' as const), fields: fc.constantFrom(['V', 'C', 'A'], ['V', 'C', 'D'], ['N', 'N', 'A'], ['N', 'N', 'D', 'V', 'B', 'A'], ['K', 'C', 'A']) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constantFrom('delete' as const, 'moveTo' as const, 'moveTo' as const), where }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constantFrom('burst' as const, 'purge' as const), where }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('save' as const) }) },
);

/** Does one operation on both, and compares what comes back. */
function step(t: Table, m: Model, o: Op, unique: () => string): void {
  const size = m.rows.length;
  /** A row number from a fraction: 0 to the number of rows. */
  const place = (fraction: number): number => Math.round(fraction * size);
  const dialog = (c: string[]): Map<string, string> => vars({ K: c[0]!, V: c[1]!, N: c[2]!, X: 'x' });
  const contents = (c: string[], save: boolean): ModelRow => ({ cells: c, ext: save ? { X: 'x' } : {} });
  const options = (o: { readonly save: boolean; readonly order: boolean }): { save: string[]; order: boolean } => ({ save: o.save ? ['X'] : [], order: o.order });
  const add = (o: Extract<Op, { cells: string[]; save: boolean }>, after: number, rc: number): [number, number] => {
    const at = m.insert(contents(o.cells, o.save), after, o.order);
    if (!at) return [16, m.at];
    m.at = at;
    return [rc, at];
  };
  let expected: [number, number];
  switch (o.op) {
    case 'tbadd':
      if (m.keyed && m.byKey(o.cells) >= 0) { m.at = 0; expected = [8, 0]; } else expected = add(o, m.at, 0);
      expect(rcs(t.tbadd(dialog(o.cells), options(o)))).toEqual(expected);
      break;
    case 'tbmod': {
      const n = m.keyed ? m.byKey(o.cells) + 1 : 0;
      if (!m.keyed) expected = add(o, m.at, 0);
      else if (!n) expected = add(o, size, 8);
      else {
        const at = m.rewrite(n, contents(o.cells, o.save), o.order);
        if (at) m.at = at;
        expected = at ? [0, at] : [16, m.at];
      }
      expect(rcs(t.tbmod(dialog(o.cells), options(o)))).toEqual(expected);
      break;
    }
    case 'tbput':
    case 'putCurrent': {
      if (o.op === 'putCurrent') { m.at = place(o.where); t.moveTo(m.at); }
      const current = m.rows[m.at - 1];
      // putCurrent takes the key of the current row, so that it does not fail nearly always.
      const c = o.op === 'putCurrent' && current ? [current.cells[0]!, o.cells[1]!, o.cells[2]!] : o.cells;
      if (!current || (m.keyed && Model.compare(current.cells[0]!, c[0]!) !== 0)) { m.at = 0; expected = [8, 0]; }
      else expected = m.rewrite(m.at, contents(c, o.save), o.order) ? [0, m.at] : [16, m.at];
      expect(rcs(t.tbput(dialog(c), options(o)))).toEqual(expected);
      break;
    }
    case 'replace': {
      const n = place(o.where);
      const other = m.keyed ? m.byKey(o.cells) + 1 : 0;
      if (!n) expected = [20, m.at];
      else if (other && other !== n) expected = [8, m.at];
      else {
        const at = m.rewrite(n, contents(o.cells, o.save), true);
        expected = at ? [0, at] : [16, m.at];
      }
      expect(rcs(t.replaceRow(n, { columns: dialog(o.cells), extensions: o.save ? vars({ X: 'x' }) : vars({}) }))).toEqual(expected);
      break;
    }
    case 'tbdelete': {
      const n = m.keyed ? m.byKey(o.cells) + 1 : m.at;
      if (n) { m.delete(n); m.at = n - 1; } else m.at = 0;
      expect(rcs(t.tbdelete(dialog(o.cells)))).toEqual([n ? 0 : 8, m.at]);
      break;
    }
    case 'tbexist':
      m.at = m.keyed ? m.byKey(o.cells) + 1 : 0;
      expect(rcs(t.tbexist(dialog(o.cells)))).toEqual([m.at ? 0 : 8, m.at]);
      break;
    case 'tbget': {
      if (m.keyed) m.at = m.byKey(o.cells) + 1;
      const got = t.tbget(dialog(o.cells));
      expect(rcs(got)).toEqual([m.at ? 0 : 8, m.at]);
      const row = m.rows[m.at - 1];
      if (row) expect(Object.fromEntries(got.values!)).toEqual({ ...row.ext, K: row.cells[0], V: row.cells[1], N: row.cells[2] });
      break;
    }
    case 'tbskip': {
      const n = m.at + o.number;
      m.at = n >= 1 && n <= size ? n : 0;
      expect(rcs(t.tbskip({ number: o.number }))).toEqual([m.at ? 0 : 8, m.at]);
      break;
    }
    case 'tbscan': {
      const hit = (row: ModelRow): boolean => {
        const v = row.cells[1]!;
        const d = Model.compare(o.generic ? Array.from(v).slice(0, Array.from(o.value).length).join('') : v, o.value);
        return { EQ: d === 0, NE: d !== 0, LT: d < 0, LE: d <= 0, GT: d > 0, GE: d >= 0 }[o.condition]!;
      };
      let n = o.previous ? (m.at || size + 1) - 1 : m.at + 1;
      while (n >= 1 && n <= size && !hit(m.rows[n - 1]!)) n += o.previous ? -1 : 1;
      m.at = n >= 1 && n <= size ? n : 0;
      const got = t.tbscan(vars({ V: o.value + (o.generic ? '* ' : '') }), { args: ['V'], conditions: [o.condition], direction: o.previous ? 'PREVIOUS' : 'NEXT' });
      expect(rcs(got)).toEqual([m.at ? 0 : 8, m.at]);
      break;
    }
    case 'tbsort': {
      if (m.rows.every((row) => m.sortable(row.cells, o.fields))) {
        const before = [...m.rows];
        if (m.sort?.join() !== o.fields.join()) m.changed = true;
        m.sort = o.fields;
        m.rows.sort((a, b) => m.order(a.cells, b.cells));
        if (m.rows.some((row, i) => row !== before[i])) m.changed = true;
        m.at = 0;
        expected = [0, 0];
      } else expected = [16, m.at];
      expect(rcs(t.tbsort(o.fields))).toEqual(expected);
      break;
    }
    case 'delete': {
      const n = place(o.where);
      if (n) m.delete(n);
      expect(rcs(t.deleteRow(n))).toEqual([n ? 0 : 8, m.at]);
      break;
    }
    case 'moveTo':
      m.at = place(o.where);
      expect(t.moveTo(m.at)).toBe(true);
      break;
    case 'burst':
      // Enough rows in one place to split a block.
      for (let i = 0; i < 600; i++) {
        const row: ModelRow = { cells: [unique(), 'A', '2'], ext: {} };
        const at = m.insert(row, place(o.where), true);
        expect(t.addRow(place(o.where), { columns: dialog(row.cells) }).position).toBe(at);
      }
      break;
    case 'purge': {
      // Enough rows in one place to empty a block.
      const from = place(o.where) + 1;
      for (let i = 0; i < 700 && m.rows.length >= from; i++) {
        m.delete(from);
        expect(t.deleteRow(from).rc).toBe(0);
      }
      break;
    }
    case 'save':
      m.changed = false;
      t.markSaved(t.snapshot().revision);
      break;
  }
}

/** Compares everything that can be seen. A rowid must stay with its row. */
function same(t: Table, m: Model): void {
  expect([t.rowCount, t.position, t.tbquery().sortFields, t.changed]).toEqual([m.rows.length, m.at, m.sort, m.changed]);
  const flat = (v: readonly string[], x: Readonly<Record<string, string>> | undefined): string => JSON.stringify([v, x ?? {}]);
  expect(t.snapshot().data.rows.map((row) => flat(row.v, row.x)).join('\n') === m.rows.map((row) => flat(row.cells, row.ext)).join('\n')).toBe(true);
  m.rows.forEach((row, i) => {
    const id = t.row(i + 1)!.rowid;
    if ((row.id ??= id) !== id || t.positionOf(id) !== i + 1) throw new Error(`rowid ${id} is not on its row ${i + 1}`);
  });
}

function start(keyed: boolean, count: number): [Table, Model] {
  const m = new Model(keyed);
  m.rows = Array.from({ length: count }, (_, i): ModelRow => ({ cells: [`#${i}`, TEXTS[i % TEXTS.length]!, String((i * 7) % 11)], ext: i % 5 ? {} : { X: 'x' } }));
  const base = new Table('T', keyed ? { keys: ['K'], names: ['V', 'N'] } : { names: COLUMNS }).snapshot().data;
  return [Table.restore('T', { ...base, rows: m.rows.map((row) => ({ v: row.cells, x: row.ext })) }), m];
}

/** Runs the operations, and then deletes all rows in an order that depends on the table. */
function run(keyed: boolean, count: number, ops: readonly Op[]): void {
  const [t, m] = start(keyed, count);
  let next = 0;
  same(t, m);
  for (const o of ops) {
    step(t, m, o, () => `@${next++}`);
    same(t, m);
  }
  while (m.rows.length) {
    const n = ((m.rows.length * 7919) % 1009) % m.rows.length + 1;
    m.delete(n);
    expect(rcs(t.deleteRow(n))).toEqual([0, m.at]);
    if (m.rows.length % 500 === 0) same(t, m);
  }
  expect(rcs(t.tbbottom())).toEqual([8, 0]);
  expect(rcs(t.tbadd(vars({ K: 'NEW', V: '', N: '1' })))).toEqual([0, 1]);
}

describe('against a plain array', () => {
  it('agrees for small tables', () => {
    fc.assert(fc.property(fc.boolean(), fc.integer({ min: 0, max: 6 }), fc.array(operation.filter((o) => o.op !== 'burst'), { maxLength: 60 }), (keyed, count, ops) => run(keyed, count, ops)), { numRuns: 1000 });
  }, 120_000);
  it('agrees for tables of many blocks', () => {
    fc.assert(fc.property(fc.boolean(), fc.integer({ min: 2000, max: 2600 }), fc.array(operation, { minLength: 10, maxLength: 40 }), (keyed, count, ops) => run(keyed, count, ops)), { numRuns: 25 });
  }, 300_000);
});

describe('large tables', () => {
  it('finds every row across blocks in both directions', () => {
    const t = new Table('T', { names: ['V'] });
    for (let i = 1; i <= 3000; i++) t.tbadd(vars({ V: String(i) }));
    // From TOP every search passes all blocks before the row, so each row at the edge of a block is met.
    for (const direction of ['NEXT', 'PREVIOUS'] as const) {
      const found = Array.from({ length: 3000 }, (_, i) => {
        t.tbtop();
        return t.tbscan(vars({ V: String(i + 1) }), { args: ['V'], direction }).position;
      });
      expect(found).toEqual(Array.from({ length: 3000 }, (_, i) => i + 1));
    }
  });
  it('scans backward over many rows that do not match', () => {
    const t = new Table('T', { names: ['V'] });
    for (let i = 1; i <= 3000; i++) t.tbadd(vars({ V: i === 2 || i === 1700 ? 'HIT' : String(i) }));
    t.tbtop();
    t.tbsarg(vars({ V: 'H*' }), { direction: 'PREVIOUS' });
    expect([t.tbscan(), t.tbscan(), t.tbscan()].map(rcs)).toEqual([[0, 1700], [0, 2], [8, 0]]);
  });
  it('stays usable with 100,000 rows', () => {
    const count = 100_000;
    const t = new Table('T', { keys: ['K'], names: ['V'] });
    const key = (i: number): string => String((i * 7919) % count).padStart(6, '0');
    for (let i = 0; i < count; i++) t.tbadd(vars({ K: key(i), V: String(i) }));
    t.tbsort(['K']);
    for (let i = 0; i < 10_000; i++) t.tbmod(vars({ K: `${key(i)}A` }), { order: true });
    for (let i = 0; i < 10_000; i++) t.tbdelete(vars({ K: `${key(i)}A` }));
    t.tbtop();
    let read = 0;
    while (t.tbskip().rc === 0) read++;
    expect(read).toBe(count);
    expect(Table.restore('T', saved(t)).rowCount).toBe(count);
    // It takes about a second. The limit is generous, for slow machines.
  }, 120_000);
});
