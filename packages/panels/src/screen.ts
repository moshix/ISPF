import { Grid, clusterEnd, clusterStart, columnMap, fieldShift, isPlain, keepStart, messageText, padColumns, sliceColumns, textColumns, typeInto, type Color, type InputEvent, type Message, type ScreenFrame } from '@ispf/core';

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
}

/** What a panel asks of the application. */
export interface Navigator {
  readonly keyCommand: (n: number) => string;
  /** Handles =x.y, END, RETURN, HELP, THEME and similar. False when it is not such a command. */
  command(text: string): Promise<boolean>;
  back(): void;
  push(screen: Screen): void;
  isTop(screen: Screen): boolean;
}

export interface FieldSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly width: number;
  readonly fg: Color;
}

export const note = (short: string, long = short, severity: Message['severity'] = 'info'): Message => ({ short, long, severity });

/** Puts a panel title in the middle of a line of dashes, as ISPF does. */
export function titleLine(title: string, cols: number): string {
  const text = `  ${title}  `;
  const width = cols - 1;
  const side = Math.max(1, Math.floor((width - textColumns(text)) / 2));
  return ` ${padColumns('-'.repeat(side) + text, width, '-')}`;
}

/** Draws the title row with the message in its right corner. */
export function drawTitle(g: Grid, title: string, message: Message | undefined): void {
  g.put(0, 0, titleLine(title, g.cols), { fg: 'white' });
  if (!message) return;
  const text = ` ${messageText(keepStart(message.short, 36))} `;
  g.put(0, g.cols - textColumns(text), text, { fg: 'white' });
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
   * Panel rows below the title. `«name____»` is an input field as wide as its markup;
   * `«name:green__»` sets a color. `[[text]]` is emphasized. A row in an object is
   * shown as it is: use it for file names and other text that may contain markup.
   */
  readonly rows: readonly (string | { readonly plain: string })[];
  readonly values?: Readonly<Record<string, string>>;
  readonly focus?: string;
  readonly pad?: () => string;
  /** Enter was pressed. `command` is the command or option field, already checked for navigation. */
  readonly submit: (form: FormScreen, command: string) => Promise<void>;
}

/** A fill-in panel: fixed text and input fields. */
export class FormScreen implements Screen {
  readonly topic: string;
  message: Message | undefined;
  private showLong = false;
  private readonly fields: FieldSpec[] = [];
  private readonly inputs = new Map<string, TextField>();
  private readonly texts: { row: number; col: number; text: string; strong: boolean }[] = [];
  private active: string;
  /** Typing replaces text on panels, as on z/OS; the Insert key changes it until the panel closes. */
  private insertMode = false;

  constructor(private readonly spec: FormSpec, private readonly nav: Navigator) {
    this.topic = spec.topic;
    spec.rows.forEach((line, i) => {
      if (typeof line === 'string') this.parse(line, i + 1);
      else this.texts.push({ row: i + 1, col: 0, text: line.plain, strong: true });
    });
    this.active = spec.focus ?? this.fields[0]?.id ?? '';
  }

  private parse(line: string, row: number): void {
    let col = 0;
    for (const part of line.split(/(«[^»]*»|\[\[.*?\]\]|===>)/)) {
      const field = /^«(\w+?)(?::(\w+?))?_*»$/.exec(part);
      if (field) {
        const id = field[1]!;
        const width = part.length;
        this.fields.push({ id, row, col, width, fg: (field[2] as Color | undefined) ?? 'red' });
        this.inputs.set(id, new TextField(this.spec.values?.[id] ?? ''));
        col += width;
        continue;
      }
      const marked = part.startsWith('[[');
      const strong = marked || part === '===>';
      const text = marked ? part.slice(2, -2) : part;
      this.texts.push({ row, col, text, strong });
      col += textColumns(text);
    }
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

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    drawTitle(g, this.spec.title, this.message);
    for (const t of this.texts) g.put(t.row, t.col, t.text, { fg: t.strong ? 'white' : 'blue' });
    let cursor = { row: 1, col: 14 };
    const pad = this.spec.pad?.() ?? ' ';
    for (const f of this.fields) {
      const input = this.inputs.get(f.id);
      if (!input) continue;
      const width = this.widthOf(f, cols);
      const shift = input.offset(width, f.id === this.active);
      g.put(f.row, f.col, sliceColumns(input.value, shift, width, pad), { fg: f.fg, input: true });
      if (f.id === this.active) cursor = { row: f.row, col: f.col + input.column - shift };
    }
    if (this.showLong && this.message) g.put(2, 1, padColumns(this.message.long, cols - 1), { fg: 'white' });
    return g.frame(cursor, this.spec.title, { insertMode: this.insertMode, alarm: this.message?.severity === 'error' });
  }

  /** The command field reaches the right edge on wide screens. */
  private widthOf(f: FieldSpec, cols: number): number {
    return f.row === 1 ? Math.max(f.width, cols - f.col - 2) : Math.min(f.width, Math.max(1, cols - f.col));
  }

  async handle(event: InputEvent): Promise<void> {
    const input = this.inputs.get(this.active);
    const width = this.fields.find((f) => f.id === this.active)?.width ?? 8;
    switch (event.type) {
      case 'text': case 'paste': input?.insert(event.type === 'paste' ? event.text.split(/\r?\n/)[0] ?? '' : event.text, this.insertMode, width); return;
      case 'mouse': if (event.action === 'down') this.click(event.at.row, event.at.col); return;
      case 'function': {
        const command = this.nav.keyCommand(event.number);
        if (command === 'HELP' && this.message && !this.showLong) { this.showLong = true; return; }
        await this.nav.command(command);
        return;
      }
      case 'key':
        if (event.key === 'Enter') { await this.enter(); return; }
        if (event.key === 'Insert') { this.insertMode = !this.insertMode; return; }
        if (event.key === 'PageUp' || event.key === 'PageDown' || event.key === 'Escape') return;
        if (!input?.key(event.key)) this.moveField(event.key);
    }
  }

  private async enter(): Promise<void> {
    this.message = undefined;
    this.showLong = false;
    const command = this.get('cmd');
    if (command && (await this.nav.command(command))) {
      // Coming back with SWAP or END must not show the old command again.
      this.set('cmd', '');
      return;
    }
    await this.spec.submit(this, command);
  }

  private click(row: number, col: number): void {
    const f = this.fields.filter((x) => x.row === row).sort((a, b) => distance(a, col) - distance(b, col))[0];
    const input = f && this.inputs.get(f.id);
    if (!f || !input) return;
    this.active = f.id;
    input.cursor = Math.max(0, Math.min(input.value.length, columnMap(input.value).toIndex(Math.max(0, col - f.col))));
  }

  private moveField(key: string): void {
    const i = this.fields.findIndex((f) => f.id === this.active);
    const here = this.fields[i];
    if (!here) return;
    const n = this.fields.length;
    let next: FieldSpec | undefined;
    if (key === 'Tab' || key === 'Right') next = this.fields[(i + 1) % n];
    else if (key === 'BackTab' || key === 'Left') next = this.fields[(i + n - 1) % n];
    else {
      const col = here.col + (this.inputs.get(here.id)?.column ?? 0);
      const rows = this.fields.map((f) => f.row).filter((r) => (key === 'Down' ? r > here.row : r < here.row));
      const row = key === 'Down' ? Math.min(...rows) : Math.max(...rows);
      next = this.fields.filter((f) => f.row === row).sort((a, b) => distance(a, col) - distance(b, col))[0];
    }
    if (!next) return;
    this.active = next.id;
    const input = this.inputs.get(next.id);
    if (input) input.cursor = key === 'Left' ? input.value.length : 0;
  }
}

const distance = (f: FieldSpec, col: number): number => (col < f.col ? f.col - col : Math.max(0, col - f.col - f.width + 1));

export interface ListItem {
  readonly name: string;
  readonly detail: string;
}
export interface ListSpec<T extends ListItem> {
  readonly title: string;
  readonly topic: string;
  /** Column headings under the command line. */
  readonly heading: string;
  readonly load: () => Promise<readonly T[]>;
  /** Runs a line command such as S, E, B, D or R. An undefined result leaves the list as it is. */
  readonly act: (action: string, item: T, list: ListScreen<T>) => Promise<Message | undefined>;
  /** Handles a command that the list does not know, such as "S NEWMEMBER". */
  readonly command?: (text: string, list: ListScreen<T>) => Promise<boolean>;
  readonly nameWidth?: number;
  /** Columns of the longest detail. With it, long names get all the room that the screen has. */
  readonly detailWidth?: number;
}

/** Screen row of the first list entry. */
const FIRST_ROW = 3;
/** Columns for names where the details leave so much, however short the names are. */
const USUAL_NAME = 33;

/** A selection list: members, files or search results. */
export class ListScreen<T extends ListItem> implements Screen {
  readonly topic: string;
  message: Message | undefined;
  private items: readonly T[] = [];
  /** Columns of the longest name. */
  private longest = 0;
  private readonly marks = new Map<string, string>();
  private readonly command = new TextField();
  private top = 0;
  /** Index of the row the cursor is on, or -1 for the command line. */
  private row = -1;
  private page = 10;
  /** True while line commands wait for a panel that an earlier one opened. */
  private waiting = false;

  private constructor(private readonly spec: ListSpec<T>, private readonly nav: Navigator) {
    this.topic = spec.topic;
  }

  static async open<T extends ListItem>(spec: ListSpec<T>, nav: Navigator): Promise<ListScreen<T>> {
    const list = new ListScreen(spec, nav);
    await list.reload();
    return list;
  }

  get heading(): string {
    return this.spec.title;
  }

  get count(): number {
    return this.items.length;
  }

  async reload(): Promise<void> {
    this.items = await this.spec.load();
    this.longest = this.items.reduce((most, item) => Math.max(most, textColumns(item.name)), 0);
    this.top = Math.min(this.top, Math.max(0, this.items.length - 1));
    this.row = Math.min(this.row, this.items.length - 1);
  }

  render(rows: number, cols: number): ScreenFrame {
    const g = new Grid(rows, cols);
    this.page = Math.max(1, rows - 3);
    // Lists have their name on the left and the position on the right of the title line.
    const digits = (n: number): string => String(n).padStart(5, '0');
    const tail = this.message ? messageText(keepStart(this.message.short, 36)) : `ROW ${digits(this.items.length ? this.top + 1 : 0)} OF ${digits(this.items.length)}`;
    g.put(0, 1, sliceColumns(`${this.spec.title} `, 0, cols - textColumns(tail) - 3, '-') + ` ${tail} `, { fg: 'white' });
    g.put(1, 1, 'COMMAND ===>', { fg: 'white' });
    const width = cols - 32;
    const shift = this.command.offset(width, this.row < 0);
    g.field(1, 14, width, sliceColumns(this.command.value, shift, width), 'red');
    g.put(1, cols - 17, 'SCROLL ===>', { fg: 'white' });
    g.put(1, cols - 5, 'PAGE', { fg: 'red' });
    const least = this.spec.nameWidth ?? 24;
    const { detailWidth, heading } = this.spec;
    const nameWidth = detailWidth === undefined ? least : Math.max(least, Math.min(cols - 4 - detailWidth, Math.max(USUAL_NAME, this.longest)));
    const long = this.message && this.message.long !== this.message.short ? this.message.long : undefined;
    // The headings after the name move with their columns.
    g.put(2, long ? 1 : 3, long ?? heading.slice(0, least + 1).padEnd(nameWidth + 1) + heading.slice(least + 1), { fg: long ? 'white' : 'blue' });
    for (let i = 0; i < this.page; i++) {
      const item = this.items[this.top + i];
      const at = i + FIRST_ROW;
      if (!item) {
        if (this.top + i === this.items.length) g.put(at, 3, '**END**', { fg: 'blue' });
        continue;
      }
      g.field(at, 1, 1, this.marks.get(item.name) ?? '', 'red');
      const name = textColumns(item.name) > nameWidth ? `${sliceColumns(item.name, 0, nameWidth - 1)}+` : item.name;
      g.put(at, 3, name, { fg: 'blue' });
      g.put(at, 4 + nameWidth, item.detail, { fg: 'blue' });
    }
    const cursor = this.row < 0 ? { row: 1, col: 14 + this.command.column - shift } : { row: FIRST_ROW + this.row - this.top, col: 1 };
    return g.frame(cursor, this.spec.title, { alarm: this.message?.severity === 'error' });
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

  async handle(event: InputEvent): Promise<void> {
    switch (event.type) {
      case 'text': case 'paste': this.typeText(event.text); return;
      case 'wheel': this.scroll(event.lines); return;
      case 'mouse':
        if (event.action === 'down') this.moveTo(event.at.row < FIRST_ROW ? -1 : Math.min(this.items.length - 1, this.top + event.at.row - FIRST_ROW));
        return;
      case 'function': {
        const command = this.nav.keyCommand(event.number);
        if (command.startsWith('UP')) this.scroll(-this.page);
        else if (command.startsWith('DOWN')) this.scroll(this.page);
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
      case 'REFRESH': await this.reload(); return true;
    }
    return (await this.spec.command?.(text, this)) ?? false;
  }
}
