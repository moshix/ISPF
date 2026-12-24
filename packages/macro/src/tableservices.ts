import { CommandError } from '@ispf/core';
import type { TableFiles, TableFileResult, TableFolders } from './tablefiles.ts';
import { checkedTableName, nameList, type Table, type TableResult, type TableRowResult, type TableSnapshot, type TableStatistics, type TableValues } from './tables.ts';

/**
 * The table services as a dialog calls them: ISPEXEC TBOPEN TELBOOK NOWRITE. This file reads the
 * operands, moves values between the dialog variables and the table, and gives the return code; the
 * rules of tables are in tables.ts and those of files in tablefiles.ts. z/OS V2R1 ISPF Services
 * Guide, pages 3-14 and 219-292. TBDISPL needs panels, so it is elsewhere: see TBDISPL_OPERANDS.
 *
 * - Operands are names, numbers and keywords. The values of variables never are part of the text
 *   that is read here, so O'Brien, "Smith & Sons" or a parenthesis in a value is only data.
 * - Rule for the caller: every &NAME in the text must have been replaced by its value, exactly once,
 *   before it comes here. A CLIST does that itself; for REXX the caller has to. An ampersand that is
 *   left is an error.
 * - Unknown, misspelled and incomplete operands give RC 20. Of duplicate or conflicting keywords the
 *   last one counts, as in ISPF.
 * - Numbers of rows, positions and rowids are returned with 8 digits and leading zeros.
 */

/**
 * The variables of the running dialog function. A table service calls `read` before it calls `write`
 * or `clear`, so an adapter may collect the changes and hand them to the program at the end.
 *
 * All names are valid and in upper case. An error for the program must be a CommandError: with RC 16
 * for a value that does not fit, else with RC 20. Other errors are bugs and go through to the caller.
 */
export interface FunctionPool {
  /**
   * The values in the order of the names. A name that the function pool does not have is searched in
   * the shared and then the profile pool, as ISPF does. Undefined, which counts as null, if none has it.
   */
  read(names: readonly string[]): Promise<readonly (string | undefined)[]>;
  /** Sets variables in the function pool. */
  write(values: TableValues): Promise<void> | void;
  /**
   * Makes variables null in the function pool. They must exist there then: if they were only
   * deleted, `read` would find a shared variable of that name.
   */
  clear(names: readonly string[]): Promise<void> | void;
}

/** The table folders of one call. The user can change the settings at any time, so they are never kept. */
export interface TableLibraries extends TableFolders {
  /**
   * What LIBRARY(name) can name, in upper case. Tables are read from all folders of a library, from
   * left to right, and written to the first one. ISPTLIB and ISPTABL are not known unless they are here.
   */
  readonly named?: ReadonlyMap<string, readonly string[]>;
}

export type ServiceReturnCode = 0 | 4 | 8 | 12 | 16 | 20;

/** What a service did, before its variables are written. */
export interface ServiceOutcome {
  readonly rc: ServiceReturnCode;
  readonly short?: string;
  readonly long?: string;
  /** Variables to set in the function pool. */
  readonly values?: TableValues;
  readonly conflict?: SaveConflict;
}

/**
 * With RC 20 of TBSAVE and TBCLOSE: nothing was saved, because the file is not the one that the
 * table was read from, or a newer editor wrote it. The caller can show this to the user, and if the
 * user agrees, call `execute` with the same service and text again and with `replace`.
 */
export interface SaveConflict {
  /** The table name of the file: that of NAME, or else of the table. */
  readonly name: string;
  /** The file; not there when it has disappeared in the meantime. */
  readonly path?: string;
  /** The library when the service had LIBRARY. */
  readonly library?: string;
}

export interface ExecuteOptions {
  /** TBSAVE and TBCLOSE overwrite the file whatever it is: see SaveConflict. Other services ignore it. */
  readonly replace?: boolean;
}

export interface TableServiceResult {
  readonly rc: ServiceReturnCode;
  /** Always there for RC 12, 16 and 20, as in ZERRMSG, ZERRSM and ZERRLM. For lower codes there can be texts, but no id. */
  readonly id?: string;
  readonly short?: string;
  readonly long?: string;
  readonly conflict?: SaveConflict;
}

export interface TableServicesOptions {
  /** User id for the statistics of tables. */
  readonly user?: string;
  readonly now?: () => Date;
}

/** A table that the dialog has open. */
export interface DialogTable {
  readonly name: string;
  /**
   * It is open for WRITE and differs from its file, so something is lost when the dialog ends now.
   * That includes a new table that was never saved, even without rows. False while another dialog
   * still uses a shared table, because it stays open then.
   */
  readonly unsaved: boolean;
  /** The number of rows, for the text of a question. No rows alone is no reason not to ask: the program may have deleted them. */
  readonly rows: number;
}

// ------------------------------------------------------------- operands

/**
 * What a keyword needs in its parentheses.
 *
 * flag: no parentheses. variable: the name of one variable that gets a result. name: another name.
 * names: a list of variable names. namesOrNone: the same, but it can be empty. list: words that the
 * service checks itself. integer: a number that can have a sign. count: a number without a sign.
 */
export type OperandKind = 'flag' | 'variable' | 'name' | 'names' | 'namesOrNone' | 'list' | 'integer' | 'count' | 'yesno';
/** The keywords of a service. */
export type OperandSpec = Readonly<Record<string, OperandKind>>;

const NO_OPERANDS: OperandSpec = {};
const UPDATE: OperandSpec = { SAVE: 'namesOrNone', ORDER: 'flag' };
const RETRIEVE: OperandSpec = { SAVENAME: 'variable', ROWID: 'variable', NOREAD: 'flag', POSITION: 'variable' };
const STORE: OperandSpec = { NEWCOPY: 'flag', REPLCOPY: 'flag', NAME: 'name', PAD: 'count', LIBRARY: 'name' };
const SERVICES = {
  // SAVE, KEYS and NAMES can be empty, because a program may put the null list there that SAVENAME or
  // TBQUERY returned. An empty ARGLIST is an error: TBSCAN would use another argument unnoticed.
  TBCREATE: { KEYS: 'namesOrNone', NAMES: 'namesOrNone', WRITE: 'flag', NOWRITE: 'flag', REPLACE: 'flag', LIBRARY: 'name', SHARE: 'flag' },
  TBOPEN: { WRITE: 'flag', NOWRITE: 'flag', LIBRARY: 'name', SHARE: 'flag' },
  TBSAVE: STORE,
  TBCLOSE: STORE,
  TBEND: NO_OPERANDS,
  TBERASE: { LIBRARY: 'name' },
  TBADD: { ...UPDATE, MULT: 'count' },
  TBPUT: UPDATE,
  TBMOD: UPDATE,
  TBDELETE: NO_OPERANDS,
  TBGET: RETRIEVE,
  TBEXIST: NO_OPERANDS,
  TBTOP: NO_OPERANDS,
  TBBOTTOM: RETRIEVE,
  TBSKIP: { ...RETRIEVE, NUMBER: 'integer', ROW: 'count' },
  TBVCLEAR: NO_OPERANDS,
  TBSARG: { ARGLIST: 'names', NEXT: 'flag', PREVIOUS: 'flag', NAMECOND: 'list' },
  TBSCAN: { ...RETRIEVE, ARGLIST: 'names', NEXT: 'flag', PREVIOUS: 'flag', CONDLIST: 'list' },
  TBSORT: { FIELDS: 'list' },
  TBQUERY: {
    KEYS: 'variable', NAMES: 'variable', ROWNUM: 'variable', KEYNUM: 'variable', NAMENUM: 'variable', POSITION: 'variable',
    SORTFLDS: 'variable', SARGLIST: 'variable', SARGCOND: 'variable', SARGDIR: 'variable',
  },
  TBSTATS: {
    CDATE: 'variable', CTIME: 'variable', UDATE: 'variable', UTIME: 'variable', USER: 'variable', ROWCREAT: 'variable', ROWCURR: 'variable',
    ROWUPD: 'variable', TABLEUPD: 'variable', SERVICE: 'variable', RETCODE: 'variable', STATUS1: 'variable', STATUS2: 'variable', STATUS3: 'variable',
    LIBRARY: 'name', VIRTSIZE: 'variable', CDATE4D: 'variable', UDATE4D: 'variable',
  },
} satisfies Readonly<Record<string, OperandSpec>>;

export type TableServiceName = keyof typeof SERVICES;
/** Whether `execute` does this service. The name must be in upper case. */
export const isTableService = (name: string): name is TableServiceName => Object.hasOwn(SERVICES, name);

/** For the module that has the panels: it runs TBDISPL with TableServices.run and these operands. */
export const TBDISPL_OPERANDS: OperandSpec = {
  PANEL: 'name', MSG: 'name', CURSOR: 'name', CSRROW: 'count', CSRPOS: 'count', AUTOSEL: 'yesno', POSITION: 'variable', ROWID: 'variable', MSGLOC: 'name',
};

const NAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
const MAX_NAMES = 254;
const MAX_NUMBER = 2_147_483_647;
const MAX_MULT = 32_767;
const OPPOSITES: ReadonlyMap<string, string> = new Map([
  ['WRITE', 'NOWRITE'], ['NOWRITE', 'WRITE'], ['NEXT', 'PREVIOUS'], ['PREVIOUS', 'NEXT'], ['NEWCOPY', 'REPLCOPY'], ['REPLCOPY', 'NEWCOPY'],
]);

const severe = (short: string, long: string): CommandError => new CommandError(short, long, 20);
/** Text of the program for a message, without cutting a character in two. */
const clip = (text: string): string => {
  const start = Array.from(text.slice(0, 82));
  return start.length > 40 ? `${start.slice(0, 40).join('')}...` : text;
};
const wordsOf = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);

/** The operands of one call, already checked. */
export class Operands {
  /** The words in the parentheses by keyword; none for a flag. */
  private readonly found = new Map<string, readonly string[]>();

  /** The last one of duplicate or conflicting keywords counts. */
  set(keyword: string, words: readonly string[]): void {
    this.found.set(keyword, words);
    this.found.delete(OPPOSITES.get(keyword) ?? '');
  }
  has(keyword: string): boolean {
    return this.found.has(keyword);
  }
  /** The words of a list, in upper case; undefined when the keyword is not there. */
  list(keyword: string): readonly string[] | undefined {
    return this.found.get(keyword);
  }
  /** The only word of a variable, name or yesno keyword. */
  word(keyword: string): string | undefined {
    return this.found.get(keyword)?.[0];
  }
  number(keyword: string): number | undefined {
    const word = this.word(keyword);
    return word === undefined ? undefined : Number(word);
  }
}

interface Token {
  readonly word: string;
  /** The text in the parentheses after the word; undefined when there are none. */
  readonly group?: string;
}

/**
 * Splits KEYWORD and KEYWORD(value) operands, in upper case. Blanks and commas separate them, and
 * blanks may be between a keyword and its parenthesis. It is a generator so that the table name is
 * known, for the statistics of the table, before an error further on is thrown.
 */
function* tokenize(service: string, text: string): Generator<Token, undefined> {
  const word = /[\s,]*([^\s,()]*)\s*/y;
  while (word.lastIndex < text.length) {
    const start = word.lastIndex;
    const found = word.exec(text)?.[1]?.toUpperCase() ?? '';
    let at = word.lastIndex;
    if (!found) {
      if (at >= text.length) return undefined;
      throw severe('Invalid syntax', `Unexpected parenthesis in the operands of ${service}: ${clip(text.slice(start).trim())}`);
    }
    if (text.charAt(at) !== '(') {
      yield { word: found };
      continue;
    }
    const open = at;
    let depth = 0;
    do {
      const ch = text.charAt(at++);
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    } while (depth && at < text.length);
    if (depth) throw severe('Invalid syntax', `${clip(found)} of ${service} has no closing parenthesis`);
    word.lastIndex = at;
    yield { word: found, group: text.slice(open + 1, at - 1).trim().toUpperCase() };
  }
  return undefined;
}

function tableName(service: string, token: Token | undefined): string {
  if (!token) throw severe('Required parm missing', `${service} needs a table name`);
  if (token.group !== undefined) throw severe('Required parm missing', `${service} needs a table name as its first operand, not ${clip(token.word)}(...)`);
  return checkedTableName(token.word);
}

/** The words in the parentheses of a keyword. Throws RC 20 for what does not fit its kind. */
function readGroup(service: string, { word: keyword, group }: Token, kind: OperandKind): readonly string[] {
  const where = `${keyword} of ${service}`;
  if (kind === 'flag') {
    if (group !== undefined) throw severe('Unexpected value', `${where} has no value in parentheses`);
    return [];
  }
  if (group === undefined) throw severe('Subfield missing', `${where} needs a value in parentheses`);
  const isList = kind === 'names' || kind === 'namesOrNone' || kind === 'list';
  // The lists that TBQUERY and SAVENAME return have parentheses of their own, so SAVE(&LIST) has two pairs.
  const text = isList && group.startsWith('(') && group.endsWith(')') ? group.slice(1, -1) : group;
  if (/[()]/.test(text)) throw severe('Error in subfield', `${where} cannot have parentheses in its value: ${clip(group)}`);
  // Lists go by position: if CONDLIST(,GE) were read as CONDLIST(GE), GE would be for another name.
  if (text.includes(',') && text.split(',').some((item) => !item.trim())) throw severe('Error in subfield', `${where} has a comma with nothing before or after it: ${clip(group)}`);
  const words = wordsOf(text);
  if (isList) {
    if (!words.length && kind !== 'namesOrNone') throw severe('Subfield missing', `${where} needs at least one name`);
    if (kind === 'list') return words;
    if (words.length > MAX_NAMES) throw severe('Too many items in list', `${where} has more than ${MAX_NAMES} names`);
  } else {
    if (!words.length) throw severe('Subfield missing', `${where} has no value. If a variable was in the parentheses, it is null.`);
    if (words.length > 1) throw severe('Unexpected list found', `${where} can have only one value: ${clip(group)}`);
  }
  for (const value of words) checkWord(where, value, kind);
  return words;
}

function checkWord(where: string, value: string, kind: OperandKind): void {
  switch (kind) {
    case 'integer': case 'count':
      if (!(kind === 'integer' ? /^[+-]?\d+$/ : /^\d+$/).test(value) || Math.abs(Number(value)) > MAX_NUMBER) {
        throw severe('Error in subfield', `${where} needs a whole number${kind === 'count' ? ' without a sign' : ''} up to ${MAX_NUMBER}, not ${clip(value)}`);
      }
      return;
    case 'yesno':
      if (value !== 'YES' && value !== 'NO') throw severe('Invalid parameter', `${where} must be YES or NO, not ${clip(value)}`);
      return;
    default:
      if (!NAME.test(value)) throw severe('Invalid name', `${clip(value)} in ${where} is not a name of 1 to 8 letters, digits, @, # or $ that starts with no digit`);
  }
}

function readOperands(service: string, tokens: Iterable<Token>, spec: OperandSpec): Operands {
  const operands = new Operands();
  for (const token of tokens) {
    const kind = Object.hasOwn(spec, token.word) ? spec[token.word] : undefined;
    if (!kind) {
      const known = Object.keys(spec);
      if (!known.length) throw severe('Too many parameters', `${service} has only a table name, so ${clip(token.word)} is not valid`);
      throw severe('Invalid keyword', `${clip(token.word)} is not an operand of ${service}. Its operands are ${known.join(', ')}.`);
    }
    operands.set(token.word, readGroup(service, token, kind));
  }
  return operands;
}

// ------------------------------------------------------------- results

/** A number as services return it in a variable. */
export const serviceNumber = (n: number): string => String(n).padStart(8, '0');

/**
 * The variables that a service sets which retrieves a row. The operands come last, so they win over
 * a column with the name of their variable. When no row was found, POSITION is 0 and the others
 * keep their values.
 */
export function rowOutputs(result: TableRowResult, operands: Operands): TableValues {
  const values = new Map(result.values);
  if (result.rc !== 0 && result.rc !== 8) return values;
  const put = (keyword: string, value: string): void => {
    const variable = operands.word(keyword);
    if (variable !== undefined) values.set(variable, value);
  };
  if (result.rc === 0) {
    put('SAVENAME', nameList(result.extensions ?? []));
    if (result.rowid !== undefined) put('ROWID', serviceNumber(result.rowid));
  }
  put('POSITION', serviceNumber(result.position));
  return values;
}

/** The variables for output keywords, each with the value that belongs to its keyword. */
function outputs(operands: Operands, results: Readonly<Record<string, string>>): TableValues {
  const values = new Map<string, string>();
  for (const [keyword, value] of Object.entries(results)) {
    const variable = operands.word(keyword);
    if (variable !== undefined) values.set(variable, value);
  }
  return values;
}

/**
 * The message ids of ISPF by short message. The other modules have texts only. An error that ISPF
 * does not have gets ISRZ002, the message that shows ZERRSM and ZERRLM.
 */
const MESSAGE_IDS: ReadonlyMap<string, string> = new Map([
  ['Invalid service name', 'ISPS102'], ['Too many parameters', 'ISPS103'], ['Error in subfield', 'ISPS104'], ['Unexpected value', 'ISPS104'],
  ['Invalid keyword', 'ISPS105'], ['Subfield missing', 'ISPS106'], ['Required parm missing', 'ISPS107'], ['Unexpected list found', 'ISPS109'],
  ['Too many items in list', 'ISPS110'], ['Invalid name', 'ISPV000'], ['Invalid table name', 'ISPV000'], ['Table is NOWRITE', 'ISPT029'],
  ['No scan arguments', 'ISPT032'], ['Table not open', 'ISPT034'], ['Library not allocated', 'ISPT035'], ['No table library', 'ISPT035'],
  ['Table in use', 'ISPT036'], ['Table format error', 'ISPT037'], ['Invalid parameter', 'ISPT066'], ['Invalid sort key', 'ISPT103'],
  ['Invalid direction code', 'ISPT104'], ['Invalid sort type', 'ISPT105'], ['Numeric convert error', 'ISPT107'], ['Invalid scan operator', 'ISPT109'],
  ['Invalid name-op pair', 'ISPT200'], ['Too many operators', 'ISPT201'], ['Invalid number of rows', 'ISPT202'],
]);

/**
 * The size of the saved form in bytes, for VIRTSIZE of an open table. It is added up row by row,
 * because one text of a large table could be longer than a string can be. The format mark and the
 * line end are those of a table file, so that a table has the same size before and after TBOPEN.
 */
function savedSize({ rows, ...head }: TableSnapshot): number {
  let size = Buffer.byteLength(JSON.stringify({ format: 'ispf-table', ...head, rows: [] })) + 1;
  for (const row of rows) size += Buffer.byteLength(JSON.stringify(row)) + 1;
  // One comma less than rows.
  return size - (rows.length ? 1 : 0);
}

// ------------------------------------------------------------- services

/** A use of a table by this dialog. A shared table can be opened more than once. */
interface Use {
  readonly table: Table;
  uses: number;
}

/**
 * The table services for one dialog: everything that runs on one screen from the first program to
 * its end, with all the programs that it calls. They share the open tables, as the functions of a
 * logical screen do in ISPF. Other screens get RC 12 for them, unless they open them with SHARE too.
 *
 * Whoever starts the first program of a dialog makes this object, gives it to the programs that are
 * called from there, and must call `endDialog` when the first program has ended, however it ended.
 * All objects of the application must have the same TableFiles.
 */
export class TableServices {
  private readonly own = new Map<string, Use>();
  /** Work on files that has not finished. It cannot fail here; its errors go to the service. */
  private readonly running = new Set<Promise<void>>();
  /** The end of the dialog, from the moment it began. */
  private ending: Promise<DialogTable[]> | undefined;

  constructor(private readonly files: TableFiles, private readonly options: TableServicesOptions = {}) {}

  /**
   * A table that this dialog has open, or undefined. Use it for one step only, and never over a
   * wait for the user: another screen can change a shared table, and TBCREATE can replace one.
   */
  table(name: string): Table | undefined {
    const key = name.trim().toUpperCase();
    const table = this.own.get(key)?.table;
    return table !== undefined && this.files.tables.get(key) === table ? table : undefined;
  }

  /** The table, or a CommandError with RC 12 when this dialog does not have it open. To be asked again after every wait: the dialog can have ended meanwhile. */
  opened(name: string): Table {
    const table = this.table(name);
    if (!table) throw new CommandError('Table not open', `Table ${clip(name.trim().toUpperCase())} is not open in this dialog`, 12);
    return table;
  }

  /**
   * Waits until no TBCREATE, TBOPEN, TBSAVE, TBCLOSE, TBEND or TBERASE of this dialog is working on
   * files. After an interrupt one can still run, so wait for this before `openTables`, which would
   * tell the state from before it. It never waits for the program.
   */
  async settled(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
  }

  /**
   * The open tables of the dialog, to tell or ask the user about changes before `endDialog` drops
   * them. When the program may have been interrupted, wait for `settled` first.
   */
  openTables(): DialogTable[] {
    const all: DialogTable[] = [];
    for (const [name, use] of this.own) {
      const table = this.table(name);
      if (table) all.push({ name, unsaved: table.write && table.changed && table.uses <= use.uses, rows: table.rowCount });
    }
    return all;
  }

  /**
   * The end of the dialog: ends all tables that it left open, as TBEND does, so changes since the
   * last TBSAVE are lost. For a shared table it ends the uses of this dialog. Returns those tables.
   *
   * That tables end with their dialog is a deliberate difference from ISPF, where they belong to the
   * logical screen. Here a table that a program forgot would keep its lock while the editor runs.
   *
   * To be called also after an error or an interrupt, and even while a service still runs. After
   * that every service gives RC 20. Another call only waits for the first one.
   */
  endDialog(): Promise<DialogTable[]> {
    return this.ending ??= this.endTables();
  }

  private async endTables(): Promise<DialogTable[]> {
    // An interrupted TBOPEN would leave a table behind that nobody closes, and a TBEND that follows
    // an interrupted TBCLOSE could end the table of another dialog that opened it in between. This
    // waits for the disk only, never for the program, which may be gone.
    await this.settled();
    const left = this.openTables();
    for (const { name } of left) {
      for (let use = this.own.get(name); use && use.uses > 0; use.uses--) await this.files.end(name);
    }
    this.own.clear();
    return left;
  }

  /**
   * Runs one service. `service` is its name and `text` everything after it. Errors of the program
   * are return codes; only bugs are thrown.
   */
  execute(service: string, text: string, pool: FunctionPool, libraries: TableLibraries, options: ExecuteOptions = {}): Promise<TableServiceResult> {
    const name = service.trim().toUpperCase();
    if (!isTableService(name)) return this.finish(name, undefined, { rc: 20, short: 'Invalid service name', long: `${clip(name)} is not a table service` }, pool);
    return this.run(name, text, SERVICES[name], pool, (table, operands) => this.perform(name, table, operands, pool, libraries, options));
  }

  /**
   * The frame around every service, also for TBDISPL: reads the operands, does the work, sets the
   * variables and the error variables, and tells the table its last service. `work` can throw a
   * CommandError with RC 12, 16 or 20.
   */
  async run(
    service: string, text: string, spec: OperandSpec, pool: FunctionPool,
    work: (name: string, operands: Operands) => Promise<ServiceOutcome> | ServiceOutcome,
  ): Promise<TableServiceResult> {
    let name: string | undefined;
    let outcome: ServiceOutcome;
    try {
      if (this.ending) throw severe('Dialog has ended', `${service} was not done, because its dialog has ended`);
      const tokens = tokenize(service, text);
      name = tableName(service, tokens.next().value);
      outcome = await work(name, readOperands(service, tokens, spec));
      if (outcome.values?.size) await pool.write(outcome.values);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      outcome = { rc: e.rc === 12 || e.rc === 16 ? e.rc : 20, short: e.short, long: e.long };
    }
    return this.finish(service, name, outcome, pool);
  }

  /** Tells the table its last service, and sets the error variables for a return code above 8. */
  private async finish(service: string, name: string | undefined, { rc, short, long, conflict }: ServiceOutcome, pool: FunctionPool): Promise<TableServiceResult> {
    // Also for errors that were found before the table was asked. TBSTATS only looks: it must not
    // hide the service that a program wants to know about.
    if (name !== undefined && service !== 'TBSTATS') this.table(name)?.recordService(service, rc);
    const texts = { ...(short !== undefined && { short }), ...(long !== undefined && { long }), ...(conflict && { conflict }) };
    if (rc <= 8) return { rc, ...texts };
    const error = { id: MESSAGE_IDS.get(short ?? '') ?? 'ISRZ002', short: short ?? 'Severe error', long: long ?? short ?? `${service} ended with return code ${rc}` };
    try {
      await pool.write(new Map([['ZERRMSG', error.id], ['ZERRSM', error.short], ['ZERRLM', error.long], ['ZERRHM', ''], ['ZERRALRM', 'YES']]));
    } catch (e) {
      // The error of the service is the one that counts.
      if (!(e instanceof CommandError)) throw e;
    }
    return { rc, ...texts, ...error };
  }

  private async perform(service: TableServiceName, name: string, operands: Operands, pool: FunctionPool, libraries: TableLibraries, { replace }: ExecuteOptions): Promise<ServiceOutcome> {
    const row = (result: TableRowResult): ServiceOutcome => ({ ...message(result), values: rowOutputs(result, operands) });
    const noread = operands.has('NOREAD');
    const direction = operands.has('PREVIOUS') ? 'PREVIOUS' : operands.has('NEXT') ? 'NEXT' : undefined;
    switch (service) {
      case 'TBCREATE': return this.create(name, operands, libraries);
      case 'TBOPEN': return this.open(name, operands, libraries);
      case 'TBSAVE': case 'TBCLOSE': return this.store(service, name, operands, libraries, replace);
      case 'TBEND': {
        this.opened(name);
        return message(await this.onDisk(async () => this.leave(name, await this.files.end(name))));
      }
      case 'TBERASE': return message(await this.onDisk(() => this.files.erase(name, outputOf(operands, libraries))));
      case 'TBADD': case 'TBPUT': case 'TBMOD': {
        // MULT is about storage, which needs no estimate here.
        const mult = operands.number('MULT');
        if (mult !== undefined && (mult < 1 || mult > MAX_MULT)) throw severe('Invalid number of rows', `MULT of TBADD must be from 1 to ${MAX_MULT}`);
        const save = operands.list('SAVE') ?? [];
        const { keys, names } = this.opened(name);
        const values = await valuesOf(pool, [...keys, ...names, ...save]);
        const table = this.opened(name);
        const options = { save, order: operands.has('ORDER') };
        return message(service === 'TBADD' ? table.tbadd(values, options) : service === 'TBPUT' ? table.tbput(values, options) : table.tbmod(values, options));
      }
      case 'TBDELETE': case 'TBGET': case 'TBEXIST': {
        const values = await valuesOf(pool, this.opened(name).keys);
        const table = this.opened(name);
        if (service === 'TBGET') return row(table.tbget(values, { noread }));
        return message(service === 'TBDELETE' ? table.tbdelete(values) : table.tbexist(values));
      }
      case 'TBTOP': return message(this.opened(name).tbtop());
      case 'TBBOTTOM': return row(this.opened(name).tbbottom({ noread }));
      // ROW with NUMBER moves on from that row, as the Services Guide describes. ISPF also has message
      // ISPT021, which calls the two a conflict; it does not apply here.
      case 'TBSKIP': return row(this.opened(name).tbskip({ noread, number: operands.number('NUMBER'), rowid: operands.number('ROW') }));
      case 'TBVCLEAR': {
        const names = [...this.opened(name).tbvclear().keys()];
        if (names.length) await pool.clear(names);
        return { rc: 0 };
      }
      case 'TBSARG': {
        const args = operands.list('ARGLIST');
        const { keys, names } = this.opened(name);
        const values = await valuesOf(pool, [...keys, ...names, ...(args ?? [])]);
        return message(this.opened(name).tbsarg(values, { args, direction, conditions: operands.list('NAMECOND') }));
      }
      case 'TBSCAN': {
        const args = operands.list('ARGLIST');
        this.opened(name);
        const values = await valuesOf(pool, args ?? []);
        // Without ARGLIST, CONDLIST is ignored, as IBM documents.
        return row(this.opened(name).tbscan(values, { args, direction, noread, conditions: operands.list('CONDLIST') }));
      }
      case 'TBSORT': {
        const table = this.opened(name);
        const fields = operands.list('FIELDS');
        if (!fields) throw severe('Required parm missing', 'TBSORT needs FIELDS(name,type,order,...)');
        return message(table.tbsort(fields));
      }
      case 'TBQUERY': {
        const query = this.opened(name).tbquery();
        return { rc: 0, values: outputs(operands, {
          KEYS: nameList(query.keys), NAMES: nameList(query.names),
          ROWNUM: serviceNumber(query.rows), KEYNUM: serviceNumber(query.keys.length), NAMENUM: serviceNumber(query.names.length), POSITION: serviceNumber(query.position),
          SORTFLDS: nameList(query.sortFields ?? []), SARGLIST: nameList(query.args ?? []), SARGCOND: nameList(query.conditions ?? []), SARGDIR: query.direction,
        }) };
      }
      case 'TBSTATS': return this.statistics(name, operands, libraries);
    }
  }

  /** Starts work on files at once, and lets `endDialog` wait for it. */
  private onDisk<T>(work: () => Promise<T>): Promise<T> {
    const result = work();
    const done: Promise<void> = result.then(() => undefined, () => undefined).then(() => { this.running.delete(done); });
    this.running.add(done);
    return result;
  }

  /** Notes that this dialog has the table open. TBCREATE with REPLACE gives a new table, which has one use. */
  private enter(name: string, result: TableFileResult): TableFileResult {
    const { table } = result;
    if (table) {
      const use = this.own.get(name);
      if (use?.table === table) use.uses++;
      else this.own.set(name, { table, uses: 1 });
    }
    return result;
  }

  /** Notes that one use has ended, also when others go on with a shared table (`closed` is false then). */
  private leave(name: string, result: TableFileResult): TableFileResult {
    const use = this.own.get(name);
    if (use && result.rc === 0 && --use.uses === 0) this.own.delete(name);
    return result;
  }

  private async create(name: string, operands: Operands, libraries: TableLibraries): Promise<ServiceOutcome> {
    const { files } = this;
    const mine = (): Table | undefined => this.table(name);
    const options = {
      ...this.options, keys: operands.list('KEYS'), names: operands.list('NAMES'),
      write: !operands.has('NOWRITE'), share: operands.has('SHARE'), replace: operands.has('REPLACE'),
      // REPLACE must not take away a table that another dialog has open. TableFiles reads this when
      // it is the turn of this call. A value from now would miss a TBOPEN of the other that still runs.
      get inUse(): boolean {
        const open = files.tables.get(name);
        return open !== undefined && open !== mine();
      },
    };
    // A NOWRITE table has nothing to do with files, so its LIBRARY is not looked up.
    const folders = options.write ? inputOf(operands, libraries) : libraries;
    return message(await this.onDisk(async () => this.enter(name, await files.create(name, folders, options))));
  }

  private async open(name: string, operands: Operands, libraries: TableLibraries): Promise<ServiceOutcome> {
    const options = { ...this.options, write: !operands.has('NOWRITE'), share: operands.has('SHARE') };
    const folders = inputOf(operands, libraries);
    return message(await this.onDisk(async () => this.enter(name, await this.files.open(name, folders, options))));
  }

  /** TBSAVE and TBCLOSE. NEWCOPY, REPLCOPY and PAD have no effect: a table is always written as a new file, which then takes the place of the old one. */
  private async store(service: 'TBSAVE' | 'TBCLOSE', name: string, operands: Operands, libraries: TableLibraries, replace = false): Promise<ServiceOutcome> {
    // A NOWRITE table is not written, so its LIBRARY is not looked up.
    const output = this.opened(name).write ? outputOf(operands, libraries) : libraries.output;
    const alternate = operands.word('NAME');
    const library = operands.word('LIBRARY');
    const options = { name: alternate, library: library !== undefined, replace };
    return this.onDisk(async (): Promise<ServiceOutcome> => {
      const result = service === 'TBSAVE' ? await this.files.save(name, output, options) : this.leave(name, await this.files.close(name, output, options));
      // Somebody has the table that would be written. TableFiles gives RC 20 for that, because for it
      // RC 12 means that the table is not open. A program gets the code that TBOPEN has for it.
      if (result.rc === 20 && result.short === 'Table in use') return { ...message(result), rc: 12 };
      if (!result.conflict || output === undefined) return message(result);
      const target = alternate ?? name;
      const { path } = await this.files.exists(target, { input: [output] });
      return { ...message(result), conflict: { name: target, ...(path !== undefined && { path }), ...(library !== undefined && { library }) } };
    });
  }

  /**
   * TBSTATS: RC 0 also for a table that does not exist; then all but the STATUS variables are null.
   * An open table is described as it is in memory, a closed one as it is in its file.
   */
  private async statistics(name: string, operands: Operands, libraries: TableLibraries): Promise<ServiceOutcome> {
    const library = operands.word('LIBRARY');
    // An unknown library is no error here: STATUS1 tells it.
    const folders = { input: library === undefined ? libraries.input : libraries.named?.get(library) ?? [], ...(libraries.output !== undefined && { output: libraries.output }) };
    const file = await this.files.exists(name, folders);
    if (file.rc !== 0 && file.rc !== 8 && file.rc !== 16) return message(file);
    const open = this.table(name);
    let stats: TableStatistics | undefined = open?.statistics();
    let size = open && operands.has('VIRTSIZE') ? savedSize(open.snapshot().data) : file.bytes;
    if (!open && file.rc === 0 && FROM_CONTENTS.some((keyword) => operands.has(keyword))) {
      const loaded = await this.files.read(name, folders);
      // RC 8: erased just now.
      if (loaded.rc !== 0 && loaded.rc !== 8) return message(loaded);
      stats = loaded.table?.statistics();
      size = loaded.bytes;
    }
    const count = (n: number | undefined): string => (n === undefined ? '' : serviceNumber(n));
    return { rc: 0, values: outputs(operands, {
      CDATE: stats?.cdate ?? '', CDATE4D: stats?.cdate4d ?? '', CTIME: stats?.ctime ?? '',
      UDATE: stats?.udate ?? '', UDATE4D: stats?.udate4d ?? '', UTIME: stats?.utime ?? '', USER: stats?.user ?? '',
      ROWCREAT: count(stats?.rowsCreated), ROWCURR: count(stats?.rowsCurrent), ROWUPD: count(stats?.rowsUpdated), TABLEUPD: count(stats?.tableUpdates),
      SERVICE: open && stats ? stats.lastService : '', RETCODE: open && stats ? String(stats.lastReturnCode) : '',
      STATUS1: file.rc === 0 ? '1' : file.rc === 8 ? '2' : '3', STATUS2: open && stats ? String(stats.status2) : '1',
      // Without a library `exists` cannot tell, but a table can be open here all the same.
      STATUS3: file.inUse ?? this.files.tables.get(name)?.write ? '2' : '1',
      VIRTSIZE: count(size),
    }) };
  }
}

/** The results of TBSTATS for which the file of a closed table must be read. */
const FROM_CONTENTS = ['CDATE', 'CDATE4D', 'CTIME', 'UDATE', 'UDATE4D', 'UTIME', 'USER', 'ROWCREAT', 'ROWCURR', 'ROWUPD', 'TABLEUPD'];

/** The return code and texts of a result, without the parts that are not for the program. */
function message({ rc, short, long }: TableResult | TableFileResult): ServiceOutcome {
  return { rc, ...(short !== undefined && { short }), ...(long !== undefined && { long }) };
}

/** The values of variables as a map, without those that have none, which are null for a table. */
async function valuesOf(pool: FunctionPool, names: readonly string[]): Promise<TableValues> {
  const unique = [...new Set(names)];
  const values = new Map<string, string>();
  if (!unique.length) return values;
  const read = await pool.read(unique);
  unique.forEach((name, i) => {
    const value = read[i];
    if (value !== undefined) values.set(name, value);
  });
  return values;
}

/** The folders of LIBRARY(name). Throws RC 16 for a library that is not defined. */
function libraryOf(name: string, libraries: TableLibraries): readonly string[] {
  const folders = libraries.named?.get(name);
  if (!folders) throw new CommandError('Library not allocated', `Table library ${name} is not defined`, 16);
  return folders;
}

/** Where a table is read. LIBRARY replaces only the input: a later save goes to the usual output folder. */
function inputOf(operands: Operands, libraries: TableLibraries): TableFolders {
  const library = operands.word('LIBRARY');
  return { input: library === undefined ? libraries.input : libraryOf(library, libraries), ...(libraries.output !== undefined && { output: libraries.output }) };
}

function outputOf(operands: Operands, libraries: TableLibraries): string | undefined {
  const library = operands.word('LIBRARY');
  return library === undefined ? libraries.output : libraryOf(library, libraries)[0];
}
