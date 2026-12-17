/** Search strings for FIND, CHANGE, EXCLUDE and SEEK. */
import { clusterStart } from './width.ts';

export type StringType = 'plain' | 'C' | 'T' | 'X' | 'P' | 'R' | 'RC';
export interface SearchString {
  readonly type: StringType;
  readonly text: string;
}
export type Direction = 'NEXT' | 'PREV' | 'FIRST' | 'LAST' | 'ALL';
export type Context = 'CHARS' | 'PREFIX' | 'SUFFIX' | 'WORD';
export interface Hit {
  readonly start: number;
  readonly end: number;
}

export class CommandError extends Error {
  constructor(readonly short: string, readonly long: string = short, readonly rc = 12) {
    super(short);
  }
}

const escape = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** Picture characters, as defined by IBM. `^` and `~` are accepted for the not sign. */
const PICTURE: Readonly<Record<string, string>> = {
  '=': '[^]', '¬': '\\S', '^': '\\S', '~': '\\S', '.': '[\\x00-\\x1f\\x7f-\\x9f]',
  '#': '[0-9]', '-': '[^0-9]', '@': '[A-Za-z]', '<': '[a-z]', '>': '[A-Z]', $: '[^A-Za-z0-9\\s]',
};

/** UTF-8 when the bytes are valid UTF-8, otherwise one character per byte. */
export function decodeBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return Buffer.from(bytes).toString('latin1');
  }
}

export function hexToText(hex: string): string {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new CommandError('Invalid hex string', 'A hex string needs an even number of hex digits');
  const bytes = Buffer.from(hex, 'hex');
  return decodeBytes(bytes);
}

export function compile(s: SearchString, context: Context): RegExp {
  if (!s.text) throw new CommandError('Invalid string', 'The search string is empty');
  let body: string;
  let flags = 'g';
  switch (s.type) {
    case 'plain': case 'T': body = escape(s.text); flags = 'gi'; break;
    case 'C': body = escape(s.text); break;
    case 'X': body = escape(hexToText(s.text)); break;
    case 'P': body = [...s.text].map((c) => PICTURE[c] ?? escape(c)).join(''); flags = 'gu'; break;
    case 'R': body = s.text; flags = 'gi'; break;
    case 'RC': body = s.text; break;
  }
  const before = '(?<![A-Za-z0-9])';
  const after = '(?![A-Za-z0-9])';
  if (context === 'WORD') body = `${before}(?:${body})${after}`;
  // A prefix or suffix must have more of the word beside it, or it would be a whole word.
  if (context === 'PREFIX') body = `${before}(?:${body})(?=[A-Za-z0-9])`;
  if (context === 'SUFFIX') body = `(?<=[A-Za-z0-9])(?:${body})${after}`;
  if (s.type === 'R' || s.type === 'RC') {
    // With the u flag a dot takes a whole emoji. It is stricter, so an expression it refuses runs without it.
    try { return new RegExp(body, `${flags}u`); } catch { /* tried again below */ }
  }
  try {
    return new RegExp(body, flags);
  } catch (e) {
    throw new CommandError('Invalid regular expression', e instanceof Error ? e.message : String(e));
  }
}

export interface Columns {
  /** 0-based first column; `end` is exclusive. */
  readonly start: number;
  readonly end: number;
  /** One column operand: the string must start exactly there. */
  readonly exact: boolean;
}

/** True when the index is between the two halves of a surrogate pair; half of one could not be saved. */
const insidePair = (text: string, i: number): boolean => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, i - 1), i + 1));

/** First match at or after `from` that satisfies the column limits. */
export function nextHit(re: RegExp, text: string, from: number, cols: Columns): Hit | undefined {
  // With the u flag a search from inside a pair goes back to its start, and would find the last hit again.
  const outside = (i: number): number => (insidePair(text, i) ? i + 1 : i);
  re.lastIndex = outside(Math.max(from, cols.start));
  for (;;) {
    const m = re.exec(text);
    if (!m) return undefined;
    const start = m.index;
    const end = start + m[0].length;
    if (cols.exact && start > cols.start) return undefined;
    if (start >= cols.end) return undefined;
    if (end > start && (cols.exact || end <= cols.end) && !insidePair(text, start) && !insidePair(text, end)) return { start, end };
    re.lastIndex = outside(start + 1);
  }
}

/** Last match that starts before `before`. */
export function previousHit(re: RegExp, text: string, before: number, cols: Columns): Hit | undefined {
  let last: Hit | undefined;
  for (let h = nextHit(re, text, cols.start, cols); h && h.start < before; h = nextHit(re, text, h.start + 1, cols)) last = h;
  return last;
}

/** Builds the replacement text; a picture string2 can change only the case. */
export function replacement(to: SearchString, found: string): string {
  if (to.type === 'X') return hexToText(to.text);
  if (to.type === 'R' || to.type === 'RC') throw new CommandError('Invalid string', 'A regular expression cannot be the replacement string');
  if (to.type !== 'P') return to.text;
  if (/[^=<>]/.test(to.text) || to.text.length !== [...found].length) {
    throw new CommandError('Invalid picture string', 'A replacement picture uses only = < > and must be as long as the search string');
  }
  const old = [...found];
  return [...to.text].map((c, i) => {
    const ch = old[i] ?? '';
    return c === '<' ? ch.toLowerCase() : c === '>' ? ch.toUpperCase() : ch;
  }).join('');
}

/**
 * Replaces one match the way ISPF does. Text separated by two or more blanks is
 * treated as a column, so it stays in place: a longer string uses up spare
 * blanks and a shorter one adds blanks. Undefined means it does not fit.
 */
export function replaceHit(text: string, hit: Hit, to: string, bound: number): string | undefined {
  // A cluster that the bound would cut stays outside it, as a whole.
  const right = bound === Infinity ? bound : Math.max(hit.end, clusterStart(text, bound));
  const head = text.slice(0, hit.start) + to;
  let tail = text.slice(hit.end, right === Infinity ? undefined : right);
  const beyond = right === Infinity ? '' : text.slice(right);
  let delta = to.length - (hit.end - hit.start);
  const gap = /\s{2,}(?=\S)/.exec(tail);
  if (gap && !gap[0].includes('\t')) {
    if (delta > 0) {
      const use = Math.min(delta, gap[0].length - 1);
      tail = tail.slice(0, gap.index) + tail.slice(gap.index + use);
      delta -= use;
    } else if (delta < 0) {
      tail = tail.slice(0, gap.index) + ' '.repeat(-delta) + tail.slice(gap.index);
      delta = 0;
    }
  }
  if (right === Infinity) return head + tail;
  let body = head + tail;
  if (body.length > right) {
    const trimmed = body.trimEnd();
    if (trimmed.length > right) return undefined;
    body = body.slice(0, right);
  }
  return beyond ? body.padEnd(right) + beyond : body;
}
