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
const JCL = words('JOB EXEC DD PROC PEND IF THEN ELSE ENDIF INCLUDE JCLLIB OUTPUT SET CNTL ENDCNTL');

// Sticky, so matching at a position never copies or rescans the line.
const WORD = /[A-Za-z_@#$][\w@#$]*/y;
/** A regular expression literal of JavaScript; a slash inside [ ] does not end it. */
const REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*/y;
const COBOL_WORD = /[A-Za-z_@#$][\w@#$]*(?:-[A-Za-z0-9]+)*/y;

const EXTENSIONS: Readonly<Record<string, HiliteLanguage>> = {
  rexx: 'REXX', rex: 'REXX', exec: 'REXX', cmd: 'REXX', rx: 'REXX', jcl: 'JCL', cntl: 'JCL', proc: 'JCL',
  cbl: 'COBOL', cob: 'COBOL', cobol: 'COBOL', cpy: 'COBOL',
  pli: 'PLI', pl1: 'PLI', plx: 'PLI', inc: 'PLI', go: 'GO',
  js: 'JS', mjs: 'JS', cjs: 'JS', jsx: 'JS', ts: 'JS', mts: 'JS', cts: 'JS', tsx: 'JS',
  c: 'C', h: 'C', cpp: 'C', cc: 'C', cxx: 'C', hpp: 'C', java: 'C', rs: 'C', cs: 'C',
};

const NAMES: Readonly<Record<string, HiliteLanguage>> = {
  AUTO: 'AUTO', OFF: 'OFF', DEFAULT: 'DEFAULT', REXX: 'REXX', JCL: 'JCL', COBOL: 'COBOL', COB: 'COBOL',
  PLI: 'PLI', 'PL/I': 'PLI', PL1: 'PLI', 'PL/1': 'PLI', C: 'C', 'C++': 'C', CPP: 'C', GO: 'GO', GOLANG: 'GO',
  JS: 'JS', JAVASCRIPT: 'JS', NODE: 'JS', NODEJS: 'JS', 'NODE.JS': 'JS', TS: 'JS', TYPESCRIPT: 'JS',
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
/** State at the end of a line that is inside backquotes; other states count open comments. */
const IN_BACKQUOTES = -1;

export function detectLanguage(type: string, lines: readonly EditLine[]): HiliteLanguage {
  const known = EXTENSIONS[type.toLowerCase()];
  const first = lines.find((l) => l.kind === 'data' && l.text.trim())?.text ?? '';
  // A REXX program announces itself in its first comment, whatever its extension.
  if (/^\s*\/\*.*\bREXX\b/i.test(first)) return 'REXX';
  if (known) return known;
  if (/^#!.*\b(node|deno|bun)\b/.test(first)) return 'JS';
  if (/^package\s+\w+\s*$/.test(first)) return 'GO';
  if (/\bPROC(EDURE)?\b.*\bOPTIONS\s*\(\s*MAIN\b/i.test(first)) return 'PLI';
  if (/^\/\/[A-Z@#$][A-Z0-9@#$]*\s+(JOB|PROC|EXEC|DD)\b/.test(first)) return 'JCL';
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
  const out = tokenize(line.text, depth, lang, spans);
  const result: Scan = { depth, out, lang, spans };
  cache.set(line, result);
  return result;
}

function tokenize(text: string, depthIn: number, lang: HiliteLanguage, spans: ColorSpan[]): number {
  const add = (start: number, end: number, fg: Color): void => void spans.push({ start, end, fg });
  const syntax = SYNTAX[lang];
  if (!syntax) return 0;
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
    if (syntax.lineComment && text.startsWith(syntax.lineComment, i)) { add(i, text.length, 'turquoise'); break; }
    if (syntax.regex && ch === '/' && valueNext) {
      REGEX.lastIndex = i;
      const literal = REGEX.exec(text)?.[0];
      if (literal) { add(i, i + literal.length, 'white'); i += literal.length; valueNext = false; continue; }
    }
    if (ch === "'" || ch === '"') {
      let end = i + 1;
      while (end < text.length && text.charAt(end) !== ch) end += syntax.escapes && text.charAt(end) === '\\' ? 2 : 1;
      end = Math.min(text.length, end + 1);
      add(i, end, 'white');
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
      valueNext = keyword && !/^(this|super|null|true|false|undefined)$/.test(word);
      i += word.length;
      continue;
    }
    if (/[-+*/=<>|&%^~!]/.test(ch)) add(i, i + 1, 'yellow');
    if (/\S/.test(ch)) valueNext = !/[)\]}\d]/.test(ch);
    i++;
  }
  return depth;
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
