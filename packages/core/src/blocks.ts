import { codeText, tokenizeLine } from './hilite.ts';
import type { HiliteLanguage } from './profile.ts';
import type { EditLine } from './store.ts';

/** A function or block of more than one line. Lines are array indexes into the store. */
export interface Block {
  readonly start: number;
  readonly end: number;
  /** 0 for an outermost block. Blocks that share a line other than their ends have different levels. */
  readonly level: number;
  /** Lines between them where another part begins, such as ELSE or WHEN. */
  readonly branches: readonly number[];
}

/**
 * A place that matters for the blocks, as one line alone shows it: a block begins (open) or
 * ends (end), another part of it begins (branch), or a word that decides where a statement
 * ends, in languages where IF has no end of its own (word).
 */
interface Mark {
  readonly role: 'open' | 'end' | 'branch' | 'word';
  /** Only marks of the same kind belong together: `{`, DO, IF, a tag and so on. */
  readonly kind: string;
  /**
   * The labels of a PL/I block with blanks between them, the one that END names, a label of
   * REXX, or the variable that a DO of REXX counts with and its END can repeat.
   */
  readonly name: string;
  /** Nothing but blanks is before it; before an end, other ends may be too, as in `})}`. */
  readonly first: boolean;
  /** Leading blanks of its line. */
  readonly indent: number;
  readonly more?: More;
}
interface More {
  /** It belongs to the previous line with code, as when a label stands alone on its line. */
  readonly back?: boolean;
  /** Closes only the innermost block, and nothing when that one is of another kind. */
  readonly tight?: boolean;
  /** Has parts that begin with WHEN. */
  readonly arms?: boolean;
  /** The END of REXX names the variable of its own DO, and nothing inside can be open. */
  readonly counter?: boolean;
  /** A DO that runs what is in it once, so it leaves the program where its last statement does. */
  readonly once?: boolean;
  /** A brace of Go that can end a condition of several lines. */
  readonly condition?: boolean;
  /** An IF right behind ELSE, which goes on with the block of the IF before. */
  readonly chained?: boolean;
}

/** What is known about one line. It depends only on its text and the states before it. */
interface Info {
  readonly line: EditLine;
  /** State of the tokenizer before and after the line: open comments and strings. */
  readonly tokenIn: number;
  readonly tokenOut: number;
  /** State of the statement before and after the line; its meaning depends on the language. */
  readonly stateIn: number;
  readonly stateOut: number;
  readonly marks: readonly Mark[];
  /** Names that the line calls, in REXX, where they tell which labels are routines. */
  readonly calls: readonly string[];
  /** The line has something other than blanks and comments. */
  readonly code: boolean;
  /** Leading blanks. */
  readonly indent: number;
  /** A brace at the start of the next line belongs to the statement on this line. In Go, the next line goes on with a condition. */
  readonly joins: boolean;
}

const set = (s: string): ReadonlySet<string> => new Set(s.split(' '));
const NONE: readonly Mark[] = [];
const NO_CALLS: readonly string[] = [];
const LANGUAGES = set('REXX JCL COBOL PLI C GO JS SH HTML');
export const hasBlocks = (lang: HiliteLanguage): boolean => LANGUAGES.has(lang);

/** An IF of REXX or PL/I. It ends with the statement after its THEN or ELSE. */
const STATEMENT = 'IF THEN';
/**
 * Kinds that are no mistake without an end. In HTML the end tag is optional for some, and a
 * COBOL READ seldom has an END-READ.
 */
const OPTIONAL = new Set([STATEMENT, ...'( READ SEARCH CALL PROC <p <li <td <th <tr <dt <dd <option <optgroup <thead <tbody <tfoot <colgroup <rt <rp'.split(' ')]);
const VOID = set('area base br col embed hr img input link meta param source track wbr');
/** Conditional compilation in C. Only one of the branches is part of the program. */
const DIRECTIVE = /^\s*#\s*(?:(if|ifdef|ifndef)|(else|elif|elifdef|elifndef)|endif)(?!\w)/;
/** The second part of a statement that began with the block before it. */
const CONTINUES = /^\s*(?:else|catch|finally)(?![\w$])/;
/** Statements of Go with a condition in front of their brace. */
const CONDITION = /^\s*(?:\}\s*else\s+)?(?:if|for|switch)(?!\w)/;
/** Patterns of `case` up to their parenthesis, as in `done|failed)`. */
const PATTERN = /(?:[ \t]*\|[ \t]*[^\s|;&()]+)*[ \t]*\)/y;
const COBOL_OPEN = set('IF EVALUATE READ SEARCH CALL EXEC');
const PLI_WORDS = set('DO SELECT BEGIN PROC PROCEDURE PACKAGE END IF THEN ELSE ON WHEN OTHERWISE OTHER');
/** Functions of REXX itself, which no label has to explain. */
const REXX_FUNCTIONS = set('ABBREV ABS ADDRESS ARG BITAND BITOR BITXOR B2X CENTER CENTRE CHARIN CHAROUT CHARS COMPARE COPIES C2D C2X DATATYPE DATE DELSTR DELWORD D2C D2X FORMAT INSERT LASTPOS LEFT LENGTH LINEIN LINEOUT LINES MAX MIN OVERLAY POS QUEUED RANDOM REVERSE RIGHT SIGN SOURCELINE SPACE STREAM STRIP SUBSTR SUBWORD SYMBOL TIME TRANSLATE TRUNC VALUE VERIFY WORD WORDINDEX WORDLENGTH WORDPOS WORDS XRANGE X2B X2C X2D');
/** A name or number in COBOL with its subscripts and the groups that it is in, such as A (I) OF B. */
const COUNT = '(?:FUNCTION\\s+|LENGTH\\s+OF\\s+)?[\\w-]+SUB(?:\\s+(?:OF|IN)\\s+[\\w-]+SUB)*'.replaceAll('SUB', '(?:\\s*\\([^()]*(?:\\([^()]*\\)[^()]*)*\\))?');
/** What follows PERFORM when the statements themselves follow, and not the name of a paragraph. */
const INLINE = new RegExp(`^\\s*(?:(?:UNTIL|VARYING|WITH|TEST|FOREVER|ACCEPT|ADD|ALLOCATE|ALTER|CALL|CANCEL|CLOSE|COMPUTE|CONTINUE|DELETE|DISPLAY|DIVIDE|ENTRY|EVALUATE|EXEC|EXECUTE|EXIT|FREE|GENERATE|GO|GOBACK|IF|INITIALIZE|INITIATE|INSPECT|INVOKE|JSON|MERGE|MOVE|MULTIPLY|NEXT|OPEN|PERFORM|READ|RELEASE|RETURN|REWRITE|SEARCH|SET|SORT|START|STOP|STRING|SUBTRACT|TERMINATE|UNSTRING|WRITE|XML)(?![\\w-])|${COUNT}\\s+TIMES(?![\\w-]))`, 'i');
/** How often to repeat, at the end of a line. TIMES can be on the next one. */
const COUNT_ONLY = new RegExp(`^\\s*${COUNT}\\s*$`, 'i');
const SHELL_OPEN: Readonly<Record<string, string>> = { if: 'if', case: 'case', for: 'loop', while: 'loop', until: 'loop', select: 'loop', '{': '{' };
const SHELL_CLOSE: Readonly<Record<string, string>> = { fi: 'if', esac: 'case', done: 'loop', '}': '{' };

/** Names that are part of a state, which is only a number. Their number is their index here. */
const names: string[] = [''];
const nameIds = new Map<string, number>([['', 0]]);
function nameId(name: string): number {
  let id = nameIds.get(name);
  if (id === undefined) { id = names.push(name) - 1; nameIds.set(name, id); }
  return id;
}

/** The first character from `at` on that is not blank. */
function nextCharacter(text: string, at: number): string {
  while (text.charAt(at) === ' ' || text.charAt(at) === '\t') at++;
  return text.charAt(at);
}

/** Whether the PL/I word that ends at `at` is a variable and no keyword: `DO = 1`, `END.X`, `DO -> Q` or `END(3) = 5`. */
function isVariable(text: string, at: number): boolean {
  while (text.charAt(at) === ' ') at++;
  if (text.charAt(at) === '(') {
    // A subscript is short, so there is no need to read the rest of a long line.
    const limit = Math.min(text.length, at + 200);
    let parens = 0;
    do {
      if (text.charAt(at) === '(') parens++;
      else if (text.charAt(at) === ')') parens--;
      at++;
    } while (parens && at < limit);
    return nextCharacter(text, at) === '=';
  }
  return text.charAt(at) === '=' || text.charAt(at) === '.' || text.startsWith('->', at);
}

/** The variable of `do i = 1 to 3` or `loop x over y`, or the name after LABEL. */
const COUNTER = /^\s+(?:label\s+([\w@#$.!?]+)|([A-Za-z_@#$.!?][\w@#$.!?]*)(?:\s*=|\s+over\s))/i;
function counterOf(rest: string): string {
  const m = COUNTER.exec(rest);
  return (m?.[1] ?? m?.[2] ?? '').toUpperCase();
}
/** Nothing but a comment or a semicolon behind DO: a group that runs once, and no loop. */
const ONCE = /^\s*(?:\/\*.*?\*\/\s*)*(?:$|;|\/\*)/;

/** Finds the marks of one line. Both states are 0 at the start of a file. */
function scanLine(line: EditLine, tokenIn: number, stateIn: number, lang: HiliteLanguage): Info {
  const text = codeText(line.text, lang);
  if (line.kind !== 'data') return { line, tokenIn, tokenOut: tokenIn, stateIn, stateOut: stateIn, marks: NONE, calls: NO_CALLS, code: false, indent: 0, joins: false };
  const marks: Mark[] = [];
  const calls: string[] = [];
  const indent = text.length - text.trimStart().length;
  /** Up to here the line has nothing but ends. */
  let endsTo = indent;
  let tokenEnd = 0;
  const open = (kind: string, start: number, name = '', more?: More): void =>
    void marks.push({ role: 'open', kind, name, first: start === indent, indent, ...(more && { more }) });
  const end = (kind: string, start: number, name = '', more?: More): void => {
    const last = marks.at(-1);
    const first = start === indent || /^[\s})\];,]*$/.test(text.slice(endsTo, start));
    if (first) endsTo = tokenEnd;
    // A block on one line needs no line beside it, and most parentheses end here.
    if (last?.role === 'open' && last.kind === kind && kind !== 'DO' && (!name || last.name === name)) marks.pop();
    else marks.push({ role: 'end', kind, name, first, indent, ...(more && { more }) });
  };
  const branch = (kind: string): void => void marks.push({ role: 'branch', kind, name: '', first: false, indent });
  const word = (kind: string, name = ''): void => void marks.push({ role: 'word', kind, name, first: false, indent });
  let state = stateIn;
  let code = false;
  let lastToken = '';
  /** The last token is the second of two equal ones, as in `++`. */
  let twice = false;
  let visit: (token: string, start: number) => void = () => undefined;
  let atEnd = (): void => undefined;

  const braces = (token: string, start: number): void => {
    if (token === '{' || token === '(') open(token, start);
    else if (token === '}') end('{', start);
    else if (token === ')') end('(', start, '', { tight: true });
    // Ends what a `)` before it on this line has begun. See `head` in Matcher.
    else if (token === ';' && marks.at(-1)?.kind === '(') word(';');
  };

  switch (lang) {
    case 'C': {
      visit = braces;
      const directive = tokenIn ? null : DIRECTIVE.exec(text);
      if (directive) word(directive[1] ? '#if' : directive[2] ? '#else' : '#endif');
      break;
    }
    case 'GO':
      visit = (token, start) => {
        if (token === '{' && start > indent) open(token, start, '', { condition: true });
        else braces(token, start);
      };
      break;
    case 'JS': {
      // In JSX a line can begin with {value}. Only a brace alone on its line belongs to the line before.
      const alone = /^\s*\{\s*(?:\/[/*].*)?$/.test(text);
      visit = (token, start) => {
        if (token === '{' && start === indent && !alone) marks.push({ role: 'open', kind: '{', name: '', first: false, indent });
        else braces(token, start);
      };
      break;
    }
    case 'REXX': {
      // The state is a sum of these.
      const INSIDE = 1; // a clause
      const BODY = 2; // the clause is the one that THEN or ELSE runs
      const EXEC = 4; // up to END-EXEC, which needs no commas
      const WATCH = 8; // what follows the clause matters: ELSE, or code behind RETURN
      const TEST = 16; // the clause can have THEN
      const LEAVES = 32; // RETURN, EXIT or SIGNAL
      const endClause = (): void => {
        if (!(state & INSIDE)) return;
        if (state & LEAVES) word('LEAVES');
        if (state & BODY) word('RUN');
        state = state & (BODY | WATCH | LEAVES) ? WATCH : 0;
      };
      if (tokenIn === 0 && text.startsWith('::', indent)) word('::');
      visit = (token, start) => {
        const after = start + token.length;
        if (state & EXEC) {
          if (/^end$/i.test(token) && /^-exec(?!\w)/i.test(text.slice(after, after + 6))) state = (state & ~EXEC) | INSIDE;
          return;
        }
        if (token === ';') { endClause(); return; }
        if (token === ':') { state = 0; return; }
        const isWord = /^[A-Za-z_@#$]/.test(token) && text.charAt(start - 1) !== '.';
        const called = isWord && text.charAt(after) === '(';
        if (state & INSIDE) {
          if (called && !REXX_FUNCTIONS.has(token.toUpperCase())) calls.push(token.toUpperCase());
          if (!(state & TEST) || token.length !== 4 || token.toUpperCase() !== 'THEN' || !isWord || text.charAt(after) === '.' || nextCharacter(text, after) === '=') return;
          word('THEN');
          state = BODY;
          return;
        }
        // In "then ," the comma only says that the clause is on the next line.
        if (token === ',') return;
        const name = token.toUpperCase();
        const next = nextCharacter(text, after);
        if (isWord && next === ':') { marks.push({ role: 'word', kind: 'LABEL', name, first: start === indent, indent }); state = 0; return; }
        // A keyword with "=" behind it is a variable, and one with a period a stem.
        const keyword = isWord && next !== '=' && text.charAt(after) !== '.' ? name : '';
        const body = state & BODY;
        const watched = state & WATCH;
        const rest = keyword && text.slice(after, after + 80);
        state = INSIDE | body;
        switch (keyword) {
          case 'THEN': word('THEN'); state = BODY; return;
          case 'ELSE': word('ELSE'); state = BODY; return;
          case 'OTHERWISE': branch('DO'); state = 0; return;
          case 'WHEN': branch('DO'); state = INSIDE | TEST; return;
          case 'IF': open(STATEMENT, start); state = INSIDE | TEST; return;
          // LOOP is a keyword of Open Object Rexx.
          case 'DO': case 'LOOP': open('DO', start, counterOf(rest), { once: keyword === 'DO' && ONCE.test(rest) }); state = INSIDE; return;
          case 'SELECT': open('DO', start, counterOf(rest), { arms: true }); state = INSIDE; return;
          case 'END': {
            const counter = /^\s+([A-Za-z_@#$.!?][\w@#$.!?]*)/.exec(rest)?.[1]?.toUpperCase();
            end('DO', start, counter, counter ? { counter: true } : undefined);
            state = INSIDE | WATCH;
            return;
          }
          case 'RETURN': case 'EXIT': state |= LEAVES; return;
          case 'PROCEDURE': word('PROCEDURE'); return;
          case 'EXEC': if (/^\s+(?:SQL|CICS|DLI)(?!\w)/i.test(rest)) state |= EXEC; break;
          case 'CALL': {
            const m = /^\s+(?:ON\s+(\w+)(?:\s+NAME\s+(\S+))?|([\w@#$.!?]+))/i.exec(rest);
            const target = (m?.[2] ?? m?.[1] ?? m?.[3])?.toUpperCase();
            if (target) calls.push(target);
            break;
          }
          case 'SIGNAL': {
            const m = /^\s+(?:(ON|OFF)\s+(\w+)(?:\s+NAME\s+([\w@#$.!?]+))?|VALUE(?!\w)|([\w@#$.!?]+))/i.exec(rest);
            const target = (m?.[3] ?? m?.[2] ?? m?.[4])?.toUpperCase();
            if (target && m?.[1]?.toUpperCase() !== 'OFF') word('SIGNAL', target);
            if (!m?.[1]) { state |= LEAVES; return; }
            break;
          }
        }
        if (called && !REXX_FUNCTIONS.has(name)) calls.push(name);
        if (watched) word('OTHER');
      };
      // A clause ends with the line unless a comma continues it.
      atEnd = () => { if (lastToken !== ',' && !(state & EXEC)) endClause(); };
      break;
    }
    case 'PLI': {
      // The state is a sum of these, 64 for each open parenthesis (up to 255), and the labels.
      const INSIDE = 1; // a statement
      const ON = 2;
      const WHEN = 4;
      const END = 8; // END was the last word of the line before
      const BODY = 16; // the statement is the one that THEN or ELSE runs
      const WATCH = 32; // the next statement can be ELSE
      let parens = (state >> 6) & 255;
      let label = names[state >> 14] ?? '';
      let labelBefore = label !== '';
      let flags = state & 63;
      let preprocessor = '';
      let last = '';
      let ending = -1;
      const ended = (name: string): void => {
        if (ending >= 0) end(preprocessor + 'DO', ending, name);
        ending = -1;
      };
      /** Any statement that is no mark itself. */
      const other = (): void => {
        if (flags & WATCH) word('OTHER');
        flags = (flags & ~WATCH) | INSIDE;
      };
      visit = (token, start) => {
        const after = start + token.length;
        if (flags & END) {
          const named = /^[A-Z@#$_]/i.test(token) && nextCharacter(text, after) === ';';
          end('DO', indent, named ? token.toUpperCase() : '', { back: true });
          flags = named ? INSIDE | WATCH : WATCH;
          if (named) return;
        }
        if (token === ';') {
          ended('');
          if (flags & BODY) word('RUN');
          flags = flags & (BODY | WATCH) ? WATCH : 0;
          parens = 0;
          label = last = preprocessor = '';
          labelBefore = false;
          return;
        }
        if (token === '(') { parens++; return; }
        if (token === ')') {
          parens = Math.max(0, parens - 1);
          if (!parens && flags & WHEN) flags = 0;
          return;
        }
        if (parens) return;
        if (token === ':') { label = label && last ? `${label} ${last}` : last; last = ''; flags &= ~INSIDE; return; }
        if (token === '%' && !(flags & INSIDE)) { preprocessor = '%'; return; }
        const upper = token.toUpperCase();
        if (ending >= 0) { ended(/^[A-Z@#$_]/.test(upper) ? upper : ''); return; }
        if (flags & INSIDE && token.length !== 4 && token.length !== 5) return;
        // PL/I has no reserved words, so "DO = 1;" sets a variable.
        const keyword = PLI_WORDS.has(upper) && !isVariable(text, after) ? upper : '';
        if (keyword === 'THEN') {
          if (text.charAt(start - 1) !== '%') { word('THEN'); flags = BODY; }
          else flags = 0;
          preprocessor = '';
          return;
        }
        if (flags & INSIDE && !(flags & ON && keyword === 'BEGIN')) return;
        last = upper;
        switch (keyword) {
          case 'ELSE':
            if (preprocessor) flags = 0;
            else { word('ELSE'); flags = BODY; }
            preprocessor = '';
            return;
          case 'OTHERWISE': case 'OTHER': branch('DO'); flags = 0; return;
          case 'WHEN': branch('DO'); flags = INSIDE | WHEN; return;
          case 'IF':
            if (!preprocessor) open(STATEMENT, start, '', labelBefore ? { back: true } : undefined);
            label = '';
            flags = INSIDE;
            return;
          case 'DO': case 'SELECT': case 'BEGIN': case 'PROC': case 'PROCEDURE': case 'PACKAGE':
            open(preprocessor + 'DO', start, label, { back: labelBefore, arms: keyword === 'SELECT' });
            flags = INSIDE;
            return;
          case 'END': ending = start; flags = INSIDE | WATCH; return;
          case 'ON': other(); flags |= ON; return;
        }
        other();
      };
      atEnd = () => {
        // The label of END can be on the next line.
        const waits = ending >= 0 && !preprocessor;
        if (!waits) ended('');
        state = (waits ? END : flags) + 64 * Math.min(255, parens) + 16384 * nameId(label);
      };
      break;
    }
    case 'COBOL': {
      // The state: 1 inside EXEC, 2 after a PERFORM at the end of the line before, 4 with a count.
      let waiting = state & 6;
      visit = (token, start) => {
        const upper = token.toUpperCase();
        if (waiting) {
          const inline = waiting & 2 ? INLINE.test(text.slice(start)) : upper === 'TIMES';
          state = waiting = 0;
          if (inline) open('PERFORM', start, '', { back: true });
        }
        // The tokenizer gives 100-READ as 1, 0, 0, - and READ.
        if (token !== '.' && /[\w-]/.test(text.charAt(start - 1))) return;
        if (state & 1) {
          if (upper === 'END-EXEC') { state = 0; end('EXEC', start); }
        } else if (upper === '.') {
          if (/\S/.test(text.charAt(start + 1))) return;
          // A period ends every open statement.
          while (marks.length && marks.at(-1)?.role !== 'end') marks.pop();
          if (marks.at(-1)?.kind !== '.') end('.', start);
        } else if (upper === 'PERFORM') {
          const rest = text.slice(start + token.length);
          if (!rest.trim()) state |= 2;
          else if (INLINE.test(rest)) open(upper, start);
          else if (COUNT_ONLY.test(rest)) state |= 4;
        } else if (COBOL_OPEN.has(upper)) {
          open(upper, start, '', { arms: upper === 'EVALUATE', chained: upper === 'IF' && lastToken.toUpperCase() === 'ELSE' });
          if (upper === 'EXEC') state = 1;
        } else if (upper === 'ELSE') branch('IF');
        else if (upper === 'WHEN') branch('EVALUATE');
        else if (upper.startsWith('END-')) {
          const kind = upper.slice(4);
          if (kind === 'PERFORM' || COBOL_OPEN.has(kind)) end(kind, start);
        }
      };
      break;
    }
    case 'SH': {
      let named = false;
      let loop = false;
      visit = (token, start) => {
        if (token === 'for' || token === 'select') loop = true;
        else if (token === 'do') loop = false;
        else if (token === 'function') named = true;
        const brace = text.startsWith('{', start);
        // "for ((;;)) {" has a brace where other loops have "do".
        if (brace && loop && marks.at(-1)?.kind === 'loop' && /(?:\)\)|;)\s*$/.test(text.slice(0, start))) {
          const before = marks.pop();
          if (before) marks.push({ ...before, kind: '{' });
          loop = false;
          return;
        }
        // After "function name" a brace starts the function, though not where commands start.
        const key = token || (named && brace ? '{' : '');
        const opens = SHELL_OPEN[key];
        const closes = SHELL_CLOSE[key];
        if (opens) {
          // "if)" and "if|while)" are patterns of case.
          if (!/[|)]/.test(nextCharacter(text, start + key.length))) open(opens, start, '', { chained: key === 'if' && lastToken === 'else' });
        } else if (key === 'else' || key === 'elif') branch('if');
        else if (closes && (token !== '}' || /^$|[\s;&|()]/.test(text.charAt(start - 1)))) {
          // The `}` of "${A-"${B}"}" is no word of its own.
          // "done)" is the end of a subshell, or a pattern of case.
          PATTERN.lastIndex = start + key.length;
          end(closes, start, '', PATTERN.test(text) ? { tight: true } : undefined);
        }
      };
      break;
    }
    case 'HTML': {
      // The state is the name of the open tag, for "/>".
      visit = (token, start) => {
        if (/^<[a-z]/i.test(token)) {
          const name = token.slice(1).toLowerCase();
          state = VOID.has(name) ? 0 : nameId(name);
          if (state) open(`<${name}`, start);
        } else if (token.startsWith('</')) {
          state = 0;
          const name = token.slice(2).toLowerCase();
          if (!VOID.has(name)) end(`<${name}`, start);
        } else if (token === '>') state = 0;
        else if (token === '/' && state && text.charAt(start + 1) === '>') end(`<${names[state] ?? ''}`, start);
        else if (!state) braces(token, start);
      };
      break;
    }
    case 'JCL': {
      const operation = /^\/\/(?!\*)\S*\s+(PROC|PEND|IF|ELSE|ENDIF)(?!\S)/.exec(text)?.[1];
      if (operation === 'PROC' || operation === 'IF') open(operation, 0);
      else if (operation === 'ELSE') branch('IF');
      else if (operation) end(operation === 'PEND' ? 'PROC' : 'IF', 0);
      return { line, tokenIn, tokenOut: 0, stateIn, stateOut: 0, marks: marks.length ? marks : NONE, calls: NO_CALLS, code: true, indent: 0, joins: false };
    }
  }
  const tokenOut = tokenizeLine(text, tokenIn, lang, [], (token, start) => {
    tokenEnd = start + token.length;
    visit(token, start);
    code = true;
    twice = token === lastToken && token.length === 1 && text.charAt(start - 1) === token;
    lastToken = token;
  });
  if (code) atEnd();
  let joins = !/^[;{},([]?$/.test(lastToken);
  // A line of Go without { is a whole statement, unless an operator follows that is not ++ or --.
  if (lang === 'GO') joins = /^[-+*/%=!<>&|^]$/.test(lastToken) && !(twice && /[-+]/.test(lastToken));
  else if ((lang === 'C' && /^\s*#/.test(text))) joins = false;
  if (lang === 'HTML') code ||= indent < text.length;
  if (lang === 'SH') {
    code ||= /^\s*[^\s#]/.test(text);
    joins = /^\s*function\s+\S+\s*$|\(\s*\)\s*$/.test(text);
  }
  return { line, tokenIn, tokenOut, stateIn, stateOut: state, marks: marks.length ? marks : NONE, calls: calls.length ? calls : NO_CALLS, code, indent, joins };
}

/** Where an IF without an end of its own stands. */
const enum Phase { Test, Then, Done, Else }

interface Open {
  readonly kind: string;
  readonly name: string;
  readonly start: number;
  /** The line of the mark itself. */
  readonly line: number;
  /** Indentation of the line with the mark, and of the line where the block begins. */
  readonly indent: number;
  readonly startIndent: number;
  /** Goes up with each block. */
  readonly serial: number;
  readonly arms: boolean;
  readonly once: boolean;
  /** All its parts that have ended leave the routine: the statement after THEN, or those after each WHEN. */
  leaves: boolean;
  /** The block that has the line of this one: the IF before ELSE IF, or the one around THEN DO. */
  readonly shownBy: Open | undefined;
  readonly branches: number[];
  phase: Phase;
  /** The line where the statement after THEN has ended. */
  thenEnd: number;
  /** An end that could be its own did not line up with it. */
  doubt: boolean;
}
interface Range { readonly start: number; end: number; readonly branches: readonly number[] }

/** The line before `index` with code on it, or -1. Blank lines and comments in between do not count. */
function codeBefore(infos: readonly Info[], index: number, limit = 50): number {
  for (let i = index - 1; i >= 0 && i >= index - limit; i--) if (infos[i]?.code) return i;
  return -1;
}

/** The line after `index` with code on it, or -1. */
function codeAfter(infos: readonly Info[], index: number): number {
  for (let i = index + 1; i < infos.length && i <= index + 50; i++) if (infos[i]?.code) return i;
  return -1;
}

const indentOf = (info: Info | undefined): number => info?.indent ?? 0;

/**
 * The blocks that are open, the innermost one last. For each kind, label and indentation it
 * knows the places in the stack, because a file with thousands of open blocks must not be
 * searched at each end.
 */
class Stack {
  readonly items: Open[] = [];
  private readonly places = new Map<string, number[]>();
  /** The places to take the last entry from when a block goes. */
  private readonly used: number[][][] = [];

  /** Places by indentation take time, and only a file with trouble needs them. */
  constructor(private readonly byIndent: boolean) {}

  get top(): Open | undefined { return this.items.at(-1); }

  push(o: Open): void {
    const at = this.items.push(o) - 1;
    const used: number[][] = [];
    const add = (key: string): void => {
      let places = this.places.get(key);
      if (!places) this.places.set(key, places = []);
      places.push(at);
      used.push(places);
    };
    add(o.kind);
    if (this.byIndent && !OPTIONAL.has(o.kind)) {
      add(`${o.kind} ${o.indent}`);
      if (o.startIndent !== o.indent) add(`${o.kind} ${o.startIndent}`);
    }
    if (o.name) for (const name of new Set(o.name.split(' '))) add(`${o.kind}:${name}`);
    this.used.push(used);
  }

  pop(): Open | undefined {
    for (const places of this.used.pop() ?? []) places.pop();
    return this.items.pop();
  }

  replace(items: readonly Open[]): void {
    while (this.items.length) this.pop();
    for (const o of items) this.push(o);
  }

  /** Place of the innermost block of a kind, of those with a label or on a line with this indentation. */
  find(kind: string): number { return this.places.get(kind)?.at(-1) ?? -1; }
  findNamed(kind: string, name: string): number { return this.find(`${kind}:${name}`); }
  findIndented(kind: string, indent: number): number { return this.find(`${kind} ${indent}`); }
}

/** One #if in C: the open blocks before it, and after its first branch once #else has come. */
interface Choice {
  readonly before: readonly Open[];
  readonly serial: number;
  /** Too many blocks were open to keep them. */
  readonly skipped: boolean;
  first?: readonly Open[];
}
/** With more open blocks than this, the branches of #if are not told apart. */
const MAX_CHOICE_DEPTH = 1000;

/** What the labels of a REXX program are, as the whole program shows it. */
interface References {
  readonly calls: ReadonlySet<string>;
  /** The first line with a SIGNAL to each label. */
  readonly signals: ReadonlyMap<string, number>;
}
function referencesOf(infos: readonly Info[]): References {
  const calls = new Set<string>();
  const signals = new Map<string, number>();
  infos.forEach((info, i) => {
    for (const name of info.calls) calls.add(name);
    for (const m of info.marks) if (m.kind === 'SIGNAL' && !signals.has(m.name)) signals.set(m.name, i);
  });
  return { calls, signals };
}

/**
 * Connects the marks of all lines. A block that has no end is left out: nothing in the text
 * tells where it ends.
 *
 * While the user types, a block is often open for a moment, and the end of the block around it
 * then seems to be its own. Or an end too many closes the block around it. The indentation
 * shows what was meant, so from line `guided` on an end belongs only to a block that it lines
 * up with, and otherwise to none: no line is better than a wrong one. `trouble` is where the
 * outermost block begins in which something does not match. The first pass runs without this
 * rule, and complete programs never depend on their indentation.
 */
function match(infos: readonly Info[], guided: number, references: References): { found: Range[]; trouble: number } {
  const matcher = new Matcher(infos, guided, references);
  for (let i = 0; i < infos.length; i++) {
    const marks = infos[i]?.marks;
    if (marks?.length) matcher.line(i, marks);
  }
  matcher.finish(infos.length);
  return matcher;
}

class Matcher {
  readonly found: Range[] = [];
  trouble = Infinity;
  private readonly stack: Stack;
  /** Lines that continue a statement, such as `) {`, and the line where the statement begins. */
  private readonly heads = new Map<number, number>();
  private lastBrace = -1;
  /** Where a block on this line begins: before it when the line continues a statement. */
  private head = 0;
  private serial = 0;
  /** The outermost blocks that have ended. */
  private readonly outermost: { readonly start: number; readonly indent: number }[] = [];
  private readonly choices: Choice[] = [];
  /** Blocks up to this serial number were open before an #else: only the first branch can end them. */
  private settled = -1;
  /** The first line of the REXX routine that is open. */
  private routine: number | undefined;
  /**
   * The line of the last statement when the program never goes on behind it: a RETURN, EXIT
   * or SIGNAL, or an IF or SELECT in which every part ends with one. Otherwise -1.
   */
  private leftAt = -1;

  constructor(private readonly infos: readonly Info[], private readonly guided: number, private readonly references: References) {
    this.stack = new Stack(guided < Infinity);
  }

  line(index: number, marks: readonly Mark[]): void {
    this.head = index;
    for (const m of marks) {
      if (m.role === 'open') this.open(m, index);
      else if (m.role === 'branch') this.branch(m, index);
      else if (m.role === 'word') this.word(m, index, marks);
      else if (m.kind === '.') this.endSentence(index);
      else this.close(m, index);
    }
    if (this.head !== index) this.heads.set(index, this.head);
  }

  /** The program or a part of it ends before this line: blocks that are still open have no end. */
  finish(index: number): void {
    this.settle();
    this.drop(0);
    this.endRoutine(index, true);
  }

  private word(m: Mark, index: number, marks: readonly Mark[]): void {
    const { top } = this.stack;
    switch (m.kind) {
      case ';': this.head = index; break;
      case '#if': case '#else': case '#endif': this.choice(m.kind); break;
      case 'THEN': this.leftAt = -1; if (top?.kind === STATEMENT && top.phase === Phase.Test) top.phase = Phase.Then; break;
      case 'ELSE': this.otherwise(index); break;
      case 'RUN': this.completed(index); break;
      case 'OTHER': this.settle(); this.leftAt = -1; break;
      case 'LEAVES': this.settle(); this.leftAt = index; break;
      case 'LABEL': this.label(m, index, marks); break;
      case '::': this.finish(index); break;
    }
  }

  // ------------------------------------------------- IF without an end of its own

  /** Adds the block of an IF, unless it is part of the one before: ELSE IF is no new level. */
  private statement(o: Open, end: number): void {
    if (!o.shownBy && end > o.start && o.serial > this.settled) this.found.push({ start: o.start, end, branches: o.branches });
  }

  /** A statement has ended here. It can be all that an IF has waited for, and that IF the end of another. */
  private completed(index: number): void {
    for (let o = this.stack.top; o?.kind === STATEMENT; o = this.stack.top) {
      if (o.phase === Phase.Then) { o.phase = Phase.Done; o.thenEnd = index; o.leaves = this.leftAt >= 0; this.leftAt = -1; return; }
      if (o.phase !== Phase.Else) return;
      if (!o.leaves) this.leftAt = -1;
      this.stack.pop();
      this.statement(o, index);
    }
  }

  /** A statement other than ELSE begins, so an IF whose THEN has run is complete. One without THEN shows nothing. */
  private settle(): void {
    for (let o = this.stack.top; o?.kind === STATEMENT; o = this.stack.top) {
      if (o.phase === Phase.Then || o.phase === Phase.Else) return;
      this.leftAt = -1;
      this.stack.pop();
      if (o.phase === Phase.Done) {
        this.statement(o, o.thenEnd);
        this.completed(o.thenEnd);
      } else while (this.stack.top?.kind === STATEMENT) this.stack.pop();
    }
  }

  /** ELSE belongs to the innermost IF whose THEN has run. */
  private otherwise(index: number): void {
    this.leftAt = -1;
    const o = this.stack.top;
    if (o?.kind !== STATEMENT) return;
    if (o.phase !== Phase.Done) { while (this.stack.top?.kind === STATEMENT) this.stack.pop(); return; }
    o.phase = Phase.Else;
    (o.shownBy ?? o).branches.push(index);
  }

  // ------------------------------------------------------------ REXX routines

  /**
   * A label begins a routine when PROCEDURE follows, when something calls it, or behind code
   * that cannot run into it. One that a SIGNAL above the routine goes to is at least no part of
   * it. One without all that can be the start of a loop.
   */
  private label(m: Mark, index: number, marks: readonly Mark[]): void {
    this.settle();
    const own = marks.findIndex((x) => x === m);
    const next = marks[own + 1] ?? (marks.length === own + 1 ? this.infos[codeAfter(this.infos, index)]?.marks[0] : undefined);
    const procedure = next?.kind === 'PROCEDURE';
    if (!procedure && !this.references.calls.has(m.name)) {
      // In a DO that has lost its END, the label is further to the left than the code in it.
      const outer = this.stack.items[0];
      const free = this.leftAt >= 0 || (this.routine === undefined && codeBefore(this.infos, index, index) < 0);
      const foreign = (this.references.signals.get(m.name) ?? Infinity) < (this.routine ?? 0);
      if ((outer && m.indent > outer.startIndent) || !(free || foreign)) { this.leftAt = -1; return; }
    }
    // A routine cannot begin inside a DO, so a DO that is still open here has lost its END.
    this.drop(0);
    this.endRoutine(index, procedure);
    this.routine = index;
  }

  /**
   * The routine ends at the RETURN that always runs. One that leaves in other ways ends with
   * its last line, if `alone`: nothing can run from there into what follows.
   */
  private endRoutine(index: number, alone: boolean): void {
    const start = this.routine ?? index;
    const end = this.leftAt >= 0 ? this.leftAt : alone ? codeBefore(this.infos, index, index) : -1;
    if (end > start) {
      this.found.push({ start, end, branches: NO_BRANCHES });
      this.outermost.push({ start, indent: indentOf(this.infos[start]) });
    }
    this.routine = undefined;
    this.leftAt = -1;
  }

  // ---------------------------------------------------------- blocks with an end

  /**
   * Each branch of an #if starts with the same open blocks, and the first one decides which
   * are open after it. So `{` or `}` in both branches counts once.
   */
  private choice(kind: string): void {
    const { items } = this.stack;
    const c = this.choices.at(-1);
    if (kind === '#if') {
      const skipped = items.length > MAX_CHOICE_DEPTH;
      this.choices.push({ before: skipped ? [] : items.slice(), serial: this.serial, skipped });
    } else if (c && !c.skipped && kind === '#else') {
      c.first ??= items.slice();
      this.stack.replace(c.before);
    } else if (c && kind === '#endif') {
      if (c.first) this.stack.replace(c.first);
      this.choices.pop();
    }
    this.settled = this.choices.findLast((x) => x.first)?.serial ?? -1;
  }

  private suspect(start: number): void {
    this.trouble = Math.min(this.trouble, this.routine ?? start);
  }

  /** Forgets the innermost blocks down to `from`: they have no end. */
  private drop(from: number): void {
    const outer = this.stack.items[0];
    while (this.stack.items.length > from) {
      const o = this.stack.pop();
      if (o && outer && !OPTIONAL.has(o.kind)) this.suspect(outer.start);
    }
  }

  /** Ends the innermost blocks down to `from`. Those inside count only if they line up with the end. */
  private end(from: number, index: number, indent = -1): void {
    while (this.stack.items.length > from) {
      const o = this.stack.pop();
      if (!o || o.kind === '(') continue;
      const inner = this.stack.items.length > from;
      if (index > o.start && !o.shownBy && o.serial > this.settled && !(inner && (o.doubt || (indent >= 0 && o.startIndent !== indent)))) {
        // WHEN has a mark only when there is more to see than a table with one line for each.
        const table = o.arms && o.branches.every((b, i) => (o.branches[i + 1] ?? index) - b === 1);
        this.found.push({ start: o.start, end: index, branches: table ? NO_BRANCHES : o.branches });
      }
      if (!this.stack.items.length) this.outermost.push({ start: o.start, indent: o.startIndent });
    }
  }

  private branch(m: Mark, index: number): void {
    this.settle();
    const left = this.leftAt >= 0;
    this.leftAt = -1;
    const o = this.stack.items[this.stack.find(m.kind)];
    // WHEN can also be part of something that is no block, such as an unfinished SELECT.
    if (!o || (m.kind === 'DO' && (o !== this.stack.top || !o.arms))) return;
    if (o.branches.length && !left) o.leaves = false;
    (o.shownBy ?? o).branches.push(index);
  }

  private open(m: Mark, index: number): void {
    this.settle();
    this.leftAt = -1;
    let start = this.head;
    if (m.more?.back || (m.kind === '{' && m.first)) {
      const before = codeBefore(this.infos, index);
      if (before >= 0 && (m.more?.back || this.infos[before]?.joins)) start = this.heads.get(before) ?? before;
      // Indented lines between an `if` and its brace, such as `&& b`, continue the condition.
      for (let i = start; !m.more?.back && i >= 0 && i > start - 10 && this.infos[i]?.joins; i = codeBefore(this.infos, i)) {
        const indent = indentOf(this.infos[i]);
        if (indent <= m.indent) { if (indent === m.indent) start = i; break; }
        if (this.infos[i]?.marks.length) break;
      }
    }
    if (m.more?.condition) {
      // "if a &&" on one line and "b {" on the next: the block begins at the if.
      let at = start;
      for (let i = codeBefore(this.infos, at); i >= 0 && i > start - 20 && this.infos[i]?.joins; i = codeBefore(this.infos, at)) at = this.heads.get(i) ?? i;
      if (at < start && CONDITION.test(this.infos[at]?.line.text ?? '')) start = at;
    }
    if (m.kind === '{' && CONTINUES.test(this.infos[start]?.line.text ?? '')) {
      // With `else` on a line of its own the block before goes on to it, as it does in `} else {`.
      const before = this.found.at(-1);
      if (before && before.end < start && before.end === this.lastBrace && before.end === codeBefore(this.infos, start)) before.end = start;
    }
    const { top } = this.stack;
    let shownBy: Open | undefined;
    let startIndent = start === index ? m.indent : indentOf(this.infos[start]);
    if (top?.kind === STATEMENT) {
      // THEN DO and ELSE IF go on with the line of the IF. SELECT has parts of its own.
      if (m.kind === STATEMENT ? top.phase === Phase.Else : !m.more?.arms) {
        shownBy = top.shownBy ?? top;
        if (m.kind !== STATEMENT) startIndent = top.indent;
      }
    } else if (m.more?.chained && top?.kind === m.kind) shownBy = top.shownBy ?? top;
    this.stack.push({
      kind: m.kind, name: m.name, start, line: index, indent: m.indent, startIndent, serial: ++this.serial,
      arms: !!m.more?.arms, once: !!m.more?.once, leaves: !!m.more?.arms, shownBy, branches: [], phase: Phase.Test, thenEnd: -1, doubt: false,
    });
  }

  /** A period in COBOL ends all statements, though PERFORM and EXEC need an end of their own. */
  private endSentence(index: number): void {
    const { items } = this.stack;
    const ends = (o: Open): boolean => o.kind === 'IF' || o.kind === 'EVALUATE';
    if (items[0] && items.some((o) => !ends(o) && !OPTIONAL.has(o.kind))) this.suspect(items[0].start);
    if (!items.every(ends)) this.stack.replace(items.filter(ends));
    this.end(0, index);
  }

  /** The innermost block that an end can belong to, or undefined. */
  private partner(m: Mark, index: number): number {
    const { stack } = this;
    if (m.name) return stack.findNamed(m.kind, m.name);
    const at = stack.find(m.kind);
    if (m.more?.tight && at !== stack.items.length - 1) return -1;
    const o = stack.items[at];
    if (!o || index < this.guided || OPTIONAL.has(m.kind)) return at;
    if (m.first) return stack.findIndented(m.kind, m.indent);
    // An end behind other text, as in `y(); }`, is on a line of the block itself, and such
    // lines have the indentation of the first one.
    const body = codeAfter(this.infos, o.line);
    return o.line === index || o.indent === m.indent || (body >= 0 && indentOf(this.infos[body]) === m.indent) ? at : -1;
  }

  private close(mark: Mark, index: number): void {
    const { stack, outermost } = this;
    this.settle();
    const left = this.leftAt >= 0;
    this.leftAt = -1;
    let m = mark;
    if (m.more?.back) {
      index = Math.max(0, codeBefore(this.infos, index));
      m = { ...m, indent: indentOf(this.infos[index]), first: true };
    }
    const at = this.partner(m, index);
    const o = stack.items[at];
    if (!o) {
      if (m.more?.tight || OPTIONAL.has(m.kind)) return;
      // An end too many. It shows up late: an earlier one has ended the block that this one
      // was meant for. So the trouble begins with a block that is not further to the right.
      while (outermost.length > 1 && (outermost.at(-1)?.indent ?? 0) > m.indent) outermost.pop();
      this.suspect(stack.items[0]?.start ?? outermost.at(-1)?.start ?? index);
      if (stack.top) stack.top.doubt = true;
      return;
    }
    if (m.kind === '(') {
      stack.pop();
      // What follows `)` continues the statement with the `(`, unless a function between them
      // was the point of it, as in `foo(() => {` ... `}).then(() => {`.
      if (this.lastBrace <= o.start) this.head = o.start;
      return;
    }
    if (!m.name || m.more?.counter) this.drop(at + 1);
    else if (stack.items[0] && stack.items.some((x, i) => i > at && !OPTIONAL.has(x.kind))) this.suspect(stack.items[0].start);
    // In PL/I, END with a label also ends the blocks inside. More often one of them has lost
    // its own END, so the indentation has to agree.
    this.end(at, index, m.name ? m.indent : -1);
    // A SELECT without OTHERWISE never goes on when nothing fits: that is an error.
    if (left && (o.once || (o.arms && o.leaves && o.branches.length))) this.leftAt = index;
    if (m.kind === '{') this.lastBrace = index;
    this.completed(index);
  }
}
const NO_BRANCHES: readonly number[] = [];

/** Gives each block the lowest level that is free beside it. Two blocks on the same lines need only one. */
function arrange(found: Range[]): Block[] {
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Block[] = [];
  const ends: number[] = [];
  for (const { start, end, branches } of found) {
    const last = out.at(-1);
    if (last?.start === start && last.end === end) {
      if (branches.length) out[out.length - 1] = { ...last, branches: last.branches.length ? [...last.branches, ...branches].sort((a, b) => a - b) : branches };
      continue;
    }
    while (ends.length && (ends.at(-1) ?? 0) <= start) ends.pop();
    out.push({ start, end, level: ends.length, branches });
    ends.push(end);
  }
  return out;
}

const sameMarks = (a: Info, b: Info): boolean => a.code === b.code && a.joins === b.joins && (a.indent === b.indent || !a.code)
  && a.marks.length === b.marks.length && a.calls.length === b.calls.length && a.calls.every((name, i) => name === b.calls[i])
  && a.marks.every((m, i) => {
    const n = b.marks[i];
    return n && m.role === n.role && m.kind === n.kind && m.name === n.name && m.first === n.first && m.indent === n.indent
      && !m.more?.back === !n.more?.back && !m.more?.tight === !n.more?.tight && !m.more?.arms === !n.more?.arms && !m.more?.once === !n.more?.once && !m.more?.counter === !n.more?.counter && !m.more?.chained === !n.more?.chained;
  });

/**
 * Keeps the blocks of a file up to date. After a change only the changed lines are read
 * again, and the marks are connected again only when they are no longer the same. The whole
 * file counts, because a block can begin far above the screen.
 */
export class BlockFinder {
  /** In ascending order of their first line. */
  blocks: readonly Block[] = [];
  /** How many blocks are inside each other at most. */
  depth = 0;
  /** Every block that needs an end has one, and the other way round. */
  complete = true;
  private infos: Info[] = [];
  private lang: HiliteLanguage = 'OFF';
  private version = -1;

  /** `version` is that of the store, which tells cheaply that nothing has changed. */
  update(lines: readonly EditLine[], version: number, lang: HiliteLanguage): void {
    if (lang !== this.lang) { this.clear(); this.lang = lang; }
    else if (version === this.version) return;
    this.version = version;
    if (this.read(lines)) this.connect();
  }

  /** Frees everything that is known about the file. */
  clear(): void {
    this.infos = [];
    this.blocks = [];
    this.depth = 0;
    this.complete = true;
    this.lang = 'OFF';
    this.version = -1;
  }

  /** Reads the lines that are new or have another state before them. Returns whether blocks can differ. */
  private read(lines: readonly EditLine[]): boolean {
    const old = this.infos;
    const common = Math.min(old.length, lines.length);
    let first = 0;
    while (first < common && old[first]?.line === lines[first]) first++;
    let same = 0;
    while (same < common - first && old[old.length - 1 - same]?.line === lines[lines.length - 1 - same]) same++;
    const added = lines.length - old.length;
    let changed = added !== 0;
    const fresh: Info[] = [];
    let token = old[first - 1]?.tokenOut ?? 0;
    let state = old[first - 1]?.stateOut ?? 0;
    let i = first;
    for (; i < lines.length; i++) {
      const line = lines[i]!;
      const kept = i >= lines.length - same;
      const before = kept ? old[i - added] : added ? undefined : old[i];
      const sameStart = before?.tokenIn === token && before.stateIn === state;
      // From here on nothing can differ.
      if (kept && sameStart) break;
      const info = before && sameStart && before.line.text === line.text && before.line.kind === line.kind
        ? { ...before, line } : scanLine(line, token, state, this.lang);
      changed ||= !before || !sameMarks(before, info);
      fresh.push(info);
      token = info.tokenOut;
      state = info.stateOut;
    }
    if (added) this.infos = old.slice(0, first).concat(fresh, old.slice(i - added));
    else fresh.forEach((info, k) => { old[first + k] = info; });
    return changed;
  }

  private connect(): void {
    const references = this.lang === 'REXX' ? referencesOf(this.infos) : { calls: new Set<string>(), signals: new Map<string, number>() };
    const { found, trouble } = match(this.infos, Infinity, references);
    this.blocks = arrange(trouble < Infinity ? match(this.infos, trouble, references).found : found);
    this.complete = trouble === Infinity;
    this.depth = this.blocks.reduce((d, b) => Math.max(d, b.level + 1), 0);
  }
}

/** Binary search, because a block can have thousands of parts. */
function includes(sorted: readonly number[], wanted: number): boolean {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const value = sorted[middle] ?? 0;
    if (value === wanted) return true;
    if (value < wanted) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

/** Lines of the file that one screen row stands for: more than one for excluded lines. */
export interface RowLines { readonly first: number; readonly last: number }

/**
 * The lines beside each row, one character for each of `width` levels. A block that begins
 * above the screen or ends below it goes on to the edge, and one that is hidden as a whole
 * among excluded lines does not show. Where blocks are deeper than `width`, the line of the
 * last level is double.
 */
export function blockLines(blocks: readonly Block[], rows: readonly (RowLines | undefined)[], width: number): string[][] {
  // Bits: 1 a line goes up, 2 a line goes down, 4 both are the same line, 8 another part of the block begins,
  // 16 there are deeper blocks.
  const bits = rows.map(() => new Array<number>(width).fill(0));
  const shown = rows.filter((r) => r !== undefined);
  const first = shown[0]?.first ?? 0;
  const last = shown.at(-1)?.last ?? -1;
  for (const b of blocks) {
    if (b.start > last) break;
    if (b.end < first || !width) continue;
    const level = Math.min(b.level, width - 1);
    const deeper = b.level >= width;
    rows.forEach((row, i) => {
      if (!row || row.first > b.end || row.last < b.start) return;
      const up = b.start < row.first;
      const down = b.end > row.last;
      if (deeper) { if (up || down) bits[i]![level]! |= 16; return; }
      bits[i]![level]! |= up && down ? 4 : up ? 1 : down ? 2 : 0;
      if (up && down && b.branches.length && row.first === row.last && includes(b.branches, row.first)) bits[i]![level]! |= 8;
    });
  }
  return bits.map((row) => row.map((b) => (b & 8 || (b & 3) === 3 ? '├' : b & 4 ? (b & 16 ? '║' : '│') : b & 2 ? '┌' : b & 1 ? '└' : ' ')));
}
