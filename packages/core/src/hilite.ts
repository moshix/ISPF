import type { Color } from './frame.ts';
import type { EditLine } from './store.ts';
import type { HiliteLanguage } from './profile.ts';

export interface ColorSpan {
  readonly start: number;
  readonly end: number;
  readonly fg: Color;
}

const words = (s: string): ReadonlySet<string> => new Set(s.split(' '));
const REXX = words('ADDRESS ARG BY CALL DO DROP ELSE END EXIT EXPOSE FOR FOREVER FUNCTION IF INTERPRET ITERATE LEAVE NOP NUMERIC OFF ON OPTIONS OTHERWISE PARSE PROCEDURE PULL PUSH QUEUE RETURN SAY SELECT SIGNAL THEN TO TRACE UNTIL UPPER VALUE VAR WHEN WHILE');
const C = words('auto bool break case char class const constexpr continue default define delete do double else endif enum extern false float for goto if ifdef ifndef include inline int long namespace new nullptr operator private protected public register restrict return short signed sizeof static struct switch template this throw true try catch typedef typename undef union unsigned using virtual void volatile while');
const GO = words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr true false iota nil append cap clear close copy delete len make max min new panic print println recover');
const JS = words('abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface keyof let namespace new null number object of private protected public readonly require return satisfies set static string super switch this throw true try type typeof undefined unknown var void while with yield');
const PLI = words('ALLOC ALLOCATE ALIGNED AREA ATTACH AUTO AUTOMATIC BASED BEGIN BIN BINARY BIT BUILTIN BY CALL CHAR CHARACTER CLOSE CONDITION CONTROLLED CTL DATA DCL DEC DECIMAL DECLARE DEFAULT DEFINED DELAY DELETE DESCRIPTORS DIRECT DISPLAY DO EDIT ELSE END ENDFILE ENDPAGE ENTRY ENV ENVIRONMENT ERROR EXIT EXTERNAL EXT FETCH FILE FIXED FIXEDOVERFLOW FLOAT FLUSH FOREVER FORMAT FREE FROM GET GO GOTO IF IN INCLUDE INIT INITIAL INPUT INTERNAL INTO ITERATE KEY KEYED KEYFROM KEYTO LABEL LEAVE LIKE LINE LIST LOCATE MAIN NOPRINT NULL OFFSET ON OPEN OPTIONS ORDINAL OTHER OTHERWISE OUTPUT OVERFLOW PACKAGE PAGE PIC PICTURE POINTER PRINT PROC PROCEDURE PROCESS PTR PUT READ RECORD RECURSIVE REFER RELEASE REPEAT RETURN RETURNS REVERT REWRITE SELECT SEQUENTIAL SET SIGNAL SKIP STATIC STOP STREAM STRING STRUCTURE SUBSCRIPTRANGE SYSIN SYSPRINT SYSTEM THEN TO UNALIGNED UNDEFINEDFILE UNTIL UPDATE VALUE VAR VARIABLE VARYING WAIT WHEN WHILE WRITE ZERODIVIDE');
const COBOL = words('ACCEPT ADD ADVANCING AFTER ALL AND ASSIGN AT AUTHOR BY CALL CLOSE COMPUTE CONFIGURATION CONTINUE COPY DATA DELETE DISPLAY DIVIDE DIVISION ELSE END END-CALL END-EVALUATE END-IF END-PERFORM END-READ ENVIRONMENT EVALUATE EXIT FD FILE FILE-CONTROL FROM GIVING GO GOBACK IDENTIFICATION IF INITIALIZE INPUT INPUT-OUTPUT INSPECT INTO IS LINKAGE MOVE MULTIPLY NEXT NOT OCCURS OF OPEN OR ORGANIZATION OTHER OUTPUT PERFORM PIC PICTURE PROCEDURE PROGRAM-ID READ REDEFINES REWRITE RUN SECTION SELECT SENTENCE SET STOP STRING SUBTRACT THEN THROUGH THRU TIMES TO UNSTRING UNTIL USING VALUE VARYING WHEN WITH WORKING-STORAGE WRITE');
const SH_KEYWORDS = 'case coproc do done elif else esac fi for function if select then time until while';
const SH = words(`${SH_KEYWORDS} alias break builtin cd command continue declare echo eval exec exit export getopts let local printf read readonly return set shift shopt source test trap typeset ulimit umask unalias unset wait`);
/** After these the next word is a command again, and can be a keyword. */
const SH_BEFORE_COMMAND = words('coproc do elif else if then time until while');
const JCL = words('JOB EXEC DD PROC PEND IF THEN ELSE ENDIF INCLUDE JCLLIB OUTPUT SET CNTL ENDCNTL');

// Sticky, so matching at a position never copies or rescans the line.
const WORD = /[A-Za-z_@#$][\w@#$]*/y;
/** A regular expression literal of JavaScript; a slash inside [ ] does not end it. */
const REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*/y;
/** A character of C, which is short. Any other quote is part of something else, such as 'a in Rust or 1'000 in C++. */
const C_CHARACTER = /'(?:\\[^']{1,10}|\\'|[^\\']{1,4})'/y;
const COBOL_WORD = /[A-Za-z_@#$][\w@#$]*(?:-[A-Za-z0-9]+)*/y;

const EXTENSIONS: Readonly<Record<string, HiliteLanguage>> = {
  rexx: 'REXX', rex: 'REXX', exec: 'REXX', cmd: 'REXX', rx: 'REXX', jcl: 'JCL', cntl: 'JCL', proc: 'JCL',
  cbl: 'COBOL', cob: 'COBOL', cobol: 'COBOL', cpy: 'COBOL',
  pli: 'PLI', pl1: 'PLI', plx: 'PLI', inc: 'PLI', go: 'GO',
  js: 'JS', mjs: 'JS', cjs: 'JS', jsx: 'JS', ts: 'JS', mts: 'JS', cts: 'JS', tsx: 'JS',
  sh: 'SH', bash: 'SH', zsh: 'SH', ksh: 'SH', bats: 'SH',
  html: 'HTML', htm: 'HTML', xhtml: 'HTML', shtml: 'HTML',
  c: 'C', h: 'C', cpp: 'C', cc: 'C', cxx: 'C', hpp: 'C', java: 'C', rs: 'C', cs: 'C',
  diff: 'DIFF', patch: 'DIFF',
};

const NAMES: Readonly<Record<string, HiliteLanguage>> = {
  AUTO: 'AUTO', OFF: 'OFF', DEFAULT: 'DEFAULT', REXX: 'REXX', JCL: 'JCL', COBOL: 'COBOL', COB: 'COBOL',
  PLI: 'PLI', 'PL/I': 'PLI', PL1: 'PLI', 'PL/1': 'PLI', C: 'C', 'C++': 'C', CPP: 'C', GO: 'GO', GOLANG: 'GO',
  JS: 'JS', JAVASCRIPT: 'JS', NODE: 'JS', NODEJS: 'JS', 'NODE.JS': 'JS', TS: 'JS', TYPESCRIPT: 'JS',
  HTML: 'HTML', HTM: 'HTML', BASH: 'SH', SH: 'SH', SHELL: 'SH', ZSH: 'SH', KSH: 'SH',
  DIFF: 'DIFF', PATCH: 'DIFF',
};

/** The language that a HILITE operand names, in any of its usual spellings. */
export function hiliteLanguage(name: string): HiliteLanguage | undefined {
  return Object.hasOwn(NAMES, name) ? NAMES[name] : undefined;
}

/** How the languages differ. JCL and COBOL also have whole-line comments. */
interface Syntax {
  readonly keywords: ReadonlySet<string>;
  /** Keywords count only in the case in which they are written. */
  readonly exactCase?: boolean;
  /** Has comments between slash-star and star-slash. */
  readonly blocks?: boolean;
  readonly nested?: boolean;
  /** Starts a comment that ends with the line. */
  readonly lineComment?: string;
  /** Strings use a backslash to escape the next character. */
  readonly escapes?: boolean;
  /** Text in backquotes can span lines. */
  readonly backquotes?: boolean;
  readonly regex?: boolean;
}
const SYNTAX: Readonly<Partial<Record<HiliteLanguage, Syntax>>> = {
  REXX: { keywords: REXX, blocks: true, nested: true },
  JCL: { keywords: JCL },
  COBOL: { keywords: COBOL, lineComment: '*>' },
  PLI: { keywords: PLI, blocks: true },
  C: { keywords: C, exactCase: true, blocks: true, lineComment: '//', escapes: true },
  GO: { keywords: GO, exactCase: true, blocks: true, lineComment: '//', escapes: true, backquotes: true },
  JS: { keywords: JS, exactCase: true, blocks: true, lineComment: '//', escapes: true, backquotes: true, regex: true },
};
/**
 * Longer lines have no colors. They are data and not programs, a regular expression can
 * run out of stack on them, and some take time that grows with the square of their length.
 */
const MAX_LENGTH = 10_000;
/** State at the end of a line that is inside backquotes; other states count open comments. */
const IN_BACKQUOTES = -1;

export function detectLanguage(type: string, lines: readonly EditLine[]): HiliteLanguage {
  const known = EXTENSIONS[type.toLowerCase()];
  const first = lines.find((l) => l.kind === 'data' && l.text.trim())?.text.slice(0, 1000) ?? '';
  // A REXX program announces itself in its first comment, whatever its extension.
  if (/^\s*\/\*.*\bREXX\b/i.test(first)) return 'REXX';
  if (known) return known;
  if (/^\s*<(!doctype\s+html|html)\b/i.test(first)) return 'HTML';
  if (/^#!.*\b(sh|bash|zsh|ksh|dash)\b/.test(first)) return 'SH';
  if (/^#!.*\b(node|deno|bun)\b/.test(first)) return 'JS';
  if (/^package\s+\w+\s*$/.test(first)) return 'GO';
  if (/\bPROC(EDURE)?\b.*\bOPTIONS\s*\(\s*MAIN\b/i.test(first)) return 'PLI';
  if (/^\/\/[A-Z@#$][A-Z0-9@#$]*\s+(JOB|PROC|EXEC|DD)\b/.test(first)) return 'JCL';
  if (/^diff (--git|-\w+) /.test(first)) return 'DIFF';
  return 'DEFAULT';
}

/** The state before and after a line, so comments and strings can span lines. */
interface Scan {
  readonly depth: number;
  readonly out: number;
  readonly lang: HiliteLanguage;
  readonly spans: readonly ColorSpan[];
}
// Lines are immutable, so a result stays valid for as long as its line object exists.
const cache = new WeakMap<EditLine, Scan>();

function scan(line: EditLine, depth: number, lang: HiliteLanguage): Scan {
  const old = cache.get(line);
  if (old && old.depth === depth && old.lang === lang) return old;
  const spans: ColorSpan[] = [];
  const out = tokenizeLine(line.text, depth, lang, spans);
  const result: Scan = { depth, out, lang, spans };
  cache.set(line, result);
  return result;
}

/**
 * Gets each token of a line outside comments, for the search for blocks: a word, one other
 * character, a tag such as `<b` or `</b` in HTML, and a quote for a whole string. In a shell
 * script it gets the text only of words that can be commands, and '' for the others.
 */
export type Visit = (token: string, start: number) => void;

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/**
 * The program text of a line from a mainframe, without what its compiler ignores: the
 * numbers of the lines in columns 73 to 80, or in the first columns, where blanks take
 * their place so that each character keeps its column.
 */
export function codeText(text: string, lang: HiliteLanguage): string {
  const cobol = lang === 'COBOL';
  if (!cobol && lang !== 'PLI' && lang !== 'REXX' && lang !== 'JCL') return text;
  // COBOL and JCL can also have the name of the program there, as in PAYR0010.
  if (text.length >= 80 && isDigit(text.charCodeAt(79)) && (cobol || lang === 'JCL' ? /^[A-Z@#$]{0,4}\d{4,8}\s*$/i : /^\d{8}\s*$/).test(text.slice(72))
    && text.slice(80).trim() === '') text = text.slice(0, 72);
  if (cobol) return /^(?=.{0,5}\d)\S{6}(?:[ */-]|$)/.test(text) ? ' '.repeat(6) + text.slice(6) : text;
  if (lang === 'JCL') return text;
  if (isDigit(text.charCodeAt(0)) && /^\d{8}(?!\d)/.test(text)) return ' '.repeat(8) + text.slice(8);
  // PL/I begins in column 2, and column 1 can say how the printer moves the paper.
  return lang === 'PLI' && /^[01+-]\s*[A-Z%/]/i.test(text) ? ` ${text.slice(1)}` : text;
}

/** Finds the colors and tokens of one line, and returns the state in which the line ends. */
export function tokenizeLine(line: string, depthIn: number, lang: HiliteLanguage, spans: ColorSpan[], visit?: Visit): number {
  const add = (start: number, end: number, fg: Color): void => void spans.push({ start, end, fg });
  if (lang === 'DIFF') { diffColor(line, add); return 0; }
  const syntax = SYNTAX[lang];
  const text = codeText(line, lang);
  if (lang === 'HTML') return text.length > MAX_LENGTH ? depthIn : tokenizeHtml(text, depthIn, spans, visit);
  if (lang === 'SH') return text.length > MAX_LENGTH ? depthIn : tokenizeShell(text, depthIn, spans, visit);
  if (!syntax) return 0;
  if (text.length > MAX_LENGTH) return depthIn;
  if (lang === 'JS' && text.startsWith('#!')) { add(0, text.length, 'turquoise'); return depthIn; }
  if (lang === 'JCL') {
    if (text.startsWith('//*')) { add(0, text.length, 'turquoise'); return 0; }
    if (!text.startsWith('//') && !text.startsWith('/*')) return 0;
  }
  if (lang === 'COBOL' && /^.{6}[*/]/.test(text)) { add(0, text.length, 'turquoise'); return 0; }
  let depth = depthIn;
  let i = 0;
  // A slash starts a regular expression where a value is expected, and divides after one.
  let valueNext = true;
  while (i < text.length) {
    if (depth === IN_BACKQUOTES || (syntax.backquotes && text.charAt(i) === '`')) {
      const start = i;
      if (depth !== IN_BACKQUOTES) i++;
      while (i < text.length && text.charAt(i) !== '`') i += lang === 'JS' && text.charAt(i) === '\\' ? 2 : 1;
      depth = i < text.length ? 0 : IN_BACKQUOTES;
      i = Math.min(text.length, i + 1);
      add(start, i, 'white');
      visit?.('`', start);
      valueNext = false;
      continue;
    }
    if (syntax.blocks && (depth > 0 || text.startsWith('/*', i))) {
      const start = i;
      if (depth === 0) { depth = 1; i += 2; }
      while (i < text.length && depth > 0) {
        if (text.startsWith('*/', i)) { depth--; i += 2; }
        else if (syntax.nested && text.startsWith('/*', i)) { depth++; i += 2; }
        else i++;
      }
      add(start, i, 'turquoise');
      continue;
    }
    const ch = text.charAt(i);
    // Lines from a mainframe are often filled with blanks up to column 80.
    if (ch === ' ') { i++; continue; }
    if (syntax.lineComment && text.startsWith(syntax.lineComment, i)) { add(i, text.length, 'turquoise'); break; }
    if (syntax.regex && ch === '/' && valueNext) {
      REGEX.lastIndex = i;
      const literal = REGEX.exec(text)?.[0];
      if (literal) { add(i, i + literal.length, 'white'); visit?.("'", i); i += literal.length; valueNext = false; continue; }
    }
    if (ch === "'" && lang === 'C') {
      C_CHARACTER.lastIndex = i;
      const end = i + (C_CHARACTER.exec(text)?.[0].length ?? 0);
      if (end > i) add(i, end, 'white');
      visit?.("'", i);
      i = Math.max(end, i + 1);
      continue;
    }
    if (ch === "'" || ch === '"') {
      let end = i + 1;
      while (end < text.length && text.charAt(end) !== ch) end += syntax.escapes && text.charAt(end) === '\\' ? 2 : 1;
      end = Math.min(text.length, end + 1);
      add(i, end, 'white');
      visit?.("'", i);
      i = end;
      valueNext = false;
      continue;
    }
    const directive = lang === 'C' && ch === '#' ? /^\s*#\s*\w+/.exec(text)?.[0] : undefined;
    if (directive && text.slice(0, i).trim() === '') { add(i, directive.length, 'red'); i = directive.length; continue; }
    const wordRe = lang === 'COBOL' ? COBOL_WORD : WORD;
    wordRe.lastIndex = i;
    const word = wordRe.exec(text)?.[0];
    if (word) {
      const keyword = syntax.keywords.has(syntax.exactCase ? word : word.toUpperCase());
      if (keyword) add(i, i + word.length, 'red');
      visit?.(word, i);
      valueNext = keyword && !/^(this|super|null|true|false|undefined)$/.test(word);
      i += word.length;
      continue;
    }
    if (/[-+*/=<>|&%^~!]/.test(ch)) add(i, i + 1, 'yellow');
    if (/\S/.test(ch)) { valueNext = !/[)\]}\d]/.test(ch); visit?.(ch, i); }
    i++;
  }
  return depth;
}

/** Where a line of HTML can end. */
const enum Html { Text, Comment, Tag, DoubleQuotes, SingleQuotes, Script, Style }
/** The end of each state that has a fixed one. */
const HTML_END = { [Html.Comment]: '-->', [Html.DoubleQuotes]: '"', [Html.SingleQuotes]: "'" } as const;
const TAG = /<(?:\/?[A-Za-z][\w:.-]*|![A-Za-z]+|\?[\w:-]+)/y;
const ATTRIBUTE = /[^\s=>"'/]+/y;
const UNQUOTED = /[^\s>"']+/y;
const ENTITY = /&(?:#\d{1,7}|#[xX][\dA-Fa-f]{1,6}|[A-Za-z]\w{1,31});/y;
const STYLE = /\/\*|"[^"]*"?|'[^']*'?|@[\w-]+|[{}:;]/g;

/**
 * Colors of HTML. A tag, a comment, an attribute value and the text of a script or style
 * can span lines, so the number kept between lines holds three things: the state (ones),
 * which text follows the open tag (tens: 1 script, 2 style), and the state of the script
 * or style itself (hundreds).
 */
function tokenizeHtml(text: string, stateIn: number, spans: ColorSpan[], visit?: Visit): number {
  const add = (start: number, end: number, fg: Color): void => { if (end > start) spans.push({ start, end, fg }); };
  const match = (re: RegExp, at: number): string | undefined => { re.lastIndex = at; return re.exec(text)?.[0]; };
  let state: Html = stateIn % 10;
  let content = Math.floor(stateIn / 10) % 10;
  let inner = Math.floor(stateIn / 100);
  let afterEquals = false;
  let i = 0;
  while (i < text.length) {
    if (state === Html.Comment || state === Html.DoubleQuotes || state === Html.SingleQuotes) {
      const mark = HTML_END[state];
      const found = text.indexOf(mark, i);
      const end = found < 0 ? text.length : found + mark.length;
      add(i, end, state === Html.Comment ? 'turquoise' : 'white');
      if (found >= 0) state = state === Html.Comment ? Html.Text : Html.Tag;
      i = end;
      continue;
    }
    if (state === Html.Script || state === Html.Style) {
      // Only its own end tag ends a script, even inside a string or comment of the script.
      const rest = text.slice(i);
      const found = rest.search(state === Html.Script ? /<\/script\b/i : /<\/style\b/i);
      const own = found < 0 ? rest : rest.slice(0, found);
      const part: ColorSpan[] = [];
      const from = i;
      const inside: Visit | undefined = visit && ((token, start) => visit(token, start + from));
      // The state of JavaScript starts at -1, and this number must not be negative.
      if (state === Html.Script) inner = tokenizeLine(own, inner - 1, 'JS', part, inside) + 1;
      else inner = tokenizeStyle(own, inner, part, inside);
      for (const s of part) add(s.start + i, s.end + i, s.fg);
      i += own.length;
      if (found >= 0) { state = Html.Text; inner = 0; }
      continue;
    }
    const ch = text.charAt(i);
    if (state === Html.Tag) {
      if (ch === '>') {
        visit?.(ch, i);
        add(i, ++i, 'red');
        // The text of a script starts outside any JavaScript comment or string, which is 1 here.
        state = content === 1 ? Html.Script : content === 2 ? Html.Style : Html.Text;
        inner = content === 1 ? 1 : 0;
        content = 0;
      } else if (ch === '"' || ch === "'") {
        // The search for the end starts after this quote, which gets its color here.
        add(i, ++i, 'white');
        state = ch === '"' ? Html.DoubleQuotes : Html.SingleQuotes;
        afterEquals = false;
      } else if (ch === '=') {
        add(i, ++i, 'yellow');
        afterEquals = true;
      } else {
        const word = match(afterEquals ? UNQUOTED : ATTRIBUTE, i);
        if (word) { add(i, i + word.length, afterEquals ? 'white' : 'pink'); afterEquals = false; }
        else if (ch === '/') { add(i, i + 1, 'red'); visit?.(ch, i); }
        i += word?.length ?? 1;
      }
      continue;
    }
    if (text.startsWith('<!--', i)) { add(i, i + 4, 'turquoise'); i += 4; state = Html.Comment; continue; }
    const tag = ch === '<' ? match(TAG, i) : undefined;
    const entity = ch === '&' ? match(ENTITY, i) : undefined;
    if (tag) {
      add(i, i + tag.length, 'red');
      visit?.(tag, i);
      state = Html.Tag;
      content = /^<script$/i.test(tag) ? 1 : /^<style$/i.test(tag) ? 2 : 0;
    } else if (entity) add(i, i + entity.length, 'pink');
    i += tag?.length ?? entity?.length ?? 1;
  }
  return state + 10 * content + 100 * inner;
}

/** Colors of CSS: comments, strings, rules such as @media, and punctuation. The state is 1 inside a comment. */
function tokenizeStyle(text: string, stateIn: number, spans: ColorSpan[], visit?: Visit): number {
  let open = stateIn === 1;
  let i = 0;
  while (i < text.length) {
    if (open) {
      const found = text.indexOf('*/', i);
      const end = found < 0 ? text.length : found + 2;
      spans.push({ start: i, end, fg: 'turquoise' });
      open = found < 0;
      i = end;
      continue;
    }
    STYLE.lastIndex = i;
    const token = STYLE.exec(text);
    if (!token) break;
    const end = token.index + token[0].length;
    open = token[0] === '/*';
    const first = token[0].charAt(0);
    if (/[{};]/.test(first)) visit?.(first, token.index);
    spans.push({ start: token.index, end, fg: open ? 'turquoise' : first === '@' ? 'red' : first === '"' || first === "'" ? 'white' : 'yellow' });
    i = end;
  }
  return open ? 1 : 0;
}

/** Where a line of a shell script can end. From HereDoc on, the number tells which here-document is open. */
const enum Shell { Command, SingleQuotes, DoubleQuotes, HereDoc }
/** End marks of here-documents, because only a number is kept between lines. Their number is their index here. */
const hereMarks: string[] = [];
const HERE = /<<(-?)[ \t]*(?:'([^'\s]+)'|"([^"\s]+)"|\\?([A-Za-z_][\w.-]*))/y;
/** Variables can be nested, as in ${A-"${B}"}. */
const VARIABLE = /\$(?:\{(?:\$\{(?:\$\{[^{}]*\}|[^{}])*\}|[^}])*\}?|[A-Za-z_]\w*|[\d@*#?$!-])/y;
const SHELL_WORD = /[^\s;&|()<>"'`$\\]+/y;

/** Colors of sh, bash and similar shells. Keywords count only where a command can start: `echo if` has none. */
function tokenizeShell(text: string, stateIn: number, spans: ColorSpan[], visit?: Visit): number {
  const add = (start: number, end: number, fg: Color): void => { if (end > start) spans.push({ start, end, fg }); };
  if (stateIn >= Shell.HereDoc) {
    add(0, text.length, 'white');
    const mark = hereMarks[stateIn - Shell.HereDoc] ?? '';
    // The mark starts with "-" for <<-, which allows tabs before the end.
    return (mark.startsWith('-') ? text.replace(/^\t+/, '') : text) === mark.slice(1) ? Shell.Command : stateIn;
  }
  const match = (re: RegExp, at: number): RegExpExecArray | null => { re.lastIndex = at; return re.exec(text); };
  let state = stateIn;
  let commandNext = true;
  /** `in` belongs to the for, case or select before it. */
  let inNext = false;
  let here = -1;
  let i = 0;
  while (i < text.length) {
    if (state === Shell.SingleQuotes) {
      const found = text.indexOf("'", i);
      const end = found < 0 ? text.length : found + 1;
      add(i, end, 'white');
      if (found >= 0) state = Shell.Command;
      i = end;
      continue;
    }
    const ch = text.charAt(i);
    const variable = ch === '$' ? match(VARIABLE, i)?.[0] : undefined;
    if (state === Shell.DoubleQuotes) {
      if (variable) { add(i, i + variable.length, 'pink'); i += variable.length; continue; }
      const start = i;
      // Up to the end of the string or the next variable; a lone $ is text.
      do i += text.charAt(i) === '\\' ? 2 : 1; while (i < text.length && text.charAt(i) !== '"' && text.charAt(i) !== '$');
      if (ch === '"') { i = start + 1; state = Shell.Command; }
      i = Math.min(i, text.length);
      add(start, i, 'white');
      continue;
    }
    if (variable) { add(i, i + variable.length, 'pink'); i += variable.length; commandNext = false; continue; }
    if (ch === '\\') { i += 2; commandNext = false; continue; }
    if (ch === "'" || ch === '"') {
      add(i, ++i, 'white');
      state = ch === "'" ? Shell.SingleQuotes : Shell.DoubleQuotes;
      commandNext = false;
      continue;
    }
    // A # inside a word, as in a#b, is no comment.
    if (ch === '#' && (i === 0 || /[\s;&|()]/.test(text.charAt(i - 1)))) { add(i, text.length, 'turquoise'); break; }
    if (text.startsWith('((', i)) {
      // Arithmetic: << is a shift here, and # gives a number base.
      const found = text.indexOf('))', i + 2);
      const end = found < 0 ? text.length : found + 2;
      for (let at = i; at < end; at++) {
        const name = text.charAt(at) === '$' ? match(VARIABLE, at)?.[0] : undefined;
        if (name) { add(at, Math.min(end, at + name.length), 'pink'); at += name.length - 1; }
        else if (/[-+*/%=<>&|^!~?:]/.test(text.charAt(at))) add(at, at + 1, 'yellow');
      }
      i = end;
      commandNext = false;
      continue;
    }
    if (text.startsWith('<<<', i)) { add(i, i + 3, 'yellow'); i += 3; continue; }
    const doc = ch === '<' ? match(HERE, i) : null;
    if (doc) {
      const mark = `${doc[1] || ' '}${doc[2] ?? doc[3] ?? doc[4] ?? ''}`;
      // With two here-documents on one line only the first is followed.
      if (here < 0) here = hereMarks.includes(mark) ? hereMarks.indexOf(mark) : hereMarks.push(mark) - 1;
      add(i, i + 2 + (doc[1]?.length ?? 0), 'yellow');
      add(i + 2 + (doc[1]?.length ?? 0), i + doc[0].length, 'white');
      i += doc[0].length;
      continue;
    }
    const word = match(SHELL_WORD, i)?.[0];
    if (word) {
      const keyword = (commandNext && SH.has(word)) || (inNext && word === 'in');
      if (keyword) add(i, i + word.length, 'red');
      else if (/^(?:[{}!]|\[\[?|\]\]?|==?|=~|!=)$/.test(word)) add(i, i + word.length, 'yellow');
      visit?.(commandNext ? word : '', i);
      if (commandNext && /^(for|case|select)$/.test(word)) inNext = true;
      else if (word === 'in') inNext = false;
      // An assignment before a command, as in LANG=C sort, keeps the place of the command.
      commandNext = commandNext && (SH_BEFORE_COMMAND.has(word) || /^(?:[{}!]|[A-Za-z_]\w*\+?=.*)$/.test(word));
      i += word.length;
      continue;
    }
    if (/[;&|()<>`]/.test(ch)) {
      add(i, i + 1, 'yellow');
      if (!/[<>]/.test(ch)) commandNext = true;
    }
    i++;
  }
  // The document starts on the next line, also when a string is still open here.
  return here >= 0 && state === Shell.Command ? Shell.HereDoc + here : state;
}

/** Header lines of a file in a unified difference, as diff, git and the listing of option 3.12 write them. */
const DIFF_HEADER = /^(?:--- |\+\+\+ |diff |index |new file mode |deleted file mode |old mode |new mode |similarity index |rename (?:from|to) |Binary files |Only in |New empty file |Empty file )/;

/**
 * Colors of a unified difference, line by line, from its first characters alone, so that a
 * line looks the same wherever the screen starts: the header lines of a file yellow, @@ white,
 * inserted lines turquoise, deleted ones red. Equal lines keep the color of the data, and any
 * other text, such as a summary, is white.
 */
function diffColor(line: string, add: (start: number, end: number, fg: Color) => void): void {
  if (!line) return;
  const fg: Color | undefined = DIFF_HEADER.test(line) ? 'yellow' : line.startsWith('@@') ? 'white'
    : line.startsWith('+') ? 'turquoise' : line.startsWith('-') ? 'red' : line.startsWith('\\') ? 'blue' : line.startsWith(' ') ? undefined : 'white';
  if (fg) add(0, line.length, fg);
}

const LOOK_BACK = 5000;

/** Returns a function giving the colors of line `index`; call it in ascending order. */
export function highlighter(lines: readonly EditLine[], first: number, lang: HiliteLanguage): (index: number) => readonly ColorSpan[] {
  let next = Math.max(0, first - LOOK_BACK);
  let depth = 0;
  return (index) => {
    let spans: readonly ColorSpan[] = [];
    for (; next <= index; next++) {
      const line = lines[next];
      if (line?.kind !== 'data') continue;
      const r = scan(line, depth, lang);
      depth = r.out;
      spans = next === index ? r.spans : [];
    }
    return spans;
  };
}
