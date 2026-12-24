import { CommandError, textColumns, type Message } from '@ispf/core';
import { readValue, showValue } from '../../../macro/src/dialogtrace.ts';
import type { FunctionPool, TableServiceResult, TableServices } from '../../../macro/src/tableservices.ts';
import type { Table, TableRow } from '../../../macro/src/tables.ts';
import { FormScreen, note, type Navigator, type Screen } from '../screen.ts';
import { EditList, EditRow, LINE_COMMAND, type EditColumn, type EditError, type EditListSpec } from './editlist.ts';
import type { DialogTestHost } from './host.ts';
import { LiveForm, intercept, splitCommand } from './support.ts';
import { VARIABLE, errorAt, locate, wrong } from './traces.ts';

/**
 * Option 7.4, TABLES: shows and changes the rows of a table that the function under test has open.
 * z/OS V2R1 ISPF User's Guide Volume II, pages 391-404.
 *
 * Rows are read and written with the panel methods of Table and never through the function pool: the
 * variables of a program that waits at a breakpoint must not change because the user looks at a row.
 * A table can disappear, and its rows can move, whenever the user works on another screen. So a row is
 * known by its rowid, and the table is asked for again at each step: see RowPlace.
 */

const COMMAND_LINE = ' [[COMMAND ===>]] «cmd_______________________________________________________________»';
const PAIRS = [1, 2, 3, 4, 5, 6] as const;
/** The longest value that can be typed, as in ISPF. */
const MOST_VALUE = 2048;

/** For services that Dialog Test needs itself. Their error variables must not get into the program. */
const NO_VARIABLES: FunctionPool = { read: async (names) => names.map(() => undefined), write: () => undefined, clear: () => undefined };

const problem = (short: string, long: string): CommandError => new CommandError(short, long);
const notOpen = (name: string): CommandError => problem('Table is not open', `Table ${name} is not open for this function. Open it with OPEN TABLES, or with TBOPEN in option 6.`);
/** Trailing blanks of a value do not count, as in the table services. */
const isEmpty = (value: string): boolean => !value.trim();

interface Kept {
  values: Readonly<Record<string, string>>;
  /** The tables that option 7.4 has opened itself, for each function under test. */
  readonly opened: WeakMap<TableServices, Map<string, Table>>;
}

/** A row that stays the same one when others are added, deleted or sorted. */
class RowPlace {
  constructor(private readonly services: TableServices, private readonly table: Table, private readonly rowid: number) {}

  static at(services: TableServices, table: Table, position: number): RowPlace {
    const row = table.row(position);
    if (!row) throw problem('Row exceeds table size', `Table ${table.name} has ${table.rowCount} rows`);
    return new RowPlace(services, table, row.rowid);
  }

  get name(): string {
    return this.table.name;
  }
  /** The table with this row, now. Throws when one of them is gone. */
  find(): { readonly table: Table; readonly row: TableRow } {
    // TBCREATE with REPLACE makes another table with the same name.
    if (this.services.table(this.name) !== this.table) throw notOpen(this.name);
    const row = this.table.row(this.table.positionOf(this.rowid));
    if (!row) throw problem('Row not found', `The row was deleted from table ${this.name} in the meantime`);
    return { table: this.table, row };
  }
  get position(): number {
    return this.table.positionOf(this.rowid);
  }
}

// ------------------------------------------------------------- the fields of a row

/** A line of 7.4.1, 7.4.3 and 7.4.4. */
interface TableField {
  /** Key, name, or extension variable, which ISPF calls save variable. */
  readonly kind: 'K' | 'N' | 'S';
  /** The name in the table; empty for a line that the user has added. */
  readonly name: string;
  /** The value in the table, and how it was shown. As long as that is not typed over, the value stays exactly as it is. */
  readonly value: string;
  readonly shown: string;
}

function fieldRow(kind: TableField['kind'], name: string, value: string): EditRow<TableField> {
  const shown = showValue(value);
  return new EditRow<TableField>({ kind, name, value, shown }, { name, kind, value: shown });
}
const addedRow = (from?: EditRow<TableField>): EditRow<TableField> =>
  new EditRow<TableField>({ kind: 'S', name: '', value: from?.data.value ?? '', shown: from?.data.shown ?? '' }, from ? { name: from.get('name'), kind: 'S', value: from.get('value') } : {});
const fieldRows = ({ keys, names, extensions }: Pick<TableRow, 'keys' | 'names' | 'extensions'>): EditRow<TableField>[] => [
  ...[...keys].map(([name, value]) => fieldRow('K', name, value)),
  ...[...names].map(([name, value]) => fieldRow('N', name, value)),
  ...[...extensions].map(([name, value]) => fieldRow('S', name, value)),
];

const changed = (row: EditRow<TableField>): boolean => row.get('value') !== row.data.shown;
/** The value to be stored. `checkFields` has refused hex digits that are wrong. */
const valueOf = (row: EditRow<TableField>): string => (changed(row) ? readValue(row.get('value')) ?? '' : row.data.value);

/** The list of the variables of a row. The column A marks a value that is longer than its column. */
class FieldList extends EditList<TableField> {
  constructor(spec: Omit<EditListSpec<TableField>, 'columns' | 'topic' | 'blank'>, nav: Navigator, editable: boolean) {
    const typed = (): boolean => editable;
    super({
      ...spec, topic: 'DTEST', blank: () => addedRow(), ...(!editable && { lineCommands: false }),
      columns: [
        // The names of keys and names can be typed over, to be told that this is not possible, as in ISPF.
        { id: 'name', heading: 'VARIABLE', at: 7, width: 8, key: true, upper: true, pad: '_', ...(editable && { input: typed }) },
        { id: 'kind', heading: 'T', at: 17, width: 1, key: true, show: (row) => row.data.kind, fg: 'white' },
        { id: 'long', heading: 'A', at: 20, width: 1, key: true, show: (row) => (textColumns(row.get('value')) > (this.widthOf('value') ?? Infinity) ? 'T' : ''), fg: 'white' },
        { id: 'value', heading: 'VALUE', at: 23, width: 56, rest: true, most: MOST_VALUE, ...(editable && { input: typed }) },
      ] satisfies EditColumn<TableField>[],
    }, nav);
  }
}

/** Checks the lines of a row. A name that must not change gets its old text back. */
function checkFields(rows: readonly EditRow<TableField>[]): EditError<TableField> | undefined {
  for (const row of rows) {
    const { kind, name: own } = row.data;
    const name = row.get('name');
    if (kind !== 'S' && name !== own) {
      row.set('name', own);
      return errorAt(row, 'name', wrong('Key/name not modifiable', `${own} is a column of the table, so only its value can change`));
    }
    // ISPF ignores a line without a name, also when it has a value.
    if (!name) continue;
    if (!VARIABLE.test(name)) return errorAt(row, 'name', wrong('Invalid name', `${name} is not a name of 1 to 8 letters, digits, @, # or $ that starts with no digit`));
    if (changed(row) && readValue(row.get('value')) === undefined) return errorAt(row, 'value', wrong('Invalid hex data', "X'...' needs pairs of the digits 0-9 and A-F, which are the bytes of a text in UTF-8"));
  }
  return undefined;
}

/**
 * What the lines say about the whole row. When a name is on more than one line, the last one counts
 * for all, as in ISPF. Only a row that had such a pair before, an extension variable with the name of
 * a column, keeps both values as long as nobody changes one of them.
 */
function contentsOf(rows: readonly EditRow<TableField>[]): { readonly columns: Map<string, string>; readonly extensions: Map<string, string> } {
  const columns = new Map<string, string>();
  const extensions = new Map<string, string>();
  const groups = Map.groupBy(rows.filter((r) => r.get('name')), (r) => r.get('name'));
  for (const [name, group] of groups) {
    const untouched = group.every((r) => r.data.name === name && !changed(r));
    const last = group.at(-1);
    const isColumn = group.some((r) => r.data.kind !== 'S');
    for (const row of group) {
      const value = valueOf(untouched || !last ? row : last);
      if (row.data.kind !== 'S') columns.set(name, value);
      // A new line with the name of a column is about that column.
      else if (!isColumn || row.data.name === name) extensions.set(name, value);
    }
  }
  return { columns, extensions };
}

const duplicate = (rows: readonly EditRow<TableField>[]): EditError<TableField> | undefined => {
  const row = rows.find((r) => r.data.kind === 'K');
  return row && errorAt(row, 'value', wrong('Keys are not unique', 'Another row of the table has the same values of the keys. Change a key, or enter CANCEL.'));
};

const LOCATE = ['LOCATE', 'LOC', 'L'];
const locateName = (list: EditList<TableField>, operand: string): Message => locate(list, operand, { what: 'variable name', column: 'name', most: 8 });
const badLineCommand = wrong('Invalid line command', 'The line commands are I to insert, D to delete and R to repeat a line, each with a number if you want');

/** The next or the previous row, or a message at the end of the table. */
function neighbour(services: TableServices, place: RowPlace, step: 1 | -1): RowPlace | Message {
  const { table, row } = place.find();
  const position = row.position + step;
  if (position < 1) return note('Top of table', 'This is the first row of the table', 'warning');
  if (position > table.rowCount) return note('End of table', 'This is the last row of the table', 'warning');
  table.moveTo(position);
  return RowPlace.at(services, table, position);
}

/** Option 1. */
function displayRow(services: TableServices, start: RowPlace, nav: Navigator): Screen {
  let place = start;
  const list: FieldList = new FieldList({
    title: () => `DISPLAY ROW  TABLE ${place.name}  ROW ${place.position}`,
    rows: fieldRows(start.find().row), check: () => undefined, end: async () => undefined,
    commands: new Set([...LOCATE, 'NEXT', 'PREV']),
    command: async (verb, operand) => {
      if (LOCATE.includes(verb)) return locateName(list, operand);
      const next = neighbour(services, place, verb === 'NEXT' ? 1 : -1);
      if (!(next instanceof RowPlace)) return next;
      place = next;
      list.rows = fieldRows(place.find().row);
      list.show(0);
      return undefined;
    },
  }, nav, false);
  return list;
}

/** Keys and names stay in every row. A D with a number can start above one of them, at a line that was added there. */
function refuseDelete(list: () => readonly EditRow<TableField>[]): NonNullable<EditListSpec<TableField>['refuse']> {
  return (letter, row, count = 1) => {
    const from = list().indexOf(row);
    return letter === 'D' && list().slice(from, from + count).some((r) => r.data.kind !== 'S')
      ? wrong('Key/name protected', 'Keys and names are columns of the table. Only a variable with an S can be deleted from a row.') : undefined;
  };
}

type Contents = ReturnType<typeof contentsOf>;
/** Copies, because the table goes on using its own maps. */
const contentsIn = ({ keys, names, extensions }: TableRow): Contents => ({ columns: new Map([...keys, ...names]), extensions: new Map(extensions) });
const equalMaps = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean => a.size === b.size && [...a].every(([name, value]) => b.get(name) === value);
const equal = (a: Contents, b: Contents): boolean => equalMaps(a.columns, b.columns) && equalMaps(a.extensions, b.extensions);

/** Option 3. */
function modifyRow(services: TableServices, start: RowPlace, nav: Navigator): Screen {
  let place = start;
  /** The row as it was when its values were put on the screen. */
  let read: Contents;
  const fields = (): EditRow<TableField>[] => {
    const { row } = place.find();
    read = contentsIn(row);
    return fieldRows(row);
  };
  const store = (rows: readonly EditRow<TableField>[]): EditError<TableField> | Message => {
    const wanted = contentsOf(rows);
    // Not stored, or the table would count as changed.
    if (equal(wanted, read)) return note('Row not changed', 'Nothing was typed over, so the table is as it was');
    const { table, row } = place.find();
    if (!equal(contentsIn(row), read)) return wrong('Row was changed meanwhile', 'A program or another screen has changed this row since it was shown. CANCEL, and then modify it again.');
    const result = table.replaceRow(row.position, wanted);
    if (result.rc === 8) return duplicate(rows) ?? wrong('Keys are not unique', 'Another row has the same values of the keys');
    if (result.rc) return wrong(result.short ?? 'Row not modified', result.long ?? `Return code ${result.rc}`);
    return note('Row modified', `Row ${result.position} of table ${table.name} was modified`);
  };
  const list: FieldList = new FieldList({
    title: () => `MODIFY ROW  TABLE ${place.name}  ROW ${place.position}`,
    rows: fields(), copy: addedRow, refuse: refuseDelete(() => list.rows), check: checkFields,
    // A message in red is no reason to leave: what was typed would be lost.
    end: async (rows) => stay(rows, store(rows)),
    cancelled: note('Operation canceled', 'The row was not changed'),
    commands: new Set([...LOCATE, 'NEXT', 'PREV']),
    messages: { lineCommand: badLineCommand },
    command: async (verb, operand) => {
      if (LOCATE.includes(verb)) return locateName(list, operand);
      // As END first, so that nothing is lost.
      const stored = store(list.rows.filter((r) => !r.blank));
      if ('row' in stored) return stored.message;
      if (stored.severity === 'error') return stored;
      const next = neighbour(services, place, verb === 'NEXT' ? 1 : -1);
      if (next instanceof RowPlace) place = next;
      // Also at the end of the table: what was stored is the starting point now.
      list.rows = fields();
      list.show(0);
      return next instanceof RowPlace ? stored : next;
    },
  }, nav, true);
  return list;
}

function stay(rows: readonly EditRow<TableField>[], result: EditError<TableField> | Message): EditError<TableField> | Message {
  const [row] = rows;
  return 'row' in result || result.severity !== 'error' || !row ? result : { row, column: LINE_COMMAND, message: result };
}

/** Option 4. The new row comes after `after`, or at the top of the table without it. */
function addRow(host: DialogTestHost, services: TableServices, table: Table, after: RowPlace | undefined, nav: Navigator): Screen {
  const place = (): number => {
    if (services.table(table.name) !== table) throw notOpen(table.name);
    return after ? after.find().row.position : 0;
  };
  const add = (rows: readonly EditRow<TableField>[]): EditError<TableField> | Message => {
    const result = table.addRow(place(), contentsOf(rows));
    if (result.rc === 8) return duplicate(rows) ?? wrong('Keys are not unique', 'Another row has the same values of the keys');
    if (result.rc) return wrong(result.short ?? 'Row not added', result.long ?? `Return code ${result.rc}`);
    table.moveTo(result.position);
    return note('Row added', `The new row is row ${result.position} of table ${table.name}`);
  };
  const refused = wrong('Row not added', 'The row has no values. Type some, or enter CANCEL.');
  const list: FieldList = new FieldList({
    title: () => `ADD ROW  TABLE ${table.name}  AFTER ${after ? `ROW ${after.position}` : 'TOP'}`,
    rows: [...table.keys.map((k) => fieldRow('K', k, '')), ...table.names.map((n) => fieldRow('N', n, ''))],
    copy: addedRow, refuse: refuseDelete(() => list.rows), check: checkFields,
    end: async (rows) => {
      const [first] = rows;
      const { columns, extensions } = contentsOf(rows);
      if (first && [...columns.values(), ...extensions.values()].every(isEmpty)) {
        // RETURN and a jump mean no here too. They would come back to this question else, because the list under it is stored on the way.
        const stays = intercept(nav, async (typed) => {
          const { verb } = splitCommand(typed);
          if (verb !== 'RETURN' && !verb.startsWith('=')) return nav.command(typed);
          host.back(refused);
          return true;
        });
        host.push(confirmation(host, stays, {
          title: 'CONFIRM EMPTY ROW', text: [` ALL VARIABLES OF THE NEW ROW OF TABLE ${table.name} ARE EMPTY.`],
          enter: 'add the empty row', refused,
          act: () => {
            const result = add(rows);
            host.back('row' in result ? result.message : result);
            // The list is on top now. It closes too when the row is in the table.
            if (!('row' in result) && result.severity !== 'error') host.back(result);
          },
        }));
        return { row: first, column: 'value', message: refused };
      }
      return stay(rows, add(rows));
    },
    cancelled: note('Row not added', 'The table was not changed'),
    commands: new Set(LOCATE),
    messages: { lineCommand: badLineCommand },
    command: async (_, operand) => locateName(list, operand),
  }, nav, true);
  return list;
}

/** A question that Enter answers with yes, and END or CANCEL with no. */
function confirmation(host: DialogTestHost, nav: Navigator, { title, text, enter, refused, act }: {
  readonly title: string; readonly text: readonly string[]; readonly enter: string; readonly refused: Message; readonly act: () => void;
}): FormScreen {
  return new FormScreen({
    title, topic: 'DTEST', pad: () => host.pad(),
    rows: [COMMAND_LINE, '', ...text.map((plain) => ({ plain })), '', ` Press ENTER to ${enter}.`, ' Enter END or CANCEL to go back without it.'],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      act();
    },
  }, intercept(nav, async (typed) => {
    if (!['END', 'CANCEL', 'CAN'].includes(splitCommand(typed).verb)) return nav.command(typed);
    host.back(refused);
    return true;
  }));
}

/** Option 2. It always asks. */
function deleteRow(host: DialogTestHost, place: RowPlace, nav: Navigator): Screen {
  const { position } = place;
  return confirmation(host, nav, {
    title: 'CONFIRM DELETE', text: [` TABLE NAME:  ${place.name}`, ` ROW NUMBER:  ${position}`], enter: 'delete this row',
    refused: note('Row not deleted', `Row ${position} is still in table ${place.name}`),
    act: () => {
      const { table, row } = place.find();
      const { rc } = table.deleteRow(row.position);
      host.back(rc ? wrong('Row not deleted', `Table ${place.name} has no such row any more`) : note(`Row ${row.position} deleted`, `Row ${row.position} was deleted from table ${place.name}`));
    },
  });
}

// ------------------------------------------------------------- structure and status

/** Option 5. All of it is in the list, so that a low window can scroll to it. */
function structure(table: Table, nav: Navigator): Screen {
  const line = (name: string, text: string): EditRow<undefined> => new EditRow(undefined, { name, text });
  const list: EditList<undefined> = new EditList<undefined>({
    title: `STRUCTURE OF TABLE ${table.name}`, topic: 'DTEST',
    columns: [
      { id: 'name', heading: 'VARIABLE', at: 7, width: 8, key: true, fg: 'white' },
      { id: 'text', heading: 'DESCRIPTION', at: 19, width: 40, rest: true },
    ],
    rows: [
      line('', `NUMBER OF KEYS:   ${table.keys.length}`), line('', `NUMBER OF NAMES:  ${table.names.length}`),
      line('', `NUMBER OF ROWS:   ${table.rowCount}`), line('', `CURRENT ROW:      ${table.position || 'TOP'}`),
      ...table.keys.map((k) => line(k, 'KEY')), ...table.names.map((n) => line(n, 'NAME')),
    ],
    blank: () => new EditRow(undefined), lineCommands: false,
    check: () => undefined, end: async () => undefined, commands: new Set(LOCATE),
    command: async (_, operand) => locate(list, operand, { what: 'variable name', column: 'name', most: 8 }),
  }, nav);
  return list;
}

const STATISTICS = ['CDATE4D', 'CTIME', 'UDATE4D', 'UTIME', 'USER', 'ROWCREAT', 'ROWCURR', 'ROWUPD', 'TABLEUPD', 'SERVICE', 'RETCODE', 'STATUS1', 'STATUS2', 'STATUS3', 'VIRTSIZE'] as const;
const OPEN_OPTIONS: Readonly<Record<string, string>> = { 2: 'NOWRITE', 3: 'WRITE', 4: 'SHR NOWRITE', 5: 'SHR WRITE' };

/** Option 6, also for a table that is not open. TBSTATS never counts as the last service of the table. */
async function status(host: DialogTestHost, name: string, nav: Navigator): Promise<Screen> {
  const got = new Map<string, string>();
  const pool: FunctionPool = { ...NO_VARIABLES, write: (values) => { for (const [n, value] of values) got.set(n, value); } };
  const { tables } = host.environment;
  const result = await tables.execute('TBSTATS', `${name} ${STATISTICS.map((s) => `${s}(${s})`).join(' ')}`, pool, host.tableLibraries());
  if (result.rc) throw failure(name, result);
  const table = tables.table(name);
  if (!table && got.get('STATUS1') !== '1') throw failure(name, { rc: got.get('STATUS1') === '3' ? 16 : 8 });
  const text = (id: (typeof STATISTICS)[number]): string => got.get(id) ?? '';
  const count = (id: (typeof STATISTICS)[number]): string => (text(id) === '' ? '' : String(Number(text(id))));
  const yes = (value: boolean): string => (value ? 'YES' : 'NO');
  const left: readonly (readonly [string, string])[] = [
    ['STATUS FOR THIS SCREEN', table ? 'OPEN' : 'NOT OPEN'],
    ...(table ? [
      ['OPEN OPTION', OPEN_OPTIONS[text('STATUS2')] ?? ''], ['TABLE ON DISK', yes(text('STATUS1') === '1')], ['LAST TABLE SERVICE', text('SERVICE')],
      ['LAST SERVICE RETURN CODE', text('RETCODE').padStart(2, '0')], ['CURRENT ROW POINTER', String(table.position || 'TOP')],
    ] as const : [['TABLE AVAILABLE', yes(text('STATUS3') === '1')]] as const),
    ['SIZE IN BYTES', count('VIRTSIZE')],
  ];
  const right: readonly (readonly [string, string])[] = [
    ['DATE CREATED', text('CDATE4D')], ['TIME CREATED', text('CTIME')], ['LAST DATE MODIFIED', text('UDATE4D')], ['LAST TIME MODIFIED', text('UTIME')], ['LAST MODIFIED BY', text('USER')],
    ['ORIGINAL ROW COUNT', count('ROWCREAT')], ['CURRENT ROW COUNT', count('ROWCURR')], ['MODIFIED ROW COUNT', count('ROWUPD')], ['UPDATE COUNT', count('TABLEUPD')],
  ];
  const show = (pair: readonly [string, string] | undefined): string => (pair ? ` ${pair[0].padEnd(25)}: ${pair[1]}` : '');
  return new FormScreen({
    title: `STATUS OF TABLE ${name}`, topic: 'DTEST', pad: () => host.pad(),
    rows: (cols) => [
      COMMAND_LINE, '',
      ...(cols >= 76 ? Array.from({ length: Math.max(left.length, right.length) }, (_, i) => ({ plain: `${show(left[i]).padEnd(40)}${show(right[i])}`.trimEnd() || ' ' }))
        : [...left, ...right].map((pair) => ({ plain: show(pair) }))),
    ],
    submit: async (form, command) => { if (command) form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); },
  }, nav);
}

// ------------------------------------------------------------- opening and closing

/** The texts of Dialog Test for the return codes of TBOPEN. */
function failure(name: string, { rc, short, long }: Pick<TableServiceResult, 'rc' | 'short' | 'long'>): CommandError {
  switch (rc) {
    case 8: return problem('Table not found', `Table ${name} is in no table library`);
    case 12: return problem('Table in use', long ?? `Somebody else has table ${name} open`);
    case 16: return problem('Library not allocated', long ?? 'There is no table library. The settings of the editor have the folders for tables.');
    default: return problem(short ?? 'Table service failed', long ?? `Return code ${rc} for table ${name}`);
  }
}

class OwnTables {
  constructor(private readonly host: DialogTestHost, private readonly kept: Kept) {}

  /** The tables that this option has opened for the function under test, and that are still open. */
  private get opened(): Map<string, Table> {
    const { tables } = this.host.environment;
    let own = this.kept.opened.get(tables);
    if (!own) this.kept.opened.set(tables, own = new Map());
    // The user can have closed one in option 6, or a program that goes on after a breakpoint.
    for (const [name, table] of own) if (tables.table(name) !== table) own.delete(name);
    return own;
  }

  /** Runs a service that the user has not typed. The traces show it like the others, but no program sees its variables. */
  private run(service: string, name: string, more = '', replace = false): Promise<TableServiceResult> {
    const { environment, hooks } = this.host;
    let result: TableServiceResult | undefined;
    const run = async (): Promise<TableServiceResult> => (result = await environment.tables.execute(service, `${name} ${more}`.trim(), NO_VARIABLES, this.host.tableLibraries(), { replace }));
    if (!hooks.call) return run();
    return hooks.call({ service, text: `${service} ${name} ${more}`.trim() }, run).then((r) => result ?? { rc: 20, short: r.short ?? 'Table service failed', long: r.long ?? '' });
  }

  /** The table, after TBOPEN when the user wants that. */
  async open(name: string, how: string): Promise<{ readonly table: Table; readonly message?: Message }> {
    const { tables } = this.host.environment;
    const open = tables.table(name);
    if (open) return { table: open };
    if (!how) throw notOpen(name);
    const result = await this.run('TBOPEN', name, how);
    if (result.rc) throw failure(name, result);
    const table = tables.table(name);
    if (!table) throw notOpen(name);
    this.opened.set(name, table);
    return { table, message: note(`Table ${name} opened`, `Table ${name} was opened with ${how}. It is closed when you leave this option.`) };
  }

  /** Those that would be saved now. A table with NOWRITE never is. */
  get changed(): string[] {
    return [...this.opened].filter(([, table]) => table.write && table.changed).map(([name]) => name);
  }

  /**
   * Closes the tables, and saves those that were changed unless `drop` is set. TBCLOSE always writes a
   * table that is open with WRITE, so the unchanged ones get TBEND: their files can be newer by now, or
   * not writable. Only the file of `replace` may be written over when it has changed. Gives the first
   * failure and stops there.
   */
  async close(drop: boolean, replace?: string): Promise<{ readonly closed: string[]; readonly failed?: TableServiceResult & { readonly name: string } }> {
    const closed: string[] = [];
    for (const [name, table] of [...this.opened]) {
      const result = await this.run(drop || !(table.write && table.changed) ? 'TBEND' : 'TBCLOSE', name, '', name === replace);
      if (result.rc) return { closed, failed: { ...result, name } };
      this.opened.delete(name);
      closed.push(name);
    }
    return { closed };
  }
}

/** Asks once what happens to the changes. ISPF saves them unasked. */
function saveQuestion(host: DialogTestHost, own: OwnTables, done: (closed: readonly string[]) => Promise<void>): Screen {
  const names = own.changed;
  /** The table whose file is not the one that was read. The user has to say that it may be replaced. */
  let conflict: string | undefined;
  return host.form({
    title: 'SAVE CHANGED TABLES', topic: 'DTEST', focus: 'answer', lengths: { answer: 7 },
    rows: [
      COMMAND_LINE, '', ' OPTION 4 HAS OPENED THESE TABLES, AND THEIR ROWS WERE CHANGED:', '', ...names.map((name) => ({ plain: `   ${name}` })), '',
      ' ANSWER          ===> «answer»  (SAVE, or DISCARD to drop the changes)', '', ' Enter END command to go back to the tables.',
    ],
    submit: async (form, command) => {
      if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
      const typed = form.get('answer').toUpperCase();
      const answer = ['SAVE', 'DISCARD', ...(conflict === undefined ? [] : ['REPLACE'])].find((word) => typed && word.startsWith(typed));
      if (!answer) { form.fail('answer', 'Enter SAVE or DISCARD', `SAVE keeps the changes, and DISCARD drops them${conflict === undefined ? '' : `. REPLACE saves them in place of the newer file of ${conflict}`}`); return; }
      const { closed, failed } = await own.close(answer === 'DISCARD', answer === 'REPLACE' ? conflict : undefined);
      if (failed) {
        conflict = failed.conflict ? failed.name : undefined;
        if (conflict !== undefined) form.fail('answer', 'Table changed on disk', `The file of table ${conflict} is not the one that was opened. Type REPLACE to write over it, or DISCARD to drop your changes.`);
        else form.fail('answer', 'Table not saved', `${failed.name}: ${failed.long ?? failed.short ?? `return code ${failed.rc}`}`);
        return;
      }
      host.back();
      await done(closed);
    },
  });
}

// ------------------------------------------------------------- the panel

/** The row that the user means, as a position. 0 is TOP, which only Add takes. */
function identify(form: FormScreen, option: string, table: Table): { readonly position: number; readonly message?: Message } | undefined {
  const adds = option === '4';
  const typed = form.get('rownum').toUpperCase();
  const fail = (id: string, short: string, long: string): undefined => { form.fail(id, short, long); return undefined; };
  if (typed === '*') {
    if (table.position) return { position: table.position };
    return adds ? fail('rownum', 'Use TOP', 'There is no current row. Type TOP to add the first row, or BOTTOM for the last one.')
      : fail('rownum', 'Table is at top', 'There is no current row. Type a row number, or leave it blank and type a variable with its value.');
  }
  if (typed) {
    if (/^(TOP|T)$/.test(typed)) return adds ? { position: 0 } : fail('rownum', 'Top is not valid', 'TOP is the place before the first row. Only option 4 can use it.');
    if (adds && /^(BOTTOM|BOT|BO|B)$/.test(typed)) return { position: table.rowCount };
    if (!/^[+-]?\d+$/.test(typed)) return fail('rownum', 'Invalid row identity', `Type a row number, * for the current row${adds ? ', TOP, BOTTOM' : ''}, or nothing to search`);
    const position = Number(typed);
    if (position < 0 || (!position && !adds)) return fail('rownum', 'Row number invalid', 'The first row has the number 1');
    if (position > table.rowCount) return fail('rownum', 'Row exceeds table size', `Table ${table.name} has ${table.rowCount} row${table.rowCount === 1 ? '' : 's'}`);
    return { position };
  }
  const pairs: [string, string][] = [];
  for (const i of PAIRS) {
    const name = form.get(`v${i}`).toUpperCase();
    const shown = form.raw(`w${i}`).trimEnd();
    if (!name && !shown) continue;
    if (!VARIABLE.test(name)) return fail(`v${i}`, name ? 'Invalid name' : 'Row not identified', name ? `${name} is not the name of a variable` : 'Type the name of the variable in front of its value');
    const value = readValue(shown);
    if (value === undefined) return fail(`w${i}`, 'Invalid hex data', "X'...' needs pairs of the digits 0-9 and A-F, which are the bytes of a text in UTF-8");
    pairs.push([name, value]);
  }
  if (!pairs.length) return fail('rownum', 'Row not identified', 'Type a row number, or at least one variable with its value');
  const found = table.findRow(table.position, pairs);
  if (found.rc > 8) return fail('v1', found.short ?? 'Invalid name', found.long ?? 'The search is not possible');
  if (found.rc) {
    table.moveTo(0);
    return fail('v1', 'Row not found', 'No row after the current one has these values. The search starts at the top of the table when you press Enter again.');
  }
  return { position: found.position, message: note('Row found', `Row ${found.position} has these values, and is the current row now`) };
}

const FIELDS = ['name', 'open', 'rownum', ...PAIRS.flatMap((i) => [`v${i}`, `w${i}`])];
const WIDE_MENU = 60;

/** Option 7.4, with `rest` 1 to 6 for =7.4.1 and so on. */
export async function openTables(host: DialogTestHost, rest: string): Promise<void> {
  if (rest && !/^[1-6]$/.test(rest)) throw new CommandError('Invalid option', `"${rest}" is not an option of the tables panel`);
  const kept = host.keep<Kept>('tables', () => ({ values: { rownum: '*' }, opened: new WeakMap() }));
  const own = new OwnTables(host, kept);

  /** Every way out of this option comes here, also RETURN and jumps from its panels: the tables that it has opened are closed first. */
  const leave = async (text: string): Promise<boolean> => {
    const { verb } = splitCommand(text);
    const go = async (closed: readonly string[]): Promise<void> => {
      if (verb.startsWith('=') || verb === 'RETURN') { await host.nav.command(text); return; }
      host.back(closed.length ? note(`Table ${closed.join(' ')} closed`, `Option 4 has closed what it had opened: ${closed.join(', ')}`) : undefined);
    };
    if (own.changed.length) {
      host.push(saveQuestion(host, own, go));
      return true;
    }
    const { closed, failed } = await own.close(false);
    if (failed) throw failure(failed.name, failed);
    await go(closed);
    return true;
  };
  const nav = intercept(host.nav, async (text) => {
    const { verb } = splitCommand(text);
    if (verb.startsWith('=') || verb === 'RETURN' || (['END', 'CANCEL', 'CAN'].includes(verb) && host.isTop(panel))) return leave(text);
    return host.nav.command(text);
  });

  const choose = async (form: FormScreen, option: string): Promise<void> => {
    kept.values = Object.fromEntries(FIELDS.map((id) => [id, form.raw(id)]));
    if (!option) { form.fail('cmd', 'Enter option', 'Type an option from 1 to 6'); return; }
    if (!/^[1-6]$/.test(option)) { form.fail('cmd', 'Invalid option', `"${option}" is not an option of this panel`); return; }
    const name = form.get('name').toUpperCase();
    if (!name) { form.fail('name', 'Enter table name', 'Type the name of the table'); return; }
    if (!VARIABLE.test(name)) { form.fail('name', 'Invalid name', `${name} is not a table name of 1 to 8 letters, digits, @, # or $ that starts with no digit`); return; }
    const { tables } = host.environment;
    if (option === '6') {
      host.push(await status(host, name, nav));
      form.set('cmd', '');
      return;
    }
    const how = form.get('open').toUpperCase();
    if (!tables.table(name) && !['', 'WRITE', 'NOWRITE'].includes(how)) { form.fail('open', 'Enter WRITE or NOWRITE', 'WRITE or NOWRITE opens the table. Leave it blank for a table that is open.'); return; }
    let opened: Awaited<ReturnType<OwnTables['open']>>;
    try {
      opened = await own.open(name, how);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      form.fail('name', e.short, e.long);
      return;
    }
    const { table } = opened;
    let screen: Screen;
    let { message } = opened;
    if (option === '5') screen = structure(table, nav);
    else {
      const row = identify(form, option, table);
      if (!row) return;
      message ??= row.message;
      // Add with a search or a number: the new row comes after the row with this number, which is the current one then.
      if (row.position) table.moveTo(row.position);
      const place = row.position ? RowPlace.at(tables, table, row.position) : undefined;
      if (option === '4') screen = addRow(host, tables, table, place, nav);
      else if (!place) { form.fail('rownum', 'Row not identified', 'The table has no such row'); return; }
      else screen = option === '1' ? displayRow(tables, place, nav) : option === '2' ? deleteRow(host, place, nav) : modifyRow(tables, place, nav);
    }
    screen.message = message;
    host.push(screen);
    form.set('cmd', '');
  };

  const current = (): string => {
    const name = panel.get('name').toUpperCase();
    const table = name ? host.environment.tables.table(name) : undefined;
    return table ? String(table.position || 'TOP') : '';
  };
  /** Set as soon as the panel is there: it asks for its rows while it is made. */
  let shown = (): string => '';
  const panel: LiveForm = new LiveForm({
    title: 'TABLES', topic: 'DTEST', values: { ...kept.values, name: kept.values['name'] ?? '' }, pad: () => host.pad(),
    lengths: { name: 8, open: 7, rownum: 8, ...Object.fromEntries(PAIRS.map((i) => [`v${i}`, 8])) },
    rows: (cols) => [
      ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
      '',
      ...(cols >= WIDE_MENU ? ['  [[1]]  Display row                    [[5]]  Display structure', '  [[2]]  Delete row                     [[6]]  Display status', '  [[3]]  Modify row', '  [[4]]  Add row']
        : ['  [[1]]  Display row', '  [[2]]  Delete row', '  [[3]]  Modify row', '  [[4]]  Add row', '  [[5]]  Display structure', '  [[6]]  Display status']),
      '',
      ' TABLE NAME      ===> «name__»',
      ` CURRENT ROW     :    ${shown()}`,
      ' OPEN TABLES     ===> «open__»  (NOWRITE, WRITE, or blank for no TBOPEN)',
      '',
      ' ROW IDENTIFICATION:',
      '   BY ROW NUMBER ===> «rownum»  (* = current row)',
      '   BY VARIABLE   VALUE          (Search for row if row number blank)',
      ...PAIRS.map((i) => `     «v${i}____»  «w${i}____________________________________________________»`),
    ],
    submit: choose,
  }, nav, () => shown());
  shown = current;
  host.push(panel);
  if (!rest) return;
  panel.set('cmd', rest);
  if (panel.get('name')) await choose(panel, rest);
  else panel.fail('name', 'Enter table name', 'Type the name of the table, and press Enter');
}
