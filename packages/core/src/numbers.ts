import type { EditProfile } from './profile.ts';
import { CommandError } from './search.ts';
import type { EditSession } from './session.ts';
import type { Bounds } from './text.ts';
import type { EditLine } from './store.ts';

/**
 * Sequence numbers, as in "Sequence numbers" in chapter 2 of z/OS ISPF Edit and Edit Macros:
 *
 * - The standard (STD) field is the last 8 columns of fixed-length records, and the first 8
 *   columns of variable-length records. Without STATS its numbers have 8 digits.
 * - The COBOL field is always columns 1 to 6, with 6 digits.
 *
 * Columns are characters of the line. A field is changed only where it is blank or holds
 * digits: other text there is data of the user, and the commands refuse to overlay it.
 */
export type NumberFormat = 'STD' | 'COBOL' | 'STD COBOL';

interface Field {
  /** Index of the first character and the one after the last, as on a line of the file. */
  readonly start: number;
  readonly end: number;
  readonly name: 'STD' | 'COBOL';
}

const COBOL_TYPES = new Set(['COBOL', 'CBL', 'COB', 'CPY', 'CCP']);

/** The format of NUMBER ON without STD or COBOL: COBOL for COBOL files, else STD. */
export function numberFormat(s: EditSession): NumberFormat {
  return s.profile.numberFormat ?? (COBOL_TYPES.has(s.type.toUpperCase()) || s.language === 'COBOL' ? 'COBOL' : 'STD');
}

function fieldsOf(p: EditProfile, format: NumberFormat): Field[] {
  const std = format.includes('STD');
  const cobol = format.includes('COBOL');
  if (std && cobol && !p.lrecl) {
    throw new CommandError('Invalid number format', 'In variable-length lines the STD numbers are in columns 1-8, where the COBOL numbers would also go. Use NUMBER ON STD or NUMBER ON COBOL');
  }
  const out: Field[] = [];
  if (cobol) out.push({ start: 0, end: 6, name: 'COBOL' });
  if (std) out.push(p.lrecl ? { start: Math.max(0, p.lrecl - 8), end: p.lrecl, name: 'STD' } : { start: 0, end: 8, name: 'STD' });
  return out;
}

/** The fields of the session while number mode is on, else none. */
function activeFields(s: EditSession): Field[] {
  return s.profile.number ? fieldsOf(s.profile, numberFormat(s)) : [];
}

/** The largest number that fits: COBOL numbers have 6 digits, and STD numbers then repeat them. */
const largest = (fields: readonly Field[]): number => (fields.some((f) => f.name === 'COBOL') ? 999_999 : 99_999_999);

type Content = { kind: 'blank' } | { kind: 'number'; value: number } | { kind: 'text'; text: string };

/** What a field of a line holds. A line that ends before the field has blanks there. */
function content(text: string, f: Field): Content {
  if (text.length <= f.start) return { kind: 'blank' };
  const part = text.slice(f.start, f.end).padEnd(f.end - f.start);
  if (/^ +$/.test(part)) return { kind: 'blank' };
  if (/^\d+$/.test(part)) return { kind: 'number', value: Number(part) };
  return { kind: 'text', text: part };
}

/** The number of a line: that of its first field, as the others repeat it. */
function valueOf(text: string, fields: readonly Field[]): Content {
  let found: Content = { kind: 'blank' };
  for (const f of fields) {
    const c = content(text, f);
    if (c.kind === 'text') return c;
    if (found.kind === 'blank') found = c;
  }
  return found;
}

/** Writes the number into every field. The text after a field stays where it is. */
function written(text: string, fields: readonly Field[], value: number): string {
  let out = text;
  for (const f of fields) {
    const digits = String(value).padStart(f.end - f.start, '0').slice(-(f.end - f.start));
    out = out.slice(0, f.start).padEnd(f.start) + digits + out.slice(f.end);
  }
  return out;
}

const columns = (f: Field): string => `columns ${f.start + 1}-${f.end}`;

/** Refuses before anything changes when a field of a data line holds text. */
function needFreeFields(s: EditSession, fields: readonly Field[], verb: string): void {
  const lines = s.store.lines;
  let n = 0;
  for (const line of lines) {
    if (line.kind !== 'data') continue;
    n++;
    for (const f of fields) {
      const c = content(line.text, f);
      if (c.kind !== 'text') continue;
      throw new CommandError('Number field not blank', `Line ${n} has "${c.text.trimEnd()}" in ${columns(f)}. ${verb} would overlay it, so nothing was changed. Move the text with the ) or > line command first.`);
    }
  }
}

/**
 * New numbers for lines that have none or are out of order; the others keep theirs, as
 * NUMBER ON does. `values[i]` is the number of the i-th line, or undefined. A number can stay
 * when it is larger than the one before, with room for the lines between: with
 * w = value - position this is a longest non-decreasing run of w, found in O(n log n).
 */
export function planNumbers(values: readonly (number | undefined)[], max: number): number[] {
  const n = values.length;
  const w = (i: number): number => values[i]! - i;
  // Candidates leave room for the lines before them and after them.
  const candidates: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v !== undefined && v >= i + 1 && max - v >= n - 1 - i) candidates.push(i);
  }
  // best[c]: the longest run that starts with candidate c, found from the end with patience
  // sorting. Going backwards, w must not grow, so -w must not shrink.
  const best = new Int32Array(candidates.length);
  const tails: number[] = [];
  for (let c = candidates.length - 1; c >= 0; c--) {
    const key = -w(candidates[c]!);
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid]! <= key) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = key;
    best[c] = lo + 1;
  }
  // Of the longest runs, the one with the earliest numbers is kept: a repeated line gets the new number.
  const kept: number[] = [];
  let need = tails.length;
  let lastW = -Infinity;
  for (let c = 0; c < candidates.length && need > 0; c++) {
    const i = candidates[c]!;
    if (best[c] === need && w(i) >= lastW) { kept.push(i); lastW = w(i); need--; }
  }
  const out = new Array<number>(n);
  let prevIndex = -1;
  let prevValue = 0;
  // The lines between two kept numbers get steps of 100, 10 or 1, the largest that fits.
  const fill = (to: number, limit: number): void => {
    const count = to - prevIndex - 1;
    const step = [100, 10, 1].find((x) => prevValue + x * count < limit) ?? 1;
    for (let k = 1; k <= count; k++) out[prevIndex + k] = prevValue + step * k;
  };
  for (const i of kept) {
    fill(i, values[i]!);
    out[i] = values[i]!;
    prevIndex = i;
    prevValue = values[i]!;
  }
  fill(n, max + 1);
  return out;
}

/** 100, 200, ...; with many lines a smaller step, so that the last number still fits. */
export function freshNumbers(count: number, max: number): number[] {
  if (count > max) throw new CommandError('Too many lines', `Sequence numbers in this field go up to ${max}, and there are ${count} lines`);
  const step = Math.min(100, Math.floor(max / Math.max(1, count)));
  return Array.from({ length: count }, (_, i) => (i + 1) * step);
}

/**
 * Gives the data lines the numbers that `plan` chooses. Lines with text in a field are left
 * out: they keep their text and get no number. Returns how many were left out.
 */
function apply(s: EditSession, fields: readonly Field[], plan: (values: readonly (number | undefined)[]) => number[], flagSkipped: boolean): number {
  const lines = s.store.lines;
  const indexes: number[] = [];
  const values: (number | undefined)[] = [];
  let skipped = 0;
  const out: EditLine[] = lines.slice();
  lines.forEach((line, i) => {
    if (line.kind !== 'data') return;
    const c = valueOf(line.text, fields);
    if (c.kind === 'text') {
      skipped++;
      if (flagSkipped && line.flag !== 'ERR') out[i] = { ...line, flag: 'ERR' };
      return;
    }
    indexes.push(i);
    values.push(c.kind === 'number' ? c.value : undefined);
  });
  const numbers = plan(values);
  let changed = out.some((l, i) => l !== lines[i]);
  indexes.forEach((i, k) => {
    const line = out[i]!;
    const text = written(line.text, fields, numbers[k]!);
    if (text === line.text) return;
    out[i] = { ...line, text };
    changed = true;
  });
  if (changed) s.store.replaceAll(out);
  return skipped;
}

export interface NumberOptions {
  readonly format: NumberFormat;
  readonly display: boolean;
}

/** NUMBER ON, and RENUM when `renumber` is set. */
export function numberOn(s: EditSession, options: NumberOptions, renumber: boolean): void {
  if (s.readOnly) throw new CommandError('Read only', 'Sequence numbers change the data, which is not possible in browse');
  const fields = fieldsOf(s.profile, options.format);
  const verb = renumber ? 'RENUM' : 'NUMBER ON';
  needFreeFields(s, fields, verb);
  const max = largest(fields);
  // Checked before the change: too many lines for the field must not leave a part numbered.
  if (s.store.dataCount > max) throw new CommandError('Too many lines', `Sequence numbers in ${columns(fields[0]!)} go up to ${max}, and there are ${s.store.dataCount} lines`);
  apply(s, fields, (values) => (renumber ? freshNumbers(values.length, max) : planNumbers(values, max)), false);
  setMode(s, true, options);
}

/** Sets number mode in the profile and scrolls the numbers out of view, or back. */
function setMode(s: EditSession, on: boolean, options: NumberOptions): void {
  s.profile.number = on;
  s.profile.numberFormat = options.format;
  s.profile.numberDisplay = options.display;
  s.saveProfile();
  const hidden = on && !options.display ? numberBounds(s.profile)?.left ?? 0 : 0;
  // As in ISPF: the numbers at the left are scrolled out of view, unless DISPLAY wants them.
  if (on && s.left < hidden) s.left = hidden;
  if (!on || options.display) s.left = 0;
}

/** NUMBER OFF: the numbers stay in the text and become ordinary data. */
export function numberOff(s: EditSession, format: NumberFormat = numberFormat(s)): void {
  setMode(s, false, { format, display: !!s.profile.numberDisplay });
}

/** UNNUMBER: blanks the number fields and turns number mode off. Text in a field stays. */
export function unnumber(s: EditSession): number {
  if (s.readOnly) throw new CommandError('Read only', 'UNNUMBER changes the data, which is not possible in browse');
  if (!s.profile.number) throw new CommandError('Number mode not on', 'UNNUMBER is valid only when number mode is on. NUMBER ON turns it on', 12);
  const fields = activeFields(s);
  const lines = s.store.lines;
  const out = lines.slice();
  let kept = 0;
  let changed = false;
  lines.forEach((line, i) => {
    if (line.kind !== 'data') return;
    let text = line.text;
    for (const f of fields) {
      const c = content(text, f);
      if (c.kind === 'text') { kept++; continue; }
      if (c.kind === 'blank') continue;
      const rest = text.slice(f.end);
      // A number at the end of the line leaves no trailing blanks behind.
      text = rest ? text.slice(0, f.start).padEnd(f.start) + ' '.repeat(f.end - f.start) + rest : text.slice(0, f.start).trimEnd();
    }
    if (text !== line.text) { out[i] = { ...line, text }; changed = true; }
  });
  if (changed) s.store.replaceAll(out);
  numberOff(s);
  return kept;
}

/**
 * After each Enter in number mode: lines without a number, such as new ones, get one, and
 * lines out of order are renumbered. A line with text in a field gets ==ERR> instead.
 * Nothing is done when no line changed since the last time.
 */
export function numberNewLines(s: EditSession, checked: { version: number }): void {
  if (!s.profile.number || s.readOnly || checked.version === s.store.version) return;
  const fields = activeFields(s);
  const max = largest(fields);
  // Most of the time all numbers are in order already: one pass finds out.
  let last = 0;
  let ordered = true;
  for (const line of s.store.lines) {
    if (line.kind !== 'data') continue;
    const c = valueOf(line.text, fields);
    // With STD and COBOL, both fields must hold the same number.
    const agree = (value: number): boolean => fields.every((f) => { const own = content(line.text, f); return own.kind === 'number' && own.value === value; });
    if (c.kind !== 'number' || c.value <= last || !agree(c.value)) { ordered = false; break; }
    last = c.value;
  }
  if (!ordered) {
    const skipped = apply(s, fields, (values) => planNumbers(values, max), true);
    if (skipped && !s.message) s.setMessage('Line(s) not numbered', `${skipped} line(s) have text in the number field and are marked ==ERR>. Their text was not changed.`, 'warning');
  }
  checked.version = s.store.version;
}

/** AUTONUM: before a save in number mode, all lines are numbered again from 100. */
export function autonumber(s: EditSession): void {
  if (!s.profile.number || !s.profile.autonum || s.readOnly) return;
  const fields = activeFields(s);
  const max = largest(fields);
  // A save must not fail for this: lines with text in a field keep it and are skipped.
  apply(s, fields, (values) => (values.length > max ? planNumbers(values, max) : freshNumbers(values.length, max)), true);
}

/**
 * The bounds while number mode is on and the profile has the default bounds, after table 3
 * of the manual: variable STD 9 to the end, COBOL from 7, fixed STD to LRECL-8.
 */
export function numberBounds(p: EditProfile): Bounds | undefined {
  if (!p.number || p.left !== 1 || p.right !== 0) return undefined;
  let fields: Field[];
  try { fields = fieldsOf(p, p.numberFormat ?? 'STD'); } catch { return undefined; }
  let left = 0;
  let right = p.lrecl || Infinity;
  for (const f of fields) {
    if (f.start === 0) left = Math.max(left, f.end);
    else right = Math.min(right, f.start);
  }
  return { left, right };
}

/** The number for the line command field: the sequence number of a numbered line, else undefined. */
export function shownNumber(s: EditSession, text: string): string | undefined {
  if (!s.profile.number) return undefined;
  let fields: Field[];
  try { fields = activeFields(s); } catch { return undefined; }
  const c = valueOf(text, fields);
  return c.kind === 'number' ? String(c.value).padStart(6, '0').slice(-6) : undefined;
}

/** NUMBER for the profile lines: NUMBER OFF, or NUMBER ON STD COBOL DISPLAY and the like. */
export function numberSetting(p: EditProfile): string {
  return p.number ? `NUMBER ON ${p.numberFormat ?? 'STD'}${p.numberDisplay ? ' DISPLAY' : ''}` : 'NUMBER OFF';
}

/** What COMPARE compares of a line: in number mode, the text without the number fields. */
export function compareKey(s: EditSession): (text: string) => string {
  let fields: Field[];
  try { fields = activeFields(s); } catch { fields = []; }
  if (!fields.length) return (text) => text;
  return (text) => {
    let out = text;
    for (const f of fields) if (out.length > f.start) out = out.slice(0, f.start).padEnd(f.start) + ' '.repeat(f.end - f.start) + out.slice(f.end);
    return out.trimEnd();
  };
}

/**
 * When a file is opened with number mode on in its profile but its lines are not numbered in
 * ascending order, number mode goes off for this session, as in "Initialization of number
 * mode" in the manual, and two ==MSG> lines say so. Otherwise the next Enter would write
 * numbers into a file that never had any. The editor never turns number mode on by itself.
 */
export function checkNumberMode(s: EditSession): void {
  if (!s.profile.number || !s.store.dataCount) return;
  let fields: Field[];
  try { fields = activeFields(s); } catch { fields = []; }
  let last = 0;
  let numbered = fields.length > 0;
  for (const line of s.store.lines) {
    if (!numbered) break;
    if (line.kind !== 'data') continue;
    const c = valueOf(line.text, fields);
    numbered = c.kind === 'number' && c.value > last;
    if (c.kind === 'number') last = c.value;
  }
  if (numbered) return;
  const was = numberSetting(s.profile);
  s.profile.number = false;
  const kind = numberFormat(s) === 'COBOL' ? 'COBOL' : 'standard';
  s.store.splice(0, 0, [
    s.store.make(`-CAUTION- Profile changed to NUMBER OFF (from ${was}).`, 'msg'),
    s.store.make(`          Data does not have valid ${kind} numbers.`, 'msg'),
  ]);
}
