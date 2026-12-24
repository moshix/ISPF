import { Grid, LongText, columnMap, drawCommandLine, padColumns, sliceColumns, textColumns, type Color, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import { TextField, drawTitle, nextField, note, type Navigator, type Screen } from '../screen.ts';

/**
 * A list whose rows are edited on the screen, with the line commands I, D and R: the variables of 7.3,
 * the rows of a table in 7.4, traces in 7.7 and breakpoints in 7.8.
 *
 * What is typed stays in the list until END, which gives all rows to `spec.end`. CANCEL drops it. Enter
 * works in this order: the fields are checked, then the line commands run from top to bottom, and last
 * the primary command. An error at one step stops all that follow, and puts the cursor where it is.
 */

export interface EditColumn<T> {
  readonly id: string;
  readonly heading: string;
  /** First column in a window of 80 columns, from 0. A narrow window has smaller gaps. */
  readonly at: number;
  readonly width: number;
  /** For the last column: it goes to the right edge. */
  readonly rest?: boolean;
  /** Stays in view when LEFT and RIGHT move the other columns. */
  readonly key?: boolean;
  /** Not set: the column shows `show` and takes no input. */
  readonly input?: (row: EditRow<T>) => boolean;
  /** The text of a column, or of a row in it, that takes no input. Not set: the value of the field. */
  readonly show?: (row: EditRow<T>) => string;
  /** The value is trimmed and in capitals after Enter. */
  readonly upper?: boolean;
  /** Characters that a field takes. Not set: its width. */
  readonly most?: number;
  /** Fills the field on the screen only. Never for values that can end with this character. */
  readonly pad?: string;
  readonly fg?: Color;
}

export interface EditError<T> {
  readonly row: EditRow<T>;
  /** The id of the column, or LINE_COMMAND. */
  readonly column: string;
  readonly message: Message;
}
export const LINE_COMMAND = 'lc';
export type LineCommand = 'I' | 'D' | 'R';

/** One row. `data` is what the list itself does not know, such as the value from before. */
export class EditRow<T> {
  readonly command = new TextField();
  private readonly fields = new Map<string, TextField>();

  constructor(readonly data: T, values: Readonly<Record<string, string>> = {}) {
    for (const [id, value] of Object.entries(values)) this.set(id, value);
  }
  field(id: string): TextField {
    let field = this.fields.get(id);
    if (!field) this.fields.set(id, field = new TextField());
    return field;
  }
  get(id: string): string {
    return this.fields.get(id)?.value ?? '';
  }
  set(id: string, value: string): void {
    this.fields.set(id, new TextField(value));
  }
  /** Nothing is in any field, as in a new row. Such rows do not count. */
  get blank(): boolean {
    return [...this.fields.values()].every((f) => !f.value.trim());
  }
  /** The values, for a copy of the row. */
  get values(): Record<string, string> {
    return Object.fromEntries([...this.fields].map(([id, f]) => [id, f.value]));
  }
}

export interface EditListSpec<T> {
  readonly title: string | (() => string);
  readonly topic: string;
  /** Lines above the headings, which small windows leave out. */
  readonly hints?: readonly string[];
  /** A function when a command can change the columns, such as QUAL. */
  readonly columns: readonly EditColumn<T>[] | (() => readonly EditColumn<T>[]);
  readonly rows: readonly EditRow<T>[];
  /** False for a list without line commands, which can also have no input field at all. */
  readonly lineCommands?: false;
  /** Shows empty rows up to the end of the window, to type in without I. */
  readonly fill?: true;
  /** An empty row for I. */
  readonly blank: () => EditRow<T>;
  /** The copy for R. Not set: R is no line command here. */
  readonly copy?: (row: EditRow<T>) => EditRow<T>;
  /** Refuses a line command. `count` is what was typed after the letter. */
  readonly refuse?: (letter: LineCommand, row: EditRow<T>, count: number | undefined) => Message | undefined;
  /** D has removed a row. */
  readonly removed?: (row: EditRow<T>) => void;
  /** Checks the rows that stay, blank ones included. It can also change them, for example Y to YES. */
  readonly check: (rows: readonly EditRow<T>[]) => EditError<T> | undefined | Promise<EditError<T> | undefined>;
  /** Stores the rows. The list closes afterwards, with the message, unless there is an error. */
  readonly end: (rows: readonly EditRow<T>[]) => Promise<EditError<T> | Message | undefined>;
  /** The message for the panel below after CANCEL. */
  readonly cancelled?: Message;
  /** Primary commands of this list in upper case, with their abbreviations. All others go to the application. */
  readonly commands: ReadonlySet<string>;
  readonly command: (verb: string, operand: string, list: EditList<T>) => Promise<Message | undefined>;
  readonly messages?: { readonly lineCommand?: Message; readonly conflict?: Message };
}

/** Where a column is in the window. */
interface Placed<T> {
  readonly column: EditColumn<T>;
  readonly col: number;
  readonly width: number;
}
/** An input field on the screen. */
interface Shown extends Position {
  readonly width: number;
  /** Index of the row in the list; -1 for the command line. */
  readonly index: number;
  readonly id: string;
  readonly shift: number;
}
const COMMAND = 'cmd';
/** Columns of the line command, and the first column after it in a narrow window. */
const LINE_WIDTH = 4;
const AFTER_LINE = 6;
/** A last column with less room is not worth showing, unless it is alone. */
const LEAST_REST = 8;
const WIDE_REST = 20;

export class EditList<T> implements Screen {
  readonly topic: string;
  message: Message | undefined;
  rows: EditRow<T>[];
  private readonly command = new TextField();
  private readonly long = new LongText();
  private top = 0;
  /** The field with the cursor: index of the row, or -1 for the command line. */
  private index = -1;
  private id = COMMAND;
  /** Columns other than those with `key` that are out of view at the left. */
  private skipped = 0;
  /** Some columns are out of view at the right. */
  private more = false;
  private insertMode = false;
  private page = 10;
  private first = 3;
  private shown: Shown[] = [];
  private widths: ReadonlyMap<string, number> = new Map();
  private cursorRow = 1;
  /** While an event is handled: the cursor stands in a row without any field of the list. */
  private outside = false;

  constructor(private readonly spec: EditListSpec<T>, private readonly nav: Navigator & { readonly atHome?: boolean }) {
    this.topic = spec.topic;
    this.rows = [...spec.rows];
    this.fill();
  }

  get heading(): string {
    const { title } = this.spec;
    return typeof title === 'function' ? title() : title;
  }
  private get columns(): readonly EditColumn<T>[] {
    const { columns } = this.spec;
    return typeof columns === 'function' ? columns() : columns;
  }
  /** Without any row there would be no place for a line command. */
  private fill(): void {
    if (this.spec.lineCommands === false) return;
    const least = this.spec.fill ? this.page : 1;
    while (this.rows.length < least) this.rows.push(this.spec.blank());
  }

  /** The row and the column with the cursor; undefined on the command line and outside of the rows. */
  get focused(): { readonly row: EditRow<T>; readonly column: string } | undefined {
    const row = this.outside ? undefined : this.rows[this.index];
    return row && { row, column: this.id };
  }
  /** The first row in view. */
  get topIndex(): number {
    return this.top;
  }
  /** The width of a column in the window, for example to mark a value that is longer. Not there when it is out of view. */
  widthOf(column: string): number | undefined {
    return this.widths.get(column);
  }
  /** Makes a row the first one in view, with the cursor in it. */
  show(index: number): void {
    this.top = Math.max(0, Math.min(index, this.rows.length - 1));
    if (this.spec.lineCommands === false) this.focus(-1, COMMAND);
    else this.focus(this.top, LINE_COMMAND);
  }
  /** Shows other rows, from the first one. */
  replace(rows: readonly EditRow<T>[]): void {
    this.rows = [...rows];
    this.fill();
    this.focus(-1, COMMAND);
    this.top = 0;
  }
  /**
   * LOCATE as in 7.4, 7.7 and 7.8: searches after the first row in view, without starting again at the
   * top. A * at the end finds names that start with the text. False when there is none.
   */
  locate(column: string, name: string): boolean {
    const wanted = name.toUpperCase();
    const start = wanted.endsWith('*') ? wanted.slice(0, -1) : undefined;
    const at = this.rows.findIndex((row, i) => i > this.top && !row.blank && (start === undefined ? row.get(column).toUpperCase() === wanted : row.get(column).toUpperCase().startsWith(start)));
    if (at < 0) return false;
    this.show(at);
    return true;
  }

  private focus(index: number, id: string): void {
    this.index = index;
    this.id = index < 0 ? COMMAND : id;
    this.active.cursor = 0;
  }
  private get active(): TextField {
    return this.fieldOf(this.index, this.id);
  }
  private fieldOf(index: number, id: string): TextField {
    const row = this.rows[index];
    if (!row) return this.command;
    return id === LINE_COMMAND ? row.command : row.field(id);
  }

  // ---------------------------------------------------------------- drawing

  /**
   * The columns that fit. A window with room for all has them where ISPF has them. Else the gaps get
   * smaller, and when that is not enough, the columns after the key ones scroll sideways.
   */
  private place(cols: number): Placed<T>[] {
    const all = this.columns;
    const last = all.at(-1);
    const widthOf = (c: EditColumn<T>, col: number): number => Math.max(1, c.rest ? Math.max(Math.min(LEAST_REST, cols - col), cols - col - 1) : Math.min(c.width, cols - col));
    this.more = false;
    if (last && last.at + (last.rest ? WIDE_REST : last.width) <= cols) {
      this.skipped = 0;
      return all.map((column) => ({ column, col: column.at, width: widthOf(column, column.at) }));
    }
    const free = all.filter((c) => !c.key);
    this.skipped = Math.max(0, Math.min(this.skipped, free.length - 1));
    const out: Placed<T>[] = [];
    let col = this.spec.lineCommands === false ? 1 : AFTER_LINE;
    let own = 0;
    for (const column of [...all.filter((c) => c.key), ...free.slice(this.skipped)]) {
      // One column beside the keys is always there, however narrow it gets.
      if (col + (column.rest ? LEAST_REST : column.width) > cols && !column.key && own) { this.more = true; break; }
      if (col >= cols) { this.more = true; break; }
      out.push({ column, col, width: widthOf(column, col) });
      col += (out.at(-1)?.width ?? 0) + 1;
      if (!column.key) own++;
    }
    return out;
  }

  /** The columns with the one of the cursor among them. */
  private arrange(cols: number): Placed<T>[] {
    let placed = this.place(cols);
    const free = this.columns.filter((c) => !c.key);
    const wanted = free.findIndex((c) => c.id === this.id);
    if (this.index < 0 || wanted < 0) return placed;
    const seen = (): boolean => placed.some((p) => p.column.id === this.id);
    if (!seen() && wanted < this.skipped) { this.skipped = wanted; placed = this.place(cols); }
    while (!seen() && this.skipped < wanted) { this.skipped++; placed = this.place(cols); }
    return placed;
  }

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    const hints = this.spec.hints ?? [];
    const withHints = hints.length > 0 && rows >= hints.length + 10 && hints.every((h) => textColumns(h) < cols);
    const withHeading = rows >= 5;
    this.first = 2 + (withHints ? hints.length + 1 : 0) + (withHeading ? 1 : 0);
    this.page = Math.max(1, rows - this.first);
    this.fill();
    this.top = Math.max(0, Math.min(this.top, this.rows.length - 1));
    // A window that became lower, or an inserted row, must not leave the cursor out of view.
    if (this.index >= this.rows.length) this.index = this.rows.length - 1;
    if (this.index >= 0) this.top = Math.max(this.index - this.page + 1, Math.min(this.top, this.index));

    // Empty rows at the end that only fill the window do not count.
    const count = this.spec.fill ? this.rows.findLastIndex((r) => !r.blank) + 1 : this.rows.length;
    const place = `${count ? this.top + 1 : 0} OF ${count && Math.max(count, this.top + 1)}`;
    drawTitle(g, this.heading, this.message, cols < 50 ? ` ${place.replace(' OF ', '/')} ` : `  ROW ${place} `);
    const line = drawCommandLine(g);
    const commandShift = this.command.offset(line.width, this.index < 0);
    this.shown = [{ row: 1, col: line.col, width: line.width, index: -1, id: COMMAND, shift: commandShift }];
    g.field(1, line.col, line.width, sliceColumns(this.command.value, commandShift, line.width), 'red');
    if (line.scroll !== undefined) g.put(1, line.scroll, 'PAGE', { fg: 'red' });
    if (withHints) hints.forEach((text, i) => g.put(2 + i, 0, text, { fg: 'blue' }));

    const placed = this.arrange(cols);
    this.widths = new Map(placed.map((p) => [p.column.id, p.width]));
    if (withHeading) for (const { column, col, width } of placed) g.put(this.first - 1, col, sliceColumns(column.heading, 0, width), { fg: 'white' });
    if (withHeading && (this.skipped || this.more)) g.put(this.first - 1, 1, `${this.skipped ? '<' : ' '}${this.more ? '>' : ' '}`, { fg: 'white' });
    for (let i = 0; i < this.page; i++) {
      const index = this.top + i;
      const row = this.rows[index];
      if (!row) {
        if (index === this.rows.length) g.put(this.first + i, 0, this.bottom(cols), { fg: 'blue' });
        break;
      }
      this.drawRow(g, this.first + i, index, row, placed);
    }
    if (this.message) this.long.draw(g, this.message.long);
    let own = this.shown.find((f) => f.index === this.index && f.id === this.id);
    if (!own) {
      // The field is gone, for example because a command has changed the columns.
      own = this.shown.find((f) => f.index === this.index) ?? this.shown[0]!;
      this.focus(own.index, own.id);
    }
    const cursor = { row: own.row, col: Math.min(cols - 1, own.col + this.active.column - own.shift) };
    this.cursorRow = cursor.row;
    return g.frame(cursor, this.heading, { insertMode: this.insertMode, alarm: this.message?.severity === 'error' });
  }

  private bottom(cols: number): string {
    const text = cols < 40 ? ' BOTTOM ' : ' BOTTOM OF DATA ';
    const side = Math.max(1, Math.floor((cols - 1 - text.length) / 2));
    return padColumns(`${'*'.repeat(side)}${text}`, cols - 1, '*');
  }

  private drawRow(g: Grid, at: number, index: number, row: EditRow<T>, placed: readonly Placed<T>[]): void {
    const draw = (id: string, col: number, width: number, pad: string, fg: Color): void => {
      const field = this.fieldOf(index, id);
      const shift = field.offset(width, index === this.index && id === this.id);
      g.put(at, col, sliceColumns(field.value, shift, width, pad), { fg, input: true, underline: true });
      this.shown.push({ row: at, col, width, index, id, shift });
    };
    if (this.spec.lineCommands !== false) draw(LINE_COMMAND, 1, LINE_WIDTH, "'", 'red');
    for (const { column, col, width } of placed) {
      if (column.input?.(row)) draw(column.id, col, width, column.pad ?? ' ', column.fg ?? 'green');
      else g.put(at, col, sliceColumns(column.show?.(row) ?? row.get(column.id), 0, width), { fg: column.fg ?? 'blue' });
    }
  }

  // ----------------------------------------------------------------- cursor

  get spot(): string {
    return `${this.index} ${this.id} ${this.active.cursor} ${this.top} ${this.skipped}`;
  }

  nudge(rows: number, from: number): boolean {
    this.long.hideOver(from + rows);
    const more = rows < 0 ? from === this.first && this.top > 0 : from === this.first + this.page - 1 && this.top + this.page < this.rows.length;
    if (more) this.scroll(rows);
    return more;
  }

  tabFrom(at: Position, back: boolean): boolean {
    const next = nextField(this.shown, at, back);
    if (next) this.focus(next.index, next.id);
    return !!next;
  }

  /** The cursor stands outside of the fields when Enter or a function key comes. The row that the user sees it in counts, and not the last field. */
  pointAt(at: Position): void {
    if (this.shown.some((f) => f.index >= 0 && f.row === at.row)) this.click(at);
    else this.outside = true;
  }

  private click(at: Position): void {
    const distance = (f: Shown): number => (at.col < f.col ? f.col - at.col : Math.max(0, at.col - f.col - f.width + 1));
    const hit = this.shown.filter((f) => f.row === at.row).sort((a, b) => distance(a) - distance(b))[0];
    if (!hit) return;
    this.focus(hit.index, hit.id);
    const { active } = this;
    active.cursor = Math.min(active.value.length, columnMap(active.value).toIndex(hit.shift + Math.max(0, at.col - hit.col)));
  }

  private scroll(amount: number): void {
    this.top = Math.max(0, Math.min(this.rows.length - 1, this.top + amount));
    // Otherwise the next frame would go back to the row of the cursor.
    if (this.index >= 0) this.index = Math.max(this.top, Math.min(this.index, this.top + this.page - 1, this.rows.length - 1));
    const row = this.rows[this.index];
    if (row && this.id !== LINE_COMMAND && !this.columns.find((c) => c.id === this.id)?.input?.(row)) this.focus(this.index, LINE_COMMAND);
    this.active.cursor = Math.min(this.active.cursor, this.active.value.length);
  }

  /** LEFT and RIGHT: a value that is longer than its field moves in it, else the columns move. */
  private sideways(direction: -1 | 1): void {
    const own = this.shown.find((f) => f.index === this.index && f.id === this.id);
    const { active } = this;
    if (own && own.index >= 0 && textColumns(active.value) > own.width) {
      const map = columnMap(active.value);
      active.cursor = Math.max(0, Math.min(active.value.length, map.toIndex(Math.max(0, active.column + direction * own.width))));
      return;
    }
    if (direction > 0 ? !this.more : !this.skipped) return;
    this.skipped += direction;
    // The cursor would pull its column back into view.
    const hidden = this.columns.filter((c) => !c.key)[this.skipped];
    if (this.index >= 0 && this.id !== LINE_COMMAND && hidden) this.focus(this.index, hidden.input ? hidden.id : LINE_COMMAND);
  }

  // ------------------------------------------------------------------- keys

  async handle(event: InputEvent): Promise<void> {
    try {
      await this.react(event);
    } finally {
      this.outside = false;
    }
  }

  private async react(event: InputEvent): Promise<void> {
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.cursorRow);
    switch (event.type) {
      case 'text': this.type(event.text); return;
      case 'paste': this.type(event.text.split(/\r?\n|\r/).find((l) => l.trim()) ?? ''); return;
      case 'mouse': if (event.action === 'down') this.click(event.at); return;
      case 'wheel': this.scroll(event.lines); return;
      case 'function': await this.function(this.nav.keyCommand(event.number)); return;
      case 'key':
        switch (event.key) {
          case 'Enter': await this.enter(); return;
          case 'Insert': this.insertMode = !this.insertMode; return;
          case 'PageUp': this.scroll(-this.page); return;
          case 'PageDown': this.scroll(this.page); return;
          case 'Escape': return;
          case 'Tab': case 'BackTab': {
            const own = this.shown.find((f) => f.index === this.index && f.id === this.id);
            if (own) this.tabFrom(own, event.key === 'BackTab');
            return;
          }
          default: this.active.key(event.key);
        }
    }
  }

  private type(text: string): void {
    const field = this.active;
    const column = this.columns.find((c) => c.id === this.id);
    const most = this.index < 0 ? 1024 : this.id === LINE_COMMAND ? LINE_WIDTH : column?.most ?? (column?.rest ? 1024 : column?.width ?? 1024);
    const { value, cursor } = field;
    field.insert(text, this.insertMode, most);
    if (textColumns(field.value.trimEnd()) > most && field.value.trimEnd().length > most) { field.value = value; field.cursor = cursor; }
  }

  private async function(command: string): Promise<void> {
    const verb = command.trim().split(/\s+/)[0] ?? '';
    if (verb === 'HELP' && this.message && this.long.next()) return;
    // As on z/OS, M or a number on the command line tells how far UP and DOWN go.
    const typed = this.command.value.trim();
    if ((verb === 'UP' || verb === 'DOWN') && /^(M(AX)?|\d{1,6})$/i.test(typed)) {
      this.clearCommand();
      await this.act(`${verb} ${typed}`);
      return;
    }
    if (verb) await this.act(command.trim());
  }

  private clearCommand(): void {
    this.command.value = '';
    this.command.cursor = 0;
  }

  private async enter(): Promise<void> {
    const text = this.command.value.trim();
    await this.act(text);
    // What was wrong stays, to be corrected. Coming back to the list must not show a command that is done.
    if (this.message?.severity !== 'error') this.clearCommand();
  }

  private fail({ row, column, message }: EditError<T>): void {
    this.message = message;
    const index = this.rows.indexOf(row);
    if (index >= 0) this.focus(index, column);
  }

  /**
   * All that END does, but the caller closes the list: for RETURN or a jump from a panel above it.
   * False when something is wrong. The list tells what, and must stay so that nothing is lost.
   */
  async store(): Promise<boolean> {
    this.message = undefined;
    this.long.hide();
    const result = await this.process() ?? await this.spec.end(this.rows.filter((r) => !r.blank));
    if (!result || !('row' in result)) return true;
    this.fail(result);
    return false;
  }

  private async act(text: string): Promise<void> {
    const verb = (/^\S+/.exec(text)?.[0] ?? '').toUpperCase();
    const operand = text.slice(verb.length).trim();
    this.message = undefined;
    this.long.hide();
    // CANCEL works even when something on the screen is wrong.
    if (verb === 'CANCEL' || verb === 'CAN') { this.nav.back(this.spec.cancelled); return; }
    switch (verb) {
      case 'UP': case 'DOWN': {
        const amount = /^M/i.test(operand) ? this.rows.length : Number(operand) || this.page;
        this.scroll(verb === 'UP' ? -amount : amount);
        return;
      }
      case 'LEFT': this.sideways(-1); return;
      case 'RIGHT': this.sideways(1); return;
    }
    const leaves = verb === 'END' || verb === 'RETURN' || verb.startsWith('=');
    const own = this.spec.commands.has(verb);
    // SPLIT, SWAP, KEYS and HELP do not touch what was typed here.
    if (verb && !leaves && !own && (await this.nav.command(text))) return;

    const error = await this.process();
    if (error) { this.fail(error); return; }
    if (leaves) {
      const result = await this.spec.end(this.rows.filter((r) => !r.blank));
      if (result && 'row' in result) { this.fail(result); return; }
      this.nav.back(result);
      // RETURN and a jump go on from the panel below, now that all is stored. RETURN has arrived when
      // that is the menu of option 7: there it would leave option 7.
      if (verb !== 'END' && !(verb === 'RETURN' && this.nav.atHome)) await this.nav.command(text);
      return;
    }
    if (own) this.message = await this.spec.command(verb, operand, this);
    else if (verb) this.message = note('Invalid command', `${verb} is not a command of this panel`, 'error');
  }

  // ---------------------------------------------------------- line commands

  /** Checks the fields and runs the line commands. After an error nothing has changed. */
  private async process(): Promise<EditError<T> | undefined> {
    for (const row of this.rows) {
      for (const c of this.columns) {
        const folded = c.upper ? row.get(c.id).trim().toUpperCase() : row.get(c.id);
        if (folded !== row.get(c.id)) row.set(c.id, folded);
      }
    }
    const { messages, copy } = this.spec;
    const typed: { readonly index: number; readonly letter: LineCommand; readonly count: number }[] = [];
    for (const [index, row] of this.rows.entries()) {
      // The marks that show an empty field can be typed over in part.
      const text = row.command.value.replace(/['\s]/g, '').toUpperCase();
      if (!text) continue;
      const m = /^([IDR])(\d*)$/.exec(text);
      const letter = m?.[1] as LineCommand | undefined;
      if (!m || !letter || (letter === 'R' && !copy)) return { row, column: LINE_COMMAND, message: messages?.lineCommand ?? note('Invalid line command', `${text} is not a line command here. Use I, D${copy ? ' or R, each with a number if you want' : ''}`, 'error') };
      const refused = this.spec.refuse?.(letter, row, m[2] ? Number(m[2]) : undefined);
      if (refused) return { row, column: LINE_COMMAND, message: refused };
      typed.push({ index, letter, count: m[2] ? Number(m[2]) : 1 });
    }
    const deleted = new Set<EditRow<T>>();
    for (const { index, count } of typed.filter((t) => t.letter === 'D')) {
      const conflict = typed.find((t) => t.index > index && t.index < index + count);
      const row = conflict && this.rows[conflict.index];
      if (row) return { row, column: LINE_COMMAND, message: messages?.conflict ?? note('Command conflict', 'This line command is in a line that the D command above it deletes', 'error') };
      for (const gone of this.rows.slice(index, index + count)) deleted.add(gone);
    }
    // What is wrong in a row that goes away does not matter.
    const wrong = await this.spec.check(this.rows.filter((r) => !deleted.has(r)));
    if (wrong) return wrong;
    if (!typed.length) return undefined;

    const own = this.rows[this.index];
    const before = this.rows;
    let inserted: EditRow<T> | undefined;
    this.rows = before.flatMap((row, index) => {
      const command = typed.find((t) => t.index === index);
      row.command.value = '';
      row.command.cursor = 0;
      if (deleted.has(row)) { this.spec.removed?.(row); return []; }
      if (!command || !command.count) return [row];
      const added = Array.from({ length: command.count }, () => (command.letter === 'R' && copy ? copy(row) : this.spec.blank()));
      if (command.letter === 'I') inserted ??= added[0];
      return [row, ...added];
    });
    this.fill();
    if (inserted) this.focus(this.rows.indexOf(inserted), this.columns.find((c) => inserted && c.input?.(inserted))?.id ?? LINE_COMMAND);
    else if (own && deleted.has(own)) this.focus(Math.min(this.index, this.rows.length - 1), LINE_COMMAND);
    else if (own) this.index = this.rows.indexOf(own);
    return undefined;
  }
}
