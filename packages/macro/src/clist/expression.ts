/**
 * Values, conditions and numbers of CLIST statements: z/OS TSO/E CLISTs (SA32-0978), chapter 3
 * "Operators and expressions" and "Valid numeric ranges". Everything here works on text that has
 * been substituted already, so there are no variables and no functions; see text.ts and functions.ts.
 *
 * What the interpreter does for a value, a condition or a number:
 *
 *   const text = substituteSymbols(operand, host, { sysscan });
 *   evaluateSet(caps ? text.toUpperCase() : text)
 *
 * This is the one place to fold case under CONTROL CAPS: after the substitution and before the
 * evaluation, so that also a record of a file or the result of &SYSLC is folded. Do not fold the
 * statement before the substitution: &SYSDSN must get a file name as it was written. WRITE and
 * ISPEXEC fold in the same place and evaluate nothing.
 *
 * Only unprotected characters are operators, parentheses or blanks to strip. A protected digit or
 * sign is still part of a number, because every result of a function is protected: &EVAL(2-7)+1 is -4.
 * The errors are ClistErrors without a line. Expressions are evaluated from left to right with
 * two stacks and not by recursion, so the depth of the parentheses has no limit.
 */

import { ClistError } from './errors.ts';
import { FlaggedText } from './text.ts';

/** The largest number; the smallest is the same with a minus sign, so -2147483648 is not a number. */
export const MAX_NUMBER = 2_147_483_647;

type Arithmetic = '**' | '//' | '*' | '/' | '+' | '-';
type Comparison = '=' | '¬=' | '<' | '>' | '<=' | '>=';
type Logical = '&&' | '|';
type Binary = Arithmetic | Comparison | Logical;
/** The colon exists only in WHEN (low:high). */
type Operator = Binary | '(' | ')' | ':';
/** An operator, and how the CLIST spells it, for the messages. */
interface OperatorToken {
  readonly op: Operator;
  readonly written: string;
}
/** An operator, or the data between two operators without the blanks around it. */
type Token = OperatorToken | FlaggedText;
/**
 * What the text is: a condition has all operators. A value or a number has only the arithmetic
 * ones, and a WHEN clause of a SELECT with a test also | and OR between the alternatives and the
 * colon of a range. The other logical operators and the words are data there, but a
 * comparison is an error.
 */
type Context = 'condition' | 'value' | 'when';

const SYMBOLS: ReadonlyMap<string, Operator> = new Map([
  ['**', '**'], ['//', '//'], ['*', '*'], ['/', '/'], ['+', '+'], ['-', '-'], ['(', '('], [')', ')'],
  ['=', '='], ['<', '<'], ['>', '>'], ['<=', '<='], ['>=', '>='],
  ['¬=', '¬='], ['^=', '¬='], ['¬>', '<='], ['^>', '<='], ['¬<', '>='], ['^<', '>='],
  ['&&', '&&'], ['|', '|'], [':', ':'],
]);
const WORDS: ReadonlyMap<string, Operator> = new Map([
  ['EQ', '='], ['NE', '¬='], ['LT', '<'], ['GT', '>'], ['LE', '<='], ['NG', '<='], ['GE', '>='], ['NL', '>='],
  ['AND', '&&'], ['OR', '|'],
]);
/** What can stand directly before or after a word operator. */
const WORD_LIMITS = new Set([' ', '\t', '(', ')', '=', '<', '>', '¬', '^', '&', '|', '+', '-', '*', '/', ':']);

/** 1 is done first. Equal priorities go from left to right, so 2**3**2 is 64. */
const PRIORITY: Readonly<Record<Binary, number>> = {
  '**': 1, '//': 1, '*': 2, '/': 2, '+': 3, '-': 3,
  '=': 4, '¬=': 4, '<': 4, '>': 4, '<=': 4, '>=': 4, '&&': 5, '|': 6,
};
const COMPARISONS: ReadonlySet<string> = new Set<Comparison>(['=', '¬=', '<', '>', '<=', '>=']);
const ARITHMETIC: ReadonlySet<string> = new Set<Arithmetic>(['**', '//', '*', '/', '+', '-']);
const isComparison = (op: string): op is Comparison => COMPARISONS.has(op);
const isArithmetic = (op: string): op is Arithmetic => ARITHMETIC.has(op);

/** The code when an operand is character data. IBM names none for **; it counts as multiplication here. */
const DATA_ERRORS: Readonly<Record<Arithmetic, number>> = { '+': 852, '-': 856, '*': 860, '**': 860, '/': 864, '//': 864 };

/** Data, or the result of arithmetic. */
interface Value {
  readonly kind: 'value';
  /** As written, for a comparison of characters. */
  readonly text: string;
  /** Undefined for character data and for an integer that is too large. */
  readonly number: number | undefined;
  /**
   * An integer beyond the largest number, such as a telephone number. [N] It can be assigned,
   * measured and compared, and gives error 872 only where a number is needed: in arithmetic,
   * after a sign, and in the operands that evaluateNumber handles. IBM is stricter (page 14): there a
   * CLIST ends as soon as such a value is coded.
   */
  readonly tooLarge: boolean;
}
type Operand = Value | { readonly kind: 'truth'; readonly truth: boolean };

const NULL_VALUE: Value = { kind: 'value', text: '', number: undefined, tooLarge: false };

const fail = (code: number, reason: string): ClistError => new ClistError(code, 0, reason);
const tooLarge = (text: string): ClistError => fail(872, `${quoted(text)} is outside the range -${MAX_NUMBER} to ${MAX_NUMBER}; use &STR() if it is not part of a calculation`);
const comparisonInValue = (): ClistError => fail(808, 'A comparison operator can only be used in a condition; use &STR() if it is data');

/** Data for a message, which must stay readable when the data is very long. */
function quoted(text: string): string {
  const chars = Array.from(text.slice(0, 100));
  return chars.length > 40 ? `"${chars.slice(0, 40).join('')}..."` : `"${text}"`;
}

/**
 * The value that SET assigns. Without an operator that is the text itself, without the blanks
 * around it. A plain integer of any size loses its leading zeros, unless &STR protects any of it.
 */
export function evaluateSet(text: FlaggedText): string {
  const value = text.trim();
  const tokens = tokenize(value, 'value');
  if (tokens.some((token) => isOperator(token) && isArithmetic(token.op))) return numberFrom(evaluate(tokens), 844).toString();

  // Parentheses alone are arithmetic only around one number, as in (5) and ((5)); all others are data, as in A(B).
  const half = (tokens.length - 1) / 2;
  const middle = tokens[half];
  if (middle instanceof FlaggedText && tokens.every((token, i) => i === half || (isOperator(token) && token.op === (i < half ? '(' : ')')))) {
    const data = literal(middle);
    if (isInteger(data) && (half > 0 || !hasProtected(middle))) return withoutZeros(data.text);
  }
  return value.toString();
}

/** The condition of IF, WHILE and UNTIL, and of WHEN in a SELECT without a test expression. */
export function evaluateCondition(text: FlaggedText): boolean {
  const result = evaluate(tokenize(text, 'condition'));
  if (result.kind !== 'truth') throw fail(844, 'The condition contains no comparison');
  return result.truth;
}

/**
 * A number, such as the operands of TO, BY and CODE. `notNumeric` is the code for a missing
 * operand and for character data, such as 500 for TO; mistakes in arithmetic keep their own codes.
 */
export function evaluateNumber(text: FlaggedText, notNumeric: number): number {
  return numberFrom(evaluate(tokenize(text, 'value')), notNumeric);
}

/** The test expression of SELECT, for matchesWhen. Unlike in SET, parentheses around data are dropped. */
export function evaluateTest(text: FlaggedText): string {
  return valueOf(evaluate(tokenize(text, 'value'))).text;
}

/**
 * Whether the result of evaluateTest is one of the values or in one of the ranges of a WHEN
 * clause, such as 3 | 7 | 4:6. `clause` is what is between the parentheses of WHEN.
 */
export function matchesWhen(test: string, clause: FlaggedText): boolean {
  const tokens = tokenize(clause, 'when');
  const value = literal(FlaggedText.literal(test));
  let depth = 0;
  let start = 0;
  let low: Value | undefined;
  for (let i = 0; i <= tokens.length; i++) {
    const token = tokens[i];
    const op = token && isOperator(token) ? token.op : undefined;
    if (op === '(') depth++;
    else if (op === ')') depth--;
    else if ((op === '|' || op === ':') && depth > 0) {
      throw fail(op === '|' ? 844 : 820, 'The alternatives and ranges of a WHEN clause cannot stand inside parentheses of their own; write WHEN (1 | 3:5)');
    } else if (op === ':') {
      if (low || i === start) throw badRange();
      low = valueOf(evaluate(tokens.slice(start, i)));
      start = i + 1;
    } else if (!token || op === '|') {
      if (low && i === start) throw badRange();
      const last = valueOf(evaluate(tokens.slice(start, i)));
      if (low ? inRange(value, low, last) : compare('=', value, last)) return true;
      low = undefined;
      start = i + 1;
    }
  }
  return false;
}

const badRange = (): ClistError => fail(820, 'A range in a WHEN clause must be written as low:high');

/** A range between two numbers contains only numbers: 2A is not in 1:3, although it is between them as text. */
function inRange(value: Value, low: Value, high: Value): boolean {
  if (isInteger(low) && isInteger(high) && !isInteger(value)) return false;
  return compare('>=', value, low) && compare('<=', value, high);
}

const isOperator = (token: Token): token is OperatorToken => !(token instanceof FlaggedText);

/** Splits a text into operators and data. Blanks inside data stay: THIS IS A TEST is one token. */
function tokenize(text: FlaggedText, context: Context): Token[] {
  const tokens: Token[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const found = operatorAt(text, i, context);
    if (!found) { i++; continue; }
    addData(tokens, text, start, i);
    tokens.push({ op: found.op, written: text.slice(i, i + found.length).toString() });
    i += found.length;
    start = i;
  }
  addData(tokens, text, start, i);
  return tokens;
}

function addData(tokens: Token[], text: FlaggedText, start: number, end: number): void {
  if (start === end) return;
  const data = text.slice(start, end).trim();
  if (data.length) tokens.push(data);
}

function operatorAt(text: FlaggedText, at: number, context: Context): { op: Operator; length: number } | undefined {
  // An empty string for a protected character, which is never part of an operator.
  const char = (i: number): string => (text.isProtected(i) ? '' : text.charAt(i));
  const first = char(at);
  if (!first) return undefined;

  if (/[A-Za-z]/.test(first)) {
    if (context === 'value') return undefined;
    // A word operator is a whole word; the longest has three letters.
    const isLimit = (i: number): boolean => i < 0 || i >= text.length || WORD_LIMITS.has(char(i));
    if (!isLimit(at - 1)) return undefined;
    const length = isLimit(at + 2) ? 2 : isLimit(at + 3) ? 3 : 0;
    const op = WORDS.get(Array.from({ length }, (_, i) => char(at + i)).join('').toUpperCase());
    return op && (context === 'condition' || op === '|') ? { op, length } : undefined;
  }

  const second = char(at + 1);
  const double = second ? SYMBOLS.get(first + second) : undefined;
  const op = double ?? SYMBOLS.get(first);
  if (!op) return undefined;
  if (op === ':' && context !== 'when') return undefined;
  if (op === '|' && context === 'value') return undefined;
  if (op === '&&' && context !== 'condition') return undefined;
  if (isComparison(op) && context !== 'condition') throw comparisonInValue();
  return { op, length: double ? 2 : 1 };
}

function hasProtected(text: FlaggedText): boolean {
  for (let i = 0; i < text.length; i++) if (text.isProtected(i)) return true;
  return false;
}

/** Data as an operand: a number when all of it is digits, with or without a (protected) sign. */
function literal(data: FlaggedText): Value {
  const text = data.toString();
  if (!/^[+-]?\d+$/.test(text)) return { ...NULL_VALUE, text };
  // Number() rounds only numbers that are far too large, so the test of the range is exact.
  const number = Number(text) + 0;
  const fits = Math.abs(number) <= MAX_NUMBER;
  return { kind: 'value', text, number: fits ? number : undefined, tooLarge: !fits };
}

/** Whether a value is an integer of any size. */
const isInteger = (value: Value): boolean => value.number !== undefined || value.tooLarge;

/** The text of an integer without a plus sign and leading zeros. There is no -0. */
function withoutZeros(text: string): string {
  const digits = text.replace(/^[+-]?0*(?=\d)/, '');
  return text.startsWith('-') && digits !== '0' ? `-${digits}` : digits;
}

/** An operator that waits for its right operand, a sign before an operand, or an open parenthesis. */
interface Pending {
  readonly op: Binary | 'plus' | 'minus' | '(';
  readonly written: string;
}

/**
 * Evaluates with a stack of operands and a stack of operators that still wait. An operator is
 * applied as soon as one that is not done before it follows, so every token is handled once.
 */
function evaluate(tokens: readonly Token[]): Operand {
  if (!tokens.length) return NULL_VALUE;
  const operands: Operand[] = [];
  const pending: Pending[] = [];
  let wantsOperand = true;

  const pop = (): Operand => {
    const operand = operands.pop();
    if (!operand) throw fail(999, 'Internal error: an operand is missing');
    return operand;
  };
  /** Applies the waiting operators of at most this priority number, up to an open parenthesis. */
  const reduce = (priority: number): void => {
    for (let last = pending.at(-1); last && last.op !== '('; last = pending.at(-1)) {
      const { op, written } = last;
      if (op === 'plus' || op === 'minus') operands.push(signed(op, written, pop()));
      else {
        if (PRIORITY[op] > priority) return;
        const right = pop();
        operands.push(apply(op, written, pop(), right));
      }
      pending.pop();
    }
  };

  for (const token of tokens) {
    if (!isOperator(token)) {
      if (!wantsOperand) throw fail(800, `An operator is missing before ${quoted(token.toString())}`);
      operands.push(literal(token));
      wantsOperand = false;
      continue;
    }
    const { op, written } = token;
    if (op === ':') throw badRange();
    if (op === '(') {
      if (!wantsOperand) throw fail(800, 'An operator is missing before a parenthesis; use &STR() if the parenthesis is data');
      pending.push({ op, written });
      continue;
    }
    if (wantsOperand) {
      if (op === '+' || op === '-') { pending.push({ op: op === '+' ? 'plus' : 'minus', written }); continue; }
      operands.push(missingOperand(pending.at(-1), token));
      wantsOperand = false;
    }
    if (op === ')') {
      reduce(Infinity);
      if (pending.pop()?.op !== '(') throw fail(820, 'A closing parenthesis has no opening one');
    } else {
      reduce(PRIORITY[op]);
      pending.push({ op, written });
      wantsOperand = true;
    }
  }
  if (wantsOperand) operands.push(missingOperand(pending.at(-1), undefined));
  reduce(Infinity);
  if (pending.length) throw fail(820, 'A closing parenthesis is missing');
  return pop();
}

/**
 * The null value where an operand is missing beside a comparison or between parentheses, which is
 * how a null variable looks: IF &A = THEN and SELECT (&A). Anywhere else it is an error. IBM does
 * not say which code belongs to which mistake.
 */
function missingOperand(before: Pending | undefined, next: OperatorToken | undefined): Value {
  const left = before?.op;
  const right = next?.op;
  if (left && isComparison(left) && !(right && isArithmetic(right))) return NULL_VALUE;
  if (right && isComparison(right) && (!left || left === '(' || left === '&&' || left === '|')) return NULL_VALUE;
  if (left === '(' && right === ')') return NULL_VALUE;
  if (left === '(' && !right) throw fail(820, 'A closing parenthesis is missing');
  if (!left && right === ')') throw fail(820, 'A closing parenthesis has no opening one');
  if (!next || right === ')') throw fail(816, `The expression ends with the operator ${before?.written ?? ''}; use &STR() if the operator is data`);
  throw fail(804, `There is no operand before the operator ${next.written}; use &STR() if the operator is data`);
}

function valueOf(operand: Operand): Value {
  if (operand.kind === 'truth') throw fail(820, 'The result of a comparison cannot be used as a value');
  return operand;
}

/** The number of an operand; `code` is the error for character data, and `operator` is what needs the number. */
function numberFrom(operand: Operand, code: number, operator?: string): number {
  const value = valueOf(operand);
  if (value.number !== undefined) return value.number;
  if (value.tooLarge) throw tooLarge(value.text);
  const reason = value.text ? `${quoted(value.text)} is not a number` : 'A number is missing';
  throw fail(code, operator ? `${reason}, but the operator ${operator} needs one; use &STR() if the operator is data` : reason);
}

function result(number: number): Value {
  if (Math.abs(number) > MAX_NUMBER) throw fail(832, `The result of a calculation is outside the range -${MAX_NUMBER} to ${MAX_NUMBER}`);
  const value = number + 0; // Makes 0 of the -0 that JavaScript has.
  return { kind: 'value', text: String(value), number: value, tooLarge: false };
}

function signed(sign: 'plus' | 'minus', written: string, operand: Operand): Value {
  const number = numberFrom(operand, 868, written);
  return result(sign === 'minus' ? -number : number);
}

function apply(op: Binary, written: string, left: Operand, right: Operand): Operand {
  if (op === '&&' || op === '|') {
    if (left.kind !== 'truth' || right.kind !== 'truth') throw fail(844, `Both sides of ${written} must be comparisons`);
    return { kind: 'truth', truth: op === '|' ? left.truth || right.truth : left.truth && right.truth };
  }
  if (isComparison(op)) return { kind: 'truth', truth: compare(op, left, right) };
  return result(calculate(op, numberFrom(left, DATA_ERRORS[op], written), numberFrom(right, DATA_ERRORS[op], written)));
}

/** Both numbers have at most 31 bits, so a result that is in range is exact. */
function calculate(op: Arithmetic, a: number, b: number): number {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '**': return power(a, b);
    case '/': case '//':
      if (b === 0) throw fail(864, 'A number is divided by zero');
      // Both go toward zero: -7/2 is -3, and the remainder -7//2 is -1.
      return op === '/' ? Math.trunc(a / b) : a % b;
  }
}

/** A negative exponent counts as zero, so 2**-3 is 1. */
function power(base: number, exponent: number): number {
  if (exponent <= 0) return 1;
  if (Math.abs(base) <= 1) return exponent % 2 ? base : base * base;
  let value = 1;
  // At most 31 steps, because the value at least doubles.
  for (let i = 0; i < exponent && Math.abs(value) <= MAX_NUMBER; i++) value *= base;
  return value;
}

/** Two integers of any size are compared as numbers, so 010 = 10. Anything else is compared as characters, without padding. */
function compare(op: Comparison, left: Operand, right: Operand): boolean {
  if (left.kind === 'truth' || right.kind === 'truth') throw fail(828, 'Only two values can be compared; join comparisons with AND or OR');
  const order = isInteger(left) && isInteger(right) ? integerOrder(left.text, right.text) : characterOrder(left.text, right.text);
  switch (op) {
    case '=': return order === 0;
    case '¬=': return order !== 0;
    case '<': return order < 0;
    case '>': return order > 0;
    case '<=': return order <= 0;
    case '>=': return order >= 0;
  }
}

/** Compares the digits and not the numbers, because JavaScript rounds large numbers. */
function integerOrder(a: string, b: string): number {
  const [x, y] = [withoutZeros(a), withoutZeros(b)];
  if (x === y) return 0;
  const negative = x.startsWith('-');
  if (negative !== y.startsWith('-')) return negative ? -1 : 1;
  // With the same sign the longer one is farther from zero; digits of equal length are in the order of their characters.
  const farther = x.length === y.length ? x > y : x.length > y.length;
  return farther === negative ? -1 : 1;
}

/**
 * Unicode code point order. The < of JavaScript compares UTF-16 units, which puts a character
 * beyond U+FFFF, such as an emoji, before U+E000 to U+FFFF.
 */
function characterOrder(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  while (i < a.length && i < b.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return (a.codePointAt(i) ?? -1) - (b.codePointAt(i) ?? -1);
}
