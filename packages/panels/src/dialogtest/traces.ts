import { join } from 'node:path';
import { CommandError, type Message } from '@ispf/core';
import { DIALOG_SERVICES, DialogTrace, traced, type FunctionTrace, type PoolLetter, type VariableOperation, type VariableTrace } from '../../../macro/src/dialogtrace.ts';
import { ispfLog, type IspfLog } from '../../../macro/src/ispflog.ts';
import { note } from '../screen.ts';
import { EditList, EditRow, type EditColumn, type EditError, type EditListSpec } from './editlist.ts';
import type { DialogTestHost } from './host.ts';

/**
 * Option 7.7, TRACES: which service calls and which uses of variables go to the ISPF log. The
 * definitions are in the DialogTrace of the session, which also has the breakpoints of option 7.8.
 * z/OS V2R1 ISPF User's Guide Volume II, pages 409-413.
 */

/** So many programs can wait at breakpoints on top of each other. */
const MAX_LEVEL = 16;

/** Where the log files of the editor are. */
export const logFolder = (dataFolder: string): string => join(dataFolder, 'log');
export const logOf = (host: DialogTestHost): IspfLog => ispfLog(logFolder(host.dataFolder));

/**
 * The traces and breakpoints of this session of Dialog Test. The first call connects them with what
 * Dialog Test itself does for the user. They end with the session. `screen` is the number of the logical
 * screen, for the log; the application gives it with the first call.
 */
export function dialogTraceOf(host: DialogTestHost, screen = '1'): DialogTrace {
  return host.keep('dialogtrace', () => {
    const trace = new DialogTrace(logOf(host), { application: 'ISR', program: 'TEST', screen });
    host.hooks.call = (call, run) => call.service === 'SELECT' && trace.level >= MAX_LEVEL
      // A program that stops at the same breakpoint again and again must not fill the memory.
      ? Promise.resolve({ rc: 20, short: 'Too many breakpoints', long: `${MAX_LEVEL} programs wait at breakpoints. Let some of them go on before you start another one.` })
      : traced(trace, () => ({ ...trace.context, environment: 'ISPEXEC', text: call.text, typed: call.text, origin: 'TEST' }), () => run());
    host.hooks.changed = ({ pool, name, value }) => { if (trace.enabled) trace.changed(pool, name, value); };
    host.onEnd(() => trace.clear());
    return trace;
  });
}

// ------------------------------------------------------- shared with option 7.8

export const HINTS = [' ADD, DELETE AND CHANGE LINES.  UNDERSCORES NEED NOT BE BLANKED.', ' ENTER END COMMAND TO FINALIZE CHANGES, CANCEL TO END WITHOUT CHANGES.'] as const;
export const VARIABLE = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
/** Programs are files of the macro folders, whose names can be longer than those of ISPF and have a - in them. */
export const FUNCTION = /^[A-Z0-9_@#$][A-Z0-9_@#$-]{0,63}$/;
export const MOST_FUNCTION = 64;

export const wrong = (short: string, long: string): Message => note(short, long, 'error');

/** An error in a row, or undefined when the text is right. */
export const errorAt = <T>(row: EditRow<T>, column: string, message: Message | undefined): EditError<T> | undefined => message && { row, column, message };

/** Makes YES or NO of the ACTIVE field. Blank is YES. */
export function checkActive<T>(row: EditRow<T>): EditError<T> | undefined {
  const typed = row.get('active');
  if (!'YES'.startsWith(typed) && !'NO'.startsWith(typed)) return errorAt(row, 'active', wrong('Invalid active status', 'ACTIVE must be YES or NO. Blank is the same as YES.'));
  row.set('active', typed.startsWith('N') ? 'NO' : 'YES');
  return undefined;
}

export interface LocateTexts {
  /** What is searched, such as SERVICE NAME. */
  readonly what: string;
  readonly column: string;
  readonly most: number;
}

/** LOCATE name, or the start of a name with an asterisk after it. */
export function locate<T>(list: EditList<T>, operand: string, { what, column, most }: LocateTexts): Message {
  const [name = '', more] = operand.split(/\s+/);
  if (!name) return wrong(`Enter ${what}`, `LOCATE needs the ${what} to look for. A * at the end finds names that start with the text.`);
  if (more) return wrong('Too many parameters', `LOCATE has only one operand, the ${what}`);
  if (name.replace(/\*$/, '').length > most) return wrong(`Invalid ${what}`, `A ${what} is not longer than ${most} characters`);
  const upper = name.toUpperCase();
  return list.locate(column, name) ? note(`'${upper}' found`, `The line with ${upper} is the first one on the screen`) : note(`'${upper}' not found`, `No line after the first one on the screen has the ${what} ${upper}`, 'warning');
}

export const invalidLineCommand = wrong('Command not recognized', 'The line commands are I to insert, D to delete and R to repeat a line, each with a number if you want');

/** What all lists of definitions have in common. */
export function definitionList(host: DialogTestHost, spec: Pick<EditListSpec<undefined>, 'title' | 'columns' | 'rows' | 'check' | 'command'> & {
  readonly commands: readonly string[];
  readonly store: (rows: readonly EditRow<undefined>[]) => void;
}): EditList<undefined> {
  const { store, commands, ...own } = spec;
  return new EditList<undefined>({
    ...own, topic: 'DTEST', hints: HINTS, fill: true, blank: () => new EditRow(undefined), copy: (row) => new EditRow(undefined, row.values),
    commands: new Set(commands), messages: { lineCommand: invalidLineCommand },
    // The new definitions take the place of the old ones all at once.
    end: async (rows) => { store(rows); return undefined; },
  }, host.nav);
}

// ------------------------------------------------------------- function traces

/** ALL stands for every name; one that really is ALL has quotes. */
const showAll = (name: string | undefined): string => (name === undefined ? 'ALL' : name === 'ALL' ? "'ALL'" : name);
const readAll = (text: string): string | undefined => (text === 'ALL' ? undefined : text === "'ALL'" ? 'ALL' : text);
const words = (text: string): string[] => text.toUpperCase().split(/[\s,]+/).filter(Boolean);
const always = (): boolean => true;

const FUNCTION_COLUMNS: readonly EditColumn<undefined>[] = [
  { id: 'function', heading: 'FUNCTION', at: 8, width: 8, key: true, input: always, upper: true, most: MOST_FUNCTION, pad: '_' },
  { id: 'active', heading: 'ACTIVE', at: 22, width: 6, input: always, upper: true, most: 3, pad: '_' },
  { id: 'services', heading: 'DIALOG SERVICES TO BE TRACED (BLANK=ALL)', at: 32, width: 47, rest: true, input: always, upper: true, most: 1000, pad: '_' },
];

function checkFunctionTrace(row: EditRow<undefined>): EditError<undefined> | undefined {
  const name = row.get('function');
  if (!name) return errorAt(row, 'function', wrong('Function name required', 'Enter the name of a function, or ALL for all functions'));
  if (!FUNCTION.test(readAll(name) ?? 'ALL')) return errorAt(row, 'function', wrong('Invalid function name', `${name} cannot be the name of a program`));
  const long = words(row.get('services')).find((s) => s.length > 8);
  if (long) return errorAt(row, 'services', wrong('Invalid service name', `${long} is longer than the 8 characters of a service name`));
  const unknown = words(row.get('services')).find((s) => !DIALOG_SERVICES.has(s));
  if (unknown) return errorAt(row, 'services', wrong('Invalid service name', `${unknown} is not a dialog service`));
  return checkActive(row);
}

function functionTraces(host: DialogTestHost): EditList<undefined> {
  const trace = dialogTraceOf(host);
  return definitionList(host, {
    title: 'FUNCTION TRACES', columns: FUNCTION_COLUMNS,
    rows: trace.functionTraces.map((t) => new EditRow(undefined, { function: showAll(t.function), active: t.active ? 'YES' : 'NO', services: t.services.join(' ') })),
    check: (rows) => firstError(rows, checkFunctionTrace),
    commands: ['LOCATE', 'LOC', 'L'],
    command: async (_, operand, list) => locate(list, operand, { what: 'function name', column: 'function', most: MOST_FUNCTION }),
    store: (rows) => {
      trace.functionTraces = rows.map((row): FunctionTrace => ({ function: readAll(row.get('function')), active: row.get('active') === 'YES', services: words(row.get('services')) }));
    },
  });
}

/** Empty lines are no definitions, so nothing in them can be wrong. */
export function firstError<T>(rows: readonly EditRow<T>[], check: (row: EditRow<T>) => EditError<T> | undefined): EditError<T> | undefined {
  for (const row of rows) {
    const error = row.blank ? undefined : check(row);
    if (error) return error;
  }
  return undefined;
}

// ------------------------------------------------------------- variable traces

const VARIABLE_COLUMNS: readonly EditColumn<undefined>[] = [
  { id: 'variable', heading: 'VARIABLE', at: 8, width: 8, key: true, input: always, upper: true, pad: '_' },
  { id: 'pool', heading: 'POOL', at: 20, width: 8, input: always, upper: true, pad: '_' },
  { id: 'operation', heading: 'OPERATION', at: 34, width: 9, input: always, upper: true, pad: '_' },
  { id: 'function', heading: 'FUNCTION', at: 50, width: 8, input: always, upper: true, most: MOST_FUNCTION, pad: '_' },
  { id: 'active', heading: 'ACTIVE', at: 66, width: 6, input: always, upper: true, most: 3, pad: '_' },
];
const OPERATIONS = ['GET', 'PUT', 'CHG', 'ALL'] as const;
const POOLS: Readonly<Record<string, PoolLetter>> = { F: 'F', FUNCTION: 'F', S: 'S', SHARED: 'S', P: 'P', PROFILE: 'P' };

function checkVariableTrace(row: EditRow<undefined>): EditError<undefined> | undefined {
  const name = row.get('variable');
  if (!name) return errorAt(row, 'variable', wrong('Variable name required', 'Enter the name of a variable, or ALL for all variables'));
  if (!VARIABLE.test(readAll(name) ?? 'ALL')) return errorAt(row, 'variable', wrong('Invalid variable syntax', `${name} is not a name of 1 to 8 letters, digits, @, # or $ that starts with no digit`));
  const pool = row.get('pool');
  if (pool && !Object.hasOwn(POOLS, pool)) return errorAt(row, 'pool', wrong('Invalid pool specified', 'POOL is F for function, S for shared or P for profile. Blank means all pools.'));
  if (pool) row.set('pool', POOLS[pool] ?? '');
  const typed = row.get('operation');
  const operation = typed && OPERATIONS.find((o) => o === typed || o.charAt(0) === typed);
  if (typed && !operation) return errorAt(row, 'operation', wrong('Invalid operation', 'OPERATION is GET, PUT, CHG or ALL. Blank means all of them.'));
  row.set('operation', operation || '');
  const owner = row.get('function');
  if (owner && !FUNCTION.test(owner)) return errorAt(row, 'function', wrong('Invalid function name', `${owner} cannot be the name of a program`));
  return checkActive(row);
}

function variableTraces(host: DialogTestHost): EditList<undefined> {
  const trace = dialogTraceOf(host);
  return definitionList(host, {
    title: 'VARIABLE TRACES', columns: VARIABLE_COLUMNS,
    rows: trace.variableTraces.map((t) => new EditRow(undefined, { variable: showAll(t.variable), pool: t.pool ?? '', operation: t.operation ?? '', function: t.function ?? '', active: t.active ? 'YES' : 'NO' })),
    check: (rows) => firstError(rows, checkVariableTrace),
    commands: ['LOCATE', 'LOC', 'L'],
    command: async (_, operand, list) => locate(list, operand, { what: 'variable name', column: 'variable', most: 8 }),
    store: (rows) => {
      trace.variableTraces = rows.map((row): VariableTrace => {
        const operation = OPERATIONS.find((o) => o === row.get('operation'));
        return {
          variable: readAll(row.get('variable')), pool: POOLS[row.get('pool')],
          operation: operation === 'ALL' ? undefined : operation satisfies VariableOperation | undefined,
          // The field does not know ALL: blank stands for it. Many will type it all the same.
          function: readAll(row.get('function')) || undefined, active: row.get('active') === 'YES',
        };
      });
    },
  });
}

// ------------------------------------------------------------- the menu

/** Option 7.7, with `rest` 1 or 2 for =7.7.1 and =7.7.2. */
export async function openTraces(host: DialogTestHost, rest: string): Promise<void> {
  const open = (option: string): void => {
    switch (option) {
      case '1': host.push(functionTraces(host)); return;
      case '2': host.push(variableTraces(host)); return;
      default: throw new CommandError('Invalid option', `"${option}" is not an option of this menu`);
    }
  };
  const menu = host.form({
    title: 'TRACES', topic: 'DTEST',
    rows: [
      ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
      '',
      { option: '1', name: 'FUNCTION TRACES', text: 'Monitor dialog service calls' },
      { option: '2', name: 'VARIABLE TRACES', text: 'Monitor dialog variable usage' },
      '',
      ' The traces go to the ISPF log, which option 5 of Dialog Test shows.',
    ],
    submit: async (form, option) => {
      if (!option) return;
      open(option);
      form.set('cmd', '');
    },
  });
  // A wrong option must not leave the menu behind.
  if (rest && !/^[12]$/.test(rest)) throw new CommandError('Invalid option', `"${rest}" is not an option of the traces menu`);
  host.push(menu);
  const problem = logOf(host).takeProblem();
  if (problem) menu.message = note('Log not written', problem, 'warning');
  if (rest) open(rest);
}
