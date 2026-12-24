import { Grid, LongText, clusterStart, columnMap, keepStart, messageText, messageWidth, runCells, sliceColumns, textColumns, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import type { Attribute, LaidField, PanelLayout, PanelRun, TableView } from '@ispf/macro';
import type { PanelOptions } from './panelscreen.ts';
import { TextField, nextField, note, type Navigator, type Screen } from './screen.ts';

/** Commands that end a display with return code 8, as for DISPLAY. */
const END_COMMANDS = new Set(['END', 'RETURN', 'CANCEL', 'CAN', 'EXIT']);
/** Commands of the application that work on every panel. */
const SYSTEM_COMMANDS = new Set(['SPLIT', 'SWAP', 'START', 'KEYS', 'THEME', 'TUTOR']);
const SCROLL_COMMANDS = new Set(['UP', 'DOWN', 'TOP', 'BOTTOM', 'LEFT', 'RIGHT']);
/** A number of table rows, or MAX, PAGE, HALF, CSR and DATA, which can be shortened to one letter. */
const AMOUNT = /^(?:\d{1,9}|M|MAX|P|PAGE|H|HALF|C|CSR|D|DATA)$/i;
/** The largest pop-up window without WINDOW(width,depth). */
const POPUP = { width: 76, depth: 22 } as const;

/** Where the panel is drawn: the whole window, or a framed pop-up window in it. */
interface Box {
  readonly top: number;
  readonly left: number;
  readonly rows: number;
  readonly cols: number;
  readonly framed: boolean;
}

/** How the lines of the window are divided between the fixed part and the table. */
interface Arrangement {
  /** The rows of )BODY that are shown. In a low window some are left out. */
  readonly body: readonly number[];
  /** Lines for the table below them. */
  readonly room: number;
  /** Table rows that fit completely. */
  readonly page: number;
}

/** The field with the cursor: one of )BODY, or one of a table row. */
interface Active {
  readonly rowid?: number;
  readonly index: number;
}
/** An input field as Tab sees it. Its row counts all rows of )BODY, and after them the lines of the table rows in view. */
interface Stop extends Position {
  readonly target: Active;
}

/** True when the value takes all columns of the field. Then no typed character has room after it. */
const isFull = (value: string, field: LaidField): boolean => value !== '' && textColumns(value) >= field.length;
const lastCharacter = (value: string): number => clusterStart(value, value.length - 1);

/**
 * The table of ISPEXEC TBDISPL: the )BODY of the panel, which stays, and below it the table rows,
 * each on the lines of )MODEL. UP, DOWN, TOP and BOTTOM scroll by table rows. What was typed stays
 * with its row until Enter or END, also out of view.
 *
 * Every window size works. When the fixed part would leave no room for a table row, some of its
 * rows are left out: the command line, the row with the cursor, the title and the column headings
 * above the table stay longest. Rows of the table that are wider than the window scroll sideways.
 */
export class TableScreen implements Screen {
  readonly topic = 'MACROS';
  private readonly long = new LongText();
  /** The input fields of )BODY, and their values when the panel was shown. */
  private readonly inputs = new Map<number, TextField>();
  private readonly before = new Map<number, string>();
  private readonly touched = new Set<number>();
  private active: Active = { index: -1 };
  /** The field with the cursor when it is in a table row. The view keeps the values of all the others. */
  private cell = new TextField();
  private left = 0;
  /** The view follows the cursor sideways, except after the user scrolled it. */
  private follow = true;
  /** First line in view of a table row that is higher than the room for it. */
  private offset = 0;
  private insertMode = false;
  private finished = false;
  private placed = false;
  private own: Message | undefined;
  private body: PanelLayout;
  private model: PanelLayout;
  private box: Box = { top: 0, left: 0, rows: 24, cols: 80, framed: false };
  private arranged: Arrangement;
  /** Row of the cursor in the panel, for the text of a long message. */
  private cursorRow = 0;

  constructor(private readonly view: TableView, private readonly nav: Navigator, private readonly options: PanelOptions) {
    this.body = this.run.layout(80);
    this.model = this.run.layoutModel(80);
    this.arranged = this.arrange(24);
    for (const f of this.body.fields) {
      if (f.attr.kind !== 'input') continue;
      const value = this.run.initialValue(f);
      this.inputs.set(f.index, new TextField(value));
      this.before.set(f.index, value);
    }
    this.showLongAlone();
  }

  private get run(): PanelRun {
    return this.view.run;
  }

  get heading(): string {
    return `PANEL ${this.run.name}`;
  }

  get message(): Message | undefined {
    const m = this.run.message;
    return this.own ?? (m && { short: m.short, long: m.long, severity: m.severity });
  }
  set message(m: Message | undefined) {
    this.own = m;
  }

  /** A message without a short text shows its long text at once. */
  private showLongAlone(): void {
    const m = this.run.message;
    if (m && m.short === m.long && !this.long.shown) this.long.next();
  }

  // ------------------------------------------------------------- layout

  /** The part of the window for the panel: a pop-up window only when the window has room for its frame. */
  private boxFor(rows: number, cols: number): Box {
    const { popup } = this.options;
    if (!popup || rows < 6 || cols < 16) return { top: 0, left: 0, rows, cols, framed: false };
    const { window } = this.run.def;
    const most = Math.min(cols - 2, window?.width ?? POPUP.width);
    const [body, model] = [this.run.layout(most), this.run.layoutModel(most)];
    const width = window ? most : Math.min(most, Math.max(body.cols, model.cols, 20));
    // Without a size the window has room for all table rows and the line after them, up to its largest depth.
    const depth = Math.min(rows - 2, window?.depth ?? Math.min(POPUP.depth, body.rows + Math.max(1, this.view.count) * model.rows + 1));
    const top = Math.max(0, Math.min(rows - depth - 2, 1 + popup.row));
    const left = Math.max(0, Math.min(cols - width - 2, 4 + popup.col));
    return { top: top + 1, left: left + 1, rows: depth, cols: width, framed: true };
  }

  private arrange(rows: number): Arrangement {
    const { body, model, active } = this;
    const inTable = active.rowid !== undefined;
    // One table row, or as much of it as leaves a line for the fixed part. A single line shows where the cursor is.
    const least = Math.min(model.rows, Math.max(rows - 1, inTable ? 1 : 0));
    if (rows - body.rows >= least) {
      const room = rows - body.rows;
      return { body: Array.from({ length: body.rows }, (_, i) => i), room, page: Math.floor(room / model.rows) };
    }
    const own = inTable ? undefined : body.fields.find((f) => f.index === active.index)?.row;
    const command = body.fields.find((f) => f.command)?.row;
    const wanted = [own, command, 0, body.rows - 1, ...Array.from({ length: body.rows }, (_, i) => i)].filter((r) => r !== undefined);
    const shown = [...new Set(wanted)].slice(0, rows - least).sort((a, b) => a - b);
    return { body: shown, room: least, page: Math.floor(least / model.rows) };
  }

  /** Table rows in one view: at least one, which is cut when there is not enough room for it. */
  private get capacity(): number {
    return Math.max(1, this.arranged.page);
  }
  /** Numbers of the table rows in view: from `top` up to this one. */
  private get last(): number {
    return Math.min(this.view.count, this.view.top + this.capacity - 1);
  }

  /** Lays everything out for a size, with the cursor in view. */
  private fit(rows: number, cols: number): void {
    this.box = this.boxFor(rows, cols);
    this.body = this.run.layout(this.box.cols);
    this.model = this.run.layoutModel(this.box.cols);
    this.arranged = this.arrange(this.box.rows);
    if (!this.placed) {
      this.placed = true;
      this.placeCursor();
      this.arranged = this.arrange(this.box.rows);
    }
    this.keepRow();
  }

  /** Keeps the row with the cursor in view, for example in a window that became lower or after the row got another place. */
  private keepRow(): void {
    const { rowid, index } = this.active;
    const { room } = this.arranged;
    const height = this.model.rows;
    if (rowid !== undefined) {
      const at = this.view.indexOf(rowid);
      // The row is gone, so what was typed there is too.
      if (!at) this.toCommand();
      else if (at < this.view.top) this.view.top = at;
      else if (at > this.last) this.view.top = at - this.capacity + 1;
      const line = this.model.fields[index]?.row ?? 0;
      if (at && room > 0) this.offset = Math.max(line - room + 1, Math.min(this.offset, line));
    }
    this.offset = room > 0 && room < height ? Math.max(0, Math.min(this.offset, height - room)) : 0;
  }

  // ------------------------------------------------------------- fields

  private get field(): LaidField | undefined {
    const { rowid, index } = this.active;
    return (rowid === undefined ? this.body : this.model).fields.find((f) => f.index === index);
  }
  private get input(): TextField | undefined {
    return this.active.rowid === undefined ? this.inputs.get(this.active.index) : this.cell;
  }
  private get command(): LaidField | undefined {
    return this.body.fields.find((f) => f.command);
  }

  /** The scroll amount: the input field after the command field when it has exactly four columns, as in ISPF. */
  private get amountField(): LaidField | undefined {
    const inputs = this.body.fields.filter((f) => f.attr.kind === 'input');
    const next = inputs[inputs.findIndex((f) => f.command) + 1];
    return this.command && next?.length === 4 ? next : undefined;
  }

  /** Puts the cursor in a field, at a place in its value. */
  private activate(target: Active, at = 0): void {
    this.active = target;
    this.follow = true;
    if (target.rowid !== undefined) {
      const field = this.model.fields.find((f) => f.index === target.index);
      const row = this.view.row(this.view.indexOf(target.rowid));
      this.cell = new TextField(field && row ? row.value(field) : '');
    }
    const { input } = this;
    if (input) input.cursor = Math.max(0, Math.min(input.value.length, at));
  }

  private toCommand(): void {
    const field = this.command ?? this.body.fields.find((f) => f.attr.kind === 'input');
    this.activate({ index: field?.index ?? -1 });
  }

  /** Where the program, the panel or a message wants the cursor; otherwise the command line, as for every table display. */
  private placeCursor(): void {
    const { cursor } = this.view;
    const inputs = this.model.fields.filter((f) => f.attr.kind === 'input');
    if (cursor.rowid !== undefined) {
      const at = this.view.indexOf(cursor.rowid);
      const seen = at >= this.view.top && at <= this.last;
      const field = inputs.find((f) => f.name === cursor.field) ?? inputs[0];
      if (at && !seen && !cursor.reveal) this.view.cursorRowHidden();
      // `keepRow` scrolls to the row when it is not in view.
      else if (at && field) { this.activate({ rowid: cursor.rowid, index: field.index }, cursor.pos); return; }
    }
    const named = this.body.fields.find((f) => f.attr.kind === 'input' && f.name === cursor.field);
    if (named) this.activate({ index: named.index }, cursor.pos);
    else this.toCommand();
  }

  /** The character of a full field that the cursor is on, though it is after the value: there is no column for it there. */
  private place(input: TextField, field: LaidField): { shift: number; column: number } {
    const { value, cursor } = input;
    if (cursor >= value.length && isFull(value, field)) {
      return { shift: Math.max(0, textColumns(value) - field.width), column: columnMap(value).toColumn(lastCharacter(value)) };
    }
    return { shift: input.offset(field.width, true), column: input.column };
  }

  // ------------------------------------------------------------- drawing

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    this.fit(rows, cols);
    const { box, arranged, view } = this;
    if (box.framed) this.frameAround(g, box);
    const inner = box.framed ? new Grid(box.rows, box.cols) : g;
    const { field, input } = this;
    const own = field && input ? this.place(input, field) : { shift: 0, column: 0 };
    const cursorCol = field ? field.col + (field.attr.intens === 'NON' ? 0 : own.column - own.shift) : 0;
    if (this.follow && field) this.keepColumn(field, cursorCol);
    this.clampLeft();

    arranged.body.forEach((row, line) => this.drawLine(inner, line, this.body, row, undefined, own.shift));
    const first = arranged.body.length;
    const { top } = view;
    for (let index = top; index <= this.last; index++) {
      const start = (index - top) * this.model.rows - this.offset;
      const shown = view.row(index);
      for (let line = 0; shown && line < this.model.rows; line++) {
        if (start + line >= 0 && start + line < arranged.room) this.drawLine(inner, first + start + line, this.model, line, shown, own.shift);
      }
    }
    const used = this.last < top ? 0 : arranged.page ? (this.last - top + 1) * this.model.rows : arranged.room;
    if (this.last >= view.count && used < arranged.room) this.drawMarker(inner, first + used);
    this.drawTop(inner);
    this.drawSigns(inner);

    let cursor = { row: this.cursorLine(field), col: cursorCol - this.left };
    this.cursorRow = cursor.row;
    if (box.framed) {
      this.paint(g, inner.frame(cursor, ''), box.top, box.left);
      cursor = { row: cursor.row + box.top, col: cursor.col + box.left };
    }
    return g.frame(cursor, this.run.name, { insertMode: this.insertMode, alarm: !!this.message && (this.run.alarm || this.message.severity === 'error') });
  }

  /** Line of the panel with the cursor. */
  private cursorLine(field: LaidField | undefined): number {
    if (!field) return 0;
    const { rowid } = this.active;
    if (rowid === undefined) return Math.max(0, this.arranged.body.indexOf(field.row));
    return this.arranged.body.length + (this.view.indexOf(rowid) - this.view.top) * this.model.rows + field.row - this.offset;
  }

  /** One row of a layout. `shown` is the table row that it belongs to. */
  private drawLine(g: Grid, line: number, layout: PanelLayout, row: number, shown: ReturnType<TableView['row']>, shift: number): void {
    for (const t of layout.texts) if (t.row === row) g.put(line, t.col - this.left, t.text, { fg: t.attr.fg });
    for (const f of layout.fields) {
      if (f.row !== row) continue;
      const attr = shown ? this.run.rowAttribute(f, shown.rowid) : f.attr;
      const value = shown ? shown.value(f) : this.inputs.get(f.index)?.value ?? this.run.initialValue(f);
      const active = this.active.index === f.index && this.active.rowid === shown?.rowid;
      this.drawField(g, line, f, attr, value, active ? shift : 0);
    }
  }

  private drawField(g: Grid, line: number, f: LaidField, attr: Attribute, value: string, shift: number): void {
    const text = attr.intens === 'NON' ? '' : value;
    const col = f.col - this.left;
    if (attr.kind !== 'input') { g.put(line, col, sliceColumns(text, 0, f.width), { fg: attr.fg }); return; }
    // PADC pads only a blank field; PAD fills every position after the value.
    const pad = attr.padc && text.trim() ? ' ' : (attr.pad ?? this.options.pad());
    g.put(line, col, sliceColumns(text, shift, f.width, pad), { fg: attr.fg, input: true, underline: true });
  }

  private drawMarker(g: Grid, line: number): void {
    const own = this.view.marker;
    const fg = this.run.def.attrs.get(this.run.def.defaults[1])?.fg ?? 'blue';
    if (own !== undefined) { g.put(line, 0, sliceColumns(own, 0, g.cols), { fg }); return; }
    const text = ' BOTTOM OF DATA ';
    const side = Math.max(0, Math.floor((g.cols - text.length) / 2));
    g.put(line, 0, `${'*'.repeat(side)}${text}`.padEnd(g.cols, '*').slice(0, g.cols), { fg });
  }

  /** At the right end of the first line the message, or else which row is the first one in view. */
  private drawTop(g: Grid): void {
    // A panel of 80 columns keeps it there in a wider window.
    const right = Math.min(g.cols, Math.max(this.body.cols, 80));
    const m = this.message;
    if (m) {
      const text = ` ${messageText(keepStart(m.short, messageWidth(right)))} `;
      g.put(0, Math.max(0, right - textColumns(text)), text, { fg: m.severity === 'info' ? 'white' : m.severity === 'warning' ? 'yellow' : 'red' });
      this.long.draw(g, m.long);
      return;
    }
    const { indicator } = this.view;
    // Without the title, the first line is the command line.
    if (!indicator || this.arranged.body[0] !== 0 || this.command?.row === 0) return;
    // In a narrow window ROW 5 OF 100 becomes 5/100, so that some of the title stays.
    const short = /^ROW (\d+) OF (\d+)$/.exec(indicator);
    const text = short && textColumns(indicator) > right / 2 ? `${short[1]}/${short[2]}` : keepStart(indicator, Math.max(1, right - 2));
    g.put(0, Math.max(0, right - textColumns(text) - 2), ` ${text} `, { fg: 'white' });
  }

  /** Columns are hidden at the left or the right. */
  private drawSigns(g: Grid): void {
    const signs = `${this.left > 0 ? '<' : ''}${this.left + g.cols < this.width ? '>' : ''}`;
    if (signs) g.put(g.rows - 1, g.cols - signs.length, signs, { fg: 'white' });
  }

  /** The panel below, and the frame of the pop-up window with the title of ZWINTTL. */
  private frameAround(g: Grid, box: Box): void {
    const below = this.options.below();
    if (below) this.paint(g, below.render(g.rows, g.cols), 0, 0);
    const style = { fg: 'blue' as const };
    const title = (this.run.vars.get('ZWINTTL') ?? '').trim();
    const edge = `+${'-'.repeat(box.cols)}+`;
    g.put(box.top - 1, box.left - 1, edge, style);
    if (title) g.put(box.top - 1, box.left + Math.max(0, Math.floor((box.cols - textColumns(title) - 2) / 2)), ` ${keepStart(title, box.cols - 2)} `, { fg: 'white' });
    for (let r = 0; r < box.rows; r++) {
      g.put(box.top + r, box.left - 1, '|', style);
      g.put(box.top + r, box.left + box.cols, '|', style);
    }
    g.put(box.top + box.rows, box.left - 1, edge, style);
  }

  /** Copies a frame into the grid. */
  private paint(g: Grid, frame: ScreenFrame, row: number, col: number): void {
    frame.lines.forEach((runs, r) => {
      let c = 0;
      for (const run of runs) {
        const { fg, input, reverse, underline } = run;
        g.put(row + r, col + c, run.text, { fg, ...(input && { input }), ...(reverse && { reverse }), ...(underline && { underline }) });
        c += runCells(run).length;
      }
    });
  }

  // ------------------------------------------------------------- scrolling

  private get width(): number {
    return Math.max(this.body.cols, this.model.cols);
  }
  private clampLeft(): void {
    this.left = Math.max(0, Math.min(this.left, this.width - this.box.cols));
  }

  /** Moves the view sideways as little as needed, and back to the left edge whenever the cursor is in view there. */
  private keepColumn(f: LaidField, cursorCol: number): void {
    const least = Math.max(0, cursorCol - this.box.cols + 1);
    const most = Math.max(least, f.col >= least ? Math.min(cursorCol, f.col) : cursorCol);
    this.left = least === 0 ? 0 : Math.max(least, Math.min(this.left, most));
  }

  /** Makes a table row the first one in view. The cursor stays on its line of the window, in the row that is there now. */
  private scrollTo(index: number): void {
    const { view, active } = this;
    const line = active.rowid === undefined ? 0 : view.indexOf(active.rowid) - view.top;
    const before = view.top;
    view.top = index;
    if (view.top !== before) this.offset = 0;
    if (active.rowid === undefined || view.top === before) return;
    const row = view.row(Math.max(view.top, Math.min(this.last, view.top + line)));
    if (row) this.activate({ rowid: row.rowid, index: active.index });
  }

  /** The first row in view for the end of the table: the last page, with the line after the last row when there is room for more than one row. */
  private get bottom(): number {
    const { room } = this.arranged;
    const full = this.capacity > 1 && room % this.model.rows === 0;
    return Math.max(1, this.view.count - this.capacity + (full ? 2 : 1));
  }

  private scroll(verb: string, typed?: string): void {
    const field = this.amountField;
    const input = field && this.inputs.get(field.index);
    const amount = (typed || input?.value.trim() || (field ? '' : this.run.vars.get('ZSCROLLD')?.trim()) || 'PAGE').toUpperCase();
    const { view, capacity } = this;
    if (verb === 'TOP') { this.scrollTo(1); return; }
    if (verb === 'BOTTOM') { this.scrollTo(this.bottom); return; }
    if (!AMOUNT.test(amount)) {
      this.own = note('Invalid scroll amount', `${amount} is not a scroll amount. Use MAX, PAGE, HALF, CSR, DATA or a number of rows.`, 'error');
      if (field && !typed) this.activate({ index: field.index });
      return;
    }
    if (verb === 'LEFT' || verb === 'RIGHT') {
      // PAGE is half of the window, so that something of the old view stays, as for DISPLAY.
      this.left += (verb === 'LEFT' ? -1 : 1) * (/^\d/.test(amount) ? Number(amount) : amount.startsWith('M') ? this.width : Math.ceil(this.box.cols / 2));
      this.clampLeft();
      this.follow = false;
      return;
    }
    const down = verb === 'DOWN';
    const own = this.active.rowid === undefined ? 0 : view.indexOf(this.active.rowid);
    if (amount.startsWith('M')) { this.scrollTo(down ? this.bottom : 1); return; }
    if (amount.startsWith('C') && own && own !== (down ? view.top : this.last)) {
      // The row with the cursor becomes the first or the last one, and the cursor stays in it.
      const { active } = this;
      this.scrollTo(down ? own : own - capacity + 1);
      this.activate(active);
      return;
    }
    const rows = /^\d/.test(amount) ? Number(amount) : amount.startsWith('H') ? Math.max(1, Math.floor(capacity / 2)) : amount.startsWith('D') ? Math.max(1, capacity - 1) : capacity;
    this.scrollTo(view.top + (down ? rows : -rows));
  }

  get spot(): string {
    const { rowid, index } = this.active;
    return `${rowid ?? ''}.${index} ${this.input?.cursor ?? 0} ${this.view.top} ${this.offset} ${this.left}`;
  }

  nudge(rows: number, from: number): boolean {
    const { arranged, view, model } = this;
    const row = from - this.box.top;
    this.long.hideOver(row + rows);
    const first = arranged.body.length;
    const end = first + (arranged.page ? arranged.page * model.rows : arranged.room) - 1;
    if (!arranged.room || (rows < 0 ? row !== first : row < end)) return false;
    // A table row that does not fit is moved line by line, and the others as a whole.
    const lines = model.rows - arranged.room;
    if (!arranged.page && (rows < 0 ? this.offset > 0 : this.offset < lines)) {
      this.offset += rows;
      this.leaveHidden();
      return true;
    }
    if (rows < 0 ? view.top <= 1 : this.last >= view.count) return false;
    this.scrollTo(view.top + rows);
    if (!arranged.page && rows < 0) this.offset = lines;
    this.leaveHidden();
    return true;
  }

  /** Takes the cursor out of a field on a line that is out of view, or the next frame would go back to it. */
  private leaveHidden(): void {
    const { rowid } = this.active;
    const seen = (f: LaidField): boolean => f.row >= this.offset && f.row < this.offset + this.arranged.room;
    if (rowid === undefined || this.arranged.page || (this.field && seen(this.field))) return;
    const next = this.model.fields.find((f) => f.attr.kind === 'input' && seen(f));
    if (next) this.activate({ rowid, index: next.index });
    else this.toCommand();
  }

  // ------------------------------------------------------------- moving between fields

  private get stops(): Stop[] {
    const stop = (f: LaidField, row: number, rowid?: number): Stop => ({ row, col: f.col, target: { index: f.index, ...(rowid === undefined ? {} : { rowid }) } });
    const isInput = (f: LaidField): boolean => f.attr.kind === 'input';
    const stops = this.body.fields.filter(isInput).map((f) => stop(f, f.row));
    const inputs = this.model.fields.filter(isInput);
    if (!inputs.length || !this.arranged.room) return stops;
    const { top } = this.view;
    for (let index = top; index <= this.last; index++) {
      const row = this.view.row(index);
      if (row) stops.push(...inputs.map((f) => stop(f, this.body.rows + (index - top) * this.model.rows + f.row, row.rowid)));
    }
    return stops;
  }

  /** A place in the window as a place among the stops. */
  private logical(at: Position): Position {
    const row = at.row - this.box.top;
    const { body } = this.arranged;
    return { row: body[row] ?? this.body.rows + row - body.length + this.offset, col: at.col - this.box.left + this.left };
  }

  tabFrom(at: Position, back: boolean): boolean {
    const next = nextField(this.stops, this.logical(at), back);
    if (next) this.activate(next.target);
    return !!next;
  }

  private tab(back: boolean): void {
    const { stops, active } = this;
    const at = stops.findIndex((s) => s.target.index === active.index && s.target.rowid === active.rowid);
    const next = stops[(at + (back ? stops.length - (at < 0 ? 0 : 1) : 1)) % stops.length];
    if (next) this.activate(next.target);
  }

  private click(at: Position): void {
    const { row, col } = this.logical(at);
    const inBody = row < this.body.rows;
    const line = row - this.body.rows;
    const shown = inBody ? undefined : this.view.row(this.view.top + Math.floor(line / this.model.rows));
    if (!inBody && (!shown || this.view.top + Math.floor(line / this.model.rows) > this.last)) return;
    const layout = inBody ? this.body : this.model;
    const field = layout.fields.find((f) => f.attr.kind === 'input' && f.row === (inBody ? row : line % this.model.rows) && col >= f.col && col < f.col + f.width);
    if (!field) return;
    const target = { index: field.index, ...(shown ? { rowid: shown.rowid } : {}) };
    // A long value is scrolled only in the field that has the cursor already.
    const { input } = this;
    const same = this.active.index === target.index && this.active.rowid === target.rowid;
    const shift = same && input ? this.place(input, field).shift : 0;
    this.activate(target);
    const next = this.input;
    if (next) next.cursor = Math.max(0, Math.min(next.value.length, columnMap(next.value).toIndex(shift + col - field.col)));
  }

  // ------------------------------------------------------------- input

  async handle(event: InputEvent): Promise<void> {
    if (this.finished) return;
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.cursorRow);
    switch (event.type) {
      case 'text': this.write(event.text); return;
      case 'paste': this.write(event.text.split(/\r?\n|\r/).find((l) => l.trim()) ?? ''); return;
      case 'mouse': if (event.action === 'down') this.click(event.at); return;
      case 'wheel': if (event.lines) this.scrollTo(this.view.top + Math.sign(event.lines) * Math.ceil(Math.abs(event.lines) / this.model.rows)); return;
      case 'function': await this.key(this.nav.keyCommand(event.number)); return;
      case 'key': break;
      default: return;
    }
    const { key } = event;
    switch (key) {
      case 'Enter': await this.enter(); return;
      case 'Insert': this.insertMode = !this.insertMode; return;
      case 'PageUp': this.scroll('UP', 'PAGE'); return;
      case 'PageDown': this.scroll('DOWN', 'PAGE'); return;
      case 'Tab': case 'BackTab': this.tab(key === 'BackTab'); return;
      case 'Escape': return;
    }
    const { field, input } = this;
    if (!field || !input) return;
    // The arrows up and down, and those at the ends of a value, move over the screen: see FreeCursor.
    const { value } = input;
    // In a full field the cursor stands on the last character, so these keys work from there.
    if (['Left', 'WordLeft', 'Delete', 'EraseEof'].includes(key) && input.cursor >= value.length && isFull(value, field)) input.cursor = lastCharacter(value);
    if (input.key(key)) this.follow = true;
    if (['Backspace', 'Delete', 'EraseEof'].includes(key)) this.changed(field, input);
  }

  /** Types into the field with the cursor. It takes only as many columns as it is long, as on z/OS. */
  private write(text: string): void {
    // One character after the other, so that keys which arrive together do the same as slow ones, and
    // of a text that is too long the start is kept.
    for (const { segment } of new Intl.Segmenter().segment(text)) this.writeCharacter(segment);
  }

  private writeCharacter(text: string): void {
    const { field, input } = this;
    if (!field || !input) return;
    const { value, cursor } = input;
    // A field for one character, such as a selection code, takes another one in place of the first.
    const single = isFull(value, field) && lastCharacter(value) === 0;
    if (single) input.cursor = 0;
    input.insert(text, this.insertMode && !single, field.length);
    // A table value can be longer than its field already. Then it must not become longer still.
    if (textColumns(input.value.trimEnd()) > Math.max(field.length, textColumns(value.trimEnd()))) { input.value = value; input.cursor = cursor; }
    this.follow = true;
    this.changed(field, input);
  }

  private changed(field: LaidField, input: TextField): void {
    const { rowid } = this.active;
    if (rowid === undefined) this.touched.add(field.index);
    else this.view.type(rowid, field, input.value);
  }

  /** A function key. With an amount on the command line, a scroll key uses that amount, as in ISPF. */
  private async key(text: string): Promise<void> {
    const [verb = '', operand] = text.trim().toUpperCase().split(/\s+/);
    if (!verb) return;
    if (END_COMMANDS.has(verb)) { await this.submit(true); return; }
    if (verb === 'HELP') {
      if (this.message && this.long.next()) return;
      await this.nav.command('HELP');
      return;
    }
    const line = this.command && this.inputs.get(this.command.index);
    if (SCROLL_COMMANDS.has(verb)) {
      const typed = line?.value.trim() ?? '';
      const amount = AMOUNT.test(typed);
      if (amount) this.clearCommand();
      this.scroll(verb, amount ? typed : operand);
      return;
    }
    if (SYSTEM_COMMANDS.has(verb)) { await this.nav.command(text); return; }
    // On z/OS a key with another command puts it in the command field and presses Enter.
    if (!line) return;
    line.value = text.trim();
    line.cursor = 0;
    this.touched.add(this.command!.index);
    await this.enter();
  }

  private clearCommand(): void {
    const line = this.command && this.inputs.get(this.command.index);
    if (line) { line.value = ''; line.cursor = 0; }
  }

  private async enter(): Promise<void> {
    this.follow = true;
    const words = (this.command ? this.inputs.get(this.command.index)?.value ?? '' : '').trim().toUpperCase().split(/\s+/);
    const [verb = '', operand] = words;
    if (END_COMMANDS.has(verb) && words.length === 1) {
      this.clearCommand();
      await this.submit(true);
      return;
    }
    // TOP and BOTTOM with an operand can only be commands of the program.
    if (SCROLL_COMMANDS.has(verb) && words.length <= (verb === 'TOP' || verb === 'BOTTOM' ? 1 : 2)) {
      this.own = undefined;
      this.clearCommand();
      this.scroll(verb, operand);
      return;
    }
    if (this.view.idle([...this.inputs].some(([index, input]) => input.value.trimEnd() !== this.before.get(index)?.trimEnd()))) return;
    await this.submit(false);
  }

  /** Gives everything to the service, which runs )PROC. The display ends, or goes on with a message. */
  private async submit(end: boolean): Promise<void> {
    this.own = undefined;
    this.long.hide();
    const values = new Map([...this.inputs].map(([i, f]) => [i, f.value] as const));
    const visible = this.arranged.page ? Math.max(0, this.last - this.view.top + 1) : 0;
    let rc: number | undefined;
    try {
      rc = await this.view.submit({ layout: this.body, values, touched: this.touched, end, visible });
    } catch (e) {
      this.finish(20, e instanceof Error ? e.message : String(e));
      return;
    }
    if (rc !== undefined) { this.finish(rc); return; }
    this.placeCursor();
    this.arranged = this.arrange(this.box.rows);
    this.keepRow();
    this.showLongAlone();
  }

  private finish(rc: number, error?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.options.done({ rc, ...(error === undefined ? {} : { error }) });
  }
}
