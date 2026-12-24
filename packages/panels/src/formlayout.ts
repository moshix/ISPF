import { clusterEnd, columnMap, keepStart, textColumns, wrapLine, type Color } from '@ispf/core';

/**
 * A row of a fill-in panel.
 *
 * A text can have markup: `«name____»` is an input field as wide as its markup;
 * `«name:green__»` sets a color. `[[text]]` is emphasized, and `[[red:text]]` has a color. A `plain` text is shown as it
 * is: use it for file names and other text that may contain markup. A row with `option` is
 * one choice of a menu. An `aside` stands at the right edge of a wide window and at the
 * end of a narrow one.
 */
export type FormRow = string | { readonly plain: string; readonly fg?: Color } | MenuRow;
export interface MenuRow {
  readonly option?: string;
  readonly name?: string;
  readonly text?: string;
  readonly aside?: string;
  /** Not set: a white option, and all else blue. */
  readonly colors?: { readonly [part in 'option' | 'name' | 'text' | 'aside']?: Color };
}

export interface FieldSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly width: number;
  readonly fg: Color;
  /** Row where the label of the field starts. */
  readonly top: number;
}

interface Placed {
  readonly row: number;
  readonly col: number;
  readonly text: string;
  readonly fg: Color;
}
export interface FormLayout {
  readonly fields: readonly FieldSpec[];
  readonly texts: readonly Placed[];
  /** All rows of the panel with its title. A low window shows a part of them. */
  readonly height: number;
}

interface Piece {
  readonly text: string;
  readonly fg: Color;
}
interface FieldPart {
  readonly id: string;
  readonly width: number;
  readonly fg: Color;
}
type Part = Piece | FieldPart;
const isField = (part: Part): part is FieldPart => 'id' in part;

/** Panels are written for this width. A wider window makes their long fields longer. */
const USUAL_COLS = 80;
/** A field this wide is for a path, a list or a command: it takes what room there is, but not less than LEAST_LONG. */
const LONG_FIELD = 30;
const LEAST_LONG = 28;
/** Text that starts this far to the right explains the field on its left. */
const HELP_COL = 20;
/** A label that is not wider stays on the row of its field also when the field gets short. */
const SHORT_LABEL = 10;
/** Width from which the information of `aside` stands next to the menu. */
const ASIDE_COL = 62;
const ASIDE_WIDTH = 20;

const MARKED = /^(white|red|blue|green|pink|yellow|turquoise):/;

const sum = (numbers: readonly number[]): number => numbers.reduce((a, b) => a + b, 0);
const widthOf = (part: Part): number => (isField(part) ? part.width : textColumns(part.text));
const indentOf = (parts: readonly Part[]): number => {
  const first = parts[0];
  return first && !isField(first) ? first.text.length - first.text.trimStart().length : 0;
};

function parseRow(line: string): Part[] {
  return line.split(/(«[^»]*»|\[\[.*?\]\]|===>)/).filter(Boolean).map((part): Part => {
    const field = /^«(\w+?)(?::(\w+?))?_*»$/.exec(part);
    if (field) return { id: field[1]!, width: part.length, fg: (field[2] as Color | undefined) ?? 'red' };
    if (part.startsWith('[[')) {
      const text = part.slice(2, -2);
      const color = MARKED.exec(text)?.[1] as Color | undefined;
      return { text: color ? text.slice(color.length + 1) : text, fg: color ?? 'white' };
    }
    return { text: part, fg: part === '===>' ? 'white' : 'blue' };
  });
}

/** Takes blanks off the start of a row. */
function dropIndent(parts: readonly Part[]): Part[] {
  const [first, ...rest] = parts;
  return first && !isField(first) ? [{ ...first, text: first.text.trimStart() }, ...rest] : [...parts];
}

/** Cuts a text before column `width`. At least one character is in the first part. */
function cutAt(text: string, width: number): [string, string] {
  const at = Math.max(clusterEnd(text, 1), columnMap(text).toIndex(width));
  return [text.slice(0, at), text.slice(at)];
}

/** Places text and fields one after the other, and breaks rows at blanks where the room ends. */
class Flow {
  readonly fields: FieldSpec[] = [];
  readonly texts: Placed[] = [];
  row = 1;
  col = 0;
  constructor(readonly cols: number) {}

  /** True while nothing is on the current row. */
  get empty(): boolean {
    return this.texts.at(-1)?.row !== this.row && this.fields.at(-1)?.row !== this.row;
  }

  next(col = 0): void {
    this.row++;
    this.col = col;
  }

  /** Text that has enough room. */
  text({ text, fg }: Piece): void {
    if (text.trim()) this.texts.push({ row: this.row, col: this.col, text, fg });
    this.col += textColumns(text);
  }

  field({ id, fg }: FieldPart, width: number, top = this.row): void {
    this.fields.push({ id, row: this.row, col: this.col, width: Math.max(1, Math.min(width, this.cols - this.col)), fg, top });
    this.col += width;
  }

  /** Words, in as many rows as they need. All rows after the first one start at `hang`. */
  words(pieces: readonly Piece[], hang: number): void {
    const right = this.cols - 1;
    for (const { text, fg } of pieces) {
      for (let word of text.split(/( +)/)) {
        if (!word) continue;
        if (!word.trim()) {
          // Blanks at the start of a row that was broken are left out.
          if (!this.broken) this.col += word.length;
          continue;
        }
        if (this.col + textColumns(word) > right && this.col > hang) this.breakRow(hang);
        while (this.col + textColumns(word) > right && textColumns(word) > 1) {
          const [first, rest] = cutAt(word, Math.max(1, right - this.col));
          this.text({ text: first, fg });
          this.breakRow(hang);
          word = rest;
        }
        if (word) this.text({ text: word, fg });
        this.broken = false;
      }
    }
  }

  private breakRow(hang: number): void {
    this.next(hang);
    this.broken = true;
  }
  /** True while the current row has nothing after a break, so blanks do not count. */
  private broken = false;
}

/** Several rows that explain one field, as they are next to it or, when they do not fit there, below it. */
function placeHelp(flow: Flow, rows: readonly Piece[][], starts: readonly number[]): void {
  const base = Math.min(...starts);
  const left = flow.cols < 40 ? 2 : 4;
  rows.forEach((pieces, i) => {
    const at = left + (starts[i] ?? base) - base;
    flow.next(at);
    flow.words(pieces, at + 1);
  });
}

/** Fields with their labels that do not fit on one row. `parts` ends with a field. */
function placeFields(flow: Flow, parts: readonly Part[]): void {
  const { cols } = flow;
  const indent = Math.max(1, indentOf(parts));
  let label: Piece[] = [];
  let arrow: number | undefined;
  let started = false;
  flow.col = indent;
  for (const part of dropIndent(parts)) {
    if (!isField(part)) { label.push(part); continue; }
    const long = part.width >= LONG_FIELD;
    const own = label.filter((p) => p.text !== '===>');
    const pointed = own.length < label.length;
    // A long field leaves the last column free; a short one can reach it.
    const least = long ? LEAST_LONG + 1 : part.width;
    const text = sum(label.map(widthOf));
    if (started) {
      // A further field stays on this row, or its arrow goes below the first one.
      if (flow.col + text + least > cols) {
        label = dropIndent(label).filter(isPiece);
        flow.next(Math.max(1, Math.min((arrow ?? indent) - sum(label.map(widthOf)) + 5, cols - 1)));
      }
    }
    const top = flow.row;
    const words = sum(label.map(widthOf));
    if (flow.col + words + least <= cols || flow.col + words <= SHORT_LABEL) {
      for (const p of label) flow.text(p);
    } else {
      // The label has its own rows, and the field follows with its arrow.
      flow.words(own.map((p) => ({ ...p, text: p.text.replace(/ +$/, '') })), indent);
      const gap = pointed ? 5 : 0;
      if (flow.col + 1 + gap + least <= cols) flow.col++;
      else {
        if (!flow.empty) flow.next();
        flow.col = Math.min(indent, 1 + Math.max(0, cols - 2 - gap - part.width));
      }
      if (pointed) { flow.text({ text: '===>', fg: 'white' }); flow.col++; }
    }
    arrow ??= flow.col - 5;
    flow.field(part, long ? Math.max(1, cols - flow.col - 1) : part.width, top);
    started = true;
    label = [];
  }
}
const isPiece = (part: Part): part is Piece => !isField(part);

/** Column of the information at the right of a menu, or undefined when it goes below the menu. */
function asideColumn(rows: readonly FormRow[], cols: number): number | undefined {
  const widest = rows.reduce((most, r) => (typeof r === 'object' && 'aside' in r && r.aside ? Math.max(most, textColumns(r.aside)) : most), 0);
  // More than half of the window would leave no room for the options.
  if (cols < USUAL_COLS || widest > cols / 2) return undefined;
  return Math.min(Math.max(ASIDE_COL, cols - ASIDE_WIDTH), cols - widest);
}

/** The columns of a menu: wide as in ISPF, or with shorter gaps where the texts need the room. */
function placeMenu(flow: Flow, rows: readonly MenuRow[], short: boolean, asideCol: number | undefined): void {
  const { cols } = flow;
  const options = rows.filter((r) => r.option !== undefined);
  const name = Math.max(...options.map((r) => textColumns(r.name ?? '')));
  const option = Math.max(...options.map((r) => textColumns(r.option!)));
  const usual = Math.max(rows.some((r) => r.aside) ? 8 : 0, option + 6);
  const wide = options.every((r) => usual + 14 + textColumns(r.text ?? '') < cols);
  let [optionCol, nameCol] = wide ? [4, usual] : [1, option + 3];
  let nameWidth = Math.max(name, wide ? 11 : 0);
  // Exclusive end of a row. Two blanks stay free before the information at the right.
  const endOf = (r: MenuRow): number => (asideCol !== undefined && r.aside ? asideCol - 2 : cols - 1);
  // All texts start in one column, after the longest name. That can be too far, so the menu moves to
  // the left by what is missing. When even that is not enough beside information at the right, the
  // texts stay where they usually are, and a longer name moves the text of its own row.
  if (wide) {
    const missing = Math.max(0, ...options.map((r) => (r.text ? nameCol + nameWidth + 3 + textColumns(r.text) - endOf(r) : 0)));
    if (nameCol - missing >= option + 3) {
      nameCol -= missing;
      optionCol = Math.max(1, Math.min(optionCol - Math.ceil(missing / 2), nameCol - option - 2));
    } else if (asideCol !== undefined) nameWidth = 11;
  }
  const textCol = nameCol + nameWidth + 3;
  rows.forEach((r, i) => {
    if (i) flow.next();
    const { colors } = r;
    if (asideCol !== undefined && r.aside) { flow.col = asideCol; flow.text({ text: r.aside, fg: colors?.aside ?? 'blue' }); }
    if (r.option === undefined) return;
    flow.col = optionCol;
    flow.text({ text: r.option, fg: colors?.option ?? 'white' });
    flow.col = nameCol;
    const right = endOf(r);
    const own = keepStart(r.name ?? '', right - nameCol);
    flow.text({ text: own, fg: colors?.name ?? 'blue' });
    const text = r.text ?? '';
    const from = Math.max(textCol, nameCol + textColumns(own) + 3);
    // Less room than this has no place for two words.
    const below = right - from < 16;
    if (below && short) return;
    const at = below ? nameCol : from;
    // The row below has no information at the right.
    const room = (below ? cols - 1 : right) - at;
    const lines = wrapLine(text, Math.max(1, room));
    const [first = ''] = lines;
    const shown = short && lines.length > 1 ? [textColumns(first) + 3 <= room ? `${first}...` : `${keepStart(first.replace(/ \S*$/, ''), room - 3)}...`] : lines;
    if (!below) { flow.col = from - 2; flow.text({ text: '-', fg: 'blue' }); }
    shown.forEach((line, n) => {
      if (n || below) flow.next();
      flow.col = at;
      flow.text({ text: line, fg: colors?.text ?? 'blue' });
    });
  });
}

/** Column where the text of a row starts after its label, such as ` [[S]] - ` or ` FILE:    `. */
function hangOf(text: string, marked: boolean, cols: number): number {
  const found = (marked ? /^\s*\S+\s+(?:- +)?/ : /^\s*(?:[A-Z ]+: +)?/).exec(text)?.[0].length ?? 0;
  return found <= cols / 2 ? found : 2;
}

/** Texts without fields. A row that starts with a small letter goes on with the sentence of the one before it. */
function placeTexts(flow: Flow, rows: readonly Piece[][]): void {
  const paragraphs: Piece[][] = [];
  for (const row of rows) {
    const text = row.map((p) => p.text).join('');
    const before = paragraphs.at(-1);
    if (before && /^\s*[a-z]/.test(text)) before.push({ text: ' ', fg: 'blue' }, ...dropIndent(row).filter(isPiece));
    else {
      // Two texts side by side, with a wide gap between them, go below each other.
      const [only, ...more] = row;
      const sides = only && !more.length ? only.text.trim().split(/ {5,}/) : [];
      if (only && sides.length > 1 && textColumns(text) > flow.cols) paragraphs.push(...sides.map((side) => [{ ...only, text: ' '.repeat(indentOf(row)) + side }]));
      else paragraphs.push([...row]);
    }
  }
  paragraphs.forEach((pieces, i) => {
    if (i) flow.next();
    const text = pieces.map((p) => p.text).join('');
    const start = pieces.find((p) => p.text.trim());
    const marked = start?.fg === 'white' && start.text.trim().length <= 8;
    flow.col = 0;
    flow.words(pieces, hangOf(text, marked, flow.cols));
  });
}

/** How much a panel does to need fewer rows: nothing, no empty rows, and also short texts in menus. */
type Saving = 'none' | 'blanks' | 'texts';

function arrange(rows: readonly FormRow[], cols: number, saving: Saving): FormLayout {
  const flow = new Flow(cols);
  const asideCol = asideColumn(rows, cols);
  let first = true;
  const start = (): void => {
    if (!first) flow.next();
    first = false;
    flow.col = 0;
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (typeof row === 'object' && !('plain' in row)) {
      let end = i + 1;
      for (let next = rows[end]; typeof next === 'object' && !('plain' in next); next = rows[end]) end++;
      start();
      placeMenu(flow, rows.slice(i, end) as MenuRow[], saving === 'texts', asideCol);
      i = end - 1;
      continue;
    }
    if (typeof row === 'object') {
      start();
      const text = { text: row.plain, fg: row.fg ?? 'white' };
      if (textColumns(row.plain) <= cols - 1) flow.text(text);
      else flow.words([text], hangOf(row.plain, false, cols));
      continue;
    }
    if (!row && saving !== 'none' && i) continue;
    start();
    if (!row) continue;
    const parts = parseRow(row);
    const last = parts.at(-1);
    if (!i && last && isField(last) && last.id === 'cmd') {
      placeCommand(flow, parts, last);
      continue;
    }
    // All rows up to the next one with a field, an empty one or one that starts further left.
    const own = parts.filter(isField).length;
    const help: Piece[][] = [];
    const starts: number[] = [];
    if (own) {
      for (let next = rows[i + 1]; typeof next === 'string'; next = rows[i + 1]) {
        const more = parseRow(next);
        if (indentOf(more) < HELP_COL || more.some(isField)) break;
        starts.push(indentOf(more));
        help.push(dropIndent(more).filter(isPiece));
        i++;
      }
      placeFieldRow(flow, parts, help, starts);
      continue;
    }
    const texts: Piece[][] = [parts.filter(isPiece)];
    for (let next = rows[i + 1]; typeof next === 'string' && next && !next.includes('«'); next = rows[i + 1]) {
      texts.push(parseRow(next).filter(isPiece));
      i++;
    }
    if (texts.every((t) => sum(t.map(widthOf)) <= cols)) {
      texts.forEach((t, n) => { if (n) flow.next(); for (const p of t) flow.text(p); });
    } else if (texts.every((t) => indentOf(t) >= HELP_COL)) {
      flow.row--;
      placeHelp(flow, texts.map((t) => dropIndent(t).filter(isPiece)), texts.map(indentOf));
    } else placeTexts(flow, texts);
  }
  const asides = asideCol !== undefined ? [] : rows.flatMap((r) => (typeof r === 'object' && 'aside' in r && r.aside ? [r.aside.replace(/ +- +/, ' - ')] : []));
  if (asides.length) {
    flow.next();
    if (saving === 'none') flow.next();
    flow.col = 1;
    // Blanks inside each of them do not break, so that a value never loses its label.
    flow.words(asides.map((text) => ({ text: `${text.replaceAll(' ', ' ')}  `, fg: 'blue' })), 1);
  }
  return { fields: flow.fields, texts: flow.texts, height: flow.row + 1 };
}

/** The command field reaches the right edge, and has a shorter label in a narrow window. */
function placeCommand(flow: Flow, parts: readonly Part[], field: FieldPart): void {
  const { cols } = flow;
  const label = sum(parts.slice(0, -1).map(widthOf));
  if (cols - label - 1 < 20) {
    flow.col = 1;
    flow.text({ text: '===>', fg: 'white' });
    flow.col++;
  } else for (const p of parts) if (!isField(p)) flow.text(p);
  flow.field(field, cols < USUAL_COLS ? cols - flow.col - 1 : Math.max(field.width, cols - flow.col - 2));
}

function placeFieldRow(flow: Flow, parts: readonly Part[], help: readonly Piece[][], starts: readonly number[]): void {
  const { cols } = flow;
  const last = parts.at(-1)!;
  const before = sum(parts.slice(0, -1).map(widthOf));
  // A long field at the end of its row keeps its distance to the right edge, also in a wide window.
  const long = isField(last) && last.width >= LONG_FIELD;
  const room = cols < USUAL_COLS ? Math.min(last && widthOf(last), cols - before - 1) : widthOf(last) + cols - USUAL_COLS;
  const fits = long ? room >= LEAST_LONG || room >= last.width : before + widthOf(last) <= cols;
  const beside = help.every((h, i) => (starts[i] ?? 0) + sum(h.map(widthOf)) <= cols);
  const at = parts.findLastIndex(isField) + 1;
  const tail = parts.slice(at).filter(isPiece);
  const tailAt = sum(parts.slice(0, at).map(widthOf)) + indentOf(tail);
  const tailText = dropIndent(tail).filter(isPiece);
  const hasTail = tailText.some((p) => p.text.trim());
  if (fits && beside) {
    for (const p of parts) {
      if (isField(p)) flow.field(p, p === last && long ? room : p.width);
      else flow.text(p);
    }
    help.forEach((h, i) => { flow.next(starts[i] ?? 0); for (const p of h) flow.text(p); });
    return;
  }
  // What explains the field goes below it, with all its rows in line.
  const fieldsFit = long ? fits : tailAt - indentOf(tail) <= cols;
  if (fieldsFit) for (const p of parts.slice(0, at)) { if (isField(p)) flow.field(p, p === last && long ? room : p.width); else flow.text(p); }
  else placeFields(flow, parts.slice(0, at));
  if (!hasTail && !help.length) return;
  placeHelp(flow, hasTail ? [tailText, ...help] : help, hasTail ? [tailAt, ...starts] : starts);
}

/** Lays out the rows of a panel for a window. One that is too low gets a layout with fewer rows. */
export function layoutForm(rows: readonly FormRow[], height: number, cols: number): FormLayout {
  for (const saving of ['none', 'blanks'] as const) {
    const layout = arrange(rows, cols, saving);
    if (layout.height <= height) return layout;
  }
  return arrange(rows, cols, 'texts');
}
