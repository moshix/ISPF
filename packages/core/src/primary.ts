import { hasBlocks } from './blocks.ts';
import { compare } from './compare.ts';
import { FuzzyMatcher, fuzzyMatcher } from './fuzzy.ts';
import { destinationIndex } from './linecmd.ts';
import { hiliteLanguage } from './hilite.ts';
import { numberFormat, numberOff, numberOn, unnumber, type NumberFormat } from './numbers.ts';
import { PICK, type MovedText } from './picked.ts';
import { profileLines, profileTabSize } from './profile.ts';
import {
  CommandError, compile, nextHit, previousHit, replaceHit, replacement,
  type Columns, type Context, type Direction, type Hit, type LetterCase, type SearchString, type StringType,
} from './search.ts';
import type { EditSession, FindState } from './session.ts';
import { splitAtBounds } from './text.ts';
import type { EditLine } from './store.ts';
import { MAX_TAB_SIZE, setTabSize } from './width.ts';

export interface Token {
  readonly text: string;
  readonly quoted: boolean;
  readonly type: StringType;
}

const TYPES = /^(RC|[CTXPR])$/i;

/** Splits operands on blanks and commas. Quoted strings may carry a type before or after. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (/[\s,]/.test(text.charAt(i))) { i++; continue; }
    const open = /^(RC|[CTXPR])?(['"])/i.exec(text.slice(i, i + 3));
    if (open) {
      const q = open[2]!;
      const start = i + open[0].length;
      let type = open[1]?.toUpperCase() ?? '';
      // The closing quote is the first one followed by a delimiter or a type letter.
      let end = start;
      let after = '';
      for (; end < text.length; end++) {
        if (text.charAt(end) !== q) continue;
        const m = /^(RC|[CTXPR])?(?=[\s,]|$)/i.exec(text.slice(end + 1, end + 4));
        if (m) { after = m[1] ?? ''; break; }
      }
      if (end >= text.length) throw new CommandError('Unmatched quote', `The string that starts with ${q} has no closing quote`);
      if (after && !type) type = after.toUpperCase();
      out.push({ text: text.slice(start, end), quoted: true, type: TYPES.test(type) ? (type as StringType) : 'plain' });
      i = end + 1 + after.length;
      continue;
    }
    const word = /^[^\s,]+/.exec(text.slice(i))?.[0] ?? '';
    out.push({ text: word, quoted: false, type: 'plain' });
    i += word.length;
  }
  return out;
}

/** Splits stacked commands. Unlike ISPF, a delimiter inside quotes is kept as text. */
export function splitCommands(text: string, delimiter: string): string[] {
  if (!delimiter) return [text];
  const out: string[] = [];
  let quote = '';
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"') {
      if (/(^|[\s,]|[\s,][CTXPR]|[\s,]RC)$/i.test(current) && text.indexOf(ch, i + 1) > 0) quote = ch;
    } else if (ch === delimiter) {
      // A question to the AI is free text. Its second part must never run as a command.
      if (/^\s*AI\s+\S/i.test(current)) return [...out, text.slice(i - current.length)].map((c) => c.trim()).filter(Boolean);
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out.map((c) => c.trim()).filter(Boolean);
}

const ALIASES: Readonly<Record<string, string>> = {
  F: 'FIND', C: 'CHANGE', CHA: 'CHANGE', CHG: 'CHANGE', X: 'EXCLUDE', EX: 'EXCLUDE', EXC: 'EXCLUDE', EXCLUDED: 'EXCLUDE',
  L: 'LOCATE', LOC: 'LOCATE', RES: 'RESET', DEL: 'DELETE', PR: 'PROFILE', PRO: 'PROFILE', PROF: 'PROFILE',
  BOUND: 'BOUNDS', BNDS: 'BOUNDS', BND: 'BOUNDS', TAB: 'TABS', HI: 'HILITE', HILIGHT: 'HILITE', NULL: 'NULLS', NUL: 'NULLS', COL: 'COLS',
  CRE: 'CREATE', REP: 'REPLACE', REPL: 'REPLACE', CAN: 'CANCEL', REC: 'RECOVERY', SUB: 'SUBMIT', NUM: 'NUMBER', REN: 'RENUM', SETU: 'SETUNDO', DEF: 'DEFINE',
  NUMB: 'NUMBER', NONUMBR: 'NONUMBER', NONUMB: 'NONUMBER', NONUM: 'NONUMBER', UNNUMB: 'UNNUMBER', UNNUM: 'UNNUMBER', UNN: 'UNNUMBER',
};
const DIRECTIONS = new Set(['NEXT', 'PREV', 'FIRST', 'LAST', 'ALL']);
const CONTEXTS: Readonly<Record<string, Context>> = {
  CHARS: 'CHARS', CHAR: 'CHARS', PREFIX: 'PREFIX', PRE: 'PREFIX', SUFFIX: 'SUFFIX', SUF: 'SUFFIX', WORD: 'WORD',
};
const LATER = new Set(['EDIT', 'VIEW', 'BROWSE', 'MODEL', 'NOTES', 'EDITSET']);
/** Commands that the application handles through the host. */
const APPLICATION = new Set(['RETURN', 'THEME', 'KEYS', 'RECOVER', 'SPLIT', 'SWAP', 'START', 'AI']);
const IGNORED = new Set(['PACK', 'LEVEL', 'VERSION', 'STATS', 'AUTOLIST', 'NOTE', 'SETUNDO', 'SOURCE', 'LF']);

type Handler = (s: EditSession, args: string, tokens: readonly Token[]) => Promise<number> | number;

export async function executePrimary(s: EditSession, command: string, builtinOnly = false): Promise<number> {
  s.compiled = compiledFind;
  const m = /^(\S+)\s*([^]*)$/.exec(command.trim());
  if (!m) return 0;
  let verb = (m[1] ?? '').toUpperCase();
  const args = (m[2] ?? '').trimEnd();
  if (verb === 'BUILTIN') return executePrimary(s, args, true);
  // Unlike the other commands of the application, AI sends data away: DEFINE can turn it off or put a macro in its place.
  const own = verb === 'AI' && !builtinOnly && s.definitions.get(verb)?.length;
  const outside = own ? undefined : await s.host.command?.(s, verb, args);
  if (outside !== undefined) return outside;
  let macroOnly = verb.startsWith('%');
  if (macroOnly) verb = verb.slice(1);
  if (!builtinOnly) {
    // DEFINE can stand in front of any command name; an alias leads to its target.
    for (let i = 0; i < 10; i++) {
      const d = s.definitions.get(verb)?.at(-1);
      if (!d) break;
      if (d.kind === 'NOP') return 0;
      if (d.kind === 'DISABLED') throw new CommandError('Command disabled', `${verb} has been disabled by DEFINE`);
      if (d.kind === 'MACRO') { macroOnly = true; verb = d.target; break; }
      verb = d.target;
    }
  }
  if (!macroOnly) {
    const name = ALIASES[verb] ?? verb;
    const handler = HANDLERS[name];
    if (handler) return handler(s, args, ['MACRO', 'DEFINE'].includes(name) ? [] : tokenize(args));
    if (IGNORED.has(name)) return 0;
    if (LATER.has(name)) throw new CommandError('Not available yet', `${name} is planned for a later release`);
  }
  if (!builtinOnly) {
    const rc = await s.host.runMacro(s, verb, args);
    if (rc !== undefined) return rc;
  }
  throw new CommandError('Invalid command', `"${verb}" is not an edit command or a macro in the macro library`);
}

/**
 * The built-in command that `command` runs, and its operands, after BUILTIN, DEFINE and abbreviations.
 * Undefined for a name that must be a macro. Any other name that is no command is given as it is.
 */
export function builtInCommand(s: EditSession, command: string): { readonly name: string; readonly args: string } | undefined {
  let text = command.trim();
  let builtinOnly = false;
  let verb = '';
  // The same steps as in executePrimary.
  for (;;) {
    const m = /^(\S+)\s*([^]*)$/.exec(text);
    verb = (m?.[1] ?? '').toUpperCase();
    text = m?.[2] ?? '';
    if (verb !== 'BUILTIN') break;
    builtinOnly = true;
  }
  if (verb.startsWith('%')) return undefined;
  for (let i = 0; !builtinOnly && i < 10; i++) {
    const d = s.definitions.get(verb)?.at(-1);
    if (!d) break;
    if (d.kind !== 'ALIAS') return undefined;
    verb = d.target;
  }
  return { name: ALIASES[verb] ?? verb, args: text };
}

/** True when the command is not built in, so a macro may handle it. */
export function isMacroName(s: EditSession, command: string): boolean {
  let verb = /^\S+/.exec(command.trim())?.[0]?.toUpperCase() ?? '';
  if (!verb || verb === 'BUILTIN' || verb.startsWith('=')) return false;
  for (let i = 0; i < 10; i++) {
    const d = s.definitions.get(verb)?.at(-1);
    if (!d) break;
    if (d.kind !== 'ALIAS') return d.kind === 'MACRO';
    verb = d.target;
  }
  const name = ALIASES[verb] ?? verb;
  return verb.startsWith('%') || !(name in HANDLERS || IGNORED.has(name) || LATER.has(name) || APPLICATION.has(name));
}

/** True for a RESET of line commands, and for CANCEL. */
export function clearsLineCommands(command: string): boolean {
  const [verb = '', ...words] = command.toUpperCase().split(/\s+/);
  const name = ALIASES[verb] ?? verb;
  return name === 'CANCEL' || (name === 'RESET' && (!words.length || words.some((w) => ['ALL', 'COMMAND', 'COM'].includes(w))));
}

// ------------------------------------------------------------------ labels

/** Array index of a label or line number, or -1. Macro labels are looked up outward by level. */
export function resolveLine(s: EditSession, ref: string): number {
  const { store } = s;
  if (/^\d+$/.test(ref)) return Number(ref) === 0 ? -1 : store.dataAt(Number(ref));
  const name = ref.toUpperCase();
  const system = s.macroLabels.get(name);
  if (system !== undefined) return store.indexOf(system);
  if (name === '.ZFIRST' || name === '.ZF') return store.dataAt(1);
  if (name === '.ZLAST' || name === '.ZL') return store.dataAt(store.dataCount);
  if (name === '.ZCSR') {
    const at = s.cursorIndex();
    if (at < 0) return s.firstDisplayedData();
    return store.dataAt(Math.max(1, store.numberAt(at)));
  }
  let best = -1;
  let level = -1;
  store.lines.forEach((l, i) => {
    for (const x of l.labels ?? []) if (x.name === name && x.level <= s.macroLevel && x.level > level) { best = i; level = x.level; }
  });
  return best;
}

function needLine(s: EditSession, ref: string): number {
  const i = resolveLine(s, ref);
  if (i < 0) throw new CommandError('Undefined label', `Label or line ${ref} does not exist`);
  return i;
}

export function rangeOf(s: EditSession, labels: readonly string[], single = false): [number, number] {
  if (!labels.length) return [0, s.store.length - 1];
  if (single && labels.length === 1) { const i = needLine(s, labels[0]!); return [i, i]; }
  if (labels.length !== 2) throw new CommandError('Put in two labels', 'A range needs two labels; repeat the label for one line');
  const a = needLine(s, labels[0]!);
  const b = needLine(s, labels[1]!);
  return a <= b ? [a, b] : [b, a];
}

/**
 * Checks the operand that limits a command to the picked lines. The limit is never dropped
 * silently: without picked lines, or together with another range, the command is refused.
 */
function needPicked(s: EditSession, otherRange = false): void {
  if (otherRange) throw new CommandError('Conflicting operands', `Use labels or ${PICK.operand}, not both`);
  if (!s.picked.any) throw new CommandError('No lines picked', `Pick lines with the line command ${PICK.line}, or a block with ${PICK.block}, and press Enter`);
}

// ---------------------------------------------------- find, change, exclude

/**
 * Operands that say how a string is compared. Without another string, the first one is itself the
 * string: `FIND fuzzy` finds the word, and `FIND caps 1 5` finds it in these columns. CHANGE needs quotes, because a forgotten string would change text.
 */
const COMPARISONS = new Set(['CAPS', 'NOCAPS', 'FUZZY']);

function comparison(words: readonly string[], from: SearchString, verb: FindState['verb']): { letterCase?: LetterCase; fuzzy?: boolean } {
  const caps = words.includes('CAPS');
  const noCaps = words.includes('NOCAPS');
  if (caps && noCaps) throw new CommandError('Conflicting operands', 'CAPS finds the exact capital and small letters, and NOCAPS ignores them. Use one of them');
  const fuzzy = words.includes('FUZZY');
  if (fuzzy) {
    if (verb === 'CHANGE') throw new CommandError('FUZZY not allowed', 'CHANGE does not take FUZZY: it could replace text that you did not mean. Find similar text with FIND, then change the exact string');
    if (!['plain', 'T', 'C'].includes(from.type)) throw new CommandError('Conflicting operands', `FUZZY looks for ordinary text, not for ${from.type === 'P' ? 'a picture' : from.type === 'X' ? 'a hex string' : 'a regular expression'}`);
    if (from.text && !new FuzzyMatcher(from.text).usable) throw new CommandError('Invalid string', 'FUZZY needs a string with more than blanks and separators');
  }
  return { ...(caps || noCaps ? { letterCase: caps ? 'CAPS' : 'NOCAPS' } : {}), ...(fuzzy ? { fuzzy } : {}) };
}

export function parseFind(s: EditSession, tokens: readonly Token[], verb: FindState['verb']): FindState {
  const strings: SearchString[] = [];
  const wanted = verb === 'CHANGE' ? 2 : 1;
  const numbers: number[] = [];
  const labels: string[] = [];
  let dir: Direction = 'NEXT';
  let context: Context = 'CHARS';
  let excluded: 'X' | 'NX' | undefined;
  let picked = false;
  const how: Token[] = [];
  for (const t of tokens) {
    const up = t.text.toUpperCase();
    const ctx = CONTEXTS[up];
    // FIND caps 1 5: the keyword is the string, and the numbers are its columns.
    const named = strings.length >= wanted || (verb !== 'CHANGE' && !strings.length && how.length > 0);
    if (t.quoted) strings.push(t);
    else if (DIRECTIONS.has(up)) dir = up as Direction;
    else if (ctx) context = ctx;
    else if (up === PICK.operand) picked = true;
    else if (COMPARISONS.has(up)) how.push(t);
    else if ((up === 'X' || up === 'EX' || up === 'NX') && verb !== 'EXCLUDE') excluded = up === 'NX' ? 'NX' : 'X';
    else if (/^\.[A-Z]+$/.test(up)) labels.push(up);
    else if (up === '*') {
      const previous = strings.length === 0 ? s.find?.from : s.find?.to;
      if (!previous) throw new CommandError('No previous string', 'An asterisk reuses the previous string, and there is none');
      strings.push(previous);
    } else if (/^\d+$/.test(up) && named) numbers.push(Number(up));
    else strings.push(t);
  }
  if (strings.length > wanted) throw new CommandError('Too many operands', 'Put quotes around a string that contains blanks or a keyword');
  const from = strings[0] ?? (verb === 'CHANGE' ? undefined : how.shift());
  if (!from) throw new CommandError('Enter a string', picked ? `${PICK.operand} is no string to look for without quotes${verb === 'EXCLUDE' ? `. EXCLUDE ALL ${PICK.operand} hides all picked lines` : ''}` : `${verb} needs a string to look for`);
  const to = strings[1];
  if (verb === 'CHANGE' && !to && how[0]) throw new CommandError('Enter a change string', `CHANGE needs two strings. ${how[0].text.toUpperCase()} is an operand here; put it in quotes to use the word`);
  if (verb === 'CHANGE' && !to) throw new CommandError('Enter a change string', 'CHANGE needs two strings');
  if (numbers.length > 2 || numbers[0] === 0 || (numbers[1] !== undefined && numbers[1] < numbers[0]!)) throw new CommandError('Invalid columns', 'Give one start column, or a first and last column');
  if (labels.length === 1) throw new CommandError('Put in two labels', 'A range needs two labels; repeat the label for one line');
  if (picked) needPicked(s, labels.length > 0);
  const columns: Columns | undefined = numbers.length
    ? { start: numbers[0]! - 1, end: numbers[1] ?? Infinity, exact: numbers.length === 1 }
    : undefined;
  return {
    from, verb, dir, context, ...comparison(how.map((t) => t.text.toUpperCase()), from, verb),
    ...(to ? { to } : {}), ...(columns ? { columns } : {}), ...(excluded ? { excluded } : {}), ...(picked ? { picked } : {}),
    ...(labels.length === 2 ? { range: [labels[0]!, labels[1]!] as const } : {}),
  };
}

let lastCompiled: { f: FindState; re: RegExp | FuzzyMatcher } | undefined;
function compiledFind(this: EditSession, f: FindState): { re: RegExp | FuzzyMatcher; cols: Columns } {
  if (lastCompiled?.f !== f) {
    // As in other searches, C'..' asks for the exact letters unless an operand says something else.
    const exact = (f.letterCase ?? (f.from.type === 'C' ? 'CAPS' : 'NOCAPS')) === 'CAPS';
    lastCompiled = { f, re: f.fuzzy && f.from.text ? fuzzyMatcher(f.from.text, f.context, exact) : compile(f.from, f.context, f.letterCase) };
  }
  return { re: lastCompiled.re, cols: f.columns ?? { start: this.bounds.left, end: this.bounds.right, exact: false } };
}

const describe = (f: FindState): string => `${f.fuzzy ? 'similar to' : f.context} '${f.from.text}'${f.letterCase ? ` ${f.letterCase}` : ''}`;
/** A short message that says first when only picked lines were looked at; its end may be cut off. */
const scoped = (f: FindState, short: string): string => (f.picked ? `Picked: ${short}` : short);

/** Says what FUZZY found, as it is not the string that was typed. `found` has the different texts. */
function similarMessage(s: EditSession, f: FindState, hits: number, lines: number, found: ReadonlySet<string>): void {
  const [first = '', ...others] = [...found].map((text) => `'${text}'`);
  const done = f.verb === 'EXCLUDE' ? 'excluded' : 'found';
  const where = `${f.context === 'CHARS' ? '' : ` (${f.context})`}${f.picked ? ' in the picked lines' : ''}`;
  if (hits === 1) { s.setMessage(scoped(f, `${f.verb === 'EXCLUDE' ? 'Excluded' : 'Found'} ${first}`), `${first} is ${describe(f)}${where}`); return; }
  const more = others.length > 4 ? ` and ${others.length - 4} more` : '';
  s.setMessage(scoped(f, `${hits} ${describe(f)}`), `${hits} ${describe(f)}${where} ${done} on ${lines} lines: ${[first, ...others.slice(0, 4)].join(', ')}${more}`);
}

/** Finds the next place from the cursor, or undefined at the end of the data. */
function locateHit(s: EditSession, f: FindState, fromEdge: boolean): { index: number; hit: Hit } | undefined {
  const { re, cols } = s.compiled(f);
  const [a, b] = rangeOf(s, f.range ?? []);
  const { store } = s;
  const usable = (l: EditLine | undefined): l is EditLine =>
    l?.kind === 'data' && (!f.picked || s.picked.has(l.id)) && (f.excluded === undefined || (f.excluded === 'X') === !!l.excluded) && !(f.verb === 'EXCLUDE' && l.excluded);
  const at = s.cursorIndex();
  const inText = s.cursor.zone === 'text' && at >= 0;
  const backward = f.dir === 'PREV' || f.dir === 'LAST';
  if (!backward) {
    const edge = fromEdge || f.dir === 'FIRST';
    const start = edge ? a : Math.max(a, at >= 0 ? at : Math.max(0, s.top));
    for (let i = start; i <= b; i++) {
      const line = store.at(i);
      if (!usable(line)) continue;
      // FIND continues after the cursor. CHANGE may act on the string under it.
      const col = !edge && inText && i === at ? s.cursor.col + (f.verb === 'CHANGE' || s.lastWasChange ? 0 : 1) : 0;
      const hit = nextHit(re, line.text, col, cols);
      if (hit) return { index: i, hit };
    }
    return undefined;
  }
  const edge = fromEdge || f.dir === 'LAST';
  const start = edge ? b : Math.min(b, at >= 0 ? at : b);
  for (let i = start; i >= a; i--) {
    const line = store.at(i);
    if (!usable(line)) continue;
    const before = !edge && inText && i === at ? s.cursor.col + (f.verb === 'CHANGE' ? 1 : 0) : Infinity;
    const hit = previousHit(re, line.text, before, cols);
    if (hit) return { index: i, hit };
  }
  return undefined;
}

/** Changes one match. False means the result did not fit and the line was flagged. */
function changeAt(s: EditSession, f: FindState, index: number, hit: Hit): number | undefined {
  const line = s.store.at(index);
  if (!line || !f.to) return undefined;
  let to = replacement(f.to, line.text.slice(hit.start, hit.end));
  if (s.profile.caps && f.to.type === 'plain') to = to.toUpperCase();
  const right = Math.min(s.bounds.right, f.columns && !f.columns.exact ? f.columns.end : Infinity);
  const text = replaceHit(line.text, hit, to, right);
  if (text === undefined) {
    s.store.update(index, { flag: 'ERR', excluded: false });
    return undefined;
  }
  s.store.update(index, { text, flag: 'CHG', excluded: false });
  return hit.start + to.length;
}

export function runFind(s: EditSession, f: FindState, repeat = false): number {
  // Also for a repeat: the lines may have been deleted or reset since.
  if (f.picked) needPicked(s);
  const { re, cols } = s.compiled(f);
  if (f.verb !== 'SEEK') {
    s.find = f;
    s.highlightFind = f.verb !== 'EXCLUDE';
  }
  const setCounts = (hits: number, lines: number, errors = 0): void => {
    if (f.verb === 'CHANGE') s.changeCounts = [hits, errors];
    else if (f.verb === 'EXCLUDE') s.excludeCounts = [hits, lines];
    else if (f.verb === 'SEEK') s.seekCounts = [hits, lines];
    else s.findCounts = [hits, lines];
  };
  const verbed = f.verb === 'CHANGE' ? 'changed' : f.verb === 'EXCLUDE' ? 'excluded' : 'found';
  const none = (): number => {
    setCounts(0, 0);
    if (f.fuzzy) s.setMessage(scoped(f, `Nothing ${describe(f)}`), `Nothing ${describe(f)} was found in the ${f.picked ? 'picked ' : ''}lines and columns searched`, 'warning');
    else s.setMessage(scoped(f, `No ${describe(f)} found`), `${describe(f)} was not found in the ${f.picked ? 'picked ' : ''}lines and columns searched`, 'warning');
    return 4;
  };

  if (f.dir === 'ALL' && !repeat) {
    const [a, b] = rangeOf(s, f.range ?? []);
    let hits = 0;
    let lines = 0;
    let errors = 0;
    let first: [number, number] | undefined;
    const similar = new Set<string>();
    for (let i = a; i <= b; i++) {
      const line = s.store.at(i);
      if (line?.kind !== 'data') continue;
      if (f.picked && !s.picked.has(line.id)) continue;
      if (f.excluded && (f.excluded === 'X') !== !!line.excluded) continue;
      let found = 0;
      let text = line.text;
      for (let h = nextHit(re, text, 0, cols); h; ) {
        first ??= [i, h.start];
        if (f.fuzzy) similar.add(text.slice(h.start, h.end));
        if (f.verb === 'CHANGE') {
          const end = changeAt(s, f, i, h);
          if (end === undefined) { errors++; h = nextHit(re, text, h.end, cols); continue; }
          text = s.store.at(i)?.text ?? '';
          found++;
          h = nextHit(re, text, end, cols);
        } else {
          found++;
          h = nextHit(re, text, h.end, cols);
        }
      }
      if (!found) continue;
      hits += found;
      lines++;
      if (f.verb === 'EXCLUDE') s.store.update(i, { excluded: true });
      else if (f.verb === 'FIND') s.store.update(i, { excluded: false });
    }
    if (!hits && !errors) return none();
    setCounts(hits, lines, errors);
    if (first && f.verb !== 'EXCLUDE') s.show(first[0], first[1]);
    s.lastWasChange = false;
    if (errors) s.setMessage(scoped(f, `Error - ${describe(f)}`), `${hits} changed; ${errors} did not fit and are marked ==ERR>`, 'error');
    else if (f.fuzzy) similarMessage(s, f, hits, lines, similar);
    else s.setMessage(scoped(f, `${hits} ${describe(f)}`), `${describe(f)} was ${verbed} ${hits} times on ${lines} ${f.picked ? 'picked ' : ''}lines`);
    return errors ? 8 : 0;
  }

  // After "bottom reached", the next repeat starts again from the other end.
  const wrap = repeat && s.wrapPending;
  s.wrapPending = false;
  // A repeat of FIRST, LAST or ALL moves on from the cursor instead of starting over.
  const search: FindState = repeat && f.dir !== 'PREV' && f.dir !== 'NEXT' ? { ...f, dir: f.dir === 'LAST' ? 'PREV' : 'NEXT' } : f;
  const found = locateHit(s, search, wrap);
  if (!found) {
    const anywhere = !wrap && (search.dir === 'NEXT' || search.dir === 'PREV') && locateHit(s, search, true);
    if (!anywhere) return none();
    s.wrapPending = true;
    setCounts(0, 0);
    const edge = search.dir === 'PREV' ? 'Top' : 'Bottom';
    s.setMessage(`* ${edge} of ${f.picked ? 'picked lines' : 'data reached'} *`, `Press the repeat key again to continue from the ${edge === 'Top' ? 'bottom' : 'top'}`, 'warning');
    return 4;
  }
  const { index, hit } = found;
  const text = s.store.at(index)?.text.slice(hit.start, hit.end) ?? '';
  s.lastWasChange = f.verb === 'CHANGE';
  if (f.verb === 'CHANGE') {
    const end = changeAt(s, f, index, hit);
    s.show(index, end ?? hit.start);
    setCounts(end === undefined ? 0 : 1, 1, end === undefined ? 1 : 0);
    if (end === undefined) {
      s.setMessage(scoped(f, `Error - ${describe(f)}`), 'The changed line does not fit and is marked ==ERR>', 'error');
      return 8;
    }
  } else if (f.verb === 'EXCLUDE') {
    const line = s.store.at(index);
    s.store.update(index, { excluded: true });
    if (line) s.cursor = { zone: 'text', id: line.id, col: hit.start };
    setCounts(1, 1);
  } else {
    if (f.verb === 'FIND') s.store.update(index, { excluded: false });
    s.show(index, hit.start);
    setCounts(1, 1);
  }
  if (f.fuzzy) similarMessage(s, f, 1, 1, new Set([text]));
  else s.setMessage(scoped(f, `${describe(f)} ${verbed}`), `${describe(f)} ${verbed}${f.picked ? ' in the picked lines' : ''}`);
  return 0;
}

// ---------------------------------------------------------- other commands

const labelsIn = (tokens: readonly Token[]): string[] => tokens.filter((t) => !t.quoted && t.text.startsWith('.') && /^\.[A-Za-z]+$/.test(t.text)).map((t) => t.text.toUpperCase());
const wordsIn = (tokens: readonly Token[]): string[] => tokens.filter((t) => !t.quoted && !/^\.[A-Za-z]+$/.test(t.text)).map((t) => t.text.toUpperCase());

function writable(s: EditSession): void {
  if (s.readOnly) throw new CommandError('Read only', 'This command cannot be used in browse');
}

function onOff(words: readonly string[], now: boolean): boolean {
  if (words.includes('OFF')) return false;
  if (words.includes('ON') || !words.length) return true;
  throw new CommandError('Invalid operand', `Use ON or OFF (now ${now ? 'ON' : 'OFF'})`);
}

/** ON/OFF settings that are part of the profile. */
const toggle = (key: 'caps' | 'hex' | 'nulls' | 'tabs' | 'recovery'): Handler => (s, _a, tokens) => {
  const words = wordsIn(tokens).filter((w) => !['STD', 'ALL', 'VERT', 'DATA', 'WARN', 'NOWARN', 'SUSP'].includes(w));
  s.profile[key] = onOff(words, s.profile[key]);
  // HEX OFF also ends the hexadecimal display of single lines by HX.
  if (key === 'hex' && !s.profile.hex) s.hexLines.clear();
  s.saveProfile();
  return 0;
};

/**
 * Picked lines stand in for labels and marks that are not given. A macro gets them only with
 * the operand: it cannot know that the user has picked lines, and means the whole file.
 */
const usesPicked = (s: EditSession, words: readonly string[], otherRange: boolean): boolean =>
  words.includes(PICK.operand) || (!otherRange && !s.macroLevel && s.picked.any);

/** Lines named by labels, else by C/CC or M/MM marks, else the picked ones. Clears marks that it uses. */
function takeLines(s: EditSession, tokens: readonly Token[]): { lines: EditLine[]; move: boolean; explicit: boolean; picked?: boolean } {
  const words = wordsIn(tokens);
  const labels = labelsIn(tokens);
  // Before anything is written: without lines, the old text of the file or clipboard would be lost.
  const some = (lines: EditLine[], of: string): EditLine[] => {
    if (lines.length) return lines;
    const what = words.includes('NX') ? 'visible' : words.includes('X') ? 'hidden' : 'data';
    // A macro can go on after 8. Commands that the user typed behind this one must not run.
    throw new CommandError('No lines to take', `There are no ${what} lines ${of}. Nothing was written.`, s.macroLevel ? 8 : 12);
  };
  const filter = (l: EditLine): boolean => l.kind === 'data' && !(words.includes('X') && !l.excluded) && !(words.includes('NX') && !!l.excluded);
  if (words.includes(PICK.operand)) needPicked(s, labels.length > 0);
  if (usesPicked(s, words, labels.length > 0 || !!s.marks.source)) {
    return { lines: some(s.store.lines.filter((l) => s.picked.has(l.id) && filter(l)), 'in the selection'), move: false, explicit: true, picked: true };
  }
  if (labels.length) {
    const [a, b] = rangeOf(s, labels);
    return { lines: some(s.store.lines.slice(a, b + 1).filter(filter), 'between the labels'), move: false, explicit: true };
  }
  const { source } = s.marks;
  if (source) {
    const set = new Set(source.ids);
    const lines = some(s.store.lines.filter((l) => set.has(l.id) && filter(l)), 'in the marked lines');
    for (const k of source.keys) s.lineCommands.delete(k);
    s.marks = {};
    return { lines, move: source.move, explicit: true };
  }
  return { lines: some(s.store.lines.filter(filter), 'in the file'), move: false, explicit: false };
}

/** The clipboard that CUT or PASTE names. In quotes it can have the name of an operand. */
function clipboardName(tokens: readonly Token[], operands: readonly string[]): string {
  const names = tokens.filter((t) => t.quoted || (!/^\.[A-Za-z]+$/.test(t.text) && !operands.includes(t.text.toUpperCase())));
  if (names.length > 1) throw new CommandError('Too many operands', 'Give the name of one clipboard');
  return names[0]?.text.toUpperCase() || 'DEFAULT';
}

function removeLines(s: EditSession, lines: readonly EditLine[]): void {
  const gone = new Set(lines.map((l) => l.id));
  s.store.replaceAll(s.store.lines.filter((l) => !gone.has(l.id)));
}

/** Where COPY and PASTE put lines: AFTER/BEFORE a label, an A/B mark, or an empty file. */
function takeDestination(s: EditSession, tokens: readonly Token[]): { index: number; rest: Token[] } {
  const rest = [...tokens];
  const w = rest.findIndex((t) => !t.quoted && /^(AFTER|BEFORE)$/i.test(t.text));
  if (w >= 0) {
    const label = rest[w + 1]?.text;
    if (!label) throw new CommandError('Enter a label', 'AFTER and BEFORE need a label');
    const after = rest[w]?.text.toUpperCase() === 'AFTER';
    rest.splice(w, 2);
    // Line 0 is the top of the data; PROCESS DEST gives it for an A on the top marker.
    if (after && (label === '0' || s.macroLabels.get(label.toUpperCase()) === 0)) return { index: 0, rest };
    return { index: needLine(s, label) + (after ? 1 : 0), rest };
  }
  const { dest } = s.marks;
  if (dest) {
    s.lineCommands.delete(dest.key);
    s.marks = {};
    return { index: destinationIndex(s, dest.id, dest.after), rest };
  }
  if (!s.store.dataCount) return { index: 0, rest };
  throw new CommandError('Enter "A" or "B" line cmd', 'Mark the destination with an A or B line command, or use AFTER or BEFORE with a label');
}

function addTexts(s: EditSession, index: number, texts: readonly string[]): EditLine[] {
  const limit = s.profile.lrecl;
  // Text that is too long for fixed-length records is kept and flagged, never cut.
  const add = texts.map((t) => s.store.make(t, 'data', limit && t.length > limit ? { flag: 'ERR' } : {}));
  s.store.splice(index, 0, add);
  if (add.length && !s.isVisible(index)) s.show(index, 0);
  else if (add[0]) s.cursor = { zone: 'lc', id: add[0].id, col: 0 };
  return add;
}

const NUMBER_WORDS = new Set(['ON', 'OFF', 'STD', 'COBOL', 'NOSTD', 'NOCOBOL', 'DISPLAY']);

/**
 * The operands of NUMBER and RENUM. STD or COBOL name the fields; without them the fields
 * stay as they were, and NOSTD or NOCOBOL take one away. Without fields, number mode is off.
 */
function numberOperands(s: EditSession, tokens: readonly Token[], verb: 'NUMBER' | 'RENUM'): { off: boolean; format: NumberFormat; display: boolean } {
  const words = wordsIn(tokens);
  const allowed = verb === 'RENUM' ? ['ON', 'STD', 'COBOL', 'DISPLAY'] : [...NUMBER_WORDS];
  const bad = words.find((w) => !allowed.includes(w));
  if (bad) throw new CommandError('Invalid operand', `${bad} is not a ${verb} operand. Use ${allowed.join(', ')}`);
  const has = (w: string): boolean => words.includes(w);
  if ((has('ON') && has('OFF')) || (has('STD') && has('NOSTD')) || (has('COBOL') && has('NOCOBOL'))) throw new CommandError('Conflicting operands', `${verb} ${words.join(' ')} asks for opposite settings`);
  const now = numberFormat(s);
  let std = now.includes('STD');
  let cobol = now.includes('COBOL');
  if (has('STD') || has('COBOL')) { std = has('STD'); cobol = has('COBOL'); }
  if (has('NOSTD')) std = false;
  if (has('NOCOBOL')) cobol = false;
  const format: NumberFormat | undefined = std && cobol ? 'STD COBOL' : cobol ? 'COBOL' : std ? 'STD' : undefined;
  return { off: has('OFF') || !format, format: format ?? now, display: has('DISPLAY') };
}

/** True when the application asks the user first. A macro decides by itself, as in ISPF. */
const asksFirst = (s: EditSession): boolean => {
  s.asked = !s.macroLevel && !s.readOnly && s.isDirty() && !!s.host.confirmLeave?.(s);
  return s.asked;
};

export const closeSession = (s: EditSession, how: NonNullable<EditSession['closed']>): number => {
  s.saveProfile();
  s.closed = how;
  return 0;
};

const scrollBy = (direction: 'UP' | 'DOWN' | 'LEFT' | 'RIGHT'): Handler => (s, args) => {
  const moved = s.scroll(direction, args.trim());
  return !moved && (direction === 'UP' || direction === 'DOWN') ? 2 : 0;
};

const createOrReplace = (mode: 'create' | 'replace'): Handler => async (s, _a, tokens) => {
  const verb = mode.toUpperCase();
  const operands = tokens.filter((t) => t.quoted || !/^\.[A-Za-z]+$/.test(t.text));
  const names = operands.filter((t) => t.quoted || !['X', 'NX', PICK.operand].includes(t.text.toUpperCase()));
  if (names.length > 1) throw new CommandError('Too many operands', `${verb} takes one file name. Put quotes around a name that contains blanks.`);
  // A member can be called X or NX. PICKED is a common mistake there, and needs quotes as a name.
  const only = operands.length === 1 && operands[0]?.text.toUpperCase() !== PICK.operand ? operands[0] : undefined;
  const named = names[0] ?? only;
  if (!named?.text) throw new CommandError('Enter a file name', operands.length ? `${verb} needs a name. A file that is called ${operands[0]!.text} goes in quotes.` : `${verb} needs a member name or a file path`);
  const name = named.text;
  const others = tokens.filter((t) => t !== named);
  const { lines, move, explicit, picked } = takeLines(s, others);
  if (!explicit) throw new CommandError('Enter line commands', `Mark the lines with C, CC, M, MM, ${PICK.line} or ${PICK.block}, or give two labels`);
  await s.host.writeText(name, lines.map((l) => l.text), mode, s);
  if (move) { writable(s); removeLines(s, lines); }
  if (picked) s.setMessage(`${lines.length} picked line(s) written`, `${lines.length} picked lines were written to ${name}`);
  else s.setMessage(`${name} ${mode === 'create' ? 'created' : 'replaced'}`, `${lines.length} lines were written to ${name}`);
  return 0;
};

/**
 * SUBMIT, SUBMIT label label, SUBMIT PICKED: the data lines as they are now, also those that
 * are hidden, and not the saved file. Picked lines stand in for labels, as for CUT and CREATE.
 * The application checks the JCL and sends it.
 */
const submitJob: Handler = async (s, _a, tokens) => {
  if (!s.host.submit) throw new CommandError('SUBMIT not available', 'This editor has no way to submit jobs');
  const words = wordsIn(tokens);
  const labels = labelsIn(tokens);
  const bad = words.find((w) => w !== PICK.operand);
  if (bad) throw new CommandError('Invalid operand', `${bad} is not a SUBMIT operand. Use two labels or ${PICK.operand}`);
  if (words.includes(PICK.operand)) needPicked(s, labels.length > 0);
  const picked = usesPicked(s, words, labels.length > 0);
  const [a, b] = picked ? [0, s.store.length - 1] : rangeOf(s, labels);
  const lines: { text: string; number: number }[] = [];
  for (let i = a; i <= b; i++) {
    const l = s.store.at(i);
    if (l?.kind === 'data' && (!picked || s.picked.has(l.id))) lines.push({ text: l.text, number: s.store.numberAt(i) });
  }
  if (!lines.length) throw new CommandError('No lines to submit', picked ? 'The picked lines are gone' : 'There are no data lines to submit');
  return s.host.submit(lines, s);
};

const LOCATE_KINDS: Readonly<Record<string, (l: EditLine) => boolean>> = {
  CHG: (l) => l.flag === 'CHG', CHANGE: (l) => l.flag === 'CHG', ERR: (l) => l.flag === 'ERR', ERROR: (l) => l.flag === 'ERR',
  X: (l) => !!l.excluded, EX: (l) => !!l.excluded, EXCLUDED: (l) => !!l.excluded, LAB: (l) => !!l.labels, LABEL: (l) => !!l.labels,
  SPE: (l) => l.kind !== 'data', SPECIAL: (l) => l.kind !== 'data', INFOLINE: (l) => l.kind === 'info', MSGLINE: (l) => l.kind === 'msg', NOTELINE: (l) => l.kind === 'note',
};

const HANDLERS: Readonly<Record<string, Handler>> = {
  SUBMIT: submitJob,
  FIND: (s, _a, t) => runFind(s, parseFind(s, t, 'FIND')),
  SEEK: (s, _a, t) => runFind(s, parseFind(s, t, 'SEEK')),
  CHANGE: (s, _a, t) => { writable(s); return runFind(s, parseFind(s, t, 'CHANGE')); },
  EXCLUDE: (s, _a, t) => {
    const onlyPicked = wordsIn(t).includes(PICK.operand);
    const words = wordsIn(t).filter((w) => w !== PICK.operand);
    const labels = labelsIn(t);
    // EXCLUDE ALL hides every line without searching.
    if (words.length === 1 && words[0] === 'ALL' && !t.some((x) => x.quoted)) {
      if (onlyPicked) needPicked(s, labels.length > 0);
      const [a, b] = rangeOf(s, labels);
      let n = 0;
      for (let i = a; i <= b; i++) {
        const l = s.store.at(i);
        if (l?.kind === 'data' && (!onlyPicked || s.picked.has(l.id))) { s.store.update(i, { excluded: true }); n++; }
      }
      s.excludeCounts = [n, n];
      if (onlyPicked) s.setMessage(`${n} picked line(s) excluded`);
      else if (!labels.length) { s.top = -1; s.cursor = { zone: 'cmd', id: 0, col: 0 }; s.setMessage(n ? 'All lines excluded' : 'No lines excluded'); }
      return 0;
    }
    return runFind(s, parseFind(s, t, 'EXCLUDE'));
  },
  RFIND: (s, _a, t) => {
    if (t.length) { const f = parseFind(s, t, 'FIND'); return runFind(s, f); }
    if (!s.find) throw new CommandError('Enter a FIND command', 'There is no previous string to repeat');
    const { to: _to, ...rest } = s.find;
    const f: FindState = s.find.verb === 'EXCLUDE' ? s.find : { ...rest, verb: 'FIND' };
    const keep = s.find;
    const rc = runFind(s, f, true);
    // The change string stays available for the next RCHANGE.
    if (keep.to) s.find = { ...f, to: keep.to };
    return rc;
  },
  RCHANGE: (s, _a, t) => {
    writable(s);
    if (t.length) return runFind(s, parseFind(s, t, 'CHANGE'));
    if (!s.find?.to) throw new CommandError('Enter a CHANGE command', 'There is no previous change to repeat');
    return runFind(s, { ...s.find, verb: 'CHANGE' }, true);
  },
  LOCATE: (s, _a, t) => {
    const words = wordsIn(t);
    const labels = labelsIn(t);
    const kindName = words.find((w) => w in LOCATE_KINDS);
    if (kindName) {
      const test = LOCATE_KINDS[kindName]!;
      const [a, b] = rangeOf(s, labels);
      const backward = words.includes('PREV') || words.includes('LAST');
      const start = words.includes('FIRST') ? a : words.includes('LAST') ? b : backward ? s.top - 1 : Math.max(a, s.top + (s.top >= 0 ? 1 : 0));
      for (let i = start; i >= a && i <= b; i += backward ? -1 : 1) {
        const l = s.store.at(i);
        if (l && test(l)) { s.top = i; s.clampTop(); s.cursor = { zone: 'lc', id: s.store.at(s.top)?.id ?? 0, col: 0 }; return 0; }
      }
      s.setMessage('Not found', `No ${kindName} line was found`, 'warning');
      return 4;
    }
    const ref = labels[0] ?? words[0];
    if (!ref) throw new CommandError('Enter a line number', 'LOCATE needs a line number, a label or a kind of line');
    if (!s.store.dataCount) return 8;
    if (!labels.length && !/^\d+$/.test(ref)) throw new CommandError('Invalid operand', `${ref} is not a line number or label`);
    const i = labels.length ? needLine(s, ref) : Number(ref) === 0 ? -1 : s.store.dataAt(Math.min(Number(ref), s.store.dataCount));
    s.top = i;
    s.clampTop();
    s.cursor = { zone: 'lc', id: s.store.at(s.top)?.id ?? -1, col: 0 };
    return 0;
  },
  RESET: (s, _a, t) => {
    const words = wordsIn(t);
    const known = ['CHANGE', 'CHG', 'COMMAND', 'COM', 'ERROR', 'ERR', 'EXCLUDED', 'EXCLUDE', 'EX', 'X', 'FIND', 'HIDE', 'LABEL', 'LAB', 'SOURCE', 'SPECIAL', 'SPE', 'ALL', PICK.operand];
    const bad = words.find((w) => !known.includes(w));
    if (bad) throw new CommandError('Invalid operand', `${bad} is not a RESET operand`);
    const all = words.includes('ALL');
    if (words.includes(PICK.operand) && labelsIn(t).length) throw new CommandError('Conflicting operands', `RESET ${PICK.operand} ends the whole selection, so it takes no labels`);
    // A macro that tidies up with a plain RESET does not know about the selection of the user.
    if (all || words.includes(PICK.operand) || (!t.length && !s.macroLevel)) s.picked.clear(!s.macroLevel);
    // The lines stay as they are, so there is nothing to undo.
    if (words.length && words.every((w) => w === PICK.operand)) { s.setMessage('No lines picked'); return 0; }
    // Without operands, everything except labels is reset.
    const want = (...names: string[]): boolean => all || !words.length || names.some((n) => words.includes(n));
    const [a, b] = rangeOf(s, labelsIn(t));
    const keepTop = s.store.at(s.top)?.id;
    const out: EditLine[] = [];
    s.store.lines.forEach((l, i) => {
      if (i < a || i > b) { out.push(l); return; }
      if (want('SPECIAL', 'SPE') && l.kind !== 'data' && l.kind !== 'insert') return;
      let next = l;
      if (want('CHANGE', 'CHG') && next.flag === 'CHG') next = { ...next, flag: undefined };
      if (want('ERROR', 'ERR') && next.flag === 'ERR') next = { ...next, flag: undefined };
      if (want('EXCLUDED', 'EXCLUDE', 'EX', 'X') && next.excluded) next = { ...next, excluded: false };
      if ((all || words.includes('LABEL') || words.includes('LAB')) && next.labels) next = { ...next, labels: undefined };
      out.push(next);
    });
    s.store.replaceAll(out);
    if (want('COMMAND', 'COM')) { s.lineCommands.clear(); s.marks = {}; }
    if (want('FIND')) s.highlightFind = false;
    if (want('HIDE')) s.hideExcluded = false;
    if (keepTop !== undefined) { const i = s.store.indexOf(keepTop); if (i >= 0) s.top = i; }
    s.clampTop();
    return 0;
  },
  SORT: (s, _a, t) => sort(s, t),
  DELETE: (s, _a, t) => {
    writable(s);
    const words = wordsIn(t);
    const labels = labelsIn(t);
    if (words.some((w) => !['ALL', 'X', 'EX', 'NX', PICK.operand].includes(w) && !/^\d+$/.test(w))) throw new CommandError('Invalid operand', `Use DELETE ALL X, DELETE ALL NX, DELETE ${PICK.operand}, or two labels`);
    const hasX = words.includes('X') || words.includes('EX');
    const hasNx = words.includes('NX');
    const numbers = words.filter((w) => /^\d+$/.test(w));
    const onlyPicked = words.includes(PICK.operand);
    if (onlyPicked) needPicked(s, labels.length + numbers.length > 0);
    if (!onlyPicked && !labels.length && !numbers.length && (!words.includes('ALL') || (!hasX && !hasNx))) throw new CommandError('Enter X, NX or labels', 'DELETE ALL needs X or NX, so that a whole file is not deleted by mistake');
    const [a, b] = numbers.length ? [needLine(s, numbers[0]!), needLine(s, numbers.at(-1)!)] : rangeOf(s, labels, true);
    const gone = s.store.lines.slice(a, b + 1).filter((l) => l.kind === 'data' && (!onlyPicked || s.picked.has(l.id)) && (!hasX || l.excluded) && (!hasNx || !l.excluded));
    removeLines(s, gone);
    const hidden = gone.filter((l) => l.excluded).length;
    s.setMessage(`${gone.length} ${onlyPicked ? 'picked ' : ''}line(s) deleted`, `${gone.length} line(s) deleted${hidden ? `, ${hidden} of them hidden` : ''}`);
    return gone.length ? 0 : 4;
  },
  FLIP: (s, _a, t) => {
    const labels = labelsIn(t);
    const onlyPicked = wordsIn(t).includes(PICK.operand);
    if (onlyPicked) needPicked(s, labels.length > 0);
    const [a, b] = rangeOf(s, labels, true);
    let shown = 0;
    let hidden = 0;
    for (let i = a; i <= b; i++) {
      const l = s.store.at(i);
      if (l?.kind !== 'data' || (onlyPicked && !s.picked.has(l.id))) continue;
      s.store.update(i, { excluded: !l.excluded });
      if (l.excluded) shown++;
      else hidden++;
    }
    if (onlyPicked) s.setMessage(`${shown + hidden} picked line(s) flipped`, `${hidden} of the picked lines are hidden now, and ${shown} are shown`);
    return 0;
  },
  PROFILE: (s, _a, t) => {
    const words = wordsIn(t);
    if (words.includes('LOCK')) { s.profile.locked = true; s.host.saveProfile(s.profile); return 0; }
    if (words.includes('UNLOCK')) { s.profile.locked = false; s.host.saveProfile(s.profile); return 0; }
    const insert = /^INSERT (ON|OFF)$/.exec(words.join(' '))?.[1];
    if (insert) {
      s.profile.insert = insert === 'ON';
      s.insertMode = s.profile.insert;
      s.saveProfile();
      s.setMessage(`Insert ${insert}`, insert === 'ON' ? 'Typing inserts text' : 'Typing replaces text. The Insert key changes this for the moment.');
      return 0;
    }
    // INSERT is no profile name: switching to another profile could also turn AUTOSAVE on.
    if (words.includes('INSERT')) throw new CommandError('Invalid operand', 'Use PROFILE INSERT ON or PROFILE INSERT OFF');
    const count = Number(words.find((w) => /^\d$/.test(w)) ?? 5);
    const name = words.find((w) => /^[A-Z]/.test(w) && w !== 'RESET');
    if (name) {
      const stored = s.host.loadProfile(name);
      s.profile = { ...stored, name };
      // The other profile can have another tab size, which the rest of this interaction uses.
      s.useTabSize();
      s.insertMode = s.insertSetting;
      s.refreshLanguage();
    }
    // A repeated PROFILE replaces the lines that the last one put at the top.
    if (s.store.at(0)?.kind === 'prof') {
      let old = 0;
      while (['prof', 'tabs', 'mask', 'bnds'].includes(s.store.at(old)?.kind ?? '')) old++;
      s.store.splice(0, old, []);
    }
    const add: EditLine[] = profileLines(s.profile, s.insertSetting).slice(0, count).map((l) => s.store.make(l, 'prof'));
    const { tabsLine, maskLine } = s.profile;
    if (count === 9 || (count && tabsLine)) add.push(s.store.make(tabsLine, 'tabs'));
    if (count === 9 || (count && maskLine)) add.push(s.store.make(maskLine, 'mask'));
    if (count === 9 || (count && (s.profile.left !== 1 || s.profile.right))) add.push(s.store.make(s.boundsText(), 'bnds'));
    s.store.splice(0, 0, add);
    if (add.length) s.top = -1;
    return 0;
  },
  BOUNDS: (s, _a, t) => {
    const words = wordsIn(t);
    if (!words.length) { s.profile.left = 1; s.profile.right = 0; s.saveProfile(); return 0; }
    const left = words[0] === '*' ? s.profile.left : Number(words[0]);
    const right = words[1] === '*' || words[1] === undefined ? s.profile.right : Number(words[1]);
    if (!Number.isInteger(left) || !Number.isInteger(right) || left < 1 || (right !== 0 && right <= left)) throw new CommandError('Invalid bounds', 'The left bound must be a column to the left of the right bound');
    s.profile.left = left;
    s.profile.right = right;
    s.saveProfile();
    return 0;
  },
  CAPS: toggle('caps'), HEX: toggle('hex'), NULLS: toggle('nulls'), RECOVERY: toggle('recovery'),
  // TAB n sets the columns between tab stops; TABS ON and TABS OFF are the ISPF command.
  TABS: (s, a, t) => {
    const words = wordsIn(t);
    if (words.length !== 1 || !/^\d+$/.test(words[0] ?? '')) return toggle('tabs')(s, a, t);
    const size = Number(words[0]);
    if (size < 1 || size > MAX_TAB_SIZE) throw new CommandError('Invalid tab size', `Use TAB n with n from 1 to ${MAX_TAB_SIZE} (now ${profileTabSize(s.profile)})`);
    s.profile.tabSize = size;
    setTabSize(size);
    s.saveProfile();
    s.setMessage(`Tab size ${size}`, `Tab stops are every ${size} columns`);
    return 0;
  },
  AUTOSAVE: (s, _a, t) => {
    const words = wordsIn(t);
    s.profile.autosave = onOff(words.filter((w) => w === 'ON' || w === 'OFF'), s.profile.autosave);
    s.profile.autosavePrompt = !words.includes('NOPROMPT');
    s.saveProfile();
    return 0;
  },
  IMACRO: (s, _a, t) => { const n = wordsIn(t)[0] ?? ''; s.profile.imacro = n === 'NONE' ? '' : n; s.saveProfile(); return 0; },
  COLS: (s, _a, t) => { const w = wordsIn(t); s.showCols = w.length ? onOff(w, s.showCols) : !s.showCols; return 0; },
  HILITE: (s, _a, t) => {
    const words = wordsIn(t);
    const named = words.find((w) => hiliteLanguage(w));
    const lang = named && hiliteLanguage(named);
    const known = ['ON', 'RESET', 'FIND', 'CURSOR', 'LOGIC', 'IFLOGIC', 'DOLOGIC', 'NOLOGIC', 'PAREN', 'SEARCH', 'DISABLED'];
    const bad = words.find((w) => w !== named && !known.includes(w));
    if (bad) throw new CommandError('Invalid operand', `${bad} is not known. Languages: JCL REXX COBOL PLI C GO JS HTML BASH DIFF, or AUTO, DEFAULT, OFF`);
    const later = words.find((w) => ['LOGIC', 'IFLOGIC', 'DOLOGIC', 'PAREN', 'SEARCH'].includes(w));
    if (later) throw new CommandError('Not available yet', `HILITE ${later} is planned for a later release`);
    s.profile.hilite = lang || 'AUTO';
    s.refreshLanguage();
    s.saveProfile();
    return 0;
  },
  SHOWBLOCKS: (s, _a, t) => {
    const words = wordsIn(t);
    if (words.length > 1 || (words[0] && !['ON', 'OFF'].includes(words[0]))) throw new CommandError('Invalid operand', 'Use SHOWBLOCKS ON or SHOWBLOCKS OFF, or SHOWBLOCKS alone to change it');
    s.profile.showBlocks = words.length ? onOff(words, s.profile.showBlocks) : !s.profile.showBlocks;
    s.saveProfile();
    if (s.profile.showBlocks && !hasBlocks(s.blockLanguage)) s.setMessage('No blocks here', 'The language of this file is not known. Name it with HI, such as HI PLI', 'warning');
    return 0;
  },
  UNDO: (s) => {
    if (!s.undo(true)) { s.setMessage('No more to undo', 'There are no earlier changes in this edit session', 'warning'); return 4; }
    return 0;
  },
  REDO: (s) => (s.redo() ? 0 : 4),
  CUT: async (s, _a, t) => {
    const words = wordsIn(t);
    if (words.includes('DISPLAY')) { s.setMessage('Clipboards', s.host.clipboardList().join(', ') || 'All clipboards are empty'); s.showLong = true; return 0; }
    const name = clipboardName(t, ['X', 'NX', 'APPEND', 'REPLACE', PICK.operand]);
    const { lines, move, picked } = takeLines(s, t);
    if (move) writable(s);
    const texts = lines.map((l) => l.text);
    const old = words.includes('APPEND') ? (await s.host.clipboardRead(name)) ?? [] : [];
    await s.host.clipboardWrite(name, [...old, ...texts]);
    if (move) removeLines(s, lines);
    s.setMessage(`${texts.length} ${picked ? 'picked ' : ''}line(s) cut`, `${texts.length} ${picked ? 'picked ' : ''}lines were ${move ? 'moved' : 'copied'} to clipboard ${name}`);
    return 0;
  },
  PASTE: async (s, _a, t) => {
    writable(s);
    const { index, rest } = takeDestination(s, t);
    const words = wordsIn(rest);
    const name = clipboardName(rest, ['KEEP', 'DELETE']);
    const texts = await s.host.clipboardRead(name);
    if (!texts?.length) throw new CommandError('Clipboard empty', `Clipboard ${name} has no lines`);
    addTexts(s, index, texts);
    if (words.includes('DELETE')) await s.host.clipboardWrite(name, []);
    s.setMessage(`${texts.length} line(s) pasted`);
    return 0;
  },
  COPY: async (s, _a, t) => {
    writable(s);
    const { index, rest } = takeDestination(s, t);
    const name = rest[0]?.text;
    if (!name) throw new CommandError('Enter a file name', 'COPY needs a member name or a file path');
    const numbers = rest.slice(1).map((x) => Number(x.text));
    if (numbers.some((n) => !Number.isInteger(n) || n < 1)) throw new CommandError('Invalid line numbers', 'Give the first and last line to copy');
    let texts = await s.host.readText(name, s);
    if (numbers.length) texts = texts.slice(numbers[0]! - 1, numbers[1]);
    addTexts(s, index, texts);
    s.setMessage(`${name} copied`, `${texts.length} lines were copied from ${name}`);
    return 0;
  },
  /**
   * MOVE copies a whole file into the data, like COPY. The file is deleted only when this data
   * is saved with all of the moved lines, and only if it was not changed since: until then
   * CANCEL, UNDO or a crash cannot lose its text.
   */
  MOVE: async (s, _a, t) => {
    writable(s);
    if (!s.host.deleteText) throw new CommandError('MOVE not available', 'Files cannot be deleted from this panel. Use COPY');
    const { index, rest } = takeDestination(s, t);
    const name = rest[0]?.text;
    if (!name) throw new CommandError('Enter a file name', 'MOVE needs a member name or a file path');
    if (rest.length > 1) throw new CommandError('Too many operands', 'MOVE moves a whole file. COPY can take a part of one, with its first and last line');
    if (s.pendingMoves.some((m) => m.name === name)) throw new CommandError('Already moved', `${name} is deleted when this data is saved. Use COPY to add its lines once more`);
    await s.host.checkMove?.(name, s);
    const texts = await s.host.readText(name, s);
    const added = addTexts(s, index, texts);
    s.pendingMoves.push({ name, ids: added.map((l) => l.id), lines: texts });
    s.setMessage(`${name} moved`, `${texts.length} lines were moved from ${name}. That file is deleted when this data is saved; until then it stays as it is.`);
    return 0;
  },
  COMPARE: (s, _a, t) => compare(s, t),
  HIDE: (s, _a, t) => {
    const words = wordsIn(t);
    if (words.length !== 1 || !['X', 'EX', 'EXC', 'EXCLUDE', 'EXCLUDED'].includes(words[0]!)) throw new CommandError('Enter HIDE X', 'HIDE X takes away the rows "n LINE(S) NOT DISPLAYED". RESET HIDE shows them again');
    s.hideExcluded = true;
    s.clampTop();
    return 0;
  },
  NUMBER: (s, _a, t) => {
    const o = numberOperands(s, t, 'NUMBER');
    if (o.off) numberOff(s, o.format);
    else numberOn(s, o, false);
    return 0;
  },
  NONUMBER: (s, _a, t) => {
    if (t.length) throw new CommandError('Invalid operand', 'NONUMBER takes no operands');
    numberOff(s);
    return 0;
  },
  RENUM: (s, _a, t) => {
    const o = numberOperands(s, t, 'RENUM');
    numberOn(s, o, true);
    return 0;
  },
  UNNUMBER: (s, _a, t) => {
    if (t.length) throw new CommandError('Invalid operand', 'UNNUMBER takes no operands');
    const kept = unnumber(s);
    if (kept) s.setMessage('Some fields kept', `${kept} number field(s) held text, not a number, and were not blanked`, 'warning');
    return 0;
  },
  AUTONUM: (s, _a, t) => {
    s.profile.autonum = onOff(wordsIn(t), s.profile.autonum);
    s.saveProfile();
    return 0;
  },
  CREATE: createOrReplace('create'),
  REPLACE: createOrReplace('replace'),
  SAVE: async (s, _a, t) => {
    s.forceSave = wordsIn(t).includes('FORCE');
    let notes: string[];
    try {
      notes = await s.save();
    } finally {
      s.forceSave = false;
    }
    // Files of MOVE are deleted after the save; one that could not be is said.
    const kept = notes.some((n) => n.includes(' kept: '));
    s.setMessage(kept ? 'Moved file kept' : `${s.name.slice(-20)} saved`, [`${s.name} was saved`, ...notes].join('. '), kept ? 'warning' : 'info');
    return 0;
  },
  END: async (s) => {
    if (s.readOnly || !s.isDirty()) return closeSession(s, 'unchanged');
    if (s.profile.autosave) { await s.save(); return closeSession(s, 'saved'); }
    if (asksFirst(s)) return 4;
    if (s.profile.autosavePrompt) throw new CommandError('Data changed-SAVE/CANCEL', 'AUTOSAVE is OFF. Enter SAVE to keep the changes or CANCEL to discard them.');
    return closeSession(s, 'cancelled');
  },
  // The command itself says that the changes may go, so it never asks.
  CANCEL: (s) => closeSession(s, 'cancelled'),
  UP: scrollBy('UP'), DOWN: scrollBy('DOWN'), LEFT: scrollBy('LEFT'), RIGHT: scrollBy('RIGHT'),
  TOP: (s) => { s.scroll('UP', 'MAX'); return 0; },
  BOTTOM: (s) => { s.scroll('DOWN', 'MAX'); return 0; },
  DEFINE: (s, args) => {
    const [name = '', kind = '', a = '', b = ''] = args.toUpperCase().split(/\s+/);
    const stack = s.definitions.get(name) ?? [];
    switch (kind) {
      case 'RESET': if (stack.at(-1)?.kind === 'DISABLED') throw new CommandError('Command disabled', 'A disabled command cannot be reset'); stack.pop(); break;
      case 'NOP': case 'DISABLED': stack.push({ kind, target: '' }); break;
      case 'MACRO': stack.push({ kind, target: name }); break;
      case 'ALIAS': if (!a) throw new CommandError('Enter a command', 'ALIAS needs the command it stands for'); stack.push({ kind, target: ALIASES[a] ?? a }); break;
      default: throw new CommandError('Invalid DEFINE', 'Use DEFINE name MACRO, ALIAS command, NOP, RESET or DISABLED');
    }
    if (b && kind === 'ALIAS') throw new CommandError('Too many operands', 'An alias is a command name without operands');
    s.definitions.set(name, stack);
    return 0;
  },
};

interface SortField { readonly start: number; readonly end: number; readonly order: 1 | -1 }

function sort(s: EditSession, tokens: readonly Token[]): number {
  writable(s);
  const words = wordsIn(tokens);
  const labels = labelsIn(tokens);
  if (words.includes(PICK.operand)) needPicked(s, labels.length > 0);
  const picked = usesPicked(s, words, labels.length > 0);
  // Sorting each block and sorting across the blocks are both possible, so the user must decide.
  if (picked && s.picked.hasGaps) throw new CommandError('Picked lines have gaps', `SORT needs one block of lines. Pick one, or enter RESET ${PICK.operand} and use labels.`);
  const [a, b] = rangeOf(s, labels);
  const xOnly = words.includes('X') || words.includes('EX');
  const nxOnly = words.includes('NX');
  const fields: SortField[] = [];
  let numbers: number[] = [];
  let anyOrder = 1 as 1 | -1;
  const close = (order: 1 | -1): void => {
    if (numbers.length) fields.push({ start: numbers[0]! - 1, end: numbers[1] ?? s.bounds.right, order });
    else anyOrder = order;
    numbers = [];
  };
  for (const w of words) {
    if (/^\d+$/.test(w)) {
      if (numbers.length === 2) close(1);
      numbers.push(Number(w));
    } else if (w === 'A' || w === 'D') close(w === 'A' ? 1 : -1);
    else if (!['X', 'EX', 'NX', PICK.operand].includes(w)) throw new CommandError('Invalid operand', `${w} is not a SORT operand`);
  }
  if (numbers.length) close(1);
  if (fields.length > 5) throw new CommandError('Too many sort fields', 'SORT accepts up to 5 fields');
  if (fields.some((f) => f.start < 0 || f.end <= f.start)) throw new CommandError('Invalid columns', 'Each sort field needs a first and last column');
  if (!fields.length) fields.push({ start: s.bounds.left, end: s.bounds.right, order: anyOrder });

  const slots: number[] = [];
  for (let i = a; i <= b; i++) {
    const l = s.store.at(i);
    if (l?.kind === 'data' && (!picked || s.picked.has(l.id)) && (!xOnly || l.excluded) && (!nxOnly || !l.excluded)) slots.push(i);
  }
  if (!slots.length) return 8;
  const cut = (text: string, f: SortField): string => splitAtBounds(text, { left: f.start, right: f.end })[1].trimEnd();
  const collator = new Intl.Collator();
  const compare = s.profile.hex ? (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0) : collator.compare;
  const keyed = slots.map((i) => { const line = s.store.at(i)!; return { line, keys: fields.map((f) => cut(line.text, f)) }; });
  const sorted = [...keyed].sort((x, y) => {
    for (const [k, f] of fields.entries()) {
      const c = compare(x.keys[k]!, y.keys[k]!);
      if (c) return c * f.order;
    }
    return 0;
  });
  const hidden = slots.filter((i) => s.store.at(i)?.excluded).length;
  const what = `${slots.length} ${picked ? 'picked ' : ''}lines`;
  if (sorted.every((x, i) => x === keyed[i])) { s.setMessage(picked ? 'Picked lines already sorted' : 'Already sorted', `${what} were in order already`); return 4; }
  const { left, right } = s.bounds;
  const whole = left === 0 && right === Infinity;
  // The text moves between the lines then, and the picked lines would have text of others.
  const some = slots.filter((i) => s.picked.has(s.store.at(i)?.id)).length;
  const mixes = !whole && some > 0 && some < slots.length;
  if (mixes && !s.macroLevel) throw new CommandError('Only a part is picked', `With BOUNDS set, SORT moves text between picked lines and others. Enter RESET ${PICK.operand} first, or BOUNDS to sort whole lines.`);
  const all = [...s.store.lines];
  const moved: MovedText[] = [];
  slots.forEach((slot, i) => {
    const from = sorted[i]!.line;
    if (whole) { all[slot] = from; return; }
    // Only the text within the bounds moves; the rest of each line stays.
    // A wide character on a bound is not cut; the text after it stays in place where the new part fits.
    const here = keyed[i]!.line;
    const [, part] = splitAtBounds(from.text, s.bounds);
    const [start, mid, after] = splitAtBounds(here.text, s.bounds);
    const before = start.padEnd(left);
    moved.push({ line: here, from: [{ id: here.id, text: start + after }, { id: from.id, text: part }] });
    all[slot] = { ...here, text: before + (after ? part.trimEnd().padEnd(start.length + mid.length - before.length) + after : part) };
  });
  s.store.replaceAll(all);
  // A macro does not know about the selection of the user, so it goes with its text.
  if (mixes) s.picked.follow(moved);
  s.setMessage(`${what} sorted`, `${what} were sorted${hidden ? `, ${hidden} of them hidden` : ''}`);
  return 0;
}

export const PRIMARY_COMMANDS: readonly string[] = Object.keys(HANDLERS);
