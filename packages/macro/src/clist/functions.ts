/**
 * The built-in functions of CLISTs: z/OS TSO/E CLISTs (SA32-0978), chapter 7. This is the `call`
 * part of a SubstitutionHost:
 *
 *   const host: SubstitutionHost = { variable, call: (call) => callFunction(call, services) };
 *
 * Positions and lengths are characters (Unicode code points), not bytes, so &SYSCLENGTH and
 * &SYSCSUBSTR are the same as &LENGTH and &SUBSTR. There is nothing like the shift characters of
 * DBCS, and &DATATYPE has only the results NUM and CHAR.
 *
 * The functions do not fold their results; the statement does that afterwards, see expression.ts.
 */

import { ClistError } from './errors.ts';
import { evaluateNumber, evaluateSet } from './expression.ts';
import { FlaggedText, isBuiltinFunction, type FunctionCall } from './text.ts';

/** What &SYSDSN can return (page 56). */
export type SysdsnResult =
  | 'OK'
  | 'MEMBER SPECIFIED, BUT DATASET IS NOT PARTITIONED'
  | 'MEMBER NOT FOUND'
  | 'DATASET NOT FOUND'
  | 'ERROR PROCESSING REQUESTED DATASET'
  | 'PROTECTED DATASET'
  | 'VOLUME NOT ON SYSTEM'
  | 'UNAVAILABLE DATASET'
  | 'MISSING DATA SET NAME'
  | `INVALID DATASET NAME, ${string}`;

/** What the functions need from outside. It is synchronous, like the substitution. */
export interface FunctionServices {
  /** Whether CONTROL CAPS is in effect, now. */
  readonly caps: boolean;
  /**
   * Whether a file, a directory or a member exists. The name is as written, with its quotes and in
   * its original case, also under CONTROL CAPS. It is never empty.
   */
  sysdsn(name: string): SysdsnResult;
}

/** The result of a built-in function. Throws ClistError without a line. */
export function callFunction(call: FunctionCall, services: FunctionServices): FlaggedText | string {
  const { name, argument, scanner } = call;
  // These two decide themselves how often their argument is scanned.
  if (name === 'NRSTR') return scanner.nrstr(argument);
  if (name === 'SYSNSUB') return sysnsub(call);

  const text = scanner.substitute(argument);
  switch (name) {
    case 'STR': return text;
    case 'EVAL': return String(evaluateNumber(text, 844));
    case 'DATATYPE': return datatype(text);
    case 'LENGTH': case 'SYSCLENGTH': return String(countCharacters(evaluateSet(text)));
    case 'SUBSTR': case 'SYSCSUBSTR': return substr(text);
    case 'SYSINDEX': return String(sysindex(text, services.caps));
    case 'SYSCAPS': return text.slice(leadingZeros(text)).toString().toUpperCase();
    case 'SYSLC': return text.toString().toLowerCase();
    case 'SYSDSN': {
      const dataset = text.trim().toString();
      return dataset === '' || dataset === "''" ? 'MISSING DATA SET NAME' : services.sysdsn(dataset);
    }
    // Between the full-width forms U+FF01 to U+FF5E and ASCII, and the ideographic space and the blank.
    case 'SYSONEBYTE':
      return text.toString().replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
    case 'SYSTWOBYTE':
      return text.toString().replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0)).replace(/ /g, '\u3000');
    // There are no system symbols here, and an unknown one is null.
    case 'SYSSYMDEF': return '';
  }
}

/** An expression that cannot be evaluated, such as A+1, is character data. So is a number that is too large. */
function datatype(text: FlaggedText): 'NUM' | 'CHAR' {
  try {
    evaluateNumber(text, 844);
    return 'NUM';
  } catch (error) {
    if (error instanceof ClistError) return 'CHAR';
    throw error;
  }
}

function countCharacters(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/**
 * &SUBSTR(start[:end],string). It is split only after the substitution, because a variable can
 * hold the positions with the comma: PART# = 2:8, in &SUBSTR(&PART#&STRING). Later commas are data.
 */
function substr(text: FlaggedText): FlaggedText {
  const comma = text.indexOf(',');
  if (comma < 0) throw new ClistError(924, 0, '&SUBSTR must be written as &SUBSTR(start:end,string)');
  const range = text.slice(0, comma);
  const string = text.slice(comma + 1);
  const colon = range.indexOf(':');
  const start = position(colon < 0 ? range : range.slice(0, colon));
  const end = colon < 0 ? start : position(range.slice(colon + 1));
  if (start <= 0 || end <= 0) throw new ClistError(920, 0, 'A position in &SUBSTR is zero or negative; the first character is 1');
  if (end < start) throw new ClistError(912, 0, `The end ${end} is before the start ${start} in &SUBSTR`);
  if (end > string.length) throw new ClistError(932, 0, `Position ${end} in &SUBSTR is beyond the end of the string, which has ${string.length} characters`);
  return string.slice(start - 1, end);
}

function position(text: FlaggedText): number {
  if (!text.trim().length) throw new ClistError(924, 0, 'A position is missing in &SUBSTR');
  return numberOr(916, text, 'A position in &SUBSTR is not valid');
}

/** A numeric operand of a function, for which IBM has one code whatever is wrong with it. */
function numberOr(code: number, text: FlaggedText, reason: string): number {
  try {
    return evaluateNumber(text, code);
  } catch (error) {
    if (error instanceof ClistError) throw new ClistError(code, 0, `${reason}: ${error.reason}`);
    throw error;
  }
}

/** &SYSINDEX(string1,string2[,start]). Blanks belong to the strings. */
function sysindex(text: FlaggedText, caps: boolean): number {
  const comma = text.indexOf(',');
  if (comma < 0) throw new ClistError(708, 0, '&SYSINDEX must be written as &SYSINDEX(string1,string2,start)');
  const second = text.indexOf(',', comma + 1);
  const start = second < 0 ? text.slice(text.length) : text.slice(second + 1);
  const from = start.trim().length ? numberOr(712, start, 'The start in &SYSINDEX is not valid') : 1;
  if (from < 0) throw new ClistError(712, 0, 'The start in &SYSINDEX is negative');
  const wanted = characters(text.slice(0, comma), caps);
  const all = characters(text.slice(comma + 1, second < 0 ? text.length : second), caps);
  return find(wanted, all, Math.max(from, 1) - 1) + 1;
}

/**
 * The characters to compare. Under CONTROL CAPS upper and lower case are the same, as if the
 * strings had been folded. A character such as ß, which becomes the two characters SS, stays
 * as it is, because the position must also be right in the string as it was given.
 */
function characters(text: FlaggedText, caps: boolean): string[] {
  const chars = Array.from(text.toString());
  if (!caps) return chars;
  return chars.map((ch) => {
    const upper = ch.toUpperCase();
    return upper.length === String.fromCodePoint(upper.codePointAt(0) ?? 0).length ? upper : ch;
  });
}

/**
 * Index of `wanted` in `all` at or after `from`, or -1; nothing is never found. This is the
 * algorithm of Knuth, Morris and Pratt: it never goes back in `all`, so that it stays linear
 * for long strings that repeat themselves.
 */
function find(wanted: readonly string[], all: readonly string[], from: number): number {
  if (!wanted.length) return -1;
  // shorter[i]: how many characters at the start of `wanted` are also the end of its first i + 1.
  const shorter: number[] = [0];
  for (let i = 1, matched = 0; i < wanted.length; i++) {
    while (matched && wanted[i] !== wanted[matched]) matched = shorter[matched - 1] ?? 0;
    if (wanted[i] === wanted[matched]) matched++;
    shorter.push(matched);
  }
  for (let i = from, matched = 0; i < all.length; i++) {
    while (matched && all[i] !== wanted[matched]) matched = shorter[matched - 1] ?? 0;
    if (all[i] === wanted[matched]) matched++;
    if (matched === wanted.length) return i - matched + 1;
  }
  return -1;
}

/**
 * How many zeros &SYSCAPS removes: 0012 becomes 12 and 00AB becomes AB. A zero stays when no
 * letter or digit follows, as in 0 and 0.5, and when it is protected.
 */
function leadingZeros(text: FlaggedText): number {
  let count = 0;
  while (text.charAt(count) === '0' && !text.isProtected(count) && /[\p{L}\p{N}]/u.test(text.charAt(count + 1))) count++;
  return count;
}

/** &SYSNSUB(level,expression). */
function sysnsub({ argument, scanner }: FunctionCall): FlaggedText {
  const comma = argument.indexOf(',');
  const level = argument.slice(0, Math.max(comma, 0));
  if (comma < 0 || !level.trim().length || comma === argument.length - 1) {
    throw new ClistError(720, 0, '&SYSNSUB must be written as &SYSNSUB(level,expression)');
  }
  // Decided before the substitution: afterwards a function has become an ordinary number. The first
  // comma can be one inside the function, but its name is before that comma in any case.
  for (const [, name = ''] of level.toString().matchAll(/&([A-Za-z0-9_#$@]+)/g)) {
    if (isBuiltinFunction(name.toUpperCase())) throw new ClistError(724, 0, `The level of &SYSNSUB cannot use the function &${name.toUpperCase()}`);
  }
  const digits = scanner.substitute(level).trim().toString();
  if (!/^\d+$/.test(digits) || Number(digits) > 99) throw new ClistError(716, 0, 'The level of &SYSNSUB must be a number from 0 to 99');
  if (Number(digits) > scanner.sysscan) throw new ClistError(716, 0, `The level of &SYSNSUB is larger than &SYSSCAN, which is ${scanner.sysscan}`);
  return scanner.levels(argument.slice(comma + 1), Number(digits));
}
