/**
 * Symbolic substitution of CLIST statements: z/OS TSO/E CLISTs (SA32-0978), chapter 4, and the
 * parts of chapter 7 that say how the arguments of built-in functions are scanned.
 *
 * IBM describes the result of repeated scans, not the scan itself. The procedure here is the
 * simplest one that gives IBM's worked examples. It needs to know more about a character than the
 * character itself, so a statement is a FlaggedText while it is worked on, and a plain string only
 * when it is stored in a variable or passed on.
 *
 * A character is a Unicode code point everywhere in this file: positions, lengths and limits. The
 * offsets and columns of reader.ts count UTF-16 units, so never use one for the other: cut a
 * statement with the offsets of the reader first, and make a FlaggedText of the part.
 * This file reads no variables and evaluates no functions itself; a SubstitutionHost does.
 */

import { ClistError } from './errors.ts';

/**
 * The longest text, before and after substitution, only to protect the memory. IBM limits a
 * statement to 32756 characters; this is deliberately larger, because the lines of a file have no
 * limit here and a long record must work in &SUBSTR, &LENGTH and SET.
 */
export const MAX_TEXT = 1_000_000;
/** &SYSSCAN when the CLIST does not set it. */
export const DEFAULT_SYSSCAN = 16;

/** More scans than this are never made, whatever &SYSSCAN says. */
const MAX_SCANS = 1000;
/** Calls inside the arguments of calls; protects the stack. */
const MAX_DEPTH = 250;
/** Work of all scans of one statement together, in characters read and written; see Scanner.spend. */
const MAX_WORK = 20_000_000;
/** What a scan costs besides its characters, so that very many tiny scans reach the limit too. */
const SCAN_COST = 32;
const MAX_NAME = 252;

/** Never an operator, a delimiter or a blank that can be stripped. */
const PROTECTED = 1;
/** An ampersand that later scans leave alone. */
const FROZEN = 2;
/** Came from a variable or a function, not from the statement as it was written. */
const DATA = 4;

const NAME_START = /^[A-Za-z_#$@]$/;
const NAME_CHAR = /^[A-Za-z0-9_#$@]$/;
const WORD_OPERATORS = new Set(['AND', 'OR', 'EQ', 'NE', 'LT', 'GT', 'LE', 'GE', 'NG', 'NL']);

const FUNCTIONS = [
  'DATATYPE', 'EVAL', 'LENGTH', 'NRSTR', 'STR', 'SUBSTR', 'SYSCAPS', 'SYSCLENGTH', 'SYSCSUBSTR', 'SYSDSN',
  'SYSINDEX', 'SYSLC', 'SYSNSUB', 'SYSONEBYTE', 'SYSSYMDEF', 'SYSTWOBYTE',
] as const;
export type BuiltinFunction = (typeof FUNCTIONS)[number];
const FUNCTION_NAMES: ReadonlySet<string> = new Set(FUNCTIONS);

/** Whether a name, in upper case and without its ampersand, is a built-in function. */
export function isBuiltinFunction(name: string): name is BuiltinFunction {
  return FUNCTION_NAMES.has(name);
}

/** Whether a name, without its ampersand, can be the name of a variable. Any case is accepted. */
export function isVariableName(name: string): boolean {
  return name.length <= MAX_NAME && /^[A-Za-z_#$@][A-Za-z0-9_#$@]*$/.test(name) && !WORD_OPERATORS.has(name.toUpperCase());
}

/** Text of which every character has flags. It never changes; the methods give new texts. */
export class FlaggedText {
  /** @internal Only this file makes texts from characters and flags. */
  constructor(private readonly chars: readonly string[], private readonly flags: Uint8Array) {}

  /** Text of a statement as written: operators and delimiters count, a lone ampersand is an error. */
  static source(text: string): FlaggedText {
    const chars = Array.from(text);
    return new FlaggedText(chars, new Uint8Array(chars.length));
  }

  /** Text that is only data: nothing in it is an operator, a delimiter or a variable. */
  static literal(text: string): FlaggedText {
    const chars = Array.from(text);
    return new FlaggedText(chars, new Uint8Array(chars.length).fill(PROTECTED | FROZEN | DATA));
  }

  /** Number of characters. */
  get length(): number {
    return this.chars.length;
  }

  toString(): string {
    return this.chars.join('');
  }

  /** The character at a position, or an empty string outside the text. */
  charAt(at: number): string {
    return this.chars[at] ?? '';
  }

  /** @internal */
  flagsAt(at: number): number {
    return this.flags[at] ?? 0;
  }

  /** True for a character that is data only, whatever it looks like. */
  isProtected(at: number): boolean {
    return (this.flagsAt(at) & PROTECTED) !== 0;
  }

  /** Characters from `start` up to but not including `end`, both counted from 0. */
  slice(start: number, end = this.length): FlaggedText {
    return new FlaggedText(this.chars.slice(start, end), this.flags.slice(start, end));
  }

  /**
   * In upper case, with the flags of every character. Some characters become two or three, such
   * as ß that becomes SS; each of those gets the flags of the original.
   */
  toUpperCase(): FlaggedText {
    const chars: string[] = [];
    const flags: number[] = [];
    this.chars.forEach((ch, i) => {
      for (const upper of ch.toUpperCase()) {
        chars.push(upper);
        flags.push(this.flagsAt(i));
      }
    });
    return new FlaggedText(chars, Uint8Array.from(flags));
  }

  /** Without the blanks and tabs at both ends, except protected ones. */
  trim(): FlaggedText {
    let start = 0;
    let end = this.length;
    while (start < end && this.isBlank(start)) start++;
    while (end > start && this.isBlank(end - 1)) end--;
    return this.slice(start, end);
  }

  /** Position of the first unprotected `ch` at or after `from`, or -1. */
  indexOf(ch: string, from = 0): number {
    for (let i = from; i < this.length; i++) if (this.isDelimiter(i, ch)) return i;
    return -1;
  }

  /**
   * Position of the parenthesis that closes the one just before `from`, or the length of the text
   * when there is none. The rest of the statement is then the argument, so that &STR((  gives (.
   * By the same rule the first parenthesis of &STR()) closes it: the result is empty, and the
   * second one follows as ordinary text, so it is not protected.
   */
  closingParen(from: number): number {
    let depth = 1;
    for (let i = from; i < this.length; i++) {
      if (this.isDelimiter(i, '(')) depth++;
      else if (this.isDelimiter(i, ')') && --depth === 0) return i;
    }
    return this.length;
  }

  private isBlank(at: number): boolean {
    return this.isDelimiter(at, ' ') || this.isDelimiter(at, '\t');
  }

  private isDelimiter(at: number, ch: string): boolean {
    return this.chars[at] === ch && !this.isProtected(at);
  }
}

/** The scans that a function can make of its argument. They count against the limits of the statement. */
export interface ArgumentScanner {
  /** The value of &SYSSCAN, which the level of &SYSNSUB must not exceed. */
  readonly sysscan: number;
  /** Scans until nothing is left to substitute. For every function except the two below. */
  substitute(argument: FlaggedText): FlaggedText;
  /** The one scan of &NRSTR, which keeps both ampersands of &&NAME. */
  nrstr(argument: FlaggedText): FlaggedText;
  /** The scans of &SYSNSUB: at most `levels`, where removing the first ampersand of &&NAME is one level. */
  levels(argument: FlaggedText, levels: number): FlaggedText;
}

export interface FunctionCall {
  readonly name: BuiltinFunction;
  /**
   * What is between the parentheses, not substituted yet: &SYSNSUB must split it first, and
   * &SUBSTR must split it after substitution. Most functions begin with `scanner.substitute`.
   */
  readonly argument: FlaggedText;
  readonly scanner: ArgumentScanner;
}

/**
 * Where values come from. Both are synchronous: variables are in memory, and the order of the
 * calls matters, because a function can depend on what was substituted before it.
 */
export interface SubstitutionHost {
  /** The value of a variable or control variable; the name is in upper case. Undefined is the null value. */
  variable(name: string): string | undefined;
  /** The result of a built-in function. It needs no flags: all of a result is data. */
  call(call: FunctionCall): FlaggedText | string;
}

export interface SubstitutionOptions {
  /** The value of &SYSSCAN; 0 substitutes nothing. */
  readonly sysscan?: number;
}

/**
 * Substitutes the variables and functions of a statement, or of a part of one. A string is taken
 * as written in the CLIST. When &SYSSCAN scans were not enough the rest stays as it is.
 * Throws ClistError 900, 936, 940 or 980 without a line, and whatever the host throws.
 */
export function substituteSymbols(text: FlaggedText | string, host: SubstitutionHost, options: SubstitutionOptions = {}): FlaggedText {
  const flagged = typeof text === 'string' ? FlaggedText.source(text) : text;
  if (flagged.length > MAX_TEXT) throw tooLong();
  const sysscan = options.sysscan ?? DEFAULT_SYSSCAN;
  const scans = Math.min(sysscan, MAX_SCANS);
  return new Scanner(host, sysscan).run(flagged, 'full', scans, scans);
}

const tooLong = (): ClistError => new ClistError(980, 0, `The text is longer than ${MAX_TEXT} characters`);

/** Collects the result of one scan, which must not grow beyond the longest text. */
class Output {
  private readonly chars: string[] = [];
  private readonly flags: number[] = [];

  push(ch: string, flags: number): void {
    if (this.chars.length >= MAX_TEXT) throw tooLong();
    this.chars.push(ch);
    this.flags.push(flags);
  }

  /** Adds a value or a result; all of its characters get the same flags. */
  append(text: string, flags: number): void {
    // A character has at most two code units. This refuses a huge value without walking through it.
    if (text.length > 2 * MAX_TEXT) throw tooLong();
    for (const ch of text) this.push(ch, flags);
  }

  text(): FlaggedText {
    return new FlaggedText(this.chars, Uint8Array.from(this.flags));
  }
}

/** full: a statement or an argument. nrstr: &NRSTR. levels: &SYSNSUB. They differ only in &&NAME. */
type ScanMode = 'full' | 'nrstr' | 'levels';

/** All scans for one statement, those of the arguments of its functions included. */
class Scanner {
  private work = 0;
  private depth = 0;

  constructor(private readonly host: SubstitutionHost, private readonly sysscan: number) {}

  /**
   * Makes at most `scans` scans. `budget` is what is left of &SYSSCAN for calls in the text. It
   * goes down with every scan, also inside arguments: with A = &STR(&A) each scan finds a new call,
   * which would otherwise begin with a full &SYSSCAN again and never end.
   */
  run(text: FlaggedText, mode: ScanMode, scans: number, budget: number): FlaggedText {
    let current = text;
    for (let i = 0; i < scans; i++) {
      const result = this.scan(current, mode, budget - i);
      current = result.text;
      // Only an ampersand that this scan brought in can give the next scan something to do.
      if (!result.again) break;
    }
    return current;
  }

  /**
   * One scan from left to right. A value that is put in is not looked at again in this scan, but
   * is in the next one, joined to its neighbours: with P = &D, &P.A becomes &DA.
   */
  private scan(text: FlaggedText, mode: ScanMode, budget: number): { text: FlaggedText; again: boolean } {
    this.spend(text.length + SCAN_COST);
    const out = new Output();
    let again = false;
    let i = 0;
    while (i < text.length) {
      const flags = text.flagsAt(i);
      if (!isLive(text, i)) { out.push(text.charAt(i), flags); i++; continue; }

      if (isLive(text, i + 1)) {
        // && before a name loses one ampersand, and the name after it is copied as ordinary text,
        // so that &&LINE&N becomes &LINE1. Any other && is the AND operator and keeps both.
        const named = NAME_START.test(text.charAt(i + 2));
        if (!named || mode === 'nrstr') {
          out.push('&', flags | FROZEN);
          out.push('&', flags | FROZEN);
        } else if (mode === 'levels') {
          out.push('&', flags);
          again = true;
        } else out.push('&', flags | FROZEN);
        i += 2;
        continue;
      }

      const start = i + 1;
      let end = start;
      if (NAME_START.test(text.charAt(start))) {
        while (NAME_CHAR.test(text.charAt(end))) end++;
      }
      const name = text.slice(start, end).toString().toUpperCase();
      const isFunction = isBuiltinFunction(name);
      const isCall = isFunction && text.charAt(end) === '(' && !text.isProtected(end);
      if (end === start || end - start > MAX_NAME || (isFunction && !isCall)) {
        // Nothing to substitute. In the CLIST itself that is a mistake; in data, such as a record of a file, it is just text.
        if (!(flags & DATA)) {
          if (end === start) throw new ClistError(900, 0, 'An ampersand is not followed by a name; write && for the ampersand itself');
          if (isFunction) throw new ClistError(936, 0, `&${name} must be followed by an argument in parentheses`);
          throw new ClistError(940, 0, `A variable name is longer than ${MAX_NAME} characters`);
        }
        out.push('&', flags | FROZEN);
        i++;
        continue;
      }

      if (isFunction) {
        const close = text.closingParen(end + 1);
        out.append(this.call(name, text.slice(end + 1, close), budget), PROTECTED | FROZEN | DATA);
        i = close + 1;
      } else {
        const value = this.host.variable(name) ?? '';
        out.append(value, (flags & PROTECTED) | DATA);
        again ||= value.includes('&');
        // One period ends the name and disappears; a second one is data.
        i = text.charAt(end) === '.' && !text.isProtected(end) ? end + 1 : end;
      }
    }
    const result = out.text();
    this.spend(result.length);
    return { text: result, again };
  }

  private call(name: BuiltinFunction, argument: FlaggedText, budget: number): string {
    if (this.depth >= MAX_DEPTH) throw new ClistError(980, 0, `Built-in functions are nested more than ${MAX_DEPTH} deep`);
    this.depth++;
    try {
      const scanner: ArgumentScanner = {
        sysscan: this.sysscan,
        substitute: (text) => this.run(text, 'full', budget, budget),
        nrstr: (text) => this.run(text, 'nrstr', 1, budget),
        levels: (text, levels) => this.run(text, 'levels', Math.min(levels, budget), budget),
      };
      return this.host.call({ name, argument, scanner }).toString();
    } finally {
      this.depth--;
    }
  }

  /**
   * The limits on length, scans and depth do not stop a value such as A = &STR(&A&A): the text
   * stays short, but every scan doubles the number of calls. So the total is limited too.
   */
  private spend(cost: number): void {
    this.work += cost;
    if (this.work > MAX_WORK) throw new ClistError(980, 0, 'Substitution does not end: a variable probably refers to itself');
  }
}

/** Whether there is an ampersand that a scan must look at. */
function isLive(text: FlaggedText, at: number): boolean {
  return text.charAt(at) === '&' && !(text.flagsAt(at) & FROZEN);
}
