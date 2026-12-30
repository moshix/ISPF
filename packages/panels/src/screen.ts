import { Grid, LongText, clusterEnd, clusterStart, columnMap, drawCommandLine, drawTitleRow, fieldShift, isPlain, keepEnd, keepStart, messageText, messageWidth, nextWordStart, padColumns, previousWordStart, sliceColumns, textColumns, typeInto, type Color, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import type { Calendar } from './calendar.ts';
import { layoutForm, type FieldSpec, type FormLayout, type FormRow } from './formlayout.ts';

/** Where a panel has its cursor. In a `textless` row that is a fixed column, and not the one it came from. */
export interface CursorPlace extends Position {
  readonly textless: boolean;
}

/** One panel on the application's stack. */
export interface Screen {
  /** Tutorial topic that F1 opens. */
  readonly topic: string;
  /** Name of the panel in the list of logical screens. */
  readonly heading: string;
  render(rows: number, cols: number): ScreenFrame;
  handle(event: InputEvent): Promise<void>;
  /** Shown once at the top right, for example after a save. */
  message: Message | undefined;
  /**
   * Changes whenever the panel moves its cursor or scrolls. While it is defined, the cursor can
   * leave the fields: see FreeCursor. Not defined: the panel handles all keys itself.
   */
  readonly spot?: string | undefined;
  /** Puts the cursor at any position. Only for a panel without `spot`, which moves the cursor itself. */
  cursorTo?(at: Position): void;
  /** Every key belongs to the panel, for example to a program that runs in it. */
  readonly ownsKeys?: boolean;
  /** The cursor goes up (-1) or down (1) from a row. True when the panel has scrolled under it instead. */
  nudge?(rows: number, from: number): boolean;
  /** True for a row that takes the cursor in every column, and not only in its fields. */
  takesRow?(row: number): boolean;
  /** For a panel with textless rows: its cursor, without drawing a frame. */
  readonly cursorPlace?: CursorPlace;
  /**
   * Tab from a place outside of the fields. The panel goes to its next or previous field, also
   * one that is out of view. False when it still needs the key itself.
   */
  tabFrom?(at: Position, back: boolean): boolean;
  /** Enter or a function key comes next, while the cursor stands here outside of the fields: for a panel where the row of the cursor counts. */
  pointAt?(at: Position): void;
  /** For a panel that scrolls through lines: where it is, for the line at the bottom of the window. */
  shownLines?(): { first: number; total: number };
}

/** What a panel asks of the application. */
export interface Navigator {
  readonly keyCommand: (n: number) => string;
  /** Handles =x.y, END, RETURN, HELP, THEME and similar. False when it is not such a command. */
  command(text: string): Promise<boolean>;
  /** Closes the panel on top. The message is for the one below it. */
  back(message?: Message): void;
  push(screen: Screen): void;
  isTop(screen: Screen): boolean;
  /** The frame that is being made is not shown, or not completely, so nothing in it counts as read. */
  readonly measuring: boolean;
  /** Only the first rows of the active panel can be seen. */
  readonly cropped: boolean;
  /** The window is smaller than the smallest frame, so only the part around the cursor is shown. */
  readonly tooSmall: boolean;
}

export const note = (short: string, long = short, severity: Message['severity'] = 'info'): Message => ({ short, long, severity });

/** Puts a panel title in the middle of a line of dashes, as ISPF does. */
export function titleLine(title: string, cols: number): string {
  const width = cols - 1;
  // In a narrow window the dashes go first, then the end of the title.
  const text = textColumns(title) + 6 <= width ? `  ${title}  ` : ` ${keepStart(title, width - 4)} `;
  const side = Math.max(1, Math.floor((width - textColumns(text)) / 2));
  return ` ${padColumns('-'.repeat(side) + text, width, '-')}`;
}

/**
 * Draws the title row with the message in its right corner, or `sign` when there is no message.
 * Without both, `notice` stands there as it is, but only when the whole title has room beside it.
 * `source` gives the text for the dashes left of the title, for the columns that are free there.
 */
export function drawTitle(g: Grid, title: string, message: Message | undefined, sign = '', notice = '', source?: (width: number) => string): void {
  const put = (row: string): void => {
    g.put(0, 0, row, { fg: 'white' });
    // At least one dash and a blank stay between the source and the title.
    const free = (/^ (-+)  /.exec(row)?.[1]?.length ?? 0) - 2;
    const text = free > 0 ? source?.(free) : '';
    if (text) g.put(0, 1, `${text} `, { fg: 'white' });
  };
  if (notice && !message && !sign) {
    const room = g.cols - textColumns(notice) - 1;
    const width = textColumns(title);
    // Dashes and two blanks at both sides of the title.
    if (width + 8 <= room) {
      // The title stays in the middle of the window when it can, and else goes to the middle of its room.
      const middle = Math.floor((g.cols + width) / 2) + 3 <= room;
      put(sliceColumns(titleLine(title, middle ? g.cols : room), 0, room, '-'));
      g.put(0, room, ` ${notice}`, { fg: 'white' });
      return;
    }
  }
  const text = message ? ` ${messageText(keepStart(message.short, messageWidth(g.cols)))} ` : sign;
  const room = g.cols - textColumns(text);
  const width = textColumns(title);
  // The message is more important than the place of the title, and than the title itself.
  if (text && Math.floor((g.cols + width) / 2) + 3 > room) {
    const left = room >= 8 ? ` - ${keepStart(title, room - 5)} ` : '';
    g.put(0, 0, sliceColumns(left, 0, room, room >= 8 ? '-' : ' '), { fg: 'white' });
  } else put(titleLine(title, g.cols));
  if (text) g.put(0, room, text, { fg: 'white' });
}

/** A single-line text field with a cursor, shared by all panels. */
export class TextField {
  constructor(public value = '', public cursor = 0) {}

  insert(text: string, insertMode: boolean, width: number): void {
    const clean = text.replace(/[\r\n\t]+/g, ' ');
    const { text: next, at } = typeInto(this.value, this.cursor, clean, insertMode);
    // Long values scroll inside the field; only very long ones are refused.
    if (next.length > Math.max(width, 1024)) return;
    this.value = next;
    this.cursor = at;
  }

  /** Handles an editing key. False when the key is not meant for the field. */
  key(key: string): boolean {
    switch (key) {
      case 'Left': if (this.cursor === 0) return false; this.cursor = clusterStart(this.value, this.cursor - 1); return true;
      case 'Right': if (this.cursor >= this.value.length) return false; this.cursor = columnMap(this.value).cluster(this.cursor)[1]; return true;
      case 'Home': this.cursor = 0; return true;
      case 'End': this.cursor = this.value.trimEnd().length; return true;
      // The word and line keys of the editor, so that Ctrl with the arrows, 0 and $ work in every field.
      case 'WordLeft': this.cursor = previousWordStart(this.value, this.cursor); return true;
      case 'WordRight': this.cursor = nextWordStart(this.value, this.cursor); return true;
      case 'LineStart': this.cursor = 0; return true;
      case 'LineEnd': {
        const end = this.value.trimEnd().length;
        this.cursor = end ? clusterStart(this.value, end - 1) : 0;
        return true;
      }
      case 'Backspace':
        if (this.cursor > 0) {
          const at = clusterStart(this.value, this.cursor - 1);
          this.value = this.value.slice(0, at) + this.value.slice(clusterEnd(this.value, this.cursor));
          this.cursor = at;
        }
        return true;
      case 'Delete': this.value = this.value.slice(0, this.cursor) + this.value.slice(columnMap(this.value).cluster(this.cursor)[1]); return true;
      case 'EraseEof': this.value = this.value.slice(0, this.cursor); return true;
      default: return false;
    }
  }

  /** Screen column of the cursor, counted from the start of the value. */
  get column(): number {
    return columnMap(this.value).toColumn(this.cursor);
  }

  /** First visible column when the value is longer than the field. */
  offset(width: number, active: boolean): number {
    return active ? fieldShift(this.value, this.cursor, width) : 0;
  }
}

export interface FormSpec {
  readonly title: string;
  readonly topic: string;
  /**
   * Panel rows below the title, written for 80 columns: see FormRow. The layout fits them to
   * the window. A panel that needs other rows in a narrow window gives a function of the width.
   * It must have the same fields for every width.
   */
  readonly rows: readonly FormRow[] | ((cols: number) => readonly FormRow[]);
  readonly values?: Readonly<Record<string, string>>;
  readonly focus?: string;
  readonly pad?: () => string;
  /** Fields that show an asterisk for each character, for passwords and keys. */
  readonly secret?: readonly string[];
  /** Drawn into the free area of the panel. It can have commands of its own for the function keys. */
  readonly calendar?: Calendar;
  /** Text for the right end of the title row, as it is. A message and MORE are shown instead of it. */
  readonly notice?: () => string | undefined;
  /** Left of the title: where the panel comes from, in at most `width` columns. */
  readonly source?: (width: number) => string;
  /** Fields that take only so many characters and show no more columns, such as the short ones of a menu. */
  readonly lengths?: Readonly<Record<string, number>>;
  /** Fields that belong to their whole row: with the cursor anywhere in it, Enter works as in the field. */
  readonly wholeRows?: readonly string[];
  /** Enter was pressed. `command` is the command or option field, already checked for navigation. */
  readonly submit: (form: FormScreen, command: string) => Promise<void>;
}

/** A narrower window has only + and - to tell that there are more rows. */
const NARROW = 36;
/** The size for which a panel is laid out before it was drawn. */
const USUAL = { rows: 24, cols: 80 } as const;

/** A fill-in panel: fixed text and input fields. What was typed does not depend on the size of the window. */
export class FormScreen implements Screen {
  readonly topic: string;
  message: Message | undefined;
  private readonly long = new LongText();
  /** Where everything is in the window that was drawn last. */
  private layout: FormLayout;
  private size: { readonly rows: number; readonly cols: number } = USUAL;
  private readonly inputs = new Map<string, TextField>();
  private active: string;
  /** Typing replaces text on panels, as on z/OS; the Insert key changes it until the panel closes. */
  private insertMode = false;
  /** Rows below the command line that are out of view in a low window. */
  private hiddenRows = 0;
  /** First visible column of the active field. */
  private shift = 0;

  constructor(private readonly spec: FormSpec, private readonly nav: Navigator) {
    this.topic = spec.topic;
    this.layout = this.layOut(USUAL.rows, USUAL.cols);
    for (const { id } of this.layout.fields) this.inputs.set(id, new TextField(spec.values?.[id] ?? ''));
    this.active = spec.focus ?? this.layout.fields[0]?.id ?? '';
  }

  private layOut(rows: number, cols: number): FormLayout {
    const own = this.spec.rows;
    this.size = { rows, cols };
    const layout = layoutForm(typeof own === 'function' ? own(cols) : own, rows, cols);
    const { lengths } = this.spec;
    return lengths ? { ...layout, fields: layout.fields.map((f) => ({ ...f, width: Math.min(f.width, lengths[f.id] ?? f.width) })) } : layout;
  }

  get heading(): string {
    return this.spec.title;
  }

  get(id: string): string {
    return this.inputs.get(id)?.value.trim() ?? '';
  }

  /** The value with its blanks. */
  raw(id: string): string {
    return this.inputs.get(id)?.value ?? '';
  }

  set(id: string, value: string): void {
    const f = this.inputs.get(id);
    if (f) { f.value = value; f.cursor = 0; }
  }

  focus(id: string): void {
    this.active = id;
    const f = this.inputs.get(id);
    if (f) f.cursor = 0;
  }

  fail(id: string, short: string, long = short): void {
    this.message = note(short, long, 'error');
    this.focus(id);
  }

  private get fields(): readonly FieldSpec[] {
    return this.layout.fields;
  }

  /** All rows of the panel in the width of the last window. */
  get height(): number {
    return this.layout.height;
  }

  /** Rows that a low window cannot show. */
  private get excess(): number {
    return Math.max(0, this.layout.height - this.size.rows);
  }

  /** Without `sign`, the title does not tell that there are more rows. */
  render(rows: number, cols: number, sign = true): ScreenFrame {
    const g = new Grid(rows, cols);
    if (rows !== this.size.rows || cols !== this.size.cols) this.layout = this.layOut(rows, cols);
    const { excess } = this;
    this.hiddenRows = Math.min(this.hiddenRows, excess);
    const own = this.fields.find((f) => f.id === this.active);
    // Moves only as far as needed, so that a click does not move the rows that are in view.
    // The label is above its field in a narrow window; the field itself matters more.
    if (own && own.row >= 2) this.hiddenRows = Math.max(0, own.row - (rows - 1), Math.min(this.hiddenRows, own.top - 2));
    drawTitle(g, this.spec.title, this.message, sign && excess ? ` ${cols < NARROW ? '' : 'MORE: '}${this.hiddenRows ? '-' : ' '}${this.hiddenRows < excess ? '+' : ' '} ` : '', this.spec.notice?.(), this.spec.source);
    /** Row on the screen. The title and the command line stay; -1 is out of view. */
    const place = (row: number): number => (row < 2 ? row : row - this.hiddenRows < 2 ? -1 : row - this.hiddenRows);
    for (const t of this.layout.texts) g.put(place(t.row), t.col, t.text, { fg: t.fg });
    let cursor = { row: 1, col: 14 };
    const pad = this.spec.pad?.() ?? ' ';
    for (const f of this.fields) {
      const input = this.inputs.get(f.id);
      if (!input) continue;
      const shift = input.offset(f.width, f.id === this.active);
      const shown = this.spec.secret?.includes(f.id) ? '*'.repeat(textColumns(input.value)) : input.value;
      g.put(place(f.row), f.col, sliceColumns(shown, shift, f.width, pad), { fg: f.fg, input: true, underline: true });
      if (f.id !== this.active) continue;
      this.shift = shift;
      cursor = { row: place(f.row), col: f.col + input.column - shift };
    }
    // Below the fields: an empty one looks like a free area.
    this.spec.calendar?.draw(g, Math.max(1, ...this.fields.map((f) => place(f.row))) + 1, this.nav.measuring);
    this.cursorRow = cursor.row;
    if (this.message) this.long.draw(g, this.message.long);
    return g.frame(cursor, this.spec.title, { insertMode: this.insertMode, alarm: this.message?.severity === 'error' });
  }
  private cursorRow = 1;

  get spot(): string {
    return `${this.active} ${this.inputs.get(this.active)?.cursor ?? 0} ${this.hiddenRows}`;
  }

  /** `scrolls` is false for a form of which only the first rows are drawn, with other rows below them. */
  nudge(rows: number, from: number, scrolls = true): boolean {
    // A field below the text of a message could not be reached with the arrows.
    this.long.hideOver(from + rows);
    const before = this.hiddenRows;
    // The rows scroll between the command line and the end of the window.
    if (scrolls && from === (rows < 0 ? 2 : this.size.rows - 1)) this.scroll(rows);
    return this.hiddenRows !== before;
  }

  tabFrom(at: Position, back: boolean): boolean {
    const next = nextField(this.fields, { row: at.row < 2 ? at.row : at.row + this.hiddenRows, col: at.col }, back);
    if (next) this.focus(next.id);
    return !!next;
  }

  pointAt(at: Position): void {
    const row = at.row < 2 ? at.row : at.row + this.hiddenRows;
    // In a narrow window the label is above its field.
    const field = this.fields.find((f) => row >= f.top && row <= f.row && this.spec.wholeRows?.includes(f.id));
    if (field) this.focus(field.id);
  }

  /**
   * Scrolls a panel that is higher than the window. The cursor goes along, to the first
   * field in view or else to the command line. False when all rows are in view.
   */
  private scroll(rows: number): boolean {
    if (!this.excess) return false;
    const last = this.size.rows - 1;
    this.hiddenRows = Math.max(0, Math.min(this.excess, this.hiddenRows + rows));
    const inView = (f: FieldSpec): boolean => f.row < 2 || (f.top - this.hiddenRows >= 2 && f.row - this.hiddenRows <= last);
    const own = this.fields.find((f) => f.id === this.active);
    if (own && !inView(own)) {
      const next = this.fields.find((f) => f.row >= 2 && inView(f)) ?? this.fields.find(inView);
      if (next) this.focus(next.id);
    }
    return true;
  }

  /** Types into the active field. One with a length takes only what fits, as on z/OS. */
  private type(text: string, width: number): void {
    const input = this.inputs.get(this.active);
    if (!input) return;
    const { value, cursor } = input;
    input.insert(text, this.insertMode, width);
    const most = this.spec.lengths?.[this.active];
    if (most !== undefined && textColumns(input.value.trimEnd()) > most) { input.value = value; input.cursor = cursor; }
  }

  async handle(event: InputEvent): Promise<void> {
    const input = this.inputs.get(this.active);
    const width = this.fields.find((f) => f.id === this.active)?.width ?? 8;
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.cursorRow);
    switch (event.type) {
      case 'text': this.type(event.text, width); return;
      case 'paste': {
        const line = event.text.split(/\r?\n|\r/).find((l) => l.trim()) ?? '';
        // Nobody sees what is in a secret field, so a paste never mixes with it. An overlong one is still overlong here.
        if (this.spec.secret?.includes(this.active)) this.set(this.active, line.trim().slice(0, 4000));
        else this.type(line, width);
        return;
      }
      case 'mouse': if (event.action === 'down') this.click(event.at.row, event.at.col); return;
      case 'wheel': this.scroll(event.lines); return;
      case 'function': {
        const command = this.nav.keyCommand(event.number);
        if (command === 'HELP' && this.message && this.long.next()) return;
        if (!this.nav.cropped && this.spec.calendar?.command(command)) return;
        if (/^(UP|DOWN)\b/.test(command) && this.scroll(command.startsWith('UP') ? 3 - this.size.rows : this.size.rows - 3)) return;
        await this.nav.command(command);
        return;
      }
      case 'key':
        if (event.key === 'Enter') { await this.enter(); return; }
        if (event.key === 'Insert') { this.insertMode = !this.insertMode; return; }
        if (event.key === 'PageUp' || event.key === 'PageDown') { this.scroll(event.key === 'PageUp' ? 3 - this.size.rows : this.size.rows - 3); return; }
        if (event.key === 'Escape') return;
        if (!input?.key(event.key)) this.moveField(event.key);
    }
  }

  private async enter(): Promise<void> {
    this.message = undefined;
    this.long.hide();
    const command = this.get('cmd');
    if (command && (await this.nav.command(command))) {
      // Coming back with SWAP or END must not show the old command again.
      this.set('cmd', '');
      return;
    }
    await this.spec.submit(this, command);
  }

  private click(shown: number, col: number): void {
    const row = shown < 2 ? shown : shown + this.hiddenRows;
    const f = this.fields.filter((x) => x.row === row).sort((a, b) => distance(a, col) - distance(b, col))[0];
    const input = f && this.inputs.get(f.id);
    if (!f || !input) return;
    // A long value is scrolled only in the field with the cursor.
    const shift = f.id === this.active ? this.shift : 0;
    this.active = f.id;
    input.cursor = Math.max(0, Math.min(input.value.length, columnMap(input.value).toIndex(shift + Math.max(0, col - f.col))));
  }

  private moveField(key: string): void {
    const i = this.fields.findIndex((f) => f.id === this.active);
    if (i < 0) return;
    const n = this.fields.length;
    let next: FieldSpec | undefined;
    // The arrows move over the screen and not from field to field: see FreeCursor.
    if (key === 'Tab') next = this.fields[(i + 1) % n];
    else if (key === 'BackTab') next = this.fields[(i + n - 1) % n];
    if (!next) return;
    this.active = next.id;
    const input = this.inputs.get(next.id);
    if (input) input.cursor = 0;
  }
}

/** The first field after a position, or the last one before it, around the ends of the panel. */
export function nextField<T extends Position>(fields: readonly T[], at: Position, back: boolean): T | undefined {
  const order = (f: Position): number => f.row - at.row || f.col - at.col;
  const sorted = [...fields].sort((a, b) => a.row - b.row || a.col - b.col);
  return back ? sorted.findLast((f) => order(f) < 0) ?? sorted.at(-1) : sorted.find((f) => order(f) > 0) ?? sorted[0];
}

const distance = (f: FieldSpec, col: number): number => (col < f.col ? f.col - col : Math.max(0, col - f.col - f.width + 1));

export interface ListItem {
  readonly name: string;
  /** Color of the name. Not set: blue. */
  readonly color?: Color;
}
/** What a list shows after the names. */
export interface ListColumns<T extends ListItem> {
  readonly heading: string;
  /** Columns that it needs, and columns that the longest one can use. */
  readonly width: number;
  readonly best?: number;
  readonly detail: (item: T, room: number) => string;
  /** The colors, each from its column to the next part. Not set: blue. */
  readonly colors?: (item: T) => readonly (readonly [column: number, fg: Color])[];
}
export interface ListSpec<T extends ListItem> {
  readonly title: string;
  /** What is listed, such as a folder, in at most so many columns. */
  readonly subject?: (width: number) => string;
  readonly topic: string;
  /** Column heading of the names. */
  readonly heading: string;
  /** The details, the most complete ones first. The first ones are shown that leave enough room for the names. */
  readonly columns: readonly ListColumns<T>[];
  readonly load: () => Promise<readonly T[]>;
  /** Runs a line command such as S, E, B, D or R. An undefined result leaves the list as it is. */
  readonly act: (action: string, item: T, list: ListScreen<T>) => Promise<Message | undefined>;
  /** Handles a command that the list does not know, such as "S NEWMEMBER". */
  readonly command?: (text: string, list: ListScreen<T>) => Promise<boolean>;
  /** For REFRESH, when `load` alone does not bring new entries. */
  readonly refresh?: (list: ListScreen<T>) => Promise<void>;
  /** Columns for the names in a usual window. */
  readonly nameWidth: number;
  /** Names get so many columns before details are left out. Not set: as many as they need. */
  readonly leastName?: number;
  /** Names are paths: a name that is too long loses its start, because its end matters more. */
  readonly cutStart?: boolean;
}

/** Screen row of the first list entry. */
const FIRST_ROW = 3;
/** Columns for names where the details leave so much, however short the names are. */
const USUAL_NAME = 33;
/** Details make room for names up to this width in every window, and for longer ones in wide windows. */
const LONG_NAME = 32;

/** A selection list: members, files or search results. */
export class ListScreen<T extends ListItem> implements Screen {
  readonly topic: string;
  message: Message | undefined;
  private items: readonly T[] = [];
  /** Columns of each name, and of the longest one. */
  private widths: readonly number[] = [];
  private longest = 0;
  private readonly marks = new Map<string, string>();
  private readonly command = new TextField();
  private top = 0;
  /** Index of the row the cursor is on, or -1 for the command line. */
  private row = -1;
  private page = 10;
  /** True while line commands wait for a panel that an earlier one opened. */
  private waiting = false;

  private readonly long = new LongText();
  /** The list has no room for all of the message, so HELP shows it. */
  private cutMessage = false;
  private cursorRow = 1;
  /** Column of the command field on the last screen, and the first visible column of its value. */
  private commandAt = { col: 0, shift: 0 };

  private constructor(private readonly spec: ListSpec<T>, private readonly nav: Navigator) {
    this.topic = spec.topic;
  }

  static async open<T extends ListItem>(spec: ListSpec<T>, nav: Navigator): Promise<ListScreen<T>> {
    const list = new ListScreen(spec, nav);
    await list.reload();
    return list;
  }

  get heading(): string {
    return this.spec.title + (this.spec.subject ? ` --- ${this.spec.subject(50)}` : '');
  }

  get count(): number {
    return this.items.length;
  }

  async reload(): Promise<void> {
    this.items = await this.spec.load();
    this.widths = this.items.map((item) => textColumns(item.name));
    this.longest = this.widths.reduce((most, width) => Math.max(most, width), 0);
    this.top = Math.min(this.top, Math.max(0, this.items.length - 1));
    this.row = Math.min(this.row, this.items.length - 1);
  }

  /**
   * Columns that the names need before details may use the rest: those of the longest name.
   * Names that take half of the window, and more than most files have, do not count in full.
   * Otherwise one of them would cost the details of all the others. The whole list counts and
   * not only the rows in view, so the columns stay where they are while scrolling.
   */
  private needed(cols: number): number {
    const { nameWidth, leastName } = this.spec;
    if (leastName !== undefined) return Math.min(this.longest, leastName);
    const most = Math.max(LONG_NAME, Math.floor(cols / 2));
    const usual = this.widths.reduce((longest, width) => (width <= most ? Math.max(longest, width) : longest), 0);
    return Math.max(usual, Math.min(this.longest, nameWidth));
  }

  /** The details that fit next to the names, and the columns for the names. */
  private arrange(cols: number): { columns: ListColumns<T>; nameWidth: number } {
    const { columns: all, nameWidth: least } = this.spec;
    const enough = this.needed(cols);
    const columns = all.find((c) => cols - 4 - c.width >= enough) ?? all.at(-1)!;
    const best = columns.best ?? columns.width;
    const nameWidth = Math.max(1, Math.min(least, cols - 4 - columns.width), Math.min(cols - 4 - best, Math.max(USUAL_NAME, this.longest)));
    return { columns, nameWidth };
  }

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    this.page = Math.max(1, rows - FIRST_ROW);
    // A window that became lower still shows the row of the cursor.
    if (this.row >= this.top + this.page) this.top = this.row - this.page + 1;
    const digits = (n: number): string => String(n).padStart(5, '0');
    const [at, count] = [this.items.length ? this.top + 1 : 0, this.items.length];
    drawTitleRow(g, {
      kind: this.spec.title, dashes: '---', ...(this.spec.subject ? { name: this.spec.subject } : {}),
      message: messageText(this.message?.short ?? ''), tails: [`ROW ${digits(at)} OF ${digits(count)}`, `ROW ${at} OF ${count}`, `${at}/${count}`],
    });
    const { col, width, scroll } = drawCommandLine(g);
    const shift = this.command.offset(width, this.row < 0);
    this.commandAt = { col, shift };
    g.field(1, col, width, sliceColumns(this.command.value, shift, width), 'red');
    if (scroll !== undefined) g.put(1, scroll, 'PAGE', { fg: 'red' });
    const { columns, nameWidth } = this.arrange(cols);
    const detailCol = 4 + nameWidth;
    // The heading of the details moves with their columns.
    g.put(2, 3, keepStart(this.spec.heading, nameWidth), { fg: 'white' });
    g.put(2, detailCol, columns.heading, { fg: 'white' });
    const long = this.longMessage;
    const cut = long !== undefined && textColumns(long) > cols - 1;
    this.cutMessage = cut || textColumns(this.message?.short ?? '') > messageWidth(cols);
    if (long) g.put(2, 1, padColumns(cut ? `${keepStart(long, cols - 4)}...` : long, cols - 1), { fg: 'white' });
    for (let i = 0; i < this.page; i++) {
      const item = this.items[this.top + i];
      const at = i + FIRST_ROW;
      if (!item) {
        if (this.top + i === this.items.length) g.put(at, 3, '**END**', { fg: 'blue' });
        continue;
      }
      g.field(at, 1, 1, this.marks.get(item.name) ?? '', 'red');
      const name = this.spec.cutStart ? keepEnd(item.name, nameWidth) : textColumns(item.name) > nameWidth ? `${sliceColumns(item.name, 0, nameWidth - 1)}+` : item.name;
      g.put(at, 3, name, { fg: item.color ?? 'blue' });
      g.put(at, detailCol, columns.detail(item, cols - detailCol), { fg: 'blue' });
      for (const [from, fg] of columns.colors?.(item) ?? []) g.restyle(at, detailCol + from, cols - detailCol - from, (s) => ({ ...s, fg }));
    }
    if (this.message) this.long.draw(g, this.message.long);
    const cursor = this.row < 0 ? { row: 1, col: col + this.command.column - shift } : { row: FIRST_ROW + this.row - this.top, col: 1 };
    this.cursorRow = cursor.row;
    return g.frame(cursor, this.heading, { alarm: this.message?.severity === 'error' });
  }

  /** The long form of the message, when it says more than the short one. */
  private get longMessage(): string | undefined {
    return this.message && this.message.long !== this.message.short ? this.message.long : undefined;
  }

  private scroll(amount: number): void {
    this.top = Math.max(0, Math.min(this.items.length - 1, this.top + amount));
    if (this.row >= 0) this.row = Math.max(this.top, Math.min(this.row, this.top + this.page - 1, this.items.length - 1));
  }

  private moveTo(row: number): void {
    this.row = Math.max(-1, Math.min(this.items.length - 1, row));
    if (this.row < 0) return;
    if (this.row < this.top) this.top = this.row;
    if (this.row >= this.top + this.page) this.top = this.row - this.page + 1;
  }

  get spot(): string {
    return `${this.row} ${this.top} ${this.command.cursor}`;
  }

  nudge(rows: number, from: number): boolean {
    this.long.hideOver(from + rows);
    const more = rows < 0 ? from === FIRST_ROW && this.top > 0 : from === FIRST_ROW + this.page - 1 && this.top + this.page < this.items.length;
    if (more) this.scroll(rows);
    return more;
  }

  private click(row: number, col: number): void {
    this.moveTo(row < FIRST_ROW ? -1 : Math.min(this.items.length - 1, this.top + row - FIRST_ROW));
    if (row !== 1) return;
    const { command, commandAt } = this;
    command.cursor = Math.min(command.value.length, columnMap(command.value).toIndex(commandAt.shift + Math.max(0, col - commandAt.col)));
  }

  async handle(event: InputEvent): Promise<void> {
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.cursorRow);
    switch (event.type) {
      case 'text': case 'paste': this.typeText(event.text); return;
      case 'wheel': this.scroll(event.lines); return;
      case 'mouse': if (event.action === 'down') this.click(event.at.row, event.at.col); return;
      case 'function': {
        const command = this.nav.keyCommand(event.number);
        if (command.startsWith('UP')) this.scroll(-this.page);
        else if (command.startsWith('DOWN')) this.scroll(this.page);
        else if (command === 'HELP' && this.cutMessage && this.message && this.long.next()) return;
        else await this.nav.command(command);
        return;
      }
      case 'key':
        switch (event.key) {
          case 'Enter': await this.enter(); return;
          case 'PageUp': this.scroll(-this.page); return;
          case 'PageDown': this.scroll(this.page); return;
          case 'Down': this.moveTo(this.row < 0 ? this.top : this.row + 1); return;
          case 'Up': this.moveTo(this.row <= this.top && this.top === 0 ? -1 : this.row - 1); return;
          case 'Tab': this.moveTo(this.row < 0 ? this.top : this.row + 1 >= Math.min(this.items.length, this.top + this.page) ? -1 : this.row + 1); return;
          case 'BackTab': this.moveTo(this.row < 0 ? Math.min(this.items.length, this.top + this.page) - 1 : this.row === this.top ? -1 : this.row - 1); return;
          case 'Home': this.moveTo(-1); this.command.cursor = 0; return;
          case 'Escape': this.marks.clear(); return;
          default:
            if (this.row < 0) this.command.key(event.key);
            else if (['Backspace', 'Delete', 'EraseEof'].includes(event.key)) this.marks.delete(this.items[this.row]?.name ?? '');
        }
    }
  }

  private typeText(text: string): void {
    const item = this.items[this.row];
    if (!item) { this.command.insert(text, false, 60); return; }
    // The field has one column, and all line commands are plain letters.
    const value = isPlain(text) ? text.slice(0, 1).toUpperCase() : '';
    if (value.trim()) this.marks.set(item.name, value);
    else this.marks.delete(item.name);
  }

  private async enter(): Promise<void> {
    this.message = undefined;
    this.long.hide();
    const text = this.command.value.trim();
    if (text) {
      this.command.value = '';
      this.command.cursor = 0;
      if (await this.nav.command(text)) return;
      if (!(await this.listCommand(text))) {
        this.command.value = text;
        this.message = note('Invalid command', `"${text}" is not a command of this list`, 'error');
      }
      return;
    }
    await this.runMarks();
  }

  /** Goes on with the line commands after a panel that one of them opened has closed. */
  async resume(): Promise<void> {
    if (this.waiting) await this.runMarks();
  }

  /**
   * Runs the typed line commands from the top. A command that opens a panel makes the
   * others wait until that panel has closed, and the first one that fails stops the rest.
   */
  private async runMarks(): Promise<void> {
    this.waiting = false;
    for (const item of [...this.items]) {
      const action = this.marks.get(item.name)?.trim();
      if (!action) continue;
      this.marks.delete(item.name);
      const result = await this.spec.act(action, item, this);
      if (result) this.message = result;
      if (result?.severity === 'error') return;
      if (!this.nav.isTop(this)) { this.waiting = this.marks.size > 0; return; }
    }
  }

  private async listCommand(text: string): Promise<boolean> {
    const [verb = '', arg = ''] = text.split(/\s+/);
    switch (verb.toUpperCase()) {
      case 'L': case 'LOC': case 'LOCATE': {
        const i = this.items.findIndex((x) => x.name.localeCompare(arg, undefined, { sensitivity: 'base' }) >= 0);
        this.top = i < 0 ? Math.max(0, this.items.length - 1) : i;
        this.row = this.top;
        return true;
      }
      case 'UP': this.scroll(/^M/i.test(arg) ? -Infinity : -(Number(arg) || this.page)); return true;
      case 'DOWN': this.scroll(/^M/i.test(arg) ? this.items.length : Number(arg) || this.page); return true;
      case 'REFRESH': await this.spec.refresh?.(this); await this.reload(); return true;
    }
    return (await this.spec.command?.(text, this)) ?? false;
  }
}
