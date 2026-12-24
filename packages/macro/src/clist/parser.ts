import { ClistError } from './errors.ts';
import { locate, rawFrom, type ClistSource, type LogicalLine } from './reader.ts';

/**
 * The CLIST parser: turns the logical lines of the reader into statements, following z/OS TSO/E
 * CLISTs (SA32-0978). It matches blocks and labels and finds the mistakes that can be known when
 * the CLIST is loaded. It substitutes and evaluates nothing: operands are source text.
 *
 * The program is one flat list in source order, and nesting is expressed with indexes into it.
 * An action after THEN, ELSE, WHEN, OTHERWISE, ERROR or ATTN is a statement of its own, directly
 * after the statement that holds it. So the interpreter needs only a counter: after a statement
 * comes the next one, a GOTO sets the counter, and these are all the exceptions:
 *
 * - `if`: true goes to the next statement, false to `otherwise`.
 * - `else`: is reached only after the THEN action, so it goes to `after`.
 * - `do`: when the loop does not run, go to `end` + 1.
 * - `select`: try `clauses` in order and go to the statement after the chosen one, or to `end`.
 * - `when`, `otherwise`: are reached only after the action before them, so they go to the `end` of `select`.
 * - `error`, `attn`: remember the routine and go to `after`. The routine starts at the next
 *   statement. It ends without RETURN when control comes to `after` in another way than by GOTO.
 * - `proc`: a subprocedure is skipped, so go to `end` + 1. SYSCALL starts after the `proc` and
 *   comes back at its `end`. The main PROC only receives the parameters.
 * - `end`: `block` is the DO, SELECT or PROC. A loop goes back to its DO if it is active, that is,
 *   if it was entered through the DO; else control goes on.
 *
 * Statements of a block or routine stand together in the list, and `contains` tells whether an
 * index is among them. The END belongs to its block, so a GOTO to a label on the END of a loop
 * starts the next pass. A GOTO ends the active loops that do not contain its target, and an active
 * ERROR or ATTN routine that does not contain it. Nothing else is needed for jumps out of blocks
 * or into them: an END reached after a jump into a loop has no active loop and falls through.
 * A GOTO to a label on `else`, `when` or `otherwise` does what is said above for reaching them: it
 * skips the ELSE action, or goes to the end of the SELECT, and no clause runs.
 *
 * More rules for the interpreter:
 *
 * - After RETURN from an ERROR routine, go on at `resumeAfter`, and end the active loops that do not
 *   contain that index. For errors in control statements this is a native choice [N]: IBM only says
 *   "the next statement".
 * - A subprocedure inherits the ERROR routine of its caller. When that routine runs a GOTO, first
 *   end the calls that were made since the procedure that holds the routine.
 * - A `command` END ends the CLIST, also when it stands between DATA and ENDDATA or comes from a
 *   variable: nothing between DATA and ENDDATA closes a block.
 * - Report every error with `lineOf`, because a statement can start on a later line than its logical line.
 *
 * Mistakes without an IBM code, and all mistakes in PROC, are thrown when the CLIST is loaded.
 * Other mistakes with a code can be handled by an ERROR routine, so they must happen when the
 * statement runs: that is the statement `invalid`.
 */

/** Source text that is not substituted yet, without blanks around it. */
export interface Operand {
  readonly text: string;
  /** Offset in the `text` of the logical line; `locate` gives the place in the source. */
  readonly at: number;
}

export interface ControlOptions {
  readonly prompt?: boolean;
  readonly symlist?: boolean;
  readonly list?: boolean;
  readonly conlist?: boolean;
  readonly caps?: boolean;
  readonly msg?: boolean;
  /** Is false when `main` is true. */
  readonly flush?: boolean;
  readonly main?: true;
  /** The parser has already used it to match the blocks. */
  readonly end?: string;
}

export interface ProcKeyword {
  readonly name: string;
  /** Written with parentheses. Without them the variable gets the name of the keyword. */
  readonly takesValue: boolean;
  /** Without its quotes; empty when there is none. It is never substituted. */
  readonly initial: string;
}

interface Base {
  /** Index in `ClistProgram.statements`. */
  readonly index: number;
  /**
   * The line that holds the statement; its `raw` is for SYMLIST. A line can hold several
   * statements; the first has `source.at` equal to `body`. The line for messages is `lineOf`.
   */
  readonly logical: LogicalLine;
  /** The statement without its label and its action, for example `IF &A = 1 THEN`; for LIST and CONLIST. */
  readonly source: Operand;
  /** Index of the PROC of the subprocedure that holds it; undefined in the main procedure. */
  readonly procedure: number | undefined;
}

export type Statement = Base & (
  | { readonly kind: 'if'; readonly condition: Operand; readonly otherwise: number }
  | { readonly kind: 'else'; readonly after: number }
  | {
    readonly kind: 'do';
    readonly iteration?: { readonly variable: Operand; readonly from: Operand; readonly to: Operand; readonly by?: Operand };
    readonly while?: Operand;
    readonly until?: Operand;
    readonly end: number;
  }
  /** Without `test` the clauses are conditions, else lists of values and ranges. */
  | { readonly kind: 'select'; readonly test: Operand | undefined; readonly clauses: readonly number[]; readonly end: number }
  | { readonly kind: 'when'; readonly select: number; /** Without the parentheses. */ readonly condition: Operand }
  | { readonly kind: 'otherwise'; readonly select: number }
  | { readonly kind: 'end'; readonly block: number }
  /** `none` is the statement without operand. */
  | { readonly kind: 'error' | 'attn'; readonly setting: 'routine' | 'off' | 'none'; readonly after: number }
  /** `end` of the main PROC is the number of statements. All names are in uppercase. */
  | { readonly kind: 'proc'; readonly main: boolean; readonly positional: readonly string[]; readonly keywords: readonly ProcKeyword[]; readonly end: number }
  /** The commands follow as statements, up to `enddata`. */
  | { readonly kind: 'data' | 'enddata' }
  /** `nullLine`: an empty line follows ENDDATA, which stops the prompting. The answers keep their blanks. */
  | { readonly kind: 'dataprompt'; readonly answers: readonly Operand[]; readonly nullLine: boolean }
  /** `name` can start with an ampersand and can hold variables: drop one ampersand and substitute the rest. */
  | { readonly kind: 'set'; readonly name: Operand; readonly value: Operand }
  /** `text` has the comments, and all blanks but the one after the name. */
  | { readonly kind: 'write' | 'writenr'; readonly text: string }
  /** The names have the form of `name` in SET. */
  | { readonly kind: 'read' | 'readdval' | 'global' | 'nglobal' | 'sysref'; readonly names: readonly Operand[] }
  /** The parameters are split after substitution. */
  | { readonly kind: 'syscall'; readonly name: Operand; readonly parameters: Operand }
  | { readonly kind: 'openfile'; readonly file: Operand; /** Empty when it is not given. */ readonly mode: Operand }
  | { readonly kind: 'getfile' | 'putfile' | 'closfile'; readonly file: Operand }
  /** Pass the substituted label to `resolveGoto`. */
  | { readonly kind: 'goto'; readonly label: Operand }
  | { readonly kind: 'exit'; readonly code: Operand | undefined; readonly quit: boolean }
  /** An empty `code` is CODE(), which makes &LASTCC null. */
  | { readonly kind: 'return'; readonly code: Operand | undefined }
  /** Without `options` it shows the current ones. */
  | { readonly kind: 'control'; readonly options: ControlOptions | undefined }
  | { readonly kind: 'listdsi' | 'termin' | 'terming'; readonly operands: Operand }
  /** Everything else, the END command included. The text is in `source`. */
  | { readonly kind: 'command' }
  /** Raises an error when it runs. */
  | { readonly kind: 'invalid'; readonly code: number; readonly reason: string });

/** The one of the types in S whose `kind` can be K. Extract cannot do this, because some statements share a type. */
type OfKind<S, K> = S extends { readonly kind: infer Kinds } ? (K extends Kinds ? S & { readonly kind: K } : never) : never;
/** The statement type of a kind. */
export type StatementOf<K extends Statement['kind']> = OfKind<Statement, K>;

export interface ClistWarning {
  readonly line: number;
  readonly reason: string;
}

export interface ClistProgram {
  readonly statements: readonly Statement[];
  /**
   * The index of the statement that a label names, by the name in uppercase. A label at the end
   * gives the number of statements. A label is a subprocedure when its statement is a `proc`.
   */
  readonly labels: ReadonlyMap<string, number>;
  readonly warnings: readonly ClistWarning[];
}

/**
 * All statement names. They must be in uppercase, so when an unknown command is one of these in
 * another case, the message can say that.
 */
export const STATEMENT_NAMES: ReadonlySet<string> = new Set([
  'ATTN', 'CLOSFILE', 'CONTROL', 'DATA', 'DO', 'ELSE', 'END', 'ENDDATA', 'ERROR', 'EXIT', 'GETFILE', 'GLOBAL', 'GOTO',
  'IF', 'LISTDSI', 'NGLOBAL', 'OPENFILE', 'OTHERWISE', 'PROC', 'PUTFILE', 'READ', 'READDVAL', 'RETURN', 'SELECT', 'SET',
  'SYSCALL', 'SYSREF', 'TERMIN', 'TERMING', 'WHEN', 'WRITE', 'WRITENR',
]);
/** IBM wants a blank after a name; before a parenthesis these names are clear without it. */
const BEFORE_PARENTHESIS = new Set(['IF', 'SELECT', 'WHEN']);

const CONTROL_OPTIONS: ReadonlyMap<string, ControlOptions> = new Map<string, ControlOptions>([
  ['PROMPT', { prompt: true }], ['NOPROMPT', { prompt: false }],
  ['SYMLIST', { symlist: true }], ['NOSYMLIST', { symlist: false }],
  ['LIST', { list: true }], ['NOLIST', { list: false }],
  ['CONLIST', { conlist: true }], ['NOCONLIST', { conlist: false }],
  ['CAPS', { caps: true }], ['NOCAPS', { caps: false }], ['ASIS', { caps: false }],
  ['MSG', { msg: true }], ['NOMSG', { msg: false }],
  ['FLUSH', { flush: true }], ['NOFLUSH', { flush: false }],
  ['MAIN', { main: true }],
]);

const THEN = ['THEN'];
const ASSIGN = ['=', 'EQ'];
/** The parts of DO in the only order that they can have. */
const DO_PARTS = ['=', 'TO', 'BY', 'WHILE', 'UNTIL'] as const;
type DoPart = (typeof DO_PARTS)[number];

const MAX_POSITIONAL = 252;
const MAX_KEYWORD = 31;

type Draft<T> = { -readonly [K in keyof T]: T[K] };

const isBlank = (ch: string): boolean => ch === ' ' || ch === '\t';
/** What can stand before the start of an operand, so that a quote there opens a string; in O'BRIEN it does not. */
const beforeOperand = (ch: string): boolean => isBlank(ch) || '=<>¬^|&+-*/(,'.includes(ch);
const isSeparator = (ch: string): boolean => isBlank(ch) || ch === ',';

function skip(text: string, at: number, test: (ch: string) => boolean): number {
  while (at < text.length && test(text.charAt(at))) at++;
  return at;
}

/** The text between two offsets without the blanks around it. Only blanks and tabs count, no other Unicode spaces. */
function operand(text: string, from: number, to = text.length): Operand {
  while (from < to && isBlank(text.charAt(from))) from++;
  while (to > from && isBlank(text.charAt(to - 1))) to--;
  return { text: text.slice(from, to), at: from };
}

/** The operands between blanks, commas and tabs, but not inside parentheses: X&SUBSTR(1,&Y) is one name. */
function splitNames(text: string, from: number): Operand[] {
  const names: Operand[] = [];
  let at = skip(text, from, isSeparator);
  while (at < text.length) {
    let depth = 0;
    const end = skip(text, at, (ch) => {
      if (depth === 0 && isSeparator(ch)) return false;
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      return true;
    });
    names.push({ text: text.slice(at, end), at });
    at = skip(text, end, isSeparator);
  }
  return names;
}

/**
 * The offset of the parenthesis that closes the one at `open`, or -1. Quotes are ordinary
 * characters here, because a single one is common: &STR(').
 */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** The offset of the quote that ends the string that starts at `open`, or -1. Two quotes inside it stand for one. */
function closingQuote(text: string, open: number): number {
  let quote = text.indexOf("'", open + 1);
  while (quote >= 0 && text.charAt(quote + 1) === "'") quote = text.indexOf("'", quote + 2);
  return quote;
}

interface Mark {
  /** In uppercase. */
  readonly word: string;
  readonly at: number;
  readonly end: number;
}

/**
 * Finds the first of some words, in any case, or an equals sign, outside parentheses and, with
 * `quotes`, outside single quotes. A quote opens a string only at the start of an operand; two
 * quotes in a string stand for one. A quote that is never closed is an ordinary character.
 * A word stands after a blank or a closing parenthesis and before a blank, a parenthesis or the end.
 */
function findMark(text: string, from: number, words: readonly string[], quotes = true): Mark | undefined {
  const word = /[A-Za-z]+/y;
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === '=' && words.includes(ch)) return { word: ch, at: i, end: i + 1 };
      if (ch === "'" && quotes && (i === from || beforeOperand(text.charAt(i - 1)))) {
        const close = closingQuote(text, i);
        if (close >= 0) { i = close + 1; continue; }
      }
      word.lastIndex = i;
      const found = (i === from || isBlank(text.charAt(i - 1)) || text.charAt(i - 1) === ')') ? word.exec(text)?.[0] : undefined;
      if (found !== undefined) {
        const end = i + found.length;
        const next = text.charAt(end);
        const name = found.toUpperCase();
        if ((next === '' || next === '(' || isBlank(next)) && words.includes(name)) return { word: name, at: i, end };
        i = end;
        continue;
      }
    }
    i++;
  }
  return undefined;
}

interface Keyword {
  /** In uppercase. */
  readonly name: string;
  readonly at: number;
  /** What stands in parentheses after it, if there are any. */
  readonly value: Operand | undefined;
}

/** Splits operands such as CODE(8) QUIT. A parenthesis without its other half gives a keyword that has no value. */
function splitKeywords(text: string, from: number): Keyword[] {
  const word = /\(|[^ \t,(]+/y;
  const keywords: Keyword[] = [];
  let at = skip(text, from, isSeparator);
  while (at < text.length) {
    word.lastIndex = at;
    const name = (word.exec(text)?.[0] ?? '').toUpperCase();
    const open = skip(text, word.lastIndex, isBlank);
    let next = word.lastIndex;
    let value: Operand | undefined;
    if (text.charAt(open) === '(') {
      const close = closing(text, open);
      // The caller reports it, so the rest does not matter.
      if (close < 0) return [...keywords, { name, at, value: undefined }];
      value = operand(text, open + 1, close);
      next = close + 1;
    }
    keywords.push({ name, at, value });
    at = skip(text, next, isSeparator);
  }
  return keywords;
}

function fail(logical: LogicalLine, at: number, reason: string, code?: number): never {
  throw new ClistError(code, locate(logical, at).line, reason);
}

/** Reads the default in the parentheses that open at `open`. `end` is the offset after them. */
function readDefault(logical: LogicalLine, open: number, name: string): { readonly initial: string; readonly end: number } {
  const { text } = logical;
  const start = skip(text, open + 1, isBlank);
  if (text.charAt(start) !== "'") {
    const close = closing(text, open);
    if (close < 0) fail(logical, open, `The default of ${name} has no closing parenthesis.`, 552);
    return { initial: operand(text, open + 1, close).text, end: close + 1 };
  }
  const quote = closingQuote(text, start);
  if (quote < 0) fail(logical, start, `The default of ${name} has no closing quote.`, 556);
  const close = skip(text, quote + 1, isBlank);
  if (text.charAt(close) !== ')') fail(logical, close, `A parenthesis must follow the quoted default of ${name}.`, 552);
  return { initial: text.slice(start + 1, quote).replaceAll("''", "'"), end: close + 1 };
}

/** Reads the operands of PROC: the number of positional parameters, their names, and the keywords. */
function readProc(logical: LogicalLine, from: number): { readonly positional: string[]; readonly keywords: ProcKeyword[] } {
  const { text } = logical;
  const word = /[^ \t,()]*/y;
  const wordAt = (at: number): string => {
    word.lastIndex = at;
    return word.exec(text)?.[0] ?? '';
  };
  let at = skip(text, from, isSeparator);
  if (at === text.length) fail(logical, from, 'PROC needs the number of positional parameters.', 544);
  const count = wordAt(at);
  if (!/^\d{1,5}$/.test(count)) fail(logical, at, 'The first operand of PROC must be the number of positional parameters, 1 to 5 digits.', 528);

  const expected = Number(count);
  const positional: string[] = [];
  const keywords: ProcKeyword[] = [];
  const names = new Set<string>();
  let end = at + count.length;
  while (true) {
    if (end < text.length && !isSeparator(text.charAt(end))) fail(logical, end, 'A blank or comma must separate the operands of PROC.', 560);
    at = skip(text, end, isSeparator);
    if (at === text.length) break;
    const written = wordAt(at);
    if (!written) fail(logical, at, 'PROC has a parenthesis without a keyword.', 560);
    end = at + written.length;
    const withValue = text.charAt(end) === '(';
    const isKeyword = positional.length === expected;
    if (!isKeyword && withValue) break;

    const name = written.replace(/^&/, '');
    // The test comes before the conversion to uppercase, which could make letters of other characters.
    if (!(isKeyword ? /^[A-Za-z][A-Za-z0-9#$@]*$/ : /^[A-Za-z][A-Za-z0-9#$@_]*$/).test(name)) {
      fail(logical, at, `${written} is not a valid ${isKeyword ? 'keyword' : 'parameter'} name.`, 532);
    }
    const limit = isKeyword ? MAX_KEYWORD : MAX_POSITIONAL;
    if (name.length > limit) fail(logical, at, `The name ${name} has more than ${limit} characters.`, 536);
    const upper = name.toUpperCase();
    if (names.has(upper)) fail(logical, at, `PROC names ${upper} twice.`, 548);
    names.add(upper);

    if (!isKeyword) {
      positional.push(upper);
    } else if (withValue) {
      const value = readDefault(logical, end, upper);
      keywords.push({ name: upper, takesValue: true, initial: value.initial });
      end = value.end;
    } else {
      keywords.push({ name: upper, takesValue: false, initial: '' });
    }
  }
  if (positional.length < expected) {
    fail(logical, from, `PROC announces ${expected} positional parameters but names only ${positional.length}.`, 540);
  }
  return { positional, keywords };
}

interface DoParts {
  /** What stands before the first part. */
  readonly variable: Operand;
  readonly parts: ReadonlyMap<DoPart, Operand>;
  /** Whether these parts can be a DO together. */
  readonly valid: boolean;
}

/** Splits what follows DO, with or without attention to quotes. */
function readDo(text: string, start: number, quotes: boolean): DoParts {
  const parts = new Map<DoPart, Operand>();
  // Only the parts that can still come are searched, so a WHILE condition can hold = and the word TO.
  let left: readonly DoPart[] = DO_PARTS;
  const search = (from: number): Mark | undefined => findMark(text, from, left.includes('=') ? [...left, 'EQ'] : left, quotes);
  let mark = search(start);
  const variable = operand(text, start, mark?.at);
  while (mark) {
    const { word, end } = mark;
    const part = left.find((p) => p === (word === 'EQ' ? '=' : word));
    if (!part) break;
    left = left.slice(left.indexOf(part) + 1);
    mark = search(end);
    parts.set(part, operand(text, end, mark?.at));
  }
  const valid = parts.has('=') ? variable.text !== '' && parts.has('TO') : !variable.text && !parts.has('TO') && !parts.has('BY');
  return { variable, parts, valid };
}

type Block = Draft<StatementOf<'do'>> | Draft<StatementOf<'proc'>> | (Omit<Draft<StatementOf<'select'>>, 'clauses'> & { clauses: number[] });
type WithAction = Draft<StatementOf<'if'>> | Draft<StatementOf<'else'>> | Draft<StatementOf<'error' | 'attn'>>;

/** A block that is not closed yet, or the program itself. */
interface Frame {
  readonly block: Block | undefined;
  /**
   * Statements of this block whose action may still go on, the innermost last. An IF waits here
   * for its ELSE, and what holds that IF waits with it. They end at the next statement that is no ELSE.
   */
  readonly open: WithAction[];
  /** The END word outside the block, for CONTROL END in a subprocedure. */
  readonly endWord: string;
}

interface Line {
  readonly logical: LogicalLine;
  /** Whether quotes hide a THEN, see `ifStatement`. */
  quotes: boolean;
}

/** One use for one program. It keeps its own stack of blocks, so nesting has no limit. */
class Parser {
  private readonly statements: Statement[] = [];
  private readonly labels = new Map<string, number>();
  private readonly warnings: ClistWarning[] = [];
  private frame: Frame = { block: undefined, open: [], endWord: 'END' };
  /** The frames around `frame`. */
  private readonly outer: Frame[] = [];
  private endWord = 'END';
  private procedure: number | undefined;
  private mainProc: Draft<StatementOf<'proc'>> | undefined;
  /** The index that the last label names. */
  private labelled = -1;
  /** The DATA whose ENDDATA has not come. */
  private data: { readonly logical: LogicalLine; readonly at: number; readonly prompt?: { answers: Operand[]; nullLine: boolean } } | undefined;

  parse(source: ClistSource): ClistProgram {
    for (const [i, logical] of source.logical.entries()) {
      if (this.data) {
        this.dataLine(logical, source.logical[i + 1]);
        continue;
      }
      if (logical.label) this.addLabel(logical, logical.label.name);
      if (logical.kind !== 'statement') continue;
      const line: Line = { logical, quotes: true };
      // Each turn reads one statement; its action, if it has one, is the next.
      let at = this.statement(line, logical.body, true);
      while (at !== undefined) {
        at = skip(logical.text, at, isBlank);
        at = at < logical.text.length ? this.statement(line, at, false) : undefined;
      }
    }
    this.finish();
    return { statements: this.statements, labels: this.labels, warnings: this.warnings };
  }

  private finish(): void {
    if (this.data) fail(this.data.logical, this.data.at, 'DATA has no ENDDATA.');
    const { block } = this.frame;
    if (block) fail(block.logical, block.source.at, `${block.kind.toUpperCase()} has no ${this.endWord}.`);
    this.settle();
    if (this.mainProc) this.mainProc.end = this.statements.length;
  }

  private addLabel(logical: LogicalLine, name: string): void {
    const line = logical.label?.position.line ?? logical.line;
    if (logical.label?.tooLong) throw new ClistError(undefined, line, `The label ${name} has more than 31 characters.`);
    if (this.labels.has(name)) throw new ClistError(undefined, line, `The label ${name} is used twice.`);
    // The next statement that is added is the one that the label names.
    this.labelled = this.statements.length;
    this.labels.set(name, this.labelled);
  }

  private warn(logical: LogicalLine, at: number, reason: string): void {
    this.warnings.push({ line: locate(logical, at).line, reason });
  }

  private base(logical: LogicalLine, from: number, to?: number): Base {
    return { index: this.statements.length, logical, source: operand(logical.text, from, to), procedure: this.procedure };
  }

  /** Adds a statement whose fields are filled in later, and gives it back. */
  private add<S extends Statement>(statement: S): S {
    this.statements.push(statement);
    return statement;
  }

  private enter(block: Block): void {
    this.outer.push(this.frame);
    this.frame = { block, open: [], endWord: this.endWord };
  }

  /**
   * Ends the statements that wait in this block, because the statement that comes now is not part
   * of them. Before an ELSE it stops at the nearest IF, which gets that ELSE, and returns it.
   */
  private settle(beforeElse = false): Draft<StatementOf<'if'>> | undefined {
    const next = this.statements.length;
    for (let last = this.frame.open.pop(); last; last = this.frame.open.pop()) {
      if (last.kind !== 'if') {
        last.after = next;
        continue;
      }
      if (beforeElse) return last;
      last.otherwise = next;
      if (next === last.index + 1) {
        this.warnings.push({
          line: last.logical.lastLine,
          reason: 'Nothing follows THEN on its line, so the IF has no effect and the next line always runs. To continue the line, end it with a plus sign.',
        });
      }
    }
    return undefined;
  }

  /** Reads the statement at an offset and returns the offset of its action, if it can have one. */
  private statement(line: Line, at: number, first: boolean): number | undefined {
    const { logical } = line;
    const { text } = logical;
    const word = /[^ \t(]*/y;
    word.lastIndex = at;
    const name = word.exec(text)?.[0] ?? '';
    const end = at + name.length;
    const inSelect = first && this.frame.block?.kind === 'select';

    // As a command, an ELSE or OTHERWISE would run at the wrong place, so this cannot wait until it runs.
    if ((name === 'ELSE' || name === 'OTHERWISE') && text.charAt(end) === '(') fail(logical, at, `A blank must follow ${name}.`);
    if (first) {
      // An END after THEN is not on a line by itself, so it is the END command.
      if (name === this.endWord && this.frame.block) {
        if (operand(text, end).text) fail(logical, end, `${name} must be alone on its line.`);
        this.close(logical, at);
        return undefined;
      }
      if (name !== 'ELSE') this.settle();
      const isClause = name === 'OTHERWISE' || (name === 'WHEN' && text.charAt(skip(text, end, isBlank)) === '(');
      if (inSelect && !isClause && name !== 'ELSE') {
        fail(logical, at, 'Only WHEN (condition) and OTHERWISE can stand here in SELECT. An action must be on the same line as its WHEN; to continue a line, end it with a plus sign.');
      }
    } else if (name === this.endWord && this.frame.block) {
      this.warn(logical, at, `${name} is not on a line of its own, so it is a command and does not close the ${this.frame.block.kind.toUpperCase()}.`);
    } else if (/^[A-Za-z][A-Za-z0-9#$@_]*:/.test(name)) {
      this.warn(logical, at, `A label can stand only at the start of a line, so ${name} is taken as a command here.`);
    }
    if (!STATEMENT_NAMES.has(name) || (text.charAt(end) === '(' && !BEFORE_PARENTHESIS.has(name))) return this.command(logical, at);

    const rest = operand(text, end);
    switch (name) {
      case 'IF': return this.ifStatement(line, at, end);
      case 'ELSE': {
        const matching = first ? this.settle(true) : undefined;
        if (!matching) fail(logical, at, first ? 'ELSE has no IF before it.' : 'ELSE must be on a line of its own.');
        const added = this.add<Draft<StatementOf<'else'>>>({ ...this.base(logical, at, end), kind: 'else', after: 0 });
        matching.otherwise = added.index + 1;
        this.frame.open.push(added);
        return end;
      }
      case 'DO': this.doStatement(logical, at, end); return undefined;
      case 'SELECT':
        this.enter(this.add<Extract<Block, { kind: 'select' }>>({ ...this.base(logical, at), kind: 'select', test: rest.text ? rest : undefined, clauses: [], end: 0 }));
        return undefined;
      case 'WHEN': return inSelect ? this.when(logical, at, end) : this.command(logical, at);
      case 'OTHERWISE':
        if (!inSelect) fail(logical, at, 'OTHERWISE must start a line directly in SELECT.');
        this.add({ ...this.base(logical, at, end), kind: 'otherwise', select: this.clause(logical, at) });
        return end;
      case 'ERROR':
      case 'ATTN': {
        const setting = !rest.text ? 'none' : /^OFF$/i.test(rest.text) ? 'off' : 'routine';
        const added = this.add<Draft<StatementOf<'error' | 'attn'>>>({
          ...this.base(logical, at, setting === 'routine' ? end : undefined), kind: name === 'ERROR' ? 'error' : 'attn', setting, after: 0,
        });
        this.frame.open.push(added);
        return setting === 'routine' ? end : undefined;
      }
      case 'END': return this.command(logical, at);
      case 'PROC': this.proc(logical, at, end, first); return undefined;
      case 'DATA': this.dataStatement(logical, at, rest); return undefined;
      case 'ENDDATA': return fail(logical, at, 'ENDDATA has no DATA before it.');
      case 'SET': {
        const equals = findMark(text, end, ASSIGN, false);
        if (!equals) fail(logical, at, 'SET needs an equals sign after the variable name.');
        const target = operand(text, end, equals.at);
        if (target.text) this.add({ ...this.base(logical, at), kind: 'set', name: target, value: operand(text, equals.end) });
        else this.invalid(logical, at, 940, 'SET needs a variable name before the equals sign.');
        return undefined;
      }
      case 'WRITE':
      case 'WRITENR':
        this.add({ ...this.base(logical, at), kind: name === 'WRITE' ? 'write' : 'writenr', text: rawFrom(logical, end).replace(/^[ \t]/, '') });
        return undefined;
      case 'READ': this.names(logical, at, end, 'read'); return undefined;
      case 'READDVAL': this.names(logical, at, end, 'readdval'); return undefined;
      case 'GLOBAL': this.names(logical, at, end, 'global'); return undefined;
      case 'NGLOBAL': this.names(logical, at, end, 'nglobal'); return undefined;
      case 'SYSREF': this.names(logical, at, end, 'sysref'); return undefined;
      case 'SYSCALL':
      case 'OPENFILE': {
        const target = splitFirst(text, rest);
        if (name === 'SYSCALL') this.add({ ...this.base(logical, at), kind: 'syscall', name: target.head, parameters: target.tail });
        else this.add({ ...this.base(logical, at), kind: 'openfile', file: target.head, mode: target.tail });
        return undefined;
      }
      case 'GETFILE': this.add({ ...this.base(logical, at), kind: 'getfile', file: rest }); return undefined;
      case 'PUTFILE': this.add({ ...this.base(logical, at), kind: 'putfile', file: rest }); return undefined;
      case 'CLOSFILE': this.add({ ...this.base(logical, at), kind: 'closfile', file: rest }); return undefined;
      case 'GOTO': this.add({ ...this.base(logical, at), kind: 'goto', label: rest }); return undefined;
      case 'EXIT': this.exit(logical, at, end); return undefined;
      case 'RETURN': this.returnStatement(logical, at, end); return undefined;
      case 'CONTROL': this.control(logical, at, end); return undefined;
      case 'LISTDSI': this.add({ ...this.base(logical, at), kind: 'listdsi', operands: rest }); return undefined;
      case 'TERMIN': this.add({ ...this.base(logical, at), kind: 'termin', operands: rest }); return undefined;
      case 'TERMING': this.add({ ...this.base(logical, at), kind: 'terming', operands: rest }); return undefined;
      default: return this.command(logical, at);
    }
  }

  private command(logical: LogicalLine, at: number): undefined {
    this.add({ ...this.base(logical, at), kind: 'command' });
  }

  private invalid(logical: LogicalLine, at: number, code: number, reason: string): void {
    this.add({ ...this.base(logical, at), kind: 'invalid', code, reason });
  }

  private names(logical: LogicalLine, at: number, end: number, kind: StatementOf<'read' | 'readdval' | 'global' | 'nglobal' | 'sysref'>['kind']): void {
    this.add({ ...this.base(logical, at), kind, names: splitNames(logical.text, end) });
  }

  private ifStatement(line: Line, at: number, end: number): number {
    const { logical } = line;
    let then = findMark(logical.text, end, THEN, line.quotes);
    if (!then && line.quotes) {
      // A comparison with a single quote, IF &C = ' THEN SET D = '&D', pairs the wrong quotes and hides
      // THEN. Then quotes mean nothing on this line. It is decided once for each line, so that a line
      // with many IFs is not read again and again.
      line.quotes = false;
      then = findMark(logical.text, end, THEN, false);
    } else if (then && line.quotes) {
      // This scan stops at the THEN that was found, or before it.
      const hidden = findMark(logical.text, end, THEN, false);
      if (hidden && hidden.at < then.at) {
        this.warn(logical, hidden.at, "A THEN between quotes is part of the condition. If the quote is a character to compare with, write &STR(').");
      }
    }
    if (!then) fail(logical, at, 'IF has no THEN on its line, or a parenthesis before THEN is not closed.');
    const condition = operand(logical.text, end, then.at);
    if (!condition.text) fail(logical, at, 'IF has no condition.');
    const added = this.add<Draft<StatementOf<'if'>>>({ ...this.base(logical, at, then.end), kind: 'if', condition, otherwise: 0 });
    this.frame.open.push(added);
    return then.end;
  }

  private doStatement(logical: LogicalLine, at: number, end: number): void {
    const { text } = logical;
    // As in IF, quotes mean nothing when they do not come in pairs or when the DO is wrong with them.
    const quoted = readDo(text, end, true);
    const plain = readDo(text, end, false);
    const { variable, parts, valid } = quoted.valid && text.slice(end).split("'").length % 2 === 1 ? quoted : plain;
    if (!valid) fail(logical, at, 'DO must be alone, or be followed by WHILE, UNTIL or variable = first TO last.');
    if (quoted.parts.size !== plain.parts.size || [...plain.parts].some(([part, { at: place }]) => quoted.parts.get(part)?.at !== place)) {
      this.warn(logical, at, "A word such as TO or WHILE stands between quotes in this DO. If the quote is a character to compare with, write &STR(').");
    }
    const from = parts.get('=');
    const to = parts.get('TO');
    const by = parts.get('BY');
    const whileCondition = parts.get('WHILE');
    const until = parts.get('UNTIL');
    this.checkOrder(logical, 'WHILE', whileCondition, from ? ['BY'] : []);
    this.checkOrder(logical, 'UNTIL', until, from ? ['BY', 'WHILE'] : ['WHILE']);
    if (whileCondition?.text === '') fail(logical, whileCondition.at, 'WHILE has no condition.');
    if (until?.text === '') fail(logical, until.at, 'UNTIL has no condition.');
    this.enter(this.add<Draft<StatementOf<'do'>>>({
      ...this.base(logical, at),
      kind: 'do',
      ...(from && to ? { iteration: { variable, from, to, ...(by ? { by } : {}) } } : {}),
      ...(whileCondition ? { while: whileCondition } : {}),
      ...(until ? { until } : {}),
      end: 0,
    }));
  }

  /** Warns about a part of DO that comes too late, because it is then text in the condition before it. */
  private checkOrder(logical: LogicalLine, part: DoPart, condition: Operand | undefined, late: readonly DoPart[]): void {
    const mark = condition && findMark(condition.text, 0, late);
    if (mark) this.warn(logical, condition.at + mark.at, `${mark.word} after ${part} is part of the condition. The order in DO is TO, BY, WHILE, UNTIL.`);
  }

  /** Adds the statement that comes now to the clauses of the SELECT around it, and returns the index of that SELECT. */
  private clause(logical: LogicalLine, at: number): number {
    const { block } = this.frame;
    if (block?.kind !== 'select') return fail(logical, at, 'This clause must be directly in SELECT.');
    const last = block.clauses.at(-1);
    if (last !== undefined && this.statements[last]?.kind === 'otherwise') fail(logical, at, 'OTHERWISE must be the last clause of SELECT.');
    block.clauses.push(this.statements.length);
    return block.index;
  }

  private when(logical: LogicalLine, at: number, end: number): number {
    const open = skip(logical.text, end, isBlank);
    const close = closing(logical.text, open);
    if (close < 0) fail(logical, open, 'The condition of WHEN has no closing parenthesis.');
    const select = this.clause(logical, at);
    this.add({ ...this.base(logical, at, close + 1), kind: 'when', select, condition: operand(logical.text, open + 1, close) });
    return close + 1;
  }

  private close(logical: LogicalLine, at: number): void {
    const { block, endWord } = this.frame;
    const outer = this.outer.pop();
    if (!block || !outer) return;
    this.settle();
    const { index } = this.add({ ...this.base(logical, at), kind: 'end', block: block.index });
    block.end = index;
    if (block.kind === 'proc') {
      // The CONTROL options that a subprocedure sets are undone when it ends.
      this.endWord = endWord;
      this.procedure = undefined;
    }
    this.frame = outer;
  }

  private proc(logical: LogicalLine, at: number, end: number, first: boolean): void {
    const index = this.statements.length;
    const main = index === 0;
    if (!main) {
      if (!first || this.frame.block) fail(logical, at, `PROC cannot stand inside another statement. Is an ${this.endWord} missing before it?`);
      if (this.labelled !== index) fail(logical, at, 'PROC must be the first statement, or have a label when it starts a subprocedure.');
    }
    const added = this.add<Draft<StatementOf<'proc'>>>({ ...this.base(logical, at), kind: 'proc', main, ...readProc(logical, end), end: 0 });
    if (main) {
      this.mainProc = added;
    } else {
      this.enter(added);
      this.procedure = index;
    }
  }

  private dataStatement(logical: LogicalLine, at: number, rest: Operand): void {
    if (!rest.text) {
      this.add({ ...this.base(logical, at), kind: 'data' });
      this.data = { logical, at };
    } else if (rest.text.toUpperCase() === 'PROMPT') {
      this.data = { logical, at, prompt: this.add({ ...this.base(logical, at), kind: 'dataprompt', answers: [] as Operand[], nullLine: false }) };
    } else {
      fail(logical, rest.at, 'Only PROMPT can follow DATA on its line.');
    }
  }

  /** A line after DATA. It has no label and is never a CLIST statement. */
  private dataLine(logical: LogicalLine, following: LogicalLine | undefined): void {
    const { text, kind } = logical;
    const prompt = this.data?.prompt;
    if (operand(text, 0).text === 'ENDDATA') {
      if (prompt) prompt.nullLine = following?.kind === 'blank';
      else this.add({ ...this.base(logical, 0), kind: 'enddata' });
      this.data = undefined;
    } else if (prompt) {
      // An empty line is an empty answer, but a line with only a comment is none.
      if (kind !== 'comment') prompt.answers.push({ text, at: 0 });
    } else if (kind === 'statement' || kind === 'label') {
      this.command(logical, 0);
    }
  }

  private exit(logical: LogicalLine, at: number, end: number): void {
    let code: Operand | undefined;
    let quit = false;
    for (const keyword of splitKeywords(logical.text, end)) {
      if (keyword.name === 'CODE') {
        if (!keyword.value?.text) { this.invalid(logical, at, 308, 'CODE in EXIT needs a value in parentheses.'); return; }
        code = keyword.value;
      } else if (keyword.name === 'QUIT' && !keyword.value) {
        quit = true;
      } else {
        this.invalid(logical, at, 304, `EXIT does not know the operand ${keyword.name}. CODE and QUIT must be written out; they cannot come from a variable.`);
        return;
      }
    }
    this.add({ ...this.base(logical, at), kind: 'exit', code, quit });
  }

  private returnStatement(logical: LogicalLine, at: number, end: number): void {
    let code: Operand | undefined;
    for (const keyword of splitKeywords(logical.text, end)) {
      if (keyword.name !== 'CODE' || !keyword.value) {
        this.invalid(logical, at, 512, 'Only CODE(number) can follow RETURN. CODE must be written out; it cannot come from a variable.');
        return;
      }
      code = keyword.value;
    }
    this.add({ ...this.base(logical, at), kind: 'return', code });
  }

  private control(logical: LogicalLine, at: number, end: number): void {
    const options: Draft<ControlOptions> = {};
    const keywords = splitKeywords(logical.text, end);
    for (const { name, at: place, value } of keywords) {
      const known = CONTROL_OPTIONS.get(name);
      if (known && !value) {
        Object.assign(options, known);
      } else if (name === 'END') {
        const word = value?.text ?? '';
        // Characters are code points, as everywhere. The word must be able to start a line, and must not hide another statement.
        if (!/^[^ \t,&(:]{1,4}$/u.test(word)) fail(logical, place, 'END in CONTROL needs a word of 1 to 4 characters in parentheses.');
        if (word !== 'END' && STATEMENT_NAMES.has(word)) fail(logical, place, `${word} is a statement and cannot replace END.`);
        options.end = word;
      } else {
        fail(logical, place, `CONTROL does not know the operand ${name}. Variables are not allowed here.`);
      }
    }
    if (options.main) options.flush = false;
    // The new END word counts from here in the source, whether this statement runs or not.
    if (options.end !== undefined) this.endWord = options.end;
    this.add({ ...this.base(logical, at), kind: 'control', options: keywords.length ? options : undefined });
  }
}

/** Splits the first word from the operands after it. */
function splitFirst(text: string, rest: Operand): { readonly head: Operand; readonly tail: Operand } {
  const head = splitNames(text, rest.at)[0] ?? rest;
  return { head, tail: operand(text, skip(text, head.at + head.text.length, isSeparator)) };
}

/**
 * Parses a CLIST. Throws ClistError for a mistake that makes the program unusable, before
 * anything has run.
 */
export function parseClist(source: ClistSource): ClistProgram {
  return new Parser().parse(source);
}

/** The source line where a statement starts, for messages. */
export function lineOf(statement: Statement): number {
  return locate(statement.logical, statement.source.at).line;
}

/**
 * Whether an index is inside a block (its END included) or inside the routine of ERROR or ATTN.
 * The statement itself is not inside. Other statements contain nothing.
 */
export function contains(statement: Statement, target: number): boolean {
  switch (statement.kind) {
    case 'do': case 'select': case 'proc': return statement.index < target && target <= statement.end;
    case 'error': case 'attn': return statement.index < target && target < statement.after;
    default: return false;
  }
}

/**
 * The index where control goes on when a statement failed and the ERROR routine ended with RETURN.
 * A control statement that failed is skipped as a whole [N]: without a condition no part of it can
 * be chosen. An END whose loop condition failed ends the loop.
 */
export function resumeAfter(program: ClistProgram, statement: Statement): number {
  switch (statement.kind) {
    case 'if': {
      // The statement before `otherwise` is the ELSE of this IF, or an empty ELSE inside its action,
      // whose `after` is the same index.
      const last = program.statements[statement.otherwise - 1];
      return last?.kind === 'else' ? last.after : statement.otherwise;
    }
    case 'do': return statement.end + 1;
    case 'select': return statement.end;
    case 'when': {
      const select = program.statements[statement.select];
      return select?.kind === 'select' ? select.end : statement.index + 1;
    }
    // The next statement would be the routine that could not be set.
    case 'error': case 'attn': return statement.after;
    default: return statement.index + 1;
  }
}

/**
 * The index where GOTO goes on. `label` is the operand after substitution. A label at the end of
 * the program gives the number of statements. Throws ClistError with code 948, 952 or 956.
 */
export function resolveGoto(program: ClistProgram, from: Statement, label: string): number {
  const line = lineOf(from);
  const name = operand(label, 0).text;
  if (!name) throw new ClistError(956, line, 'GOTO has no label.');
  if (!/^[A-Za-z][A-Za-z0-9#$@_]*$/.test(name)) throw new ClistError(948, line, `GOTO needs one label, but got ${name}.`);
  const index = program.labels.get(name.toUpperCase());
  if (index === undefined) throw new ClistError(952, line, `The label ${name.toUpperCase()} does not exist.`);
  const target = program.statements[index];
  if (target?.kind === 'proc') {
    throw new ClistError(952, line, `GOTO cannot go to ${name.toUpperCase()}, because it names a PROC. A label on a line of its own names the next statement, also when that is a PROC.`);
  }
  if (target?.procedure !== from.procedure) {
    throw new ClistError(952, line, `GOTO cannot go to ${name.toUpperCase()}, because it is in another procedure.`);
  }
  return index;
}
