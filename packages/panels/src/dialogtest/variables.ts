import { CommandError, clusterStart, type Message } from '@ispf/core';
import { note } from '../screen.ts';
import { EditList, EditRow, LINE_COMMAND, type EditColumn, type EditError } from './editlist.ts';
import type { DialogTestHost } from './host.ts';
import { isDialogName } from './select.ts';

/**
 * 7.3: all variables of the function that is tested, with those of the shared and the profile pool.
 *
 * The list is a snapshot from the moment that the panel opens. Only END writes, and only what differs
 * from the snapshot, so a value that another screen has changed meanwhile stays when the user did not
 * touch it here. END works on all rows together, so two variables whose names were swapped get each
 * other's values. User's Guide Vol II, pages 387-391.
 */

/** V and I are the two parts of the function pool: V for VDEFINE. */
type Pool = 'V' | 'I' | 'S' | 'P';
const ORDER = 'VISP';
/** Characters of a value that can be edited here. */
const MAX_VALUE = 2048;

interface Origin {
  readonly pool: Pool;
  readonly name: string;
  readonly value: string;
  /** What the VALUE field showed: the same, or hexadecimal, or cut. */
  readonly shown: string;
  /** `shown` is X'...'. */
  readonly hex: boolean;
  /** The A column: N and H cannot be changed, H and X are shown in hexadecimal, T is cut. */
  readonly attribute: '' | 'N' | 'H' | 'X' | 'T';
}
interface RowData {
  /** Not there for a new row. */
  readonly origin?: Origin;
  /** The user knows that a cut value loses its end. */
  warned?: boolean;
}
type Row = EditRow<RowData>;

const failed = (short: string, long: string): Message => note(short, long, 'error');
const keyOf = (pool: string, name: string): string => `${pool} ${name}`;

// ------------------------------------------------------------------ values

/** Control characters, and halves of a pair that are alone: nobody could see or type them. */
const INVISIBLE = /[\p{Cc}\p{Cs}]/u;

/** A value as the VALUE field shows it. The digits are those of its UTF-8 bytes. */
export function showValue(value: string): { readonly text: string; readonly hex: boolean } {
  return INVISIBLE.test(value) ? { text: `X'${Buffer.from(value, 'utf8').toString('hex').toUpperCase()}'`, hex: true } : { text: value, hex: false };
}

/** What fits into the VALUE field. In hexadecimal too, the cut is after a whole character and the quote is there, so that it can be read back. */
export function fitValue(value: string): { readonly text: string; readonly hex: boolean; readonly cut: boolean } {
  const { text, hex } = showValue(value);
  if (text.length <= MAX_VALUE) return { text, hex, cut: false };
  if (!hex) return { text: text.slice(0, clusterStart(text, MAX_VALUE)), hex, cut: true };
  const bytes = Buffer.from(value, 'utf8');
  // Two digits for a byte, and three characters for X and the quotes.
  let end = Math.floor((MAX_VALUE - 3) / 2);
  // 10xxxxxx is a byte in the middle of a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: `X'${bytes.subarray(0, end).toString('hex').toUpperCase()}'`, hex, cut: true };
}

/** Reads X'...'; undefined for a value without it. Throws a CommandError for wrong digits, and for bytes that are not UTF-8. */
export function readHex(text: string): string | undefined {
  const digits = /^X'(.*)'$/is.exec(text.trim())?.[1];
  if (digits === undefined) return undefined;
  if (!/^([\dA-F]{2})*$/i.test(digits)) throw new CommandError('Invalid hex data', "Between the quotes of X'...' there must be an even number of the digits 0 to 9 and A to F");
  try {
    // A byte order mark is data here.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(digits, 'hex'));
  } catch {
    throw new CommandError('Invalid hex data', "The bytes in X'...' are not UTF-8 text");
  }
}

/** The value of a row. One that was not touched is the original, whatever the field can show of it. */
function valueOf(row: Row): string {
  const text = row.get('value');
  const { origin } = row.data;
  if (origin && text === origin.shown) return origin.value;
  // Blanks at the end of a field are not part of a value, as everywhere in ISPF.
  return readHex(text) ?? text.trimEnd();
}

// ---------------------------------------------------------------- the list

async function snapshot(host: DialogTestHost): Promise<Row[]> {
  const { variables, pools } = host.environment;
  const system = host.systemVariables;
  const rows: Row[] = [];
  const add = (pool: Pool, name: string, value: string, fixed = false): void => {
    if (!isDialogName(name)) return;
    const { text: shown, hex, cut } = fitValue(value);
    const origin: Origin = { pool, name, value, shown, hex, attribute: fixed ? (hex ? 'H' : 'N') : cut ? 'T' : hex ? 'X' : '' };
    rows.push(new EditRow<RowData>({ origin }, { name, pool, value: shown }));
  };
  for (const [name, value] of await variables.list()) add(variables.defined?.has(name) ? 'V' : 'I', name, value);
  // A program reads the variable of the system first, so one of the same name in the shared pool is never seen.
  for (const [name, value] of pools.shared) if (!system.has(name)) add('S', name, value);
  for (const [name, value] of system) add('S', name, value, true);
  for (const [name, value] of pools.profile) add('P', name, value);
  return rows.sort(byPool);
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const poolOrder = (a: Row, b: Row): number => ORDER.indexOf(a.get('pool')) - ORDER.indexOf(b.get('pool'));
const byPool = (a: Row, b: Row): number => poolOrder(a, b) || compare(a.get('name'), b.get('name'));
const byName = (a: Row, b: Row): number => compare(a.get('name'), b.get('name')) || poolOrder(a, b);
const byValue = (a: Row, b: Row): number => compare(a.get('value'), b.get('value')) || byName(a, b);

const always = (): boolean => true;
const COLUMNS: readonly EditColumn<RowData>[] = [
  { id: 'name', heading: 'VARIABLE', at: 6, width: 8, key: true, input: always, upper: true, pad: '_' },
  { id: 'pool', heading: 'P', at: 16, width: 1, key: true, input: always, upper: true, pad: '_' },
  { id: 'attribute', heading: 'A', at: 18, width: 1, show: (row) => row.data.origin?.attribute ?? '' },
  // No pad character: a value can end with an underscore.
  { id: 'value', heading: 'VALUE', at: 20, width: 58, rest: true, input: always, most: MAX_VALUE },
];

/** What is wrong with the rows. Restores a variable that cannot be changed, and turns F into I. */
function check(rows: readonly Row[], host: DialogTestHost): EditError<RowData> | undefined {
  const { defined } = host.environment.variables;
  const seen = new Set<string>();
  for (const row of rows) {
    const { origin } = row.data;
    const error = (column: string, short: string, long: string): EditError<RowData> => ({ row, column, message: failed(short, long) });
    if (row.get('pool') === 'F') row.set('pool', 'I');
    const [name, pool] = [row.get('name'), row.get('pool')];
    if (origin && (origin.attribute === 'N' || origin.attribute === 'H')) {
      if (name !== origin.name || pool !== origin.pool || row.get('value') !== origin.shown) {
        for (const [id, value] of [['name', origin.name], ['pool', origin.pool], ['value', origin.shown]] as const) row.set(id, value);
        return error('value', 'Non-modifiable variable', `${origin.name} belongs to the system and cannot be changed. Its old content is back.`);
      }
      seen.add(keyOf(pool, name));
      continue;
    }
    if (row.blank) continue;
    if (!name) return error('name', 'Variable name required', 'A line with a pool or a value needs the name of a variable');
    if (!isDialogName(name)) return error('name', 'Invalid variable syntax', 'A name has 1 to 8 characters: letters, digits, #, $ and @. The first one is no digit.');
    if (!/^[VISP]$/.test(pool)) return error('pool', 'Invalid pool', 'The pool is I or F for function, S for shared and P for profile');
    if (pool === 'V' && !defined?.has(name)) return error('pool', 'Invalid pool', 'V is only for a variable that a compiled program has defined. Use I for the function pool.');
    if (seen.has(keyOf(pool, name))) return error('name', 'Duplicate variable', `${name} is in the list twice for the same pool`);
    if (pool === 'S' && host.systemVariables.has(name)) return error('name', 'Non-modifiable variable', `${name} belongs to the system, so there cannot be another one in the shared pool`);
    seen.add(keyOf(pool, name));
    if (origin && row.get('value') === origin.shown) continue;
    try {
      // Without its last quote the text would be stored as it stands, instead of the value.
      if (readHex(row.get('value')) === undefined && origin?.hex && /^\s*X'/i.test(row.get('value'))) return error('value', 'Invalid hex data', "The quote at the end of X'...' is missing");
    } catch (e) {
      if (e instanceof CommandError) return error('value', e.short, e.long);
      throw e;
    }
    if (origin?.attribute === 'T' && !row.data.warned) {
      row.data.warned = true;
      return { row, column: 'value', message: note('Value will be cut', `The value of ${origin.name} has ${origin.value.length} characters, and only what is in this field will be stored. Press Enter to agree, or enter CANCEL.`, 'warning') };
    }
  }
  return undefined;
}

/** Stores what differs from the snapshot. `erased` are the variables whose row was removed with D. */
async function store(rows: readonly Row[], original: ReadonlyMap<string, Origin>, erased: ReadonlySet<string>, host: DialogTestHost): Promise<void> {
  const { variables, pools } = host.environment;
  const current = new Map<string, { readonly pool: Pool; readonly name: string; readonly value: string }>();
  for (const row of rows) {
    const pool = row.get('pool') as Pool;
    const name = row.get('name');
    current.set(keyOf(pool, name), { pool, name, value: valueOf(row) });
  }
  const own = new Map<string, string>();
  let profile = false;
  const put = (pool: Pool, name: string, value: string): void => {
    if (pool === 'V' || pool === 'I') own.set(name, value);
    else if (pool === 'S') pools.shared.set(name, value);
    else { pools.profile.set(name, value); profile = true; }
  };
  const changes: { readonly pool: 'F' | 'S' | 'P'; readonly name: string; readonly value: string | undefined }[] = [];
  const letter = (pool: Pool): 'F' | 'S' | 'P' => (pool === 'S' || pool === 'P' ? pool : 'F');
  for (const [key, { pool, name }] of original) {
    if (current.has(key)) continue;
    // The name was typed over: the old variable becomes null, but it still exists.
    if (!erased.has(key)) { put(pool, name, ''); changes.push({ pool: letter(pool), name, value: '' }); continue; }
    if (pool === 'S') pools.shared.delete(name);
    else if (pool === 'P') { pools.profile.delete(name); profile = true; }
    changes.push({ pool: letter(pool), name, value: undefined });
  }
  for (const [key, { pool, name, value }] of current) {
    if (original.get(key)?.value === value) continue;
    put(pool, name, value);
    changes.push({ pool: letter(pool), name, value });
  }
  if (own.size) await variables.write(own);
  if (profile) pools.saveProfile();
  for (const change of changes) host.hooks.changed?.(change);
}

export async function openVariables(host: DialogTestHost): Promise<void> {
  const rows = await snapshot(host);
  const original = new Map(rows.flatMap(({ data: { origin } }) => (origin ? [[keyOf(origin.pool, origin.name), origin] as const] : [])));
  const erased = new Set<string>();
  /** For RFIND: the operand of the last LOCATE, and the row that it has reached. */
  let wanted = '';
  let reached: Row | undefined;

  const find = (list: EditList<RowData>, from: number): Message => {
    const at = list.rows.findIndex((row, i) => i >= from && !row.blank && row.get('name').startsWith(wanted));
    if (at >= 0) {
      reached = list.rows[at];
      list.show(at);
      return note(`'${wanted}' found`, `The first line has a variable that starts with ${wanted}. RFIND finds the next one.`);
    }
    if (from) {
      // The next RFIND starts at the top.
      reached = undefined;
      return note('Bottom of data reached', `No more variables start with ${wanted}. RFIND starts again at the top.`, 'warning');
    }
    // The nearest one has the most leading characters in common.
    const common = (name: string): number => { let n = 0; while (n < name.length && name.charAt(n) === wanted.charAt(n)) n++; return n; };
    const near = list.rows.reduce((best, row, i) => (common(row.get('name')) > common(list.rows[best]?.get('name') ?? '') ? i : best), 0);
    list.show(near);
    return note(`'${wanted}' not found`, `No variable starts with ${wanted}. The nearest one is shown.`, 'warning');
  };

  const command = async (verb: string, operand: string, list: EditList<RowData>): Promise<Message | undefined> => {
    switch (verb) {
      case 'L': case 'LOC': case 'LOCATE':
        if (!operand) return failed('Enter variable name', 'LOCATE needs a variable name or its first characters');
        wanted = operand.toUpperCase().replace(/\*$/, '');
        return find(list, 0);
      case 'RFIND':
        if (!wanted) return failed('No LOCATE string', 'RFIND repeats a LOCATE command. Enter LOCATE and a name first.');
        return find(list, reached ? list.rows.indexOf(reached) + 1 : 0);
      case 'SORT': {
        const order = /^(N|NAME)$/i.test(operand) ? byName : /^(V|VAL|VALUE)$/i.test(operand) ? byValue : operand ? undefined : byPool;
        if (!order) return failed('Invalid SORT operand', 'Use SORT, SORT NAME or SORT VALUE');
        // Empty rows go to the end, where they are not in the way.
        list.rows.sort((a, b) => Number(a.blank) - Number(b.blank) || order(a, b));
        list.show(0);
        return note('Sort completed');
      }
      case 'EXPAND': {
        const at = list.focused;
        if (!at || at.row.blank) return failed('Cursor not on a value', 'Put the cursor on a variable, and then press the key for EXPAND');
        host.browse(`VARIABLE ${at.row.get('name')}`, valueOf(at.row).split(/\r\n?|\n/));
        return undefined;
      }
      default: return undefined;
    }
  };

  host.push(new EditList<RowData>({
    title: 'VARIABLE DISPLAY AND SET', topic: 'DTEST', columns: COLUMNS, rows,
    hints: ['', ' ADD, DELETE AND CHANGE VARIABLES.  UNDERSCORES NEED NOT BE BLANKED.', ' ENTER END COMMAND TO FINALIZE CHANGES, CANCEL TO END WITHOUT CHANGES.'],
    blank: () => new EditRow<RowData>({}, { name: '', pool: '', value: '' }),
    refuse: (letter, { data: { origin } }, count) => {
      if (letter === 'D' && count !== undefined) return failed('Delete not allowed', 'D deletes only its own line here, so it cannot have a number');
      if (count !== undefined) return failed('Invalid line command', 'I inserts one line here, so it cannot have a number');
      if (letter !== 'D' || !origin) return undefined;
      if (origin.attribute === 'N' || origin.attribute === 'H') return failed('Delete not allowed', `${origin.name} belongs to the system`);
      return origin.pool === 'S' || origin.pool === 'P' ? undefined : failed('Delete not allowed', 'A variable of the function pool cannot be deleted. Clear its value instead.');
    },
    removed: ({ data: { origin } }) => { if (origin) erased.add(keyOf(origin.pool, origin.name)); },
    check: (own) => check(own, host),
    end: async (own) => {
      try {
        await store(own, original, erased, host);
        return undefined;
      } catch (e) {
        const row = own[0];
        if (!(e instanceof CommandError) || !row) throw e;
        return { row, column: LINE_COMMAND, message: failed(e.short, e.long) };
      }
    },
    commands: new Set(['L', 'LOC', 'LOCATE', 'RFIND', 'SORT', 'EXPAND']), command,
    messages: { lineCommand: failed('Invalid line command', 'Only the line commands I and D are possible here') },
  }, host.nav));
}
