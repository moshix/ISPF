import { Grid, LongText, columnMap, keepStart, messageText, messageWidth, runCells, sliceColumns, textColumns, type InputEvent, type Message, type Position, type ScreenFrame } from '@ispf/core';
import type { DialogResult, LaidField, PanelLayout, PanelRun, PopupPlace } from '@ispf/macro';
import { TextField, nextField, type Navigator, type Screen } from './screen.ts';

export interface PanelOptions {
  /** The pad character of the settings, for PAD(USER). */
  readonly pad: () => string;
  /** The panel under this one, which shows around a pop-up window. */
  readonly below: () => Screen | undefined;
  /** Set after ADDPOP: the panel is drawn in a pop-up window. */
  readonly popup?: PopupPlace;
  /** The display is over: rc 0 after Enter, 8 after END, 20 after an error of the panel. */
  readonly done: (result: DialogResult) => void;
}

/** Commands that end a display with return code 8, as DISPLAY in the Services Guide says. */
const END_COMMANDS = new Set(['END', 'RETURN', 'CANCEL', 'CAN', 'EXIT']);
/** Commands of the application that work on every panel. */
const SYSTEM_COMMANDS = new Set(['SPLIT', 'SWAP', 'START', 'KEYS', 'THEME', 'TUTOR']);
/** The size of a pop-up window without WINDOW(width,depth): Table 18 of the Dialog Developer's Guide. */
const POPUP = { width: 76, depth: 22 } as const;

/** Where the panel is drawn: the whole window, or a framed pop-up window in it. */
interface Box {
  readonly top: number;
  readonly left: number;
  readonly rows: number;
  readonly cols: number;
  readonly framed: boolean;
}

/**
 * A panel of ISPEXEC DISPLAY, drawn from its definition at any window size. A panel that is
 * larger than the window keeps its layout and scrolls: the field with the cursor is always in
 * view, F7/F8 and F10/F11 (UP, DOWN, LEFT, RIGHT), PageUp/PageDown and the mouse wheel move
 * the view, and signs in the bottom right corner tell that more is above, below or beside.
 */
export class PanelScreen implements Screen {
  readonly topic = 'MACROS';
  private readonly long = new LongText();
  private readonly inputs = new Map<number, TextField>();
  /** Fields that the user typed in. */
  private readonly touched = new Set<number>();
  private active = -1;
  private top = 0;
  private left = 0;
  /** The view follows the cursor, except after the user scrolled it. */
  private follow = true;
  private insertMode = false;
  private finished = false;
  private own: Message | undefined;
  private shown: PanelLayout;
  private view = { rows: 24, cols: 80 };
  private cursorRow = 0;
  /** Where the panel was drawn last, for mouse clicks. */
  private lastBox: Box = { top: 0, left: 0, rows: 24, cols: 80, framed: false };

  constructor(private readonly run: PanelRun, private readonly nav: Navigator, private readonly options: PanelOptions) {
    this.shown = run.layout(80);
    for (const f of this.shown.fields) if (f.attr.kind === 'input') this.inputs.set(f.index, new TextField(run.initialValue(f)));
    this.placeCursor();
    this.showLongAlone();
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

  private placeCursor(): void {
    const at = this.run.cursorField(this.shown);
    if (!at) return;
    this.active = at.field.index;
    const input = this.inputs.get(at.field.index);
    if (input) input.cursor = Math.min(input.value.length, at.pos);
    this.follow = true;
  }

  private get field(): LaidField | undefined {
    return this.shown.fields.find((f) => f.index === this.active);
  }

  /** The place of the panel: a pop-up window only when the window has room for its frame. */
  private box(rows: number, cols: number): Box {
    const popup = this.options.popup;
    if (!popup || rows < 6 || cols < 16) return { top: 0, left: 0, rows, cols, framed: false };
    const content = this.run.layout(Math.min(cols - 2, this.run.def.window?.width ?? POPUP.width));
    const width = Math.min(cols - 2, this.run.def.window?.width ?? Math.min(POPUP.width, Math.max(content.cols, 20)));
    const depth = Math.min(rows - 2, this.run.def.window?.depth ?? Math.min(POPUP.depth, Math.max(content.rows, 1)));
    // The title of the panel below stays visible, and the window is four columns to the right, unless it does not fit.
    const top = Math.max(0, Math.min(rows - depth - 2, 1 + popup.row));
    const left = Math.max(0, Math.min(cols - width - 2, 4 + popup.col));
    return { top: top + 1, left: left + 1, rows: depth, cols: width, framed: true };
  }

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    const box = this.box(rows, cols);
    this.lastBox = box;
    if (box.framed) this.frameAround(g, box);
    const inner = box.framed ? new Grid(box.rows, box.cols) : g;
    this.shown = this.run.layout(box.cols);
    this.view = { rows: box.rows, cols: box.cols };
    const field = this.field;
    const input = field && this.inputs.get(field.index);
    const shift = field && input ? input.offset(field.width, true) : 0;
    if (this.follow && field && input) this.keepInView(field, field.col + input.column - shift);
    this.clampView();
    const { top, left } = this;
    for (const t of this.shown.texts) inner.put(t.row - top, t.col - left, t.text, { fg: t.attr.fg });
    for (const f of this.shown.fields) {
      const row = f.row - top;
      const col = f.col - left;
      const hidden = f.attr.intens === 'NON';
      if (f.attr.kind === 'output') {
        inner.put(row, col, hidden ? ' '.repeat(f.width) : sliceColumns(this.run.initialValue(f), 0, f.width), { fg: f.attr.fg });
        continue;
      }
      const own = this.inputs.get(f.index);
      if (!own) continue;
      const value = hidden ? '' : own.value;
      // PADC pads only a blank field; PAD fills every position after the value.
      const pad = f.attr.padc && value.trim() ? ' ' : (f.attr.pad ?? this.options.pad());
      inner.put(row, col, sliceColumns(value, f.index === this.active ? shift : 0, f.width, pad), { fg: f.attr.fg, input: true, underline: true });
    }
    this.drawMessage(inner);
    this.drawSigns(inner);
    let cursor = { row: 0, col: 0 };
    if (field && input) cursor = { row: field.row - top, col: field.col + (field.attr.intens === 'NON' ? 0 : input.column - shift) - left };
    this.cursorRow = cursor.row;
    if (box.framed) {
      this.paint(g, inner.frame(cursor, ''), box.top, box.left);
      cursor = { row: cursor.row + box.top, col: cursor.col + box.left };
    }
    return g.frame(cursor, `${this.run.name}`, { insertMode: this.insertMode, alarm: !!this.message && (this.run.alarm || this.message.severity === 'error') });
  }

  /** The panel below, and the frame of the pop-up window with the title of ZWINTTL. */
  private frameAround(g: Grid, box: Box): void {
    const below = this.options.below();
    if (below) this.paint(g, below.render(g.rows, g.cols), 0, 0);
    const style = { fg: 'blue' as const };
    const width = box.cols + 2;
    const title = (this.run.vars.get('ZWINTTL') ?? '').trim();
    const edge = `+${'-'.repeat(box.cols)}+`;
    g.put(box.top - 1, box.left - 1, edge, style);
    if (title) g.put(box.top - 1, box.left + Math.max(0, Math.floor((box.cols - textColumns(title) - 2) / 2)), ` ${keepStart(title, width - 4)} `, { fg: 'white' });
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
        g.put(row + r, col + c, run.text, { fg: run.fg, ...(run.input ? { input: true } : {}), ...(run.reverse ? { reverse: true } : {}), ...(run.underline ? { underline: true } : {}) });
        c += runCells(run).length;
      }
    });
  }

  /** The short message at the right end of the first row, as ISPF puts it, and the long one below it after F1. */
  private drawMessage(g: Grid): void {
    const m = this.message;
    if (!m) return;
    // At the right end of the panel: a panel of 80 columns keeps its message there in a wider window.
    const right = Math.min(g.cols, Math.max(this.shown.cols, 80));
    const text = ` ${messageText(keepStart(m.short, messageWidth(right)))} `;
    g.put(0, Math.max(0, right - textColumns(text)), text, { fg: m.severity === 'info' ? 'white' : m.severity === 'warning' ? 'yellow' : 'red' });
    this.long.draw(g, m.long);
  }

  /** + and - for rows below and above, > and < for columns beside the view. */
  private drawSigns(g: Grid): void {
    const { rows, cols } = this.shown;
    const signs = `${this.left > 0 ? '<' : ''}${this.left + g.cols < cols ? '>' : ''}${this.top > 0 ? '-' : ''}${this.top + g.rows < rows ? '+' : ''}`;
    if (signs) g.put(g.rows - 1, g.cols - signs.length, signs, { fg: 'white' });
  }

  /**
   * Moves the view as little as needed to show the cursor, and the start of its field when
   * both fit. The view goes back to the left edge whenever the cursor is in view there, so
   * that the labels at the start of the rows stay readable.
   */
  private keepInView(f: LaidField, cursorCol: number): void {
    const { rows, cols } = this.view;
    if (f.row < this.top) this.top = f.row;
    if (f.row >= this.top + rows) this.top = f.row - rows + 1;
    const least = Math.max(0, cursorCol - cols + 1);
    const most = Math.max(least, f.col >= least ? Math.min(cursorCol, f.col) : cursorCol);
    this.left = least === 0 ? 0 : Math.max(least, Math.min(this.left, most));
  }

  private clampView(): void {
    this.top = Math.max(0, Math.min(this.top, this.shown.rows - this.view.rows));
    this.left = Math.max(0, Math.min(this.left, this.shown.cols - this.view.cols));
  }

  /** Scrolls; the cursor goes to the first input field in view, if there is one. */
  private scroll(rows: number, cols: number): void {
    this.top += rows;
    this.left += cols;
    this.clampView();
    const inView = (f: LaidField): boolean => f.row >= this.top && f.row < this.top + this.view.rows && f.col < this.left + this.view.cols && f.col + f.width > this.left;
    const own = this.field;
    if (own && inView(own)) return;
    const next = this.shown.fields.find((f) => f.attr.kind === 'input' && inView(f));
    if (next) { this.active = next.index; const input = this.inputs.get(next.index); if (input) input.cursor = 0; }
    this.follow = false;
  }

  get spot(): string {
    return `${this.active} ${this.inputs.get(this.active)?.cursor ?? 0} ${this.top} ${this.left}`;
  }

  tabFrom(at: Position, back: boolean): boolean {
    const { lastBox: box } = this;
    const inputs = this.shown.fields.filter((f) => f.attr.kind === 'input');
    const next = nextField(inputs, { row: at.row - box.top + this.top, col: at.col - box.left + this.left }, back);
    if (!next) return false;
    this.active = next.index;
    const input = this.inputs.get(next.index);
    if (input) input.cursor = 0;
    this.follow = true;
    return true;
  }

  nudge(rows: number, from: number): boolean {
    const { lastBox: box, top } = this;
    this.long.hideOver(from - box.top + rows);
    if (from !== (rows < 0 ? box.top : box.top + box.rows - 1)) return false;
    this.top += rows;
    this.clampView();
    // Otherwise the next frame would go back to the active field.
    if (this.top !== top) this.follow = false;
    return this.top !== top;
  }

  async handle(event: InputEvent): Promise<void> {
    if (this.finished) return;
    const field = this.field;
    const input = field && this.inputs.get(field.index);
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.cursorRow);
    switch (event.type) {
      case 'text': case 'paste': {
        if (!field || !input) return;
        const text = event.type === 'text' ? event.text : (event.text.split(/\r?\n|\r/).find((l) => l.trim()) ?? '');
        const before = { value: input.value, cursor: input.cursor };
        input.insert(text, this.insertMode, field.length);
        // A field takes only as many characters as it is long, as on z/OS.
        if (textColumns(input.value.trimEnd()) > field.length) { input.value = before.value; input.cursor = before.cursor; }
        this.touched.add(field.index);
        this.follow = true;
        return;
      }
      case 'mouse': if (event.action === 'down') this.click(event.at.row, event.at.col); return;
      case 'wheel': this.scroll(event.lines, 0); return;
      case 'function': await this.command(this.nav.keyCommand(event.number)); return;
      case 'key':
        if (event.key === 'Enter') { this.follow = true; await this.enter(); return; }
        if (event.key === 'Insert') { this.insertMode = !this.insertMode; return; }
        if (event.key === 'PageUp' || event.key === 'PageDown') { this.scroll((event.key === 'PageUp' ? -1 : 1) * Math.max(1, this.view.rows - 1), 0); return; }
        if (event.key === 'Escape') return;
        // The other keys move the cursor or change its field, so that field must be seen.
        this.follow = true;
        if (input && ['Backspace', 'Delete', 'EraseEof'].includes(event.key)) this.touched.add(this.active);
        if (!input?.key(event.key)) this.moveField(event.key);
    }
  }

  /** A function key: END and RETURN end the display, UP and DOWN scroll, other commands go to the command field. */
  private async command(text: string): Promise<void> {
    const verb = (text.trim().split(/\s+/)[0] ?? '').toUpperCase();
    if (!verb) return;
    if (END_COMMANDS.has(verb)) { await this.submit(true); return; }
    if (verb === 'HELP') {
      if (this.message && this.long.next()) return;
      await this.nav.command('HELP');
      return;
    }
    const page = { UP: [-(this.view.rows - 1), 0], DOWN: [this.view.rows - 1, 0], LEFT: [0, -Math.ceil(this.view.cols / 2)], RIGHT: [0, Math.ceil(this.view.cols / 2)] }[verb];
    if (page) { this.scroll(page[0]!, page[1]!); return; }
    if (SYSTEM_COMMANDS.has(verb)) { await this.nav.command(text); return; }
    // On z/OS a key with another command puts it in the command field and presses Enter.
    const cmd = this.shown.fields.find((f) => f.command);
    const own = cmd && this.inputs.get(cmd.index);
    if (!cmd || !own) return;
    own.value = text.trim();
    own.cursor = 0;
    this.touched.add(cmd.index);
    await this.enter();
  }

  private async enter(): Promise<void> {
    const cmd = this.shown.fields.find((f) => f.command);
    const typed = cmd ? (this.inputs.get(cmd.index)?.value.trim() ?? '') : '';
    const verb = (typed.split(/\s+/)[0] ?? '').toUpperCase();
    if (END_COMMANDS.has(verb) && typed.split(/\s+/).length === 1) {
      this.inputs.get(cmd!.index)!.value = '';
      await this.submit(true);
      return;
    }
    await this.submit(false);
  }

  /** Stores the fields and runs )PROC. The display ends, or goes on with a message. */
  private async submit(end: boolean): Promise<void> {
    this.own = undefined;
    this.long.hide();
    const values = new Map([...this.inputs].map(([i, f]) => [i, f.value] as const));
    let rc: number | undefined;
    try {
      rc = await this.run.submit(this.shown, values, this.touched, end);
    } catch (e) {
      this.finish({ rc: 20, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (rc !== undefined) { this.finish({ rc }); return; }
    this.placeCursor();
    this.showLongAlone();
  }

  private finish(result: DialogResult): void {
    if (this.finished) return;
    this.finished = true;
    this.options.done(result);
  }

  private click(row: number, col: number): void {
    const box = this.lastBox;
    const r = row - box.top + this.top;
    const c = col - box.left + this.left;
    const f = this.shown.fields.find((x) => x.attr.kind === 'input' && x.row === r && c >= x.col && c < x.col + x.width);
    const input = f && this.inputs.get(f.index);
    if (!f || !input) return;
    this.active = f.index;
    input.cursor = Math.max(0, Math.min(input.value.length, columnMap(input.value).toIndex(c - f.col)));
  }

  private moveField(key: string): void {
    const inputs = this.shown.fields.filter((f) => f.attr.kind === 'input');
    const i = inputs.findIndex((f) => f.index === this.active);
    if (i < 0) return;
    const n = inputs.length;
    let next: LaidField | undefined;
    // The arrows move over the screen and not from field to field: see FreeCursor.
    if (key === 'Tab') next = inputs[(i + 1) % n];
    else if (key === 'BackTab') next = inputs[(i + n - 1) % n];
    if (!next) return;
    this.active = next.index;
    const input = this.inputs.get(next.index);
    if (input) input.cursor = 0;
  }
}
