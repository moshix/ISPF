import { CommandError } from '@ispf/core';

/**
 * ISPF tables in memory: the rules of the TB services in the z/OS V2R1 ISPF Services Guide,
 * pages 219-292. This file knows no dialog variables, service operands or files. A service gives
 * the values of the dialog variables as a map, and stores the returned values itself.
 *
 * - Column and variable names are in upper case in the maps of values. Name lists are in any case.
 * - A variable that a map does not have is null, which is the empty string.
 * - Values are stored as they are, but trailing blanks do not count when they are compared, so
 *   'A' and 'A  ' are the same key, and a blank value is the same as null.
 * - Text is sorted by Unicode code point.
 * - Row numbers start at 1; 0 is TOP, the place before the first row.
 */

export type TableReturnCode = 0 | 4 | 8 | 16 | 20;
export type ScanDirection = 'NEXT' | 'PREVIOUS';
export type TableValues = ReadonlyMap<string, string>;

/** The outcome of a table service. RC 12 (table not open) is for the caller, which has no table then. */
export interface TableResult {
  readonly rc: TableReturnCode;
  /** The row number of the CRP after the service; 0 is TOP. For RC 0 of findRow, addRow and replaceRow, the number of that row. */
  readonly position: number;
  /** Message for return codes 16 and 20. */
  readonly short?: string;
  readonly long?: string;
}
/** The outcome of a service that retrieves a row. The optional parts are there only for RC 0. */
export interface TableRowResult extends TableResult {
  readonly rowid?: number;
  /** Names of the extension variables of the row, for SAVENAME. */
  readonly extensions?: readonly string[];
  /** All variables of the row; left out for NOREAD. */
  readonly values?: TableValues;
}
/** One row for the Dialog Test panels. An extension variable may have the name of a column. */
export interface TableRow {
  readonly position: number;
  readonly rowid: number;
  readonly keys: TableValues;
  readonly names: TableValues;
  readonly extensions: TableValues;
}
/** The whole contents of a row to write. */
export interface TableRowData {
  /** Values of the keys and names; a missing one becomes null. */
  readonly columns: TableValues;
  readonly extensions?: TableValues;
}
/** SAVE and ORDER of TBADD, TBPUT and TBMOD. */
export interface UpdateOptions {
  readonly save?: readonly string[];
  readonly order?: boolean;
}
export interface ReadOptions {
  readonly noread?: boolean;
}
export interface TableOptions {
  readonly keys?: readonly string[];
  readonly names?: readonly string[];
  /** WRITE, the default, or NOWRITE. */
  readonly write?: boolean;
  readonly share?: boolean;
  /** User id for the statistics. */
  readonly user?: string;
  readonly now?: () => Date;
}
export type OpenOptions = Omit<TableOptions, 'keys' | 'names'>;

export interface TableQuery {
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly rows: number;
  readonly position: number;
  /** The FIELDS list of the sort record; undefined when there is none. */
  readonly sortFields?: readonly string[];
  /** ARGLIST and NAMECOND of the active TBSARG. */
  readonly args?: readonly string[];
  readonly conditions?: readonly string[];
  readonly direction: ScanDirection;
}
/** What TBSTATS can tell from the table itself. STATUS1, STATUS3 and VIRTSIZE depend on files. */
export interface TableStatistics {
  readonly cdate: string;
  readonly cdate4d: string;
  readonly ctime: string;
  readonly udate: string;
  readonly udate4d: string;
  readonly utime: string;
  readonly user: string;
  /** Rows at the end of the create process; until then the rows that are there now. */
  readonly rowsCreated: number;
  readonly rowsCurrent: number;
  readonly rowsUpdated: number;
  readonly tableUpdates: number;
  readonly lastService: string;
  readonly lastReturnCode: number;
  /** 2 NOWRITE, 3 WRITE, 4 shared NOWRITE, 5 shared WRITE. */
  readonly status2: 2 | 3 | 4 | 5;
}

export interface SnapshotRow {
  /** Values of the keys and then the names. */
  readonly v: readonly string[];
  /** Extension variables. */
  readonly x?: Readonly<Record<string, string>>;
  /** Counted as an updated row in the statistics. */
  readonly u?: true;
}
/** What snapshot() returns: the data to save, and the revision for markSaved when it is on disk. */
export interface TableSave {
  readonly revision: number;
  readonly data: TableSnapshot;
}
/** The saved form of a table: plain JSON data. The name of the table is the name of its file. */
export interface TableSnapshot {
  readonly version: 1;
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly sort?: readonly string[];
  readonly stats: {
    readonly created: string;
    readonly updated: string;
    readonly user: string;
    readonly rowsCreated: number;
    readonly tableUpdates: number;
  };
  readonly rows: readonly SnapshotRow[];
}

const NAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
/** Windows opens a device for these names, whatever the extension of the file is. */
const DEVICE = /^(CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM\d|LPT\d)$/;
const CONDITION = /^(?:(EQ|NE|LE|LT|GE|GT)|(LE|LT|GE|GT)Y([1-7]))$/;
/** Two-digit years up to this one are 20xx, later ones 19xx: ISPF's YEAR_2000_SLIDING_RULE. */
const LAST_YEAR_OF_2000 = 65;
const LARGEST_NUMBER = 2_147_483_647;
const NO_VALUES: TableValues = new Map();

const severe = (short: string, long: string): CommandError => new CommandError(short, long, 20);

/** Text from outside for a message: at most 40 characters of it, without cutting a character in two. */
const shorten = (text: string): string => {
  const start = Array.from(text.slice(0, 82));
  return start.length > 40 ? `${start.slice(0, 40).join('')}...` : text;
};

/** The text without trailing blanks. Only U+0020 is a blank: trimEnd() would also take tabs and other spaces. */
function unpadded(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x20) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** The name in upper case. Throws RC 20 for one that is not a valid variable name. */
function checkedName(name: string): string {
  const upper = name.trim().toUpperCase();
  if (!NAME.test(upper)) throw severe('Invalid name', `"${shorten(name)}" is not a name of 1 to 8 letters, digits, @, # or $ that starts with no digit`);
  return upper;
}

/** The table name in upper case. Throws RC 20 for a name that must not become a file name. */
export function checkedTableName(name: string): string {
  const upper = checkedName(name);
  if (DEVICE.test(upper)) throw severe('Invalid table name', `${upper} is reserved by Windows and cannot name a table`);
  return upper;
}

/** A name list as services return it: (A B C), or null when it is empty. */
export const nameList = (names: readonly string[]): string => (names.length ? `(${names.join(' ')})` : '');

/**
 * Compares by Unicode code point, trailing blanks included. JavaScript compares UTF-16 units, where
 * the surrogates D800-DFFF of the characters above U+FFFF come before U+E000-U+FFFF. Adding 0x2800
 * makes them 10000-107FF: after every other unit, and equal to none.
 */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return rank(x) - rank(y);
  }
  return a.length - b.length;
}
const rank = (unit: number): number => (unit >= 0xd800 && unit <= 0xdfff ? unit + 0x2800 : unit);

/** Puts the century before the two-digit year at character `offset` (1-7). Text without a year stays as it is. */
function withCentury(text: string, offset: number): string {
  let at = 0;
  for (let n = 1; n < offset; n++) at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
  const year = text.slice(at, at + 2);
  if (!/^\d\d$/.test(year)) return text;
  return `${text.slice(0, at)}${Number(year) <= LAST_YEAR_OF_2000 ? '20' : '19'}${text.slice(at)}`;
}

/** The value of a field with sort type N. Throws RC 16 for what TBSORT cannot convert. */
function toNumber(text: string, field: string): number {
  const fail = (why: string): CommandError => new CommandError('Numeric convert error', `"${shorten(text)}" in ${field} ${why}`, 16);
  if (text.length > 16) throw fail('is longer than the 16 characters of a numeric sort field');
  // Blanks may come before the sign and after it, but not at the end.
  const parts = /^ *([+-]?) *(\d+\.?\d*|\.\d+)$/.exec(text);
  if (!parts) throw fail('is not a decimal number');
  const size = Number(parts[2]);
  if (size > LARGEST_NUMBER) throw fail(`is larger than ${LARGEST_NUMBER}`);
  return parts[1] === '-' ? -size : size;
}

interface Row {
  readonly id: number;
  /** Values of the keys and then the names. Never changed in place, so that snapshots can share it. */
  cells: readonly string[];
  extensions: TableValues;
  /** Counted in the statistics as an updated row. */
  updated: boolean;
  /** The block of the row list that holds the row. */
  block?: Row[];
}

const BLOCK_SIZE = 1024;

/**
 * The rows in order, in blocks of at most BLOCK_SIZE. Inserting, deleting, finding a row by number
 * and finding the number of a row all touch one block and the list of blocks, so none of them has
 * to move or renumber the whole table.
 */
class RowList implements Iterable<Row> {
  private blocks: Row[][] = [];
  length = 0;

  constructor(rows: readonly Row[] = []) {
    // Half full, so that the first inserts do not split every block.
    for (let i = 0; i < rows.length; i += BLOCK_SIZE / 2) this.blocks.push(this.adopt(rows.slice(i, i + BLOCK_SIZE / 2)));
    this.length = rows.length;
  }

  private adopt(block: Row[]): Row[] {
    for (const row of block) row.block = block;
    return block;
  }

  /** Block index and offset of a row number, or undefined outside the table. */
  private locate(position: number): [number, number] | undefined {
    let left = position - 1;
    if (left < 0) return undefined;
    for (let i = 0; i < this.blocks.length; i++) {
      const size = this.blocks[i]!.length;
      if (left < size) return [i, left];
      left -= size;
    }
    return undefined;
  }

  at(position: number): Row | undefined {
    const place = this.locate(position);
    return place && this.blocks[place[0]]![place[1]];
  }

  /** The number of a row of this list. */
  positionOf(row: Row): number {
    let before = 0;
    for (const block of this.blocks) {
      if (block === row.block) return before + block.indexOf(row) + 1;
      before += block.length;
    }
    return 0;
  }

  /** Inserts after row number `after`; 0 inserts before the first row. */
  insert(row: Row, after: number): void {
    const [index, offset] = this.locate(after) ?? [0, -1];
    const block = this.blocks[index];
    this.length++;
    if (!block) {
      this.blocks.push(this.adopt([row]));
      return;
    }
    block.splice(offset + 1, 0, row);
    row.block = block;
    if (block.length > BLOCK_SIZE) this.blocks.splice(index + 1, 0, this.adopt(block.splice(BLOCK_SIZE / 2)));
  }

  remove(row: Row): void {
    const block = row.block;
    if (!block) return;
    block.splice(block.indexOf(row), 1);
    if (!block.length) this.blocks.splice(this.blocks.indexOf(block), 1);
    row.block = undefined;
    this.length--;
  }

  /** The first row that passes the test, from a row number on, forward (1) or backward (-1). */
  find(from: number, step: 1 | -1, test: (row: Row) => boolean): Row | undefined {
    const place = this.locate(from);
    if (!place) return undefined;
    let [index, offset] = place;
    for (let block = this.blocks[index]; block; block = this.blocks[index]) {
      for (let row = block[offset]; row; row = block[offset]) {
        if (test(row)) return row;
        offset += step;
      }
      index += step;
      offset = step === 1 ? 0 : (this.blocks[index]?.length ?? 0) - 1;
    }
    return undefined;
  }

  *[Symbol.iterator](): Iterator<Row> {
    for (const block of this.blocks) yield* block;
  }
}

interface SortField {
  readonly name: string;
  readonly column: number;
  readonly numeric: boolean;
  /** Offset of a two-digit year for type Yn; 0 for the other types. */
  readonly year: number;
  readonly descending: boolean;
}
interface SortRecord {
  /** The FIELDS list as given to TBSORT, in upper case. */
  readonly list: readonly string[];
  readonly fields: readonly SortField[];
}
type SortKey = readonly (string | number)[];

/** The values of a row that decide its place. Throws RC 16 for a value that is not numeric. */
const sortKey = (cells: readonly string[], fields: readonly SortField[]): SortKey => fields.map((f) => {
  const cell = cells[f.column] ?? '';
  if (f.numeric) return toNumber(cell, f.name);
  const text = unpadded(cell);
  return f.year ? withCentury(text, f.year) : text;
});

function compareKeys(a: SortKey, b: SortKey, fields: readonly SortField[]): number {
  for (let i = 0; i < fields.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    const d = typeof x === 'number' && typeof y === 'number' ? x - y : compareText(String(x), String(y));
    if (d) return fields[i]!.descending ? -d : d;
  }
  return 0;
}

interface Argument {
  readonly name: string;
  /** Column number, or -1 for an extension variable. */
  readonly column: number;
  /** The text to compare with, without trailing blanks; for a generic argument also without its asterisk. */
  readonly text: string;
  /** Length of a generic argument: only so much of the row value is compared. */
  readonly prefix?: number;
  readonly operator: string;
  readonly year: number;
}

function argument(name: string, column: number, value: string, condition = 'EQ'): Argument {
  const parts = CONDITION.exec(condition.trim().toUpperCase());
  if (!parts) throw severe('Invalid scan operator', `${shorten(condition)} is not EQ, NE, LE, LT, GE or GT; the last four may have Y1 to Y7 after them`);
  const year = Number(parts[3] ?? 0);
  // Generic when the last nonblank character is an asterisk: DATA*12* finds what starts with DATA*12.
  const used = unpadded(value);
  const generic = used.endsWith('*');
  const prefix = used.length - 1;
  const text = generic ? unpadded(used.slice(0, prefix)) : used;
  return { name, column, text: year ? withCentury(text, year) : text, ...(generic && { prefix }), operator: parts[1] ?? parts[2]!, year };
}

/** Whether a row satisfies one argument. A row without the extension variable never does, not even for NE. */
function matches(row: Row, arg: Argument): boolean {
  let value = arg.column < 0 ? row.extensions.get(arg.name) : row.cells[arg.column];
  if (value === undefined) return false;
  if (arg.prefix !== undefined) value = value.slice(0, arg.prefix);
  // After the cut, because blanks inside the value can be at the end now: 'A *' finds 'A' and 'A B'.
  value = unpadded(value);
  if (arg.year) value = withCentury(value, arg.year);
  switch (arg.operator) {
    case 'EQ': return value === arg.text;
    case 'NE': return value !== arg.text;
    case 'LT': return compareText(value, arg.text) < 0;
    case 'LE': return compareText(value, arg.text) <= 0;
    case 'GT': return compareText(value, arg.text) > 0;
    default: return compareText(value, arg.text) >= 0;
  }
}

interface SearchArgument {
  readonly args: readonly Argument[];
  readonly direction: ScanDirection;
  readonly list: readonly string[] | undefined;
  readonly conditions: readonly string[] | undefined;
}

/**
 * The last revision that was given to any table. All tables share the counter: after TBCREATE with
 * REPLACE, the end of a save of the old table must not mark the new one of that name as saved.
 */
let lastRevision = 0;

/**
 * One open table. The methods named after a TB service follow it exactly: they return its return
 * code, move the CRP as it does and are remembered as the last service. RC 16 and 20 change nothing.
 * The other methods are for panels and for saving: they are not remembered, and only moveTo and
 * deleteRow can move the CRP.
 *
 * Keep a Table no longer than one service or panel step, and look it up by name in OpenTables
 * again after that: TBCREATE with REPLACE puts another table in its place.
 */
export class Table {
  readonly name: string;
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly write: boolean;
  readonly shared: boolean;
  /** Use count of a shared table: how many TBCREATE and TBOPEN requests have it open. */
  uses = 1;

  private readonly columns: readonly string[];
  private readonly columnOf: ReadonlyMap<string, number>;
  private rows = new RowList();
  private readonly byId = new Map<number, Row>();
  /** Rows by their key values; empty for a table without keys. */
  private readonly byKey = new Map<string, Row>();
  /** The row of the CRP, or undefined at TOP. As a row, not a number, it stays right when other rows move. */
  private current: Row | undefined;
  private sortRecord: SortRecord | undefined;
  private search: SearchArgument | undefined;
  private nextId = 1;
  /** Gets a new number with every change that a snapshot would show. */
  private lastChange = ++lastRevision;
  /** The revision that is on disk; 0 for a table that never was. */
  private savedRevision = 0;

  private readonly now: () => Date;
  private readonly user: string;
  private created: Date;
  private lastUpdate: Date;
  private lastUser: string;
  /** Rows at the end of the create process; undefined while that process runs. */
  private rowsCreated: number | undefined;
  private updatedRows = 0;
  /** Update processes before this one that changed a row. */
  private earlierUpdates = 0;
  private rowsChanged = false;
  private lastService = 'TBCREATE';
  private lastReturnCode = 0;

  /** Throws CommandError with RC 20 for an invalid or repeated name. */
  constructor(name: string, options: TableOptions = {}) {
    this.name = checkedTableName(name);
    this.keys = (options.keys ?? []).map(checkedName);
    this.names = (options.names ?? []).map(checkedName);
    this.columns = [...this.keys, ...this.names];
    this.columnOf = new Map(this.columns.map((column, i) => [column, i]));
    if (this.columnOf.size !== this.columns.length) {
      const twice = this.columns.find((column, i) => this.columns.indexOf(column) !== i);
      throw severe('Duplicate name', `${twice} is more than once in the keys and names of table ${this.name}`);
    }
    this.write = options.write ?? true;
    this.shared = options.share ?? false;
    this.now = options.now ?? (() => new Date());
    this.user = this.lastUser = options.user ?? '';
    this.created = this.lastUpdate = this.now();
  }

  // ------------------------------------------------------------- state

  get rowCount(): number {
    return this.rows.length;
  }

  /** The CRP; 0 is TOP. */
  get position(): number {
    return this.current ? this.rows.positionOf(this.current) : 0;
  }

  /** Whether the table has a sort record. */
  get sorted(): boolean {
    return this.sortRecord !== undefined;
  }

  /**
   * Whether the table differs from its file. It is true for a new table, until that is saved. It can
   * be true for NOWRITE tables too, which are never saved: to know whether there is something to
   * save or to ask about, test `write && changed`.
   */
  get changed(): boolean {
    return this.lastChange !== this.savedRevision;
  }

  /** The revision that a snapshot would have now. It differs from that of an earlier snapshot when the table was changed since. */
  get revision(): number {
    return this.lastChange;
  }

  /**
   * To be called with the revision of a snapshot when that is safely on disk. Changes made while it
   * was written have a later revision, so they still count as unsaved. Do not call it for a copy
   * under another name (NAME of TBSAVE): the file of this table does not have the changes then.
   */
  markSaved(revision: number): void {
    this.savedRevision = revision;
  }

  /**
   * Remembers a service that another module did, such as TBOPEN, TBSAVE or TBDISPL. The service
   * layer must also call it for the failures that it finds itself before it comes here, such as
   * RC 20 for a wrong operand or RC 16 for a truncated variable; else the last return code is wrong.
   */
  recordService(service: string, rc: number): void {
    this.lastService = service;
    this.lastReturnCode = rc;
  }

  statistics(): TableStatistics {
    const [cdate4d, ctime] = dateAndTime(this.created);
    const [udate4d, utime] = dateAndTime(this.lastUpdate);
    return {
      cdate: cdate4d.slice(2), cdate4d, ctime, udate: udate4d.slice(2), udate4d, utime, user: this.lastUser,
      rowsCreated: this.rowsCreated ?? this.rows.length, rowsCurrent: this.rows.length, rowsUpdated: this.updatedRows, tableUpdates: this.tableUpdates,
      lastService: this.lastService, lastReturnCode: this.lastReturnCode,
      status2: this.shared ? (this.write ? 5 : 4) : this.write ? 3 : 2,
    };
  }

  /** Update processes in which a row changed. The create process is not one of them. */
  private get tableUpdates(): number {
    return this.earlierUpdates + (this.rowsCreated !== undefined && this.rowsChanged ? 1 : 0);
  }

  // ------------------------------------------------------------- services

  /** TBADD. RC 8 when a row has these keys already. */
  tbadd(values: TableValues, options: UpdateOptions = {}): TableResult {
    return this.service('TBADD', () => this.add(this.fromDialog(values, options), this.position, options.order ?? false));
  }

  /** TBPUT: updates the current row. RC 8 at TOP, or when the keys are not those of the current row. */
  tbput(values: TableValues, options: UpdateOptions = {}): TableResult {
    return this.service('TBPUT', () => {
      const data = this.fromDialog(values, options);
      const row = this.current;
      if (!row || this.keyOf(row.cells) !== this.keyOf(data.cells)) return this.top(8);
      this.rewrite(row, data, options.order ?? false);
      return this.result(0);
    });
  }

  /** TBMOD: updates the row with these keys, or adds one with RC 8. Without keys it is TBADD. */
  tbmod(values: TableValues, options: UpdateOptions = {}): TableResult {
    return this.service('TBMOD', () => {
      const data = this.fromDialog(values, options);
      const order = options.order ?? false;
      if (!this.keys.length) return this.add(data, this.position, order);
      const row = this.byKey.get(this.keyOf(data.cells));
      if (!row) {
        this.add(data, this.rows.length, order);
        return this.result(8);
      }
      this.rewrite(row, data, order);
      this.current = row;
      return this.result(0);
    });
  }

  /** TBDELETE: deletes the row with these keys, or the current row of a table without keys. */
  tbdelete(values: TableValues = NO_VALUES): TableResult {
    return this.service('TBDELETE', () => {
      const row = this.wanted(values);
      if (!row) return this.top(8);
      this.current = this.rows.at(this.rows.positionOf(row) - 1);
      this.drop(row);
      return this.result(0);
    });
  }

  /** TBGET: retrieves the row with these keys, or the current row of a table without keys. */
  tbget(values: TableValues = NO_VALUES, options: ReadOptions = {}): TableRowResult {
    return this.service('TBGET', () => this.goTo(this.wanted(values), options));
  }

  /** TBEXIST: always RC 8 for a table without keys. */
  tbexist(values: TableValues): TableResult {
    return this.service('TBEXIST', () => {
      this.current = this.keys.length ? this.wanted(values) : undefined;
      return this.result(this.current ? 0 : 8);
    });
  }

  tbtop(): TableResult {
    return this.service('TBTOP', () => this.top(0));
  }

  /** TBBOTTOM. RC 8 for an empty table. */
  tbbottom(options: ReadOptions = {}): TableRowResult {
    return this.service('TBBOTTOM', () => this.goTo(this.rows.at(this.rows.length), options));
  }

  /**
   * TBSKIP: `number` rows on, from the row with `rowid` or else from the CRP. The default is 1
   * without a rowid and 0 with one. RC 8 outside the table and for a rowid that no row has.
   */
  tbskip(options: ReadOptions & { readonly number?: number; readonly rowid?: number } = {}): TableRowResult {
    return this.service('TBSKIP', () => {
      const { number = options.rowid === undefined ? 1 : 0, rowid } = options;
      if (!Number.isSafeInteger(number)) throw severe('Invalid number', 'NUMBER of TBSKIP must be a whole number');
      const start = rowid === undefined ? this.position : this.positionOf(rowid);
      return this.goTo(rowid !== undefined && !start ? undefined : this.rows.at(start + number), options);
    });
  }

  /**
   * TBSARG: all columns that are not null or blank become the search argument, and all variables in `args`,
   * null or not. `conditions` is the NAMECOND list: name, condition, name, condition...
   * RC 8 when that gives no argument; the former argument is gone then too.
   */
  tbsarg(values: TableValues, options: { readonly args?: readonly string[]; readonly direction?: ScanDirection; readonly conditions?: readonly string[] } = {}): TableResult {
    return this.service('TBSARG', () => {
      const list = options.args?.map(checkedName) ?? [];
      const conditions = options.conditions?.map((word) => word.trim().toUpperCase()) ?? [];
      if (conditions.length % 2) throw severe('Invalid name-op pair', 'NAMECOND needs a condition for every name');
      const conditionOf = new Map<string, string>();
      for (let i = 0; i < conditions.length; i += 2) {
        const name = conditions[i]!;
        if (!this.columnOf.has(name) && !list.includes(name)) throw severe('Invalid name-op pair', `${shorten(name)} in NAMECOND is not a key, a name or an extension variable of ARGLIST`);
        // Made here only to check it: a condition for a null column is not used, but must be valid.
        argument(name, -1, '', conditions[i + 1]!);
        conditionOf.set(name, conditions[i + 1]!);
      }
      const names = new Set([...this.columns.filter((name) => unpadded(values.get(name) ?? '')), ...list]);
      const args = [...names].map((name) => this.argumentFor(name, values.get(name) ?? '', conditionOf.get(name)));
      this.search = args.length
        ? { args, direction: options.direction ?? 'NEXT', list: list.length ? list : undefined, conditions: conditions.length ? conditions : undefined }
        : undefined;
      return this.result(args.length ? 0 : 8);
    });
  }

  /**
   * TBSCAN: the next row that matches `args` (ARGLIST) under `conditions` (CONDLIST), or without
   * `args` the argument of TBSARG. Without a direction, the one of TBSARG holds for its argument.
   */
  tbscan(values: TableValues = NO_VALUES, options: ReadOptions & { readonly args?: readonly string[]; readonly direction?: ScanDirection; readonly conditions?: readonly string[] } = {}): TableRowResult {
    return this.service('TBSCAN', () => {
      const list = options.args?.map(checkedName) ?? [];
      let args = this.search?.args;
      let direction = options.direction ?? 'NEXT';
      if (list.length) {
        const conditions = options.conditions ?? [];
        if (conditions.length > list.length) throw severe('Too many operators', 'CONDLIST has more conditions than ARGLIST has names');
        args = list.map((name, i) => this.argumentFor(name, values.get(name) ?? '', conditions[i]));
      } else {
        direction = options.direction ?? this.search?.direction ?? 'NEXT';
      }
      if (!args) throw severe('No scan arguments', `No arguments established for TBSCAN of table ${this.name}`);
      return this.goTo(this.seek(args, this.position, direction), options);
    });
  }

  /**
   * TBSORT. `fields` is the FIELDS list: name, type (C, B, N or Y1 to Y7), order (A or D), name...
   * Only the last field may leave out its order, or its type and order. Equal rows keep their order.
   */
  tbsort(fields: readonly string[]): TableResult {
    return this.service('TBSORT', () => {
      const record = this.parseSort(fields);
      const before = [...this.rows];
      const after = sortRows(before, record.fields);
      const moved = after.some((row, i) => row !== before[i]);
      if (moved) this.rows = new RowList(after);
      // Sorting a sorted table again changes nothing that is saved.
      if (moved || this.sortRecord?.list.join() !== record.list.join()) this.touch();
      this.sortRecord = record;
      return this.top(0);
    });
  }

  /** TBQUERY. It cannot fail for an open table: RC 0. */
  tbquery(): TableQuery {
    this.recordService('TBQUERY', 0);
    return {
      keys: this.keys, names: this.names, rows: this.rows.length, position: this.position, sortFields: this.sortRecord?.list,
      args: this.search?.list, conditions: this.search?.conditions, direction: this.search?.direction ?? 'NEXT',
    };
  }

  /** TBVCLEAR: the variables to set, which are all columns with a null value. RC 0. */
  tbvclear(): TableValues {
    this.recordService('TBVCLEAR', 0);
    return new Map(this.columns.map((name) => [name, '']));
  }

  // ------------------------------------------------------------- rows by number, for panels

  /** Reads a row. Undefined outside the table. */
  row(position: number): TableRow | undefined {
    const row = this.rows.at(position);
    if (!row) return undefined;
    const pairs = this.columns.map((name, i): [string, string] => [name, row.cells[i]!]);
    return {
      position, rowid: row.id, extensions: row.extensions,
      keys: new Map(pairs.slice(0, this.keys.length)), names: new Map(pairs.slice(this.keys.length)),
    };
  }

  /** The number of the row with a rowid, or 0 when it is gone. */
  positionOf(rowid: number): number {
    const row = this.byId.get(rowid);
    return row ? this.rows.positionOf(row) : 0;
  }

  /** Moves the CRP to a row, or to TOP for 0. False, and no move, outside the table. */
  moveTo(position: number): boolean {
    const row = this.rows.at(position);
    if (!row && position !== 0) return false;
    this.current = row;
    return true;
  }

  /**
   * Finds the first row after row `from` that matches all pairs of a variable and a value, which may
   * be generic. Without pairs it uses the argument of TBSARG, with its conditions. Returns the number
   * and rowid of the row; RC 8 when there is none or nothing to look for; RC 20 for an invalid name.
   */
  findRow(from: number, pairs?: readonly (readonly [name: string, value: string])[]): TableRowResult {
    return this.attempt(() => {
      const args = pairs ? pairs.map(([name, value]) => this.argumentFor(checkedName(name), value)) : this.search?.args;
      const row = args?.length ? this.seek(args, from, 'NEXT') : undefined;
      return row ? this.found(row) : this.result(8);
    });
  }

  /**
   * Adds a row after row number `after` (0 is TOP), or in its place when the table is sorted.
   * RC 8 for keys that another row has. Returns the number and rowid of the new row.
   */
  addRow(after: number, data: TableRowData): TableRowResult {
    return this.attempt(() => {
      if (after !== 0 && !this.rows.at(after)) throw severe('Row number invalid', `Table ${this.name} has no row ${after}`);
      const contents = this.fromPanel(data);
      if (this.keys.length && this.byKey.has(this.keyOf(contents.cells))) return this.result(8);
      return this.found(this.insert(contents, after, true));
    });
  }

  /**
   * Replaces the whole contents of a row, keys included. RC 8 for keys that another row has. The
   * row moves when the table is sorted and its place changed; its rowid stays. Returns its number.
   */
  replaceRow(position: number, data: TableRowData): TableRowResult {
    return this.attempt(() => {
      const row = this.rows.at(position);
      if (!row) throw severe('Row number invalid', `Table ${this.name} has no row ${position}`);
      const contents = this.fromPanel(data);
      const other = this.keys.length ? this.byKey.get(this.keyOf(contents.cells)) : row;
      if (other && other !== row) return this.result(8);
      this.rewrite(row, contents, true);
      return this.found(row);
    });
  }

  /** Deletes a row. RC 8 outside the table. The CRP moves only if it was on this row: to the row before. */
  deleteRow(position: number): TableResult {
    return this.attempt(() => {
      const row = this.rows.at(position);
      if (!row) return this.result(8);
      if (row === this.current) this.current = this.rows.at(position - 1);
      this.drop(row);
      return this.result(0);
    });
  }

  // ------------------------------------------------------------- saving

  /**
   * The table as plain data. Values are shared with the table but never changed, so the snapshot
   * stays as it is while the table goes on. What is on disk has ended its create process, so the
   * original number of rows is filled in.
   */
  snapshot(): TableSave {
    const rows: SnapshotRow[] = [];
    for (const row of this.rows) {
      rows.push({ v: row.cells, ...(row.extensions.size && { x: Object.fromEntries(row.extensions) }), ...(row.updated && { u: true as const }) });
    }
    const data: TableSnapshot = {
      version: 1, keys: this.keys, names: this.names, ...(this.sortRecord && { sort: this.sortRecord.list }),
      stats: {
        created: this.created.toISOString(), updated: this.lastUpdate.toISOString(), user: this.lastUser,
        rowsCreated: this.rowsCreated ?? this.rows.length, tableUpdates: this.tableUpdates,
      },
      rows,
    };
    return { revision: this.lastChange, data };
  }

  /**
   * Opens a table from the `data` of a snapshot, which can be damaged or edited by hand: everything
   * is checked. Throws CommandError with RC 20 that says what is wrong. The CRP is at TOP.
   */
  static restore(name: string, data: unknown, options: OpenOptions = {}): Table {
    const wrong = (what: string): CommandError => severe('Table format error', `Table ${shorten(name.toUpperCase())} cannot be read: ${what}`);
    if (!isRecord(data)) throw wrong('it is not a table');
    // String() of an object can fail, so only simple values are shown.
    if (data.version !== 1) throw wrong(`version ${typeof data.version === 'number' || typeof data.version === 'string' ? `${shorten(String(data.version))} ` : ''}is not supported`);
    if (!isTexts(data.keys) || !isTexts(data.names)) throw wrong('the keys or names are not lists of names');
    if (data.sort !== undefined && !isTexts(data.sort)) throw wrong('the sort record is not a list');
    const stats = data.stats;
    if (!isRecord(stats) || typeof stats.user !== 'string' || !isCount(stats.rowsCreated) || !isCount(stats.tableUpdates)) throw wrong('the statistics are not valid');
    const created = toDate(stats.created);
    const updated = toDate(stats.updated);
    if (!created || !updated) throw wrong('a date in the statistics is not valid');
    if (!Array.isArray(data.rows)) throw wrong('it has no list of rows');

    const table = new Table(name, { ...options, keys: data.keys, names: data.names });
    const rows = data.rows.map((item: unknown, i): Row => {
      if (!isRecord(item) || !isTexts(item.v) || item.v.length !== table.columns.length) throw wrong(`row ${i + 1} does not have ${table.columns.length} values`);
      const extensions = item.x === undefined ? {} : item.x;
      if (!isRecord(extensions)) throw wrong(`row ${i + 1} has invalid extension variables`);
      const pairs = Object.entries(extensions).map(([variable, value]): [string, string] => {
        if (!NAME.test(variable) || typeof value !== 'string') throw wrong(`row ${i + 1} has an invalid extension variable "${shorten(variable)}"`);
        return [variable, value];
      });
      const row: Row = { id: table.nextId++, cells: [...item.v], extensions: pairs.length ? new Map(pairs) : NO_VALUES, updated: item.u === true };
      if (table.keys.length) {
        const key = table.keyOf(row.cells);
        if (table.byKey.has(key)) throw wrong(`row ${i + 1} has the same keys as another row`);
        table.byKey.set(key, row);
      }
      table.byId.set(row.id, row);
      if (row.updated) table.updatedRows++;
      return row;
    });
    if (data.sort) {
      // ORDER looks for a place by halving, which needs rows that really are in order. A file that
      // was edited by hand may not be; sorting rows that are in order changes nothing.
      try {
        table.sortRecord = table.parseSort(data.sort);
        table.rows = new RowList(sortRows(rows, table.sortRecord.fields));
      } catch (e) {
        throw e instanceof CommandError ? wrong(`the sort record does not fit: ${e.long}`) : e;
      }
    } else {
      table.rows = new RowList(rows);
    }
    table.created = created;
    table.lastUpdate = updated;
    table.lastUser = stats.user;
    table.rowsCreated = stats.rowsCreated;
    table.earlierUpdates = stats.tableUpdates;
    table.savedRevision = table.lastChange;
    table.lastService = 'TBOPEN';
    return table;
  }

  // ------------------------------------------------------------- internals

  /** Runs a service and remembers it with its return code. */
  private service<T extends TableResult>(name: string, work: () => T): T | TableResult {
    const result = this.attempt(work);
    this.recordService(name, result.rc);
    return result;
  }

  /** Turns the errors with RC 16 and 20 into results. Work throws them before it changes anything. */
  private attempt<T extends TableResult>(work: () => T): T | TableResult {
    try {
      return work();
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return { rc: e.rc === 16 ? 16 : 20, position: this.position, short: e.short, long: e.long };
    }
  }

  private result(rc: TableReturnCode): TableResult {
    return { rc, position: this.position };
  }

  private top(rc: TableReturnCode): TableResult {
    this.current = undefined;
    return { rc, position: 0 };
  }

  /** Moves the CRP to a row and retrieves it, or to TOP with RC 8 when there is no such row. */
  private goTo(row: Row | undefined, options: ReadOptions): TableRowResult {
    if (!row) return this.top(8);
    this.current = row;
    const found = { ...this.result(0), rowid: row.id, extensions: [...row.extensions.keys()] };
    if (options.noread) return found;
    // Columns last: they win over extension variables of the same name.
    const values = new Map(row.extensions);
    this.columns.forEach((name, i) => values.set(name, row.cells[i]!));
    return { ...found, values };
  }

  /** The number and rowid of a row, for the panel methods. */
  private found(row: Row): TableRowResult {
    return { rc: 0, position: this.rows.positionOf(row), rowid: row.id };
  }

  /** The key values without trailing blanks, as one text for the index. JSON keeps ("A", "BC") and ("AB", "C") apart. */
  private keyOf(cells: readonly string[]): string {
    return this.keys.length === 1 ? unpadded(cells[0]!) : JSON.stringify(cells.slice(0, this.keys.length).map(unpadded));
  }

  /** The row that TBGET and TBDELETE work on: by key, or the current row without keys. */
  private wanted(values: TableValues): Row | undefined {
    return this.keys.length ? this.byKey.get(this.keyOf(this.cellsOf(values))) : this.current;
  }

  private cellsOf(values: TableValues): string[] {
    return this.columns.map((name) => values.get(name) ?? '');
  }

  /** Row contents from dialog variables: the columns and the extension variables in SAVE. */
  private fromDialog(values: TableValues, options: UpdateOptions): Pick<Row, 'cells' | 'extensions'> {
    const save = options.save?.map(checkedName) ?? [];
    return { cells: this.cellsOf(values), extensions: save.length ? new Map(save.map((name) => [name, values.get(name) ?? ''])) : NO_VALUES };
  }

  private fromPanel(data: TableRowData): Pick<Row, 'cells' | 'extensions'> {
    const extensions = data.extensions?.size ? new Map([...data.extensions].map(([name, value]) => [checkedName(name), value])) : NO_VALUES;
    return { cells: this.cellsOf(data.columns), extensions };
  }

  private argumentFor(name: string, value: string, condition?: string): Argument {
    return argument(name, this.columnOf.get(name) ?? -1, value, condition);
  }

  /** The nearest row before or after a row number that matches. PREVIOUS from TOP starts at the last row. */
  private seek(args: readonly Argument[], from: number, direction: ScanDirection): Row | undefined {
    const test = (row: Row): boolean => args.every((arg) => matches(row, arg));
    if (direction === 'NEXT') return this.rows.find(from + 1, 1, test);
    return this.rows.find(from === 0 ? this.rows.length : from - 1, -1, test);
  }

  /** TBADD, also for TBMOD: the CRP goes to the new row. */
  private add(data: Pick<Row, 'cells' | 'extensions'>, after: number, order: boolean): TableResult {
    if (this.keys.length && this.byKey.has(this.keyOf(data.cells))) return this.top(8);
    this.current = this.insert(data, after, order);
    return this.result(0);
  }

  /** Inserts a row whose keys are known to be new: by the sort record with ORDER, else after a row number. */
  private insert(data: Pick<Row, 'cells' | 'extensions'>, after: number, order: boolean): Row {
    const place = order && this.sortRecord ? this.placeFor(sortKey(data.cells, this.sortRecord.fields), this.sortRecord.fields) : after;
    if (!order) this.sortRecord = undefined;
    const row: Row = { id: this.nextId++, cells: data.cells, extensions: data.extensions, updated: false };
    this.rows.insert(row, place);
    this.byId.set(row.id, row);
    if (this.keys.length) this.byKey.set(this.keyOf(row.cells), row);
    // Rows added in the create process are the original rows, so they are not counted as updated.
    this.count(row, this.rowsCreated !== undefined);
    return row;
  }

  /** Replaces the contents of a row, whose keys no other row may have, and moves it if ORDER needs that. */
  private rewrite(row: Row, data: Pick<Row, 'cells' | 'extensions'>, order: boolean): void {
    const fields = order ? this.sortRecord?.fields : undefined;
    // First of all, because this is what can fail.
    const key = fields && sortKey(data.cells, fields);
    if (!order) this.sortRecord = undefined;
    const oldKey = this.keyOf(row.cells);
    const newKey = this.keyOf(data.cells);
    row.cells = data.cells;
    row.extensions = data.extensions;
    if (this.keys.length && oldKey !== newKey) {
      this.byKey.delete(oldKey);
      this.byKey.set(newKey, row);
      // A new key counts as a deleted and an added row.
      this.count(row, this.rowsCreated !== undefined);
    } else {
      this.count(row, true);
    }
    if (!fields || !key) return;
    const at = this.rows.positionOf(row);
    const before = this.rows.at(at - 1);
    const after = this.rows.at(at + 1);
    const inPlace = (!before || compareKeys(sortKey(before.cells, fields), key, fields) <= 0) && (!after || compareKeys(key, sortKey(after.cells, fields), fields) <= 0);
    if (inPlace) return;
    this.rows.remove(row);
    this.rows.insert(row, this.placeFor(key, fields));
  }

  /** The number of the last row that does not come after the sort key, found by halving. */
  private placeFor(key: SortKey, fields: readonly SortField[]): number {
    let low = 0;
    let high = this.rows.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (compareKeys(sortKey(this.rows.at(middle)!.cells, fields), key, fields) <= 0) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  private drop(row: Row): void {
    this.count(row, false);
    this.rows.remove(row);
    this.byId.delete(row.id);
    if (this.keys.length) this.byKey.delete(this.keyOf(row.cells));
  }

  /** Records a changed row in the statistics, and whether it is one of the updated rows from now on. */
  private count(row: Row, updated: boolean): void {
    this.updatedRows += Number(updated) - Number(row.updated);
    row.updated = updated;
    this.rowsChanged = true;
    this.touch();
  }

  private touch(): void {
    this.lastChange = ++lastRevision;
    this.lastUpdate = this.now();
    this.lastUser = this.user;
  }

  private parseSort(words: readonly string[]): SortRecord {
    const list = words.map((word) => word.trim().toUpperCase());
    if (!list.length) throw severe('Invalid sort key', 'FIELDS of TBSORT needs a field name');
    const fields: SortField[] = [];
    for (let i = 0; i < list.length; i += 3) {
      const [name = '', type = 'C', order = 'A'] = list.slice(i, i + 3);
      const column = this.columnOf.get(name);
      if (column === undefined) throw severe('Invalid sort key', `The name '${shorten(name)}' is not a column name of table ${this.name}`);
      if (!/^([CBN]|Y[1-7])$/.test(type)) throw severe('Invalid sort type', `Sort type '${shorten(type)}' of ${name} is not C, B, N or Y1 to Y7`);
      if (order !== 'A' && order !== 'D') throw severe('Invalid direction code', `Sort direction '${shorten(order)}' of ${name} is not A or D`);
      fields.push({ name, column, numeric: type === 'N', year: Number(type.slice(1)), descending: order === 'D' });
    }
    return { list, fields };
  }
}

/** The rows in a new order. The keys are made once per row, and before anything moves, as this can fail. */
function sortRows(rows: readonly Row[], fields: readonly SortField[]): Row[] {
  const keyed = rows.map((row) => ({ row, key: sortKey(row.cells, fields) }));
  return keyed.sort((a, b) => compareKeys(a.key, b.key, fields)).map((item) => item.row);
}

/** Local date as YYYY/MM/DD and time as HH.MM.SS. */
function dateAndTime(date: Date): [string, string] {
  const two = (n: number): string => String(n).padStart(2, '0');
  return [
    `${String(date.getFullYear()).padStart(4, '0')}/${two(date.getMonth() + 1)}/${two(date.getDate())}`,
    `${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`,
  ];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function toDate(value: unknown): Date | undefined {
  const date = new Date(typeof value === 'string' ? value : NaN);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** What TBCREATE returns: the table for RC 0 and 4, a message for the others. */
export interface CreateResult {
  readonly rc: 0 | 4 | 8 | 12 | 20;
  readonly table?: Table;
  readonly short?: string;
  readonly long?: string;
}

export interface CreateOptions extends TableOptions {
  readonly replace?: boolean;
  /**
   * Somebody else uses the table: another dialog or screen has it open, or, for WRITE, another
   * process has locked its file. Only the caller can know that.
   */
  readonly inUse?: boolean;
}

/** The open tables of one application instance. All its dialogs and screens share them. */
export class OpenTables implements Iterable<Table> {
  private readonly tables = new Map<string, Table>();

  get(name: string): Table | undefined {
    return this.tables.get(name.trim().toUpperCase());
  }

  /** Registers a table that TBOPEN restored. Throws RC 20 when that name is open: it must not be lost unnoticed. */
  add(table: Table): void {
    if (this.tables.has(table.name)) throw severe('Table is open', `Table ${table.name} is already open`);
    this.tables.set(table.name, table);
  }

  /** Forgets a table, for TBCLOSE and TBEND. */
  remove(name: string): boolean {
    return this.tables.delete(name.trim().toUpperCase());
  }

  /**
   * TBCREATE. `onDisk` says whether the table library has the table, which matters only for WRITE.
   * RC 4 when REPLACE replaced a table, open or on disk; the file stays until the new table is
   * saved. RC 8 when the table exists without REPLACE, or a shared table is on either side of it.
   * RC 12 when it is in use elsewhere. After RC 4 a Table that somebody still holds is no longer
   * the open table: its changes go nowhere, so holders must get it by name again.
   */
  create(name: string, options: CreateOptions = {}, onDisk = false): CreateResult {
    try {
      const table = new Table(name, options);
      const open = this.tables.get(table.name);
      if (open && (open.shared || table.shared)) return { rc: 8, short: 'Table is shared', long: `Table ${table.name} is open, and a shared table cannot replace or be replaced` };
      const exists = open !== undefined || (table.write && onDisk);
      if (exists && !options.replace) return { rc: 8, short: 'Table already exists', long: `Table ${table.name} already exists and REPLACE was not specified` };
      if (options.inUse) return { rc: 12, short: 'Table in use', long: `Table ${table.name} is in use by another dialog or process` };
      this.tables.set(table.name, table);
      const rc = exists ? 4 : 0;
      table.recordService('TBCREATE', rc);
      return { rc, table };
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return { rc: 20, short: e.short, long: e.long };
    }
  }

  [Symbol.iterator](): Iterator<Table> {
    return this.tables.values();
  }
}
