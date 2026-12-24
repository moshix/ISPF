import { CommandError, expandTabs, textColumns, type Color } from '@ispf/core';
import { showMessage, substitute, type DialogMessage, type ShownMessage } from './messages.ts';

/**
 * Panel definitions of the ISPF Dialog Developer's Guide and Reference, chapter 6 "Panel
 * definition statement reference": the )ATTR, )BODY, )MODEL, )INIT, )REINIT and )PROC sections with
 * assignments, TRUNC, TRANS, UPPER, LENGTH, IF/ELSE, VER, GOTO, EXIT, VGET, VPUT and the
 * control variables .CURSOR, .MSG, .TRAIL, .RESP, .ZVARS, .ATTR, .HELP and .ALARM. )MODEL,
 * .CSRROW and .AUTOSEL are for TBDISPL, which is in tabledisplay.ts.
 * This file knows nothing of screens: the application draws the layout that it computes.
 */

/** A mistake in a panel definition, with its line. */
export class PanelError extends Error {
  constructor(readonly line: number, message: string) {
    super(line ? `Line ${line}: ${message}` : message);
  }
}

export type FieldKind = 'text' | 'input' | 'output';
export interface Attribute {
  readonly kind: FieldKind;
  /** TYPE as written, such as TEXT, INPUT or a CUA type such as PT. */
  readonly type: string;
  readonly intens: 'HIGH' | 'LOW' | 'NON';
  readonly fg: Color;
  readonly caps: 'ON' | 'OFF' | 'IN' | 'OUT';
  readonly just: 'LEFT' | 'RIGHT' | 'ASIS';
  /** Pad character; undefined is PAD(USER), the pad character of the settings. NULLS is a blank. */
  readonly pad: string | undefined;
  /** PADC: the pad character fills only a field that is blank. */
  readonly padc: boolean;
}

type Expr =
  | { readonly k: 'lit'; readonly v: string; readonly quoted: boolean }
  | { readonly k: 'var'; readonly name: string }
  | { readonly k: 'ctl'; readonly name: string }
  | { readonly k: 'trunc'; readonly of: Expr; readonly at: Expr }
  | { readonly k: 'trans'; readonly of: Expr; readonly pairs: readonly (readonly [Expr | '*', Expr | '*'])[]; readonly msg?: string }
  | { readonly k: 'upper' | 'length'; readonly name: string };
interface Ver {
  readonly name: string;
  readonly nb: boolean;
  /** Empty for VER (&A,NB) alone. */
  readonly keyword: string;
  readonly values: readonly Expr[];
  readonly msg?: string;
}
type Cond =
  | { readonly k: 'cmp'; readonly left: Expr; readonly op: string; readonly values: readonly Expr[] }
  | { readonly k: 'ver'; readonly ver: Ver }
  | { readonly k: 'and' | 'or'; readonly a: Cond; readonly b: Cond };
type Statement = { readonly line: number; readonly col: number } & (
  | { readonly k: 'assign'; readonly target: string; readonly field?: string; readonly value: Expr }
  | { readonly k: 'if'; readonly cond: Cond }
  | { readonly k: 'else' | 'exit' | 'refresh' }
  | { readonly k: 'ver'; readonly ver: Ver }
  | { readonly k: 'goto' | 'label'; readonly label: string }
  | { readonly k: 'vget' | 'vput'; readonly names: readonly string[]; readonly pool: string });

/** The )MODEL section of a table display panel: how the lines for each table row look. */
export interface ModelSection {
  /** One to eight lines. A line that is only &NAME stands for the value of that variable: see withModelLines. */
  readonly lines: readonly string[];
  /** The attributes of the panel with the defaults of this section, CAPS(OFF) and JUST(ASIS). */
  readonly attrs: ReadonlyMap<string, Attribute>;
  /** CLEAR(...): variables that are blank in every row that does not have them. */
  readonly clear: ReadonlySet<string>;
  /** ROWS(SCAN): only the rows that match the argument of TBSARG are shown. */
  readonly scan: boolean;
  /** The panel has a )REINIT or )PROC section. Without both, Enter without any input does nothing. */
  readonly returns: boolean;
}

export interface PanelDefinition {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, Attribute>;
  /** The three default characters: high text, low text and input, normally % + _. */
  readonly defaults: readonly [string, string, string];
  readonly body: readonly string[];
  /** WIDTH of )BODY: a number or &VARIABLE. */
  readonly width?: string;
  /** EXPAND(xy): the two delimiters of a character that is repeated to fill a row. */
  readonly expand?: readonly [string, string];
  /** CMD(name): undefined takes the first input field; empty means no command field. */
  readonly cmd?: string;
  readonly window?: { readonly width: number; readonly depth: number };
  readonly init: readonly Statement[];
  readonly reinit: readonly Statement[];
  readonly proc: readonly Statement[];
  /** Only for a table display panel. */
  readonly model?: ModelSection;
  /** Every variable that the panel refers to, so that they can be read from the macro at once. */
  readonly names: ReadonlySet<string>;
}

const COLORS: Readonly<Record<string, Color>> = { WHITE: 'white', RED: 'red', BLUE: 'blue', GREEN: 'green', PINK: 'pink', YELLOW: 'yellow', TURQ: 'turquoise', TURQUOISE: 'turquoise' };
/** Colors of the CUA panel element types, as the ISPF defaults of the CUA attribute table approximately are. */
const CUA: Readonly<Record<string, Color>> = {
  AB: 'white', ABSL: 'blue', CEF: 'turquoise', CH: 'blue', CT: 'yellow', DT: 'green', EE: 'yellow', ET: 'turquoise', FP: 'green', LEF: 'turquoise',
  LI: 'white', LID: 'yellow', NEF: 'turquoise', NT: 'green', PIN: 'green', PS: 'turquoise', PT: 'blue', RP: 'white', SAC: 'white', SC: 'white',
  SI: 'white', SUC: 'white', VOI: 'turquoise', WASL: 'white', WMT: 'white', WT: 'red', GRPBOX: 'blue',
};
const INPUT_TYPES = new Set(['INPUT', 'DATAIN', 'NEF', 'CEF', 'LEF']);
const OUTPUT_TYPES = new Set(['OUTPUT', 'DATAOUT', 'VOI', 'LID', 'LI', 'SC']);
const NAME = /^[A-Za-z#$@][\w#$@]{0,7}/;

/** An attribute from its keywords; `type` defaults to INPUT as in the manual. In )MODEL lines CAPS and JUST have other defaults. */
function attribute(words: ReadonlyMap<string, string>, line: number, inModel = false): Attribute {
  const type = (words.get('TYPE') ?? 'INPUT').toUpperCase();
  const kind: FieldKind = INPUT_TYPES.has(type) ? 'input' : OUTPUT_TYPES.has(type) ? 'output' : 'text';
  const intens = (words.get('INTENS') ?? 'HIGH').toUpperCase();
  if (intens !== 'HIGH' && intens !== 'LOW' && intens !== 'NON') throw new PanelError(line, `INTENS(${intens}) must be HIGH, LOW or NON`);
  const color = words.get('COLOR')?.toUpperCase();
  if (color && !COLORS[color]) throw new PanelError(line, `COLOR(${color}) is not WHITE, RED, BLUE, GREEN, PINK, YELLOW or TURQ`);
  // Table 12 "Color defaults": protected fields are white or blue, input fields red or green.
  const fg = (color && COLORS[color]) || CUA[type] || (kind === 'input' ? (intens === 'LOW' ? 'green' : 'red') : intens === 'LOW' ? 'blue' : 'white');
  const caps = (words.get('CAPS') ?? (inModel ? 'OFF' : 'ON')).toUpperCase();
  if (!['ON', 'OFF', 'IN', 'OUT'].includes(caps)) throw new PanelError(line, `CAPS(${caps}) must be ON, OFF, IN or OUT`);
  const just = (words.get('JUST') ?? (inModel ? 'ASIS' : 'LEFT')).toUpperCase();
  if (!['LEFT', 'RIGHT', 'ASIS'].includes(just)) throw new PanelError(line, `JUST(${just}) must be LEFT, RIGHT or ASIS`);
  const padWord = words.get('PADC') ?? words.get('PAD');
  const pad = padWord === undefined ? (kind === 'input' ? undefined : ' ') : /^NULLS$/i.test(padWord) ? ' ' : /^USER$/i.test(padWord) ? undefined : padWord.charAt(0) || ' ';
  return { kind, type, intens, fg, caps: caps as Attribute['caps'], just: just as Attribute['just'], pad, padc: words.has('PADC') || (padWord === undefined && kind === 'input') };
}

/** KEY(value) pairs of a header or attribute statement. Values can be quoted, with '' for a quote. */
function keywords(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/([A-Za-z]+)\s*\(\s*('(?:[^']|'')*'|[^)]*?)\s*\)/g)) {
    const raw = m[2] ?? '';
    out.set(m[1]!.toUpperCase(), raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw);
  }
  return out;
}

/** Text without comments; the columns of the rest stay where they were. */
const uncomment = (line: string): string => line.replace(/\/\*.*?(\*\/|$)/g, (c) => ' '.repeat(c.length));

/**
 * Reads a panel definition. Throws PanelError for a mistake, with its line. With `table` the panel
 * is for TBDISPL and must have a )MODEL section; without it, it must not have one.
 */
export function parsePanel(name: string, text: string, options: { readonly table?: boolean } = {}): PanelDefinition {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  let section = 'BODY';
  let defaults: [string, string, string] = ['%', '+', '_'];
  const attrLines: { text: string; line: number }[] = [];
  const body: string[] = [];
  const sections: Record<string, { text: string; line: number }[]> = { INIT: [], REINIT: [], PROC: [] };
  let bodyHeader = '';
  let seenBody = false;
  const modelLines: string[] = [];
  let modelHeader: { text: string; line: number } | undefined;
  let returns = false;
  lines.forEach((raw, i) => {
    const head = /^\)(\w+)\b(.*)$/.exec(raw);
    if (head) {
      section = head[1]!.toUpperCase();
      const rest = head[2] ?? '';
      const d = /DEFAULT\(\s*(\S{3})\s*\)/i.exec(rest);
      if (section === 'ATTR' && d) defaults = Array.from(d[1]!) as [string, string, string];
      if (section === 'BODY') { bodyHeader = rest; seenBody = true; if (d) defaults = Array.from(d[1]!) as [string, string, string]; }
      if (section === 'REINIT' || section === 'PROC') returns = true;
      if (section === 'AREA') throw new PanelError(i + 1, ')AREA is not supported: scrollable areas are not available');
      if (section === 'MODEL') {
        if (!options.table) throw new PanelError(i + 1, ')MODEL is for table displays: show this panel with TBDISPL');
        if (modelHeader) throw new PanelError(i + 1, 'The panel has more than one )MODEL section');
        modelHeader = { text: rest, line: i + 1 };
      }
      return;
    }
    if (section === 'END') return;
    if (section === 'ATTR') attrLines.push({ text: uncomment(raw), line: i + 1 });
    else if (section === 'BODY') body.push(raw);
    else if (section === 'MODEL') modelLines.push(raw);
    else if (sections[section]) sections[section]!.push({ text: raw, line: i + 1 });
    // )PANEL, )CCSID, )FIELD, )HELP, )PNTS, )LIST, )ABC... are read and left out.
  });
  if (!seenBody && !body.length) throw new PanelError(0, 'The panel has no )BODY');
  if (defaults.some((c) => c === '&' || c === ' ')) throw new PanelError(0, 'DEFAULT needs three characters other than & and blank');
  if (options.table && !modelHeader) throw new PanelError(0, 'TBDISPL needs a panel with a )MODEL section');
  const defaultAttributes = (inModel: boolean): Map<string, Attribute> => new Map([
    [defaults[0], attribute(new Map([['TYPE', 'TEXT'], ['INTENS', 'HIGH']]), 0, inModel)],
    [defaults[1], attribute(new Map([['TYPE', 'TEXT'], ['INTENS', 'LOW']]), 0, inModel)],
    [defaults[2], attribute(new Map([['TYPE', 'INPUT'], ['INTENS', 'HIGH']]), 0, inModel)],
  ]);
  const attrs = defaultAttributes(false);
  const modelAttrs = defaultAttributes(true);
  for (const { text: t, line } of attrLines) {
    const m = /^\s*(\S)\s+(.*)$/u.exec(t);
    if (!t.trim()) continue;
    if (!m) throw new PanelError(line, 'An attribute statement is a character and its keywords, such as @ TYPE(INPUT)');
    const words = keywords(m[2]!);
    if (words.has('AREA')) throw new PanelError(line, 'AREA attributes are not supported');
    if (m[1] === '&') throw new PanelError(line, 'The ampersand cannot be an attribute character');
    attrs.set(m[1]!, attribute(words, line));
    modelAttrs.set(m[1]!, attribute(words, line, true));
  }
  const header = keywords(bodyHeader);
  const window = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(header.get('WINDOW') ?? '');
  const expand = header.get('EXPAND');
  if (expand !== undefined && Array.from(expand).length !== 2) throw new PanelError(0, 'EXPAND needs two characters, such as EXPAND(//)');
  const names = new Set<string>(['ZWINTTL']);
  const parsed = { INIT: [] as Statement[], REINIT: [] as Statement[], PROC: [] as Statement[] };
  for (const key of ['INIT', 'REINIT', 'PROC'] as const) parsed[key] = parseStatements(sections[key]!, names);
  // Fields and substituted variables of the body.
  for (const row of body) {
    for (const v of row.matchAll(/&([A-Za-z#$@][\w#$@]{0,7})/g)) names.add(v[1]!.toUpperCase());
  }
  addFieldNames(body, attrs, defaults, names);
  const model = modelHeader && { ...readModel(modelHeader, modelLines), attrs: modelAttrs, returns };
  if (model) {
    for (const line of model.lines) {
      const variable = MODEL_VARIABLE.exec(line)?.[1];
      if (variable) names.add(variable.toUpperCase());
      else addFieldNames([line], modelAttrs, defaults, names);
    }
    for (const n of model.clear) names.add(n);
  }
  const width = header.get('WIDTH');
  if (width?.startsWith('&')) names.add(width.slice(1).toUpperCase());
  return {
    name, attrs, defaults, body, names,
    ...(width ? { width } : {}),
    ...(expand ? { expand: Array.from(expand) as [string, string] } : {}),
    ...(header.has('CMD') ? { cmd: header.get('CMD')!.toUpperCase() } : {}),
    ...(window ? { window: { width: Number(window[1]), depth: Number(window[2]) } } : {}),
    init: parsed.INIT, reinit: parsed.REINIT, proc: parsed.PROC,
    ...(model ? { model } : {}),
  };
}

/** Adds the variables of the input and output fields of some rows. */
function addFieldNames(rows: readonly string[], attrs: ReadonlyMap<string, Attribute>, defaults: readonly string[], names: Set<string>): void {
  for (const row of rows) {
    for (const seg of segments(row, attrs, defaults)) {
      if (seg.attr.kind === 'text') continue;
      const field = NAME.exec(seg.text)?.[0];
      if (field) names.add(field.toUpperCase());
    }
  }
}

const MAX_MODEL_LINES = 8;
/** A variable model line: a variable in column 1 and nothing else. */
const MODEL_VARIABLE = /^&([A-Za-z#$@][\w#$@]{0,7})\.?\s*$/;

/** The )MODEL header with CLEAR and ROWS, and its lines. */
function readModel(header: { readonly text: string; readonly line: number }, lines: readonly string[]): Pick<ModelSection, 'lines' | 'clear' | 'scan'> {
  const { line } = header;
  const words = keywords(header.text);
  // What is left without the KEYWORD(value) pairs can only be a mistake, or a keyword that is not supported.
  const rest = header.text.replace(/[A-Za-z]+\s*\([^)]*\)/g, ' ').trim();
  const unknown = [...words.keys()].find((k) => k !== 'CLEAR' && k !== 'ROWS') ?? rest;
  if (unknown) throw new PanelError(line, `)MODEL can have CLEAR(names) and ROWS(ALL or SCAN), not ${unknown}`);
  const rows = (words.get('ROWS') ?? 'ALL').toUpperCase();
  if (rows !== 'ALL' && rows !== 'SCAN') throw new PanelError(line, `ROWS(${rows}) must be ALL or SCAN`);
  const clear = (words.get('CLEAR') ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean);
  const wrong = clear.find((n) => NAME.exec(n)?.[0] !== n);
  if (wrong) throw new PanelError(line, `CLEAR has ${wrong}, which is not a variable name`);
  checkModelLines(lines, line);
  lines.forEach((text, i) => {
    if (/^&[A-Za-z#$@]/.test(text) && !MODEL_VARIABLE.test(text)) throw new PanelError(line + i + 1, 'A variable model line can have only the variable');
  });
  return { lines, clear: new Set(clear), scan: rows === 'SCAN' };
}

function checkModelLines(lines: readonly string[], line: number): void {
  if (!lines.length || lines.length > MAX_MODEL_LINES) throw new PanelError(line, `)MODEL must have 1 to ${MAX_MODEL_LINES} lines, and not ${lines.length}`);
}

/**
 * Replaces the variable model lines of a table display panel by the values of their variables, and
 * leaves out those with the value OMIT. That is done once, before )INIT, as in ISPF. The result has
 * the names of the new fields too.
 */
export function withModelLines(def: PanelDefinition, get: (name: string) => string | undefined): PanelDefinition {
  const { model } = def;
  if (!model?.lines.some((line) => MODEL_VARIABLE.test(line))) return def;
  const names = new Set(def.names);
  const lines = model.lines.flatMap((line) => {
    const variable = MODEL_VARIABLE.exec(line)?.[1]?.toUpperCase();
    if (!variable) return [line];
    const value = get(variable) ?? '';
    if (/^OMIT\b/i.test(value)) return [];
    if (/[\r\n]/.test(value)) throw new PanelError(0, `The value of the model line &${variable} is more than one line`);
    if (/^&[A-Za-z#$@]/.test(value)) throw new PanelError(0, `The value of the model line &${variable} cannot be a variable again`);
    addFieldNames([value], model.attrs, def.defaults, names);
    return [value];
  });
  checkModelLines(lines, 0);
  return { ...def, names, model: { ...model, lines } };
}

// ------------------------------------------------------------------ statements

/** A logical line: physical lines joined while parentheses are open, with the place of each part. */
interface Logical {
  readonly text: string;
  /** Where each physical line starts in `text`, with its line number. */
  readonly parts: readonly { readonly at: number; readonly line: number }[];
}

function logicalLines(lines: readonly { text: string; line: number }[]): Logical[] {
  const out: Logical[] = [];
  let text = '';
  let parts: { at: number; line: number }[] = [];
  let depth = 0;
  for (const { text: raw, line } of lines) {
    const clean = uncomment(raw);
    parts.push({ at: text.length, line });
    text += clean;
    let quoted = false;
    for (const ch of clean) {
      if (ch === "'") quoted = !quoted;
      else if (!quoted && ch === '(') depth++;
      else if (!quoted && ch === ')') depth = Math.max(0, depth - 1);
    }
    if (depth > 0) { text += ' '; continue; }
    if (text.trim()) out.push({ text, parts });
    text = '';
    parts = [];
  }
  if (text.trim()) out.push({ text, parts });
  return out;
}

/** Reads statements of one logical line at a time: the place of a statement decides about IF and ELSE. */
class Scanner {
  pos = 0;
  constructor(readonly src: string, private readonly where: Logical, private readonly names: Set<string>) {}

  get line(): number {
    return this.part(this.pos).line;
  }
  /** Column of a position in its physical line, from 1. */
  col(pos: number): number {
    return pos - this.part(pos).at + 1;
  }
  private part(pos: number): { at: number; line: number } {
    return this.where.parts.findLast((p) => p.at <= pos) ?? this.where.parts[0] ?? { at: 0, line: 0 };
  }
  fail(message: string): never {
    throw new PanelError(this.line, message);
  }
  blanks(): void {
    while (this.pos < this.src.length && /\s/.test(this.src.charAt(this.pos))) this.pos++;
  }
  get done(): boolean {
    this.blanks();
    return this.pos >= this.src.length;
  }
  rest(): string {
    return this.src.slice(this.pos);
  }
  take(re: RegExp): RegExpExecArray | undefined {
    this.blanks();
    const m = new RegExp(re.source, `${re.flags.replace('y', '')}y`);
    m.lastIndex = this.pos;
    const hit = m.exec(this.src);
    if (!hit) return undefined;
    this.pos = m.lastIndex;
    return hit;
  }
  expect(re: RegExp, what: string): RegExpExecArray {
    return this.take(re) ?? this.fail(`${what} expected at "${this.rest().trim().slice(0, 20)}"`);
  }
  /** The text up to the parenthesis that closes one already read. */
  inner(): string {
    let depth = 1;
    let quoted = false;
    const start = this.pos;
    for (; this.pos < this.src.length; this.pos++) {
      const ch = this.src.charAt(this.pos);
      if (ch === "'") quoted = !quoted;
      else if (!quoted && ch === '(') depth++;
      else if (!quoted && ch === ')' && --depth === 0) return this.src.slice(start, this.pos++);
    }
    return this.fail('Missing closing parenthesis');
  }
  variable(name: string): string {
    const n = name.toUpperCase();
    this.names.add(n);
    return n;
  }

  /** One value: 'text', &VAR, .CONTROL, a function such as TRUNC(...), or a word. */
  atom(stops = /[\s,()=<>¬^!|]/): Expr {
    this.blanks();
    const ch = this.src.charAt(this.pos);
    if (ch === "'") {
      let v = '';
      for (this.pos++; this.pos < this.src.length; this.pos++) {
        const c = this.src.charAt(this.pos);
        if (c !== "'") { v += c; continue; }
        if (this.src.charAt(this.pos + 1) === "'") { v += "'"; this.pos++; continue; }
        this.pos++;
        return { k: 'lit', v, quoted: true };
      }
      return this.fail('Missing closing quote');
    }
    const fn = this.take(/(TRUNC|TRANS|UPPER|LENGTH|VSYM)\s*\(/i);
    if (fn) return this.call(fn[1]!.toUpperCase(), this.inner());
    const v = this.take(/&([A-Za-z#$@][\w#$@]{0,7})/);
    // &Z is the null literal of the manual.
    if (v) return v[1]!.toUpperCase() === 'Z' ? { k: 'lit', v: '', quoted: true } : { k: 'var', name: this.variable(v[1]!) };
    const c = this.take(/\.([A-Za-z]+)/);
    if (c) return { k: 'ctl', name: c[1]!.toUpperCase() };
    let word = '';
    while (this.pos < this.src.length && !stops.test(this.src.charAt(this.pos))) word += this.src.charAt(this.pos++);
    if (!word) this.fail(`A value is expected at "${this.rest().trim().slice(0, 20)}"`);
    return { k: 'lit', v: word, quoted: false };
  }

  private call(name: string, args: string): Expr {
    const inner = new Scanner(args, { text: args, parts: [{ at: 0, line: this.line }] }, this.names);
    if (name === 'VSYM') return inner.atom();
    if (name === 'UPPER' || name === 'LENGTH') {
      const n = inner.expect(/&?([A-Za-z#$@][\w#$@]{0,7})/, 'A variable name');
      return { k: name === 'UPPER' ? 'upper' : 'length', name: this.variable(n[1]!) };
    }
    const of = inner.atom(/[\s,()]/);
    if (name === 'TRUNC') {
      inner.expect(/,/, 'A comma');
      const at = inner.atom(/[\s,()]/);
      if (!inner.done) inner.fail('TRUNC has two operands');
      return { k: 'trunc', of, at };
    }
    // TRANS(&V a,b c,d *,e MSG=id): pairs of values separated by blanks.
    const pairs: [Expr | '*', Expr | '*'][] = [];
    let msg: string | undefined;
    while (!inner.done) {
      const m = inner.take(/MSG\s*=\s*([A-Za-z#$@][\w#$@]*)/i);
      if (m) { msg = m[1]!.toUpperCase(); continue; }
      const a = inner.atom(/[\s,()]/);
      inner.expect(/,/, 'A comma between the two values of a pair');
      const b = inner.atom(/[\s,()]/);
      const star = (e: Expr): Expr | '*' => (e.k === 'lit' && !e.quoted && e.v === '*' ? '*' : e);
      pairs.push([star(a), star(b)]);
    }
    return { k: 'trans', of, pairs, ...(msg ? { msg } : {}) };
  }

  /** VER (&VAR,NB,keyword,values,MSG=id) without its parentheses. */
  ver(args: string): Ver {
    const parts = splitTop(args).map((p) => p.trim());
    const first = parts.shift() ?? '';
    const name = /^(?:&?([A-Za-z#$@][\w#$@]{0,7})|VSYM\s*\(\s*&?([A-Za-z#$@][\w#$@]{0,7})\s*\))$/i.exec(first);
    if (!name) this.fail(`VER needs a variable, not "${first}"`);
    let msg: string | undefined;
    const rest = parts.filter((p) => {
      const m = /^MSG\s*=\s*(\S+)$/i.exec(p);
      if (m) msg = m[1]!.toUpperCase();
      return !m;
    });
    let nb = false;
    if (/^(NB|NONBLANK)$/i.test(rest[0] ?? '')) { nb = true; rest.shift(); }
    const keyword = (rest.shift() ?? '').toUpperCase();
    const values = rest.map((p) => new Scanner(p, { text: p, parts: [{ at: 0, line: this.line }] }, this.names).atom(/[,()]/));
    if (!nb && !keyword) this.fail('VER needs NB or a keyword such as NUM or LIST');
    return { name: this.variable(name[1] ?? name[2]!), nb, keyword, values, ...(msg ? { msg } : {}) };
  }

  /** IF (...) without its parentheses: comparisons and VER joined by AND or OR, where AND binds closer. */
  condition(): Cond {
    let a = this.conjunction();
    while (this.take(/(OR\b|\|)/i)) a = { k: 'or', a, b: this.conjunction() };
    return a;
  }
  private conjunction(): Cond {
    let a = this.comparison();
    // A lone & joins two conditions; &NAME is a variable.
    while (this.take(/(AND\b|&(?![A-Za-z#$@]))/i)) a = { k: 'and', a, b: this.comparison() };
    return a;
  }
  private comparison(): Cond {
    const ver = this.take(/VER\s*\(/i);
    if (ver) return { k: 'ver', ver: this.ver(this.inner()) };
    const left = this.atom();
    const op = this.expect(/(¬=|\^=|!=|>=|<=|¬>|¬<|\^>|\^<|=|>|<|(?:EQ|NE|GT|LT|GE|LE|NG|NL)\b)/i, 'A comparison operator')[1]!.toUpperCase();
    const values = [this.atom()];
    while (this.take(/,/)) values.push(this.atom());
    return { k: 'cmp', left, op: OPERATORS[op] ?? op, values };
  }
}

const OPERATORS: Readonly<Record<string, string>> = { '=': 'EQ', '¬=': 'NE', '^=': 'NE', '!=': 'NE', '>': 'GT', '<': 'LT', '>=': 'GE', '<=': 'LE', '¬>': 'NG', '^>': 'NG', '¬<': 'NL', '^<': 'NL' };

/** Splits on commas that are not inside quotes or parentheses. */
function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === '(') depth++;
    else if (!quoted && ch === ')') depth--;
    else if (!quoted && !depth && ch === ',') { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

function parseStatements(lines: readonly { text: string; line: number }[], names: Set<string>): Statement[] {
  const out: Statement[] = [];
  for (const logical of logicalLines(lines)) {
    const s = new Scanner(logical.text, logical, names);
    while (!s.done) {
      const col = s.col(s.pos);
      const line = s.line;
      const at = { line, col };
      let m: RegExpExecArray | undefined;
      if ((m = s.take(/([A-Za-z][A-Za-z0-9]{0,7}):(?!=)/))) out.push({ ...at, k: 'label', label: m[1]!.toUpperCase() });
      else if (s.take(/IF\s*\(/i)) {
        const inner = s.inner();
        const c = new Scanner(inner, { text: inner, parts: [{ at: 0, line }] }, names);
        const cond = c.condition();
        if (!c.done) c.fail(`Cannot read the condition at "${c.rest().trim().slice(0, 20)}"`);
        out.push({ ...at, k: 'if', cond });
      } else if (s.take(/ELSE\b/i)) out.push({ ...at, k: 'else' });
      else if (s.take(/VER\s*\(/i)) out.push({ ...at, k: 'ver', ver: s.ver(s.inner()) });
      else if (s.take(/EXIT\b/i)) out.push({ ...at, k: 'exit' });
      else if ((m = s.take(/GOTO\s+([A-Za-z][A-Za-z0-9]{0,7})\b/i))) out.push({ ...at, k: 'goto', label: m[1]!.toUpperCase() });
      else if (s.take(/REFRESH\b/i)) { if (s.take(/\(/)) s.inner(); else s.take(/\*/); out.push({ ...at, k: 'refresh' }); }
      else if ((m = s.take(/(VGET|VPUT)\s*(?=\(|&|[A-Za-z])/i))) {
        const list = s.take(/\(/) ? s.inner() : s.expect(/&?[A-Za-z#$@][\w#$@]*/, 'A variable name')[0];
        const pool = s.take(/(ASIS|SHARED|PROFILE)\b/i)?.[1]?.toUpperCase() ?? 'ASIS';
        out.push({ ...at, k: m[1]!.toUpperCase() === 'VGET' ? 'vget' : 'vput', names: list.split(/[\s,]+/).filter(Boolean).map((n) => s.variable(n.replace(/^&/, ''))), pool });
      } else if ((m = s.take(/(&[A-Za-z#$@][\w#$@]{0,7}|\.[A-Za-z]+)\s*(?:\(\s*([^)]*?)\s*\))?\s*=/))) {
        const target = m[1]!.startsWith('&') ? s.variable(m[1]!.slice(1)) : m[1]!.toUpperCase();
        const value = s.atom(/\s/);
        out.push({ ...at, k: 'assign', target, ...(m[2] ? { field: m[2].replace(/^&/, '').toUpperCase() } : {}), value });
        // .ZVARS names the Z fields: their variables are needed too.
        if (target === '.ZVARS' && value.k === 'lit') for (const n of value.v.replace(/[()]/g, ' ').split(/[\s,]+/).filter(Boolean)) s.variable(n);
      } else s.fail(`Unknown statement "${s.rest().trim().slice(0, 30)}"`);
    }
  }
  return out;
}

// ------------------------------------------------------------------ body

interface Segment {
  readonly attr: Attribute;
  /** Column after the attribute character. */
  readonly col: number;
  readonly text: string;
  /** Another segment follows on the row. */
  readonly closed: boolean;
}

/** The fields of a body row: each attribute character starts one, and shows as a blank. */
function segments(row: string, attrs: ReadonlyMap<string, Attribute>, defaults: readonly string[]): Segment[] {
  const out: { attr: Attribute; col: number; text: string }[] = [];
  // Text before the first attribute character is low-intensity text.
  let current = { attr: attrs.get(defaults[1]!)!, col: 0, text: '' };
  let col = 0;
  // A tab in a panel body becomes blanks to its tab stop, as Grid.put draws it.
  for (const ch of row.includes('\t') ? expandTabs(row) : row) {
    const attr = attrs.get(ch);
    if (attr) {
      out.push(current);
      col++;
      current = { attr, col, text: '' };
      continue;
    }
    current.text += ch;
    col += Math.max(1, textColumns(ch));
  }
  out.push(current);
  return out.filter((s, i) => i > 0 || s.text).map((s, i, all) => ({ ...s, closed: i < all.length - 1 }));
}

export interface LaidText {
  readonly row: number;
  readonly col: number;
  readonly text: string;
  readonly attr: Attribute;
}
export interface LaidField {
  /** Number of the field in the body, the same for every width. */
  readonly index: number;
  readonly name: string;
  readonly row: number;
  readonly col: number;
  /** Columns that the field shows. */
  readonly width: number;
  /** Characters that it takes: more than `width` when a field at the end of a row is cut by the window. */
  readonly length: number;
  readonly attr: Attribute;
  readonly command: boolean;
}
export interface PanelLayout {
  readonly texts: readonly LaidText[];
  readonly fields: readonly LaidField[];
  readonly rows: number;
  readonly cols: number;
}

/** Repeats the characters between the EXPAND delimiters so that the row is `width` columns wide, or narrower. */
function expandRow(row: string, delimiters: readonly [string, string] | undefined, width: number): string {
  if (!delimiters) return row;
  const esc = (c: string): string => c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
  const re = new RegExp(`${esc(delimiters[0])}(.)${esc(delimiters[1])}`, 'gu');
  const found = [...row.matchAll(re)];
  if (!found.length) return row;
  const base = textColumns(row.replace(re, ''));
  const extra = width - base;
  // Every repeated character gets the same share; in a narrow window they can all go.
  const share = Math.floor(extra / found.length);
  let left = extra - share * found.length;
  return row.replace(re, (_all, ch: string) => ch.repeat(Math.max(0, share + (left-- > 0 ? 1 : 0))));
}

// ------------------------------------------------------------------ running a panel

/** Variables of a panel display: those read from the macro, and the pools behind them. */
export class DialogVariables {
  private readonly local = new Map<string, string>();
  /** Variables that the panel set; they go back to the macro. */
  readonly changed = new Set<string>();

  constructor(private readonly fallback: (name: string) => string | undefined) {}

  load(names: readonly string[], values: readonly (string | undefined)[]): void {
    names.forEach((n, i) => { const v = values[i]; if (v !== undefined && !this.changed.has(n)) this.local.set(n, v); });
  }
  has(name: string): boolean {
    return this.local.has(name);
  }
  get(name: string): string | undefined {
    return this.local.get(name) ?? this.fallback(name);
  }
  set(name: string, value: string): void {
    this.local.set(name, value);
    this.changed.add(name);
  }
  /** For the next service call, which reads the variables again. */
  reset(): void {
    this.local.clear();
    this.changed.clear();
  }
  /** Remembers how some variables are now. The returned function puts them back, as if they had not been set since. */
  keep(names: Iterable<string>): () => void {
    const before = [...names].map((name) => ({ name, value: this.local.get(name), changed: this.changed.has(name) }));
    return () => {
      for (const { name, value, changed } of before) {
        if (value === undefined) this.local.delete(name);
        else this.local.set(name, value);
        if (!changed) this.changed.delete(name);
      }
    };
  }
}

export interface PanelServices {
  message(id: string): Promise<DialogMessage | undefined>;
  /** Reads more variables of the macro, for the text of a message. */
  load(names: readonly string[]): Promise<void>;
  /** VPUT and VGET of panel statements. */
  readonly pools: { readonly shared: Map<string, string>; readonly profile: Map<string, string>; saveProfile(): void };
}

/** A message that is waiting to be shown: the id of a message definition, or a text of its own. */
type Pending = { readonly id: string } | { readonly own: ShownMessage };

const fail = (short: string, long: string): Pending => ({ own: { short, long, alarm: true, severity: 'error' } });
const PICTURE: Readonly<Record<string, RegExp>> = { C: /./u, A: /[A-Za-z#$@]/, N: /\d/, 9: /\d/, X: /[\dA-Fa-f]/ };
const QUALIFIER = '[A-Za-z#$@][\\w#$@-]{0,7}';
const DSNAME = new RegExp(`^(?:'${QUALIFIER}(?:\\.${QUALIFIER})*(?:\\([A-Za-z#$@][\\w#$@]{0,7}\\))?'|${QUALIFIER}(?:\\.${QUALIFIER})*(?:\\([A-Za-z#$@][\\w#$@]{0,7}\\))?)$`);
const PATTERNS = (s: string): string => s.replace(/[*%]/g, 'A');

function validDate(y: number, m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * One display of a panel, from )INIT to the end of )PROC. The application shows the layout,
 * gives the typed values to `submit`, and redisplays the panel while a message is set.
 */
export class PanelRun {
  message: ShownMessage | undefined;
  /** .ALARM = YES or a message with an alarm. */
  alarm = false;
  private trail = '';
  private cursor: string | undefined;
  private csrpos = 0;
  private pending: Pending | undefined;
  /** Field of the message: the one that was last referred to. */
  private messageField: string | undefined;
  private lastField: string | undefined;
  private resp = '';
  /** The panel itself set .RESP. Only then it decides how the display ends; otherwise .RESP just tells the key. */
  private respAssigned = false;
  private help = '';
  private zvars: string[] = [];
  private readonly overrides = new Map<string, Map<string, string>>();
  private fieldNames: Set<string> = new Set();
  private modelFields: { readonly zvars: readonly string[]; readonly names: ReadonlySet<string> } | undefined;
  /** What the panel assigned to .CSRROW, and to .AUTOSEL in )INIT or )REINIT. Only TBDISPL uses them. */
  csrrow: string | undefined;
  autosel: string | undefined;
  /** The rowid of the current row of a table display. .ATTR of a )MODEL field is for this row only, or for all rows without one. */
  currentRow: number | undefined;

  constructor(readonly def: PanelDefinition, readonly vars: DialogVariables, private readonly services: PanelServices) {}

  get name(): string {
    return this.def.name;
  }

  /** Runs )INIT, or )REINIT for a redisplay; `msg` and `cursor` are the operands of DISPLAY. A message of SETMSG has its text already. */
  async start(msg?: string | ShownMessage, cursor?: string, redisplay = false): Promise<void> {
    this.fieldNames = new Set(this.layout(80).fields.map((f) => f.name));
    if (cursor) this.cursor = cursor.toUpperCase();
    // The operands come first; .MSG and .CURSOR of the section override them.
    this.pending = undefined;
    this.execute(redisplay ? this.def.reinit : this.def.init, true);
    // .ZVARS of the section can have named the Z fields.
    this.fieldNames = new Set(this.layout(80).fields.map((f) => f.name));
    if (msg && !this.pending) this.pending = typeof msg === 'string' ? { id: msg.toUpperCase() } : { own: msg };
    await this.showPending(true);
  }

  /** The names of the )MODEL fields. .ZVARS can change them, so they belong to one list of names. */
  private get modelNames(): ReadonlySet<string> {
    if (this.modelFields?.zvars !== this.zvars) this.modelFields = { zvars: this.zvars, names: new Set(this.layoutModel(80).fields.map((f) => f.name)) };
    return this.modelFields.names;
  }

  private isField(name: string): boolean {
    return this.fieldNames.has(name) || this.modelNames.has(name);
  }

  /** Before `start`, whenever TBDISPL shows a panel: forgets the cursor and the message of the last display. `position` is CSRPOS, from 1. */
  renew(position = 1): void {
    this.cursor = this.messageField = this.lastField = this.message = this.csrrow = this.autosel = undefined;
    this.csrpos = Math.max(0, position - 1);
    this.alarm = false;
  }

  /** The field for the cursor by name, if a message, the panel or the program named one, and the place in it, from 0. */
  get wantedCursor(): { readonly name: string | undefined; readonly pos: number } {
    return { name: (this.messageField ?? this.cursor)?.trim() || undefined, pos: this.csrpos };
  }

  /** True when the panel has an input or output field with this name. */
  hasField(name: string): boolean {
    return this.isField(name.toUpperCase());
  }

  /** Where everything of the body is for a window `width` columns wide. */
  layout(width: number): PanelLayout {
    return this.lay(this.def.body, this.def.attrs, width, { z: 0, command: this.def.cmd }, 'Row');
  }

  /** The lines of one table row in a window `width` columns wide; empty for a panel without )MODEL. */
  layoutModel(width: number): PanelLayout {
    const { def } = this;
    if (!def.model) return { texts: [], fields: [], rows: 0, cols: 0 };
    // .ZVARS names the Z fields of the body first.
    const state = { z: 0, command: def.cmd };
    this.lay(def.body, def.attrs, width, state, 'Row');
    return this.lay(def.model.lines, def.model.attrs, width, { z: state.z, command: '' }, 'Model line');
  }

  /** `state` goes on from the body to the model lines. Variables in the text of model lines are not replaced, as in ISPF. */
  private lay(lines: readonly string[], attrs: ReadonlyMap<string, Attribute>, width: number, state: { z: number; command: string | undefined }, what: 'Row' | 'Model line'): PanelLayout {
    const { def } = this;
    const texts: LaidText[] = [];
    const fields: LaidField[] = [];
    let cols = 0;
    let index = 0;
    const declared = Number(def.width && def.width.startsWith('&') ? this.vars.get(def.width.slice(1).toUpperCase()) : def.width);
    // A field at the end of a row reaches the panel width, normally 80 as in the manual.
    const panelWidth = def.expand ? Math.max(width, 1) : Number.isFinite(declared) && declared > 0 ? declared : 80;
    lines.forEach((source, row) => {
      for (const seg of segments(expandRow(source, def.expand, width), attrs, def.defaults)) {
        const own = textColumns(seg.text);
        if (seg.attr.kind === 'text') {
          const text = what === 'Row' ? substitute(seg.text, (n) => this.vars.get(n)) : seg.text;
          // A substituted text keeps to its place when another field follows it.
          const shown = seg.closed ? cut(text, own) : text;
          if (shown.trim() && seg.attr.intens !== 'NON') texts.push({ row, col: seg.col, text: shown, attr: this.attrOf(undefined, seg.attr) });
          cols = Math.max(cols, seg.col + textColumns(shown));
          continue;
        }
        const named = NAME.exec(seg.text)?.[0]?.toUpperCase();
        if (!named) throw new PanelError(0, `${what} ${row + 1} has a field without a name at column ${seg.col + 1}`);
        // Fields named Z get their names from .ZVARS, in order.
        const name = named === 'Z' ? (this.zvars[state.z++] ?? 'Z') : named;
        const length = seg.closed ? Math.max(1, own) : Math.max(own, panelWidth - seg.col, 1);
        const widthShown = seg.closed ? length : Math.max(own, Math.min(length, width - seg.col), 1);
        if (state.command === undefined && seg.attr.kind === 'input') state.command = name;
        fields.push({ index: index++, name, row, col: seg.col, width: widthShown, length, attr: this.attrOf(name, seg.attr), command: seg.attr.kind === 'input' && name === state.command });
        cols = Math.max(cols, seg.col + widthShown);
      }
    });
    return { texts, fields, rows: lines.length, cols };
  }

  /** The attribute of a )MODEL field in one row. */
  rowAttribute(field: LaidField, rowid: number): Attribute {
    return this.attrOf(`${field.name} ${rowid}`, field.attr);
  }

  /** The attribute of a field with the overrides of .ATTR. */
  private attrOf(name: string | undefined, attr: Attribute): Attribute {
    const o = name ? this.overrides.get(name) : undefined;
    if (!o) return attr;
    const color = o.get('COLOR')?.toUpperCase();
    const intens = o.get('INTENS')?.toUpperCase();
    const caps = o.get('CAPS')?.toUpperCase();
    return {
      ...attr,
      ...(color && COLORS[color] ? { fg: COLORS[color] } : {}),
      ...(intens === 'HIGH' || intens === 'LOW' || intens === 'NON' ? { intens } : {}),
      ...(caps === 'ON' || caps === 'OFF' || caps === 'IN' || caps === 'OUT' ? { caps } : {}),
    };
  }

  /** What a field shows when the panel is displayed: CAPS and JUST of the manual. */
  initialValue(field: LaidField): string {
    return this.displayed(field, this.vars.get(field.name) ?? '');
  }

  /** A value as the field shows it. */
  displayed(field: LaidField, value: string): string {
    let v = value;
    if (field.attr.caps === 'ON' || field.attr.caps === 'OUT') v = v.toUpperCase();
    if (field.attr.just === 'LEFT') v = v.trimStart();
    v = v.trimEnd();
    if (field.attr.just === 'RIGHT') {
      v = v.trim();
      // Only table displays count the columns of wide characters here; other panels stay as they were.
      v = ' '.repeat(Math.max(0, field.length - (this.def.model ? textColumns(v) : v.length))) + v;
    }
    return v;
  }

  /** What the variable of an input field gets for a typed text. */
  stored(field: LaidField, raw: string): string {
    const v = field.command || field.attr.just !== 'ASIS' ? raw.trim() : raw.trimEnd();
    return field.attr.caps === 'ON' || field.attr.caps === 'IN' ? v.toUpperCase() : v;
  }

  /** The field for the cursor: the one of .CURSOR or of a message, or else as the manual's default placement says. */
  cursorField(layout: PanelLayout): { field: LaidField; pos: number } | undefined {
    const inputs = layout.fields.filter((f) => f.attr.kind === 'input');
    const wanted = this.messageField ?? this.cursor;
    const named = wanted && inputs.find((f) => f.name === wanted);
    if (named) return { field: named, pos: this.csrpos };
    // The first input field that is first on its row, blank and not ZCMD; else the first input field.
    const first = inputs.find((f) => f.name !== 'ZCMD' && !this.initialValue(f).trim() && !inputs.some((g) => g.row === f.row && g.col < f.col));
    const field = first ?? inputs[0];
    return field && { field, pos: 0 };
  }

  /**
   * Enter or END: stores the input fields and runs )PROC. Returns rc 0 or 8 when the display is
   * over, and undefined when a message makes it go on: then )REINIT has run.
   */
  async submit(layout: PanelLayout, values: ReadonlyMap<number, string>, touched: ReadonlySet<number>, end: boolean): Promise<number | undefined> {
    this.store(layout, values, touched);
    return this.process(end);
  }

  /** The first half of `submit`: stores the input fields. */
  store(layout: PanelLayout, values: ReadonlyMap<number, string>, touched: ReadonlySet<number>): void {
    for (const f of layout.fields) {
      if (f.attr.kind !== 'input') continue;
      const raw = values.get(f.index);
      if (raw === undefined) continue;
      // A value that is longer than its field stays whole when nobody typed in the field.
      const before = this.vars.get(f.name) ?? '';
      if (!touched.has(f.index) && raw === this.initialValue(f) && before.length > f.length) continue;
      this.vars.set(f.name, this.stored(f, raw));
    }
  }

  /** The second half of `submit`: runs )PROC. TBDISPL retrieves the selected row before it. */
  async process(end: boolean): Promise<number | undefined> {
    this.csrrow = undefined;
    this.pending = undefined;
    this.messageField = undefined;
    this.message = undefined;
    this.alarm = false;
    this.resp = end ? 'END' : 'ENTER';
    this.respAssigned = false;
    this.execute(this.def.proc, false);
    // After END no message is shown, as DISPLAY of the Services Guide says.
    if (end) return 8;
    const forced = this.respAssigned ? this.resp : '';
    if (forced === 'END') return 8;
    if (!this.pending || forced === 'ENTER') return 0;
    const field = this.messageField;
    this.execute(this.def.reinit, true);
    this.messageField = field;
    await this.showPending(false);
    return undefined;
  }

  private async showPending(atStart: boolean): Promise<void> {
    const p = this.pending;
    this.pending = undefined;
    if (!p) return;
    if ('own' in p) { this.message = p.own; this.alarm ||= p.own.alarm; return; }
    const m = await this.services.message(p.id);
    if (!m) {
      if (atStart) throw new CommandError('Message not found', `Message ${p.id} is not in the msgs folder of a panel folder`, 12);
      this.message = { short: p.id, long: `Message ${p.id} is not in the msgs folder of a panel folder`, alarm: true, severity: 'error' };
      return;
    }
    await this.services.load([...new Set([...variablesOf(m.short), ...variablesOf(m.long)])].filter((n) => !this.vars.has(n)));
    this.message = showMessage(m, (n) => this.vars.get(n));
    this.alarm ||= m.alarm;
  }

  // -------------------------------------------------------------- statements

  /** Runs a section. In )INIT and )REINIT the first .CURSOR counts; later ones are left out. */
  private execute(statements: readonly Statement[], initial: boolean): void {
    let cursorSet = false;
    let pc = 0;
    // A section cannot loop, since GOTO goes downward only; this is a guard all the same.
    for (let steps = 0; pc < statements.length && steps < 100_000; steps++) {
      const s = statements[pc]!;
      switch (s.k) {
        case 'if': {
          if (this.test(s.cond)) { pc++; break; }
          const end = blockEnd(statements, pc, s.col);
          const next = statements[end];
          pc = next?.k === 'else' && next.col === s.col ? end + 1 : end;
          break;
        }
        // Reached after the statements of a true IF: the ELSE part is left out.
        case 'else': pc = blockEnd(statements, pc, s.col); break;
        case 'goto': {
          const to = statements.findIndex((t, i) => i > pc && t.k === 'label' && t.label === s.label);
          if (to < 0) throw new PanelError(s.line, `GOTO ${s.label}: no such label below it in this section`);
          pc = to + 1;
          break;
        }
        case 'exit': return;
        case 'ver': this.verify(s.ver); pc++; break;
        case 'vget': case 'vput': this.pool(s.k, s.names, s.pool); pc++; break;
        case 'assign': {
          if (s.target === '.CURSOR' && initial) {
            if (!cursorSet) { this.cursor = this.value(s.value).toUpperCase(); cursorSet = true; }
          // ISPF ignores .AUTOSEL in )PROC.
          } else if (s.target !== '.AUTOSEL' || initial) this.assign(s.target, s.field, s.value);
          pc++;
          break;
        }
        default: pc++;
      }
    }
  }

  private pool(kind: 'vget' | 'vput', names: readonly string[], pool: string): void {
    const { shared, profile } = this.services.pools;
    for (const n of names) {
      if (kind === 'vput') {
        const v = this.vars.get(n) ?? '';
        (pool === 'PROFILE' ? profile : shared).set(n, v);
      } else {
        const v = pool === 'PROFILE' ? profile.get(n) : pool === 'SHARED' ? shared.get(n) : (shared.get(n) ?? profile.get(n));
        if (v !== undefined) this.vars.set(n, v);
      }
    }
    if (kind === 'vput' && pool === 'PROFILE') this.services.pools.saveProfile();
  }

  private assign(target: string, field: string | undefined, e: Expr): void {
    const v = this.value(e);
    switch (target) {
      case '.CURSOR': this.cursor = v.toUpperCase(); return;
      case '.CSRPOS': this.csrpos = Math.max(0, Number(v) - 1 || 0); return;
      case '.MSG': if (v.trim()) this.setMessage({ id: v.trim().toUpperCase() }); return;
      case '.HELP': this.help = v; return;
      case '.ALARM': this.alarm = /^Y/i.test(v); return;
      case '.RESP': this.resp = v.trim().toUpperCase(); this.respAssigned = true; return;
      case '.TRAIL': this.trail = v; return;
      case '.CSRROW': this.csrrow = v.trim(); return;
      case '.AUTOSEL': this.autosel = v.trim().toUpperCase(); return;
      case '.ZVARS': this.zvars = v.replace(/[()]/g, ' ').split(/[\s,]+/).filter(Boolean).map((n) => n.toUpperCase()); return;
      case '.ATTR': {
        const name = field === '.CURSOR' ? this.cursor : field;
        if (!name) return;
        const key = this.currentRow !== undefined && this.modelNames.has(name) ? `${name} ${this.currentRow}` : name;
        this.overrides.set(key, new Map([...(this.overrides.get(key) ?? []), ...keywords(v)]));
        return;
      }
    }
    // Other control variables, such as .PFKEY, have no meaning here.
    if (target.startsWith('.')) return;
    this.vars.set(target, v);
    if (this.isField(target)) this.lastField = target;
  }

  /** The first message counts; the cursor goes to the field that was last referred to. */
  private setMessage(p: Pending, field = this.lastField): void {
    if (this.pending) return;
    this.pending = p;
    this.messageField = field && this.isField(field) ? field : undefined;
  }

  private value(e: Expr): string {
    switch (e.k) {
      case 'lit': return e.v;
      case 'var': if (this.isField(e.name)) this.lastField = e.name; return this.vars.get(e.name) ?? '';
      case 'ctl': return e.name === 'TRAIL' ? this.trail : e.name === 'CURSOR' ? (this.cursor ?? '') : e.name === 'RESP' ? this.resp : e.name === 'HELP' ? this.help : e.name === 'CSRROW' ? (this.csrrow ?? '') : e.name === 'MSG' && this.pending && 'id' in this.pending ? this.pending.id : '';
      case 'upper': return (this.vars.get(e.name) ?? '').toUpperCase();
      case 'length': return String((this.vars.get(e.name) ?? '').length);
      case 'trunc': {
        const v = this.value(e.of);
        const at = this.value(e.at);
        // .TRAIL is set to blanks first, and then gets the rest.
        this.trail = '';
        if (/^\d+$/.test(at.trim())) { const n = Number(at); this.trail = v.slice(n); return v.slice(0, n); }
        const i = v.indexOf(at.charAt(0));
        if (!at || i < 0) return v;
        this.trail = v.slice(i + 1);
        return v.slice(0, i);
      }
      case 'trans': {
        const v = this.value(e.of).trimEnd();
        for (const [a, b] of e.pairs) {
          if (a !== '*' && this.value(a).trimEnd() !== v) continue;
          return b === '*' ? v : this.value(b);
        }
        if (e.msg) this.setMessage({ id: e.msg }, e.of.k === 'var' ? e.of.name : this.lastField);
        return '';
      }
    }
  }

  private test(c: Cond): boolean {
    switch (c.k) {
      case 'and': return this.test(c.a) && this.test(c.b);
      case 'or': return this.test(c.a) || this.test(c.b);
      case 'ver': return this.check(c.ver) === undefined;
      case 'cmp': {
        const left = this.value(c.left).trimEnd();
        const values = c.values.map((v) => this.value(v).trimEnd());
        if (c.op === 'EQ') return values.some((v) => compare(left, v) === 0);
        if (c.op === 'NE') return values.every((v) => compare(left, v) !== 0);
        const n = compare(left, values[0] ?? '');
        return { GT: n > 0, LT: n < 0, GE: n >= 0, LE: n <= 0, NG: n <= 0, NL: n >= 0 }[c.op] ?? false;
      }
    }
  }

  /** VER: a failure sets .MSG and the cursor, and the section goes on. */
  private verify(v: Ver): void {
    this.lastField = v.name;
    const failed = this.check(v);
    if (failed) this.setMessage(v.msg ? { id: v.msg } : failed, v.name);
  }

  /** Undefined when the value passes; otherwise the message of ISPF for it. */
  private check(v: Ver): Pending | undefined {
    const raw = this.vars.get(v.name) ?? '';
    const value = raw.trim();
    const list = (): string[] => v.values.map((x) => this.value(x).trimEnd());
    const listVar = (): string[] => (this.value(v.values[0] ?? { k: 'lit', v: '', quoted: true }).match(/'(?:[^']|'')*'|[^\s,]+/g) ?? []).map((w) => (w.startsWith("'") ? w.slice(1, -1).replace(/''/g, "'") : w));
    if (!value) {
      if (v.nb || v.keyword === 'LISTX' || v.keyword === 'LISTVX') return fail('Enter required field', `Enter a value for ${v.name}: the field must not be blank`);
      return undefined;
    }
    const re = (r: RegExp, short: string, long: string): Pending | undefined => (r.test(value) ? undefined : fail(short, long));
    switch (v.keyword) {
      case '': return undefined;
      case 'ALPHA': return re(/^[A-Za-z#$@]+$/, 'Must be alphabetic', `${v.name} may have only the letters A-Z and a-z, #, $ and @`);
      case 'ALPHAB': return re(/^[A-Za-z]+$/, 'Must be alphabetic', `${v.name} may have only the letters A-Z and a-z`);
      case 'NUM': return re(/^\d+$/, 'Must be numeric', `${v.name} may have only the digits 0-9`);
      case 'ENUM': return re(/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?[+-]?$/, 'Must be numeric', `${v.name} must be a number; a sign, delimiters and a decimal point are allowed`);
      case 'HEX': return re(/^[\dA-Fa-f]+$/, 'Must be hexadecimal', `${v.name} may have only 0-9 and A-F`);
      case 'BIT': return re(/^[01]+$/, 'Must be 0 or 1', `${v.name} may have only zeros and ones`);
      case 'NAME': return re(/^[A-Za-z#$@][\w#$@]{0,7}$/, 'Invalid name', `${v.name} must have 1 to 8 characters A-Z, 0-9, #, $ or @, the first one not a digit`);
      case 'NAMEF': return /^[A-Za-z#$@*%][\w#$@*%]{0,7}$/.test(value) ? undefined : fail('Invalid name', `${v.name} must be a name, where * and % are allowed`);
      case 'DSNAME': case 'DSNAMEQ': return value.replace(/'/g, '').length <= 44 && DSNAME.test(value) ? undefined : fail('Invalid data set name', `${v.name} must be qualifiers of 1 to 8 characters joined by periods, at most 44 characters`);
      case 'DSNAMEF': case 'DSNAMEFM': case 'DSNAMEPQ': return DSNAME.test(PATTERNS(value)) ? undefined : fail('Invalid data set name', `${v.name} must be a data set name; * and % are allowed`);
      case 'LIST': return list().includes(value) ? undefined : fail('Invalid value', `${v.name} must be one of: ${list().join(', ')}`);
      case 'LISTX': return list().includes(value) ? fail('Invalid value', `${v.name} must not be one of: ${list().join(', ')}`) : undefined;
      case 'LISTV': return listVar().includes(value) ? undefined : fail('Invalid value', `${v.name} must be one of: ${listVar().join(', ')}`);
      case 'LISTVX': return listVar().includes(value) ? fail('Invalid value', `${v.name} must not be one of: ${listVar().join(', ')}`) : undefined;
      case 'LEN': {
        const [opText = '', n = ''] = list();
        const op = OPERATORS[opText] ?? opText.toUpperCase();
        const d = raw.trimEnd().length - Number(n);
        const ok = { EQ: d === 0, NE: d !== 0, GT: d > 0, LT: d < 0, GE: d >= 0, LE: d <= 0, NG: d <= 0, NL: d >= 0 }[op];
        if (ok === undefined || !/^\d+$/.test(n)) throw new PanelError(0, `VER (${v.name},LEN,...) needs an operator and a length`);
        return ok ? undefined : fail('Invalid length', `The length of ${v.name} must be ${opText} ${n}`);
      }
      case 'PICT': {
        const pict = list()[0] ?? '';
        const chars = Array.from(raw.trimEnd());
        const pc = Array.from(pict);
        const ok = chars.length === pc.length && pc.every((p, i) => (PICTURE[p.toUpperCase()] ? PICTURE[p.toUpperCase()]!.test(chars[i]!) : p === chars[i]));
        return ok ? undefined : fail('Invalid value', `${v.name} must match the picture ${pict} (C any, A letter, N or 9 digit, X hexadecimal)`);
      }
      case 'RANGE': {
        const [lo = '', hi = ''] = list();
        const n = Number(value);
        return /^[+-]?\d+$/.test(value) && n >= Number(lo) && n <= Number(hi) ? undefined : fail('Value not in range', `${v.name} must be a whole number from ${lo} to ${hi}`);
      }
      case 'INCLUDE': {
        const kinds = list().map((k) => k.toUpperCase());
        const blank = kinds.includes('IMBLK') ? ' ' : '';
        const allowed = kinds.map((k) => ({ ALPHA: 'A-Za-z#$@', ALPHAB: 'A-Za-z', NUM: '0-9' })[k] ?? '').join('');
        return new RegExp(`^[${allowed}${blank}]+$`).test(value) ? undefined : fail('Invalid value', `${v.name} may have only ${kinds.join(', ')} characters`);
      }
      case 'STDDATE': case 'IDATE': {
        const m = (v.keyword === 'STDDATE' ? /^(\d{4})\/(\d\d)\/(\d\d)$/ : /^(\d\d)\/(\d\d)\/(\d\d)$/).exec(value);
        return m && validDate(Number(m[1]), Number(m[2]), Number(m[3])) ? undefined : fail('Invalid date', `${v.name} must be a date ${v.keyword === 'STDDATE' ? 'YYYY/MM/DD' : 'YY/MM/DD'}`);
      }
      case 'JDATE': case 'JSTD': {
        const m = (v.keyword === 'JSTD' ? /^(\d{4})\.(\d{3})$/ : /^(\d\d)\.(\d{3})$/).exec(value);
        return m && Number(m[2]) >= 1 && Number(m[2]) <= 366 ? undefined : fail('Invalid date', `${v.name} must be a Julian date ${v.keyword === 'JSTD' ? 'YYYY.DDD' : 'YY.DDD'}`);
      }
      case 'ITIME': case 'STDTIME': {
        const m = (v.keyword === 'STDTIME' ? /^(\d\d):(\d\d):(\d\d)$/ : /^(\d\d):(\d\d)$/).exec(value);
        return m && Number(m[1]) < 24 && Number(m[2]) < 60 && Number(m[3] ?? 0) < 60 ? undefined : fail('Invalid time', `${v.name} must be a time ${v.keyword === 'STDTIME' ? 'HH:MM:SS' : 'HH:MM'}`);
      }
      case 'IPADDR4': return /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(value) ? undefined : fail('Invalid IP address', `${v.name} must be four numbers 0-255 joined by periods`);
      // Character sets of the mainframe have no meaning in UTF-8: every character passes.
      case 'EBCDIC': case 'MIX': case 'DBCS': case 'FILEID': return undefined;
      default: throw new PanelError(0, `VER keyword ${v.keyword} is not supported`);
    }
  }
}

/** One listed table row, for a screen. */
export interface ShownRow {
  readonly rowid: number;
  /** What a field of )MODEL shows in this row, with what the user typed. */
  value(field: LaidField): string;
}

/** Where a table display starts with the cursor. */
export interface TableCursor {
  /** The row; undefined for a field of )BODY. */
  readonly rowid?: number;
  /** The name of the field. Without one: the first input field of the row, or the command field. */
  readonly field?: string;
  /** Place in the field, from 0. */
  readonly pos: number;
  /** Scroll to the row when it is out of view. Otherwise the cursor goes to the command field then. */
  readonly reveal: boolean;
}

/** What the user did on a table display. */
export interface TableInput {
  /** The layout of )BODY, its values by field index, and the fields that were typed in. */
  readonly layout: PanelLayout;
  readonly values: ReadonlyMap<number, string>;
  readonly touched: ReadonlySet<number>;
  /** END instead of Enter. */
  readonly end: boolean;
  /** Table rows that were completely in view. */
  readonly visible: number;
}

/**
 * A running TBDISPL as a screen sees it. The rows that are listed have the numbers 1 to `count`.
 * What is typed in them belongs to the row, by its rowid, so scrolling and sorting do not matter.
 * It is implemented in tabledisplay.ts; the screen draws `run.layout` and `run.layoutModel`.
 */
export interface TableView {
  readonly run: PanelRun;
  readonly count: number;
  /** The number of the first row in view: from 1 to `count`, or 1 without rows. It is limited to that. */
  top: number;
  row(index: number): ShownRow | undefined;
  /** The number of a row, or 0 when it is not listed any more. */
  indexOf(rowid: number): number;
  type(rowid: number, field: LaidField, value: string): void;
  /** Text for the right end of the title row, such as ROW 1 OF 20. */
  readonly indicator: string;
  /** The text after the last row; undefined for BOTTOM OF DATA. */
  readonly marker: string | undefined;
  readonly cursor: TableCursor;
  /** The row of `cursor` is not in view, so it is not selected by itself. */
  cursorRowHidden(): void;
  /** Enter does nothing now: nothing was typed, and the panel has neither )REINIT nor )PROC. */
  idle(bodyChanged: boolean): boolean;
  /** Enter or END. The return code when the display is over; undefined when it goes on with `run.message` and a new `cursor`. */
  submit(input: TableInput): Promise<number | undefined>;
}

/** Numbers compare as numbers, everything else as text. */
function compare(a: string, b: string): number {
  if (/^[+-]?\d+(\.\d+)?$/.test(a.trim()) && /^[+-]?\d+(\.\d+)?$/.test(b.trim())) return Math.sign(Number(a) - Number(b));
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Index of the first statement after the block of the statement at `at`: those further right. */
function blockEnd(statements: readonly Statement[], at: number, col: number): number {
  let i = at + 1;
  while (i < statements.length && statements[i]!.col > col) i++;
  return i;
}

/** Cuts a text to a number of columns. */
function cut(text: string, width: number): string {
  if (textColumns(text) <= width) return text;
  let out = '';
  for (const ch of text) {
    if (textColumns(out + ch) > width) break;
    out += ch;
  }
  return out;
}

const variablesOf = (text: string): string[] => [...text.matchAll(/&([A-Za-z#$@][\w#$@]{0,7})/g)].map((m) => m[1]!.toUpperCase());
