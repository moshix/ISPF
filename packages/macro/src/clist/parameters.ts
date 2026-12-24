/**
 * Values that are typed or passed in one line: the input of READ and READDVAL, and the parameters
 * of a CLIST or a subprocedure, with the rules of PROC. z/OS TSO/E CLISTs (SA32-0978), chapters 7
 * and 9, and the EXEC command. Everything here only splits text; it reads and assigns nothing.
 *
 * Blanks, tabs and commas separate values. A second comma stands for a null value: 15,,73 are
 * three. Protected characters, such as the result of &STR, separate nothing.
 */

import { ClistError } from './errors.ts';
import type { StatementOf } from './parser.ts';
import { FlaggedText } from './text.ts';

export interface SplitValue {
  /** As written, with its quotes. */
  readonly text: FlaggedText;
  /** The value is one string between single quotes. */
  readonly quoted: boolean;
}

const NULL_TEXT = FlaggedText.literal('');

const is = (text: FlaggedText, at: number, ch: string): boolean => text.charAt(at) === ch && !text.isProtected(at);
const isBlank = (text: FlaggedText, at: number): boolean => is(text, at, ' ') || is(text, at, '\t');
const isSeparator = (text: FlaggedText, at: number): boolean => isBlank(text, at) || is(text, at, ',');

function skipBlanks(text: FlaggedText, at: number): number {
  while (at < text.length && isBlank(text, at)) at++;
  return at;
}

/** Position of the quote that ends the string that starts at `open`, or -1. Two quotes inside it stand for one. */
function closingQuote(text: FlaggedText, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (!is(text, i, "'")) continue;
    if (!is(text, i + 1, "'")) return i;
    i++;
  }
  return -1;
}

/** Position of the parenthesis that closes the one at `open`, or -1. Those in a quoted string do not count. */
function closingParenthesis(text: FlaggedText, open: number): number {
  let depth = 0;
  let quotes = true;
  for (let i = open; i < text.length; i++) {
    if (is(text, i, '(')) depth++;
    else if (is(text, i, ')') && --depth === 0) return i;
    else if (quotes && is(text, i, "'") && (is(text, i - 1, '(') || isSeparator(text, i - 1))) {
      const close = closingQuote(text, i);
      // Without its other half it is an ordinary character, and so are the rest: none of them has one.
      if (close < 0) quotes = false;
      else i = close;
    }
  }
  return -1;
}

/** What a quoted string means: without the quotes around it, and with one for every two inside. */
export function withoutQuotes(text: FlaggedText): string {
  return text.toString().slice(1, -1).replaceAll("''", "'");
}

/**
 * Splits a line. With `parameters` a value goes on until the next separator outside parentheses,
 * so that KEY('A B') is one; without, as in READ, a quoted string ends at its quote and
 * parentheses are data.
 */
export function splitValues(text: FlaggedText, parameters: boolean): SplitValue[] {
  const values: SplitValue[] = [];
  // Set to false when one has no other half, so that a long line is not searched again and again.
  let quotes = true;
  let parentheses = parameters;
  /** Whether a comma would stand for a null value now. */
  let missing = true;
  let at = skipBlanks(text, 0);
  while (at < text.length) {
    if (is(text, at, ',')) {
      if (missing) values.push({ text: NULL_TEXT, quoted: false });
      missing = true;
      at = skipBlanks(text, at + 1);
      continue;
    }
    const start = at;
    let quoteEnd = -1;
    while (at < text.length && !isSeparator(text, at)) {
      if (quotes && at === start && is(text, at, "'")) {
        quoteEnd = closingQuote(text, at);
        if (quoteEnd >= 0) {
          at = quoteEnd + 1;
          if (!parameters) break;
          continue;
        }
        quotes = false;
      }
      if (parentheses && is(text, at, '(')) {
        const close = closingParenthesis(text, at);
        if (close >= 0) { at = close + 1; continue; }
        parentheses = false;
      }
      at++;
    }
    values.push({ text: text.slice(start, at), quoted: quoteEnd >= 0 && quoteEnd === at - 1 });
    missing = false;
    at = skipBlanks(text, at);
  }
  return values;
}

/** The values of a READ or READDVAL. */
export function splitInput(line: string): string[] {
  return splitValues(FlaggedText.source(line), false).map(({ text, quoted }) => (quoted ? withoutQuotes(text) : text.toString()));
}

export interface BoundParameters {
  /** A value for every name on the PROC statement. What stood in quotes and the defaults are protected. */
  readonly values: ReadonlyMap<string, FlaggedText>;
  /** The positional parameters that were not given, or as null. */
  readonly missing: readonly string[];
  /** The keywords that need a value and were given without one. */
  readonly withoutValue: readonly string[];
}

const wrong = (reason: string): ClistError => new ClistError(560, 0, reason);
/** Long parameters are cut in messages. */
const shown = (text: FlaggedText): string => text.slice(0, 60).toString();

/**
 * Gives the parameters that were passed to the names on a PROC statement. The positional ones come
 * first, then the keywords in any order. Throws code 560 for one that PROC does not have.
 */
export function bindParameters(proc: Pick<StatementOf<'proc'>, 'positional' | 'keywords'>, passed: readonly SplitValue[]): BoundParameters {
  const values = new Map<string, FlaggedText>();
  const missing: string[] = [];
  const withoutValue: string[] = [];
  for (const [i, name] of proc.positional.entries()) {
    const value = passed[i];
    if (!value?.text.length) missing.push(name);
    // The quotes of a positional parameter stay, because they are part of a data set name.
    values.set(name, value ? (value.quoted ? FlaggedText.literal(value.text.toString()) : value.text) : NULL_TEXT);
  }
  for (const keyword of proc.keywords) values.set(keyword.name, FlaggedText.literal(keyword.initial));

  for (let i = proc.positional.length; i < passed.length; i++) {
    const text = passed[i]?.text ?? NULL_TEXT;
    if (!text.length) continue;
    const written = /^[A-Za-z][A-Za-z0-9#$@]*/.exec(text.toString())?.[0] ?? '';
    const name = written.toUpperCase();
    let value = written.length < text.length ? inParentheses(text.slice(written.length)) : undefined;
    if (!written || (written.length < text.length && !value)) throw wrong(`The parameter ${shown(text)} is one too many: PROC has ${proc.positional.length} positional parameters`);

    // A name can be shortened as long as only one keyword starts with it.
    const candidates = proc.keywords.filter((k) => k.name.startsWith(name));
    const keyword = candidates.find((k) => k.name === name) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!keyword) {
      throw wrong(candidates.length ? `The parameter ${name} can be ${candidates.map((k) => k.name).join(' or ')}; write more of it` : `The CLIST has no parameter ${name}`);
    }
    if (!keyword.takesValue) {
      if (value) throw wrong(`The parameter ${keyword.name} cannot have a value`);
      values.set(keyword.name, FlaggedText.literal(keyword.name));
      continue;
    }
    if (!value) {
      // KEY (VALUE) with a blank is the same as KEY(VALUE).
      const next = passed[i + 1];
      value = next && inParentheses(next.text);
      if (value) i++;
    }
    const quoted = value && is(value, 0, "'") && closingQuote(value, 0) === value.length - 1;
    values.set(keyword.name, value ? (quoted ? FlaggedText.literal(withoutQuotes(value)) : value) : NULL_TEXT);
    // The last one of the same keyword counts, so this can also take back what an earlier one said.
    const known = withoutValue.indexOf(keyword.name);
    if (value?.length) { if (known >= 0) withoutValue.splice(known, 1); } else if (known < 0) withoutValue.push(keyword.name);
  }
  return { values, missing, withoutValue };
}

/** What is between the parentheses, when the text is one pair of them and nothing else. */
function inParentheses(text: FlaggedText): FlaggedText | undefined {
  if (!is(text, 0, '(') || closingParenthesis(text, 0) !== text.length - 1) return undefined;
  return text.slice(1, -1).trim();
}
