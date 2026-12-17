import { BlockFinder, blockLines, hasBlocks } from './blocks.ts';
import { Grid, messageText, type Color, type InputEvent, type ScreenFrame, type Style } from './frame.ts';
import { detectLanguage, highlighter } from './hilite.ts';
import { LongText, MIN_COLS, MIN_ROWS, drawCommandLine, drawTitleRow, fitting, type CommandLine } from './layout.ts';
import { processLineCommands, type Marks } from './linecmd.ts';
import { PickedLines, type PickState } from './picked.ts';
import { clearsLineCommands, executePrimary, isMacroName, splitCommands } from './primary.ts';
import { defaultProfile, type EditProfile, type HiliteLanguage } from './profile.ts';
import type { FuzzyMatcher } from './fuzzy.ts';
import { CommandError, nextHit, type Columns, type Context, type Direction, type LetterCase, type SearchString } from './search.ts';
import { LineStore, type EditLine, type Label } from './store.ts';
import { columnShift, dataShift, flow, paragraphLength, splitAtBounds, type Bounds } from './text.ts';
import { clusterEnd, clusterStart, columnMap, eachCluster, isPlain, keepEnd, sliceColumns, textColumns, typeInto } from './width.ts';

export interface LoadedLine {
  readonly text: string;
  readonly eol?: string;
}
export interface Message {
  readonly short: string;
  readonly long: string;
  readonly severity: 'info' | 'warning' | 'error';
}

/** Everything the editor needs from outside: files, clipboards and macros. */
export interface EditHost {
  /** Writes the file being edited. Throws CommandError when it cannot. */
  save(session: EditSession): Promise<void>;
  readText(name: string, session: EditSession): Promise<string[]>;
  writeText(name: string, lines: readonly string[], mode: 'create' | 'replace', session: EditSession): Promise<void>;
  clipboardWrite(name: string, lines: readonly string[]): Promise<void>;
  clipboardRead(name: string): Promise<readonly string[] | undefined>;
  clipboardList(): readonly string[];
  /** Runs a REXX edit macro; undefined when no macro has that name. */
  runMacro(session: EditSession, name: string, args: string): Promise<number | undefined>;
  /** Commands that belong to the application, such as =2 or THEME; undefined when not one. */
  command?(session: EditSession, verb: string, args: string): Promise<number | undefined>;
  /**
   * The user leaves with unsaved changes. True when the application asks what to do with
   * them; the session then stays open until the answer. Not called for a macro.
   */
  confirmLeave?(session: EditSession): boolean;
  loadProfile(name: string): EditProfile;
  saveProfile(profile: EditProfile): void;
}

export type Zone = 'cmd' | 'scroll' | 'lc' | 'text';
export interface Cursor {
  zone: Zone;
  /** Line id for the lc and text zones; TOP_ID or BOTTOM_ID for the markers. */
  id: number;
  /** For text this is an index into the line, not a screen column: see columnMap(). */
  col: number;
}
export const TOP_ID = -1;
export const BOTTOM_ID = -2;

export interface FindState {
  readonly from: SearchString;
  readonly to?: SearchString;
  readonly verb: 'FIND' | 'CHANGE' | 'EXCLUDE' | 'SEEK';
  readonly dir: Direction;
  readonly context: Context;
  readonly columns?: Columns;
  readonly range?: readonly [string, string];
  readonly excluded?: 'X' | 'NX';
  /** Looks only at the picked lines. */
  readonly picked?: boolean;
  readonly letterCase?: LetterCase;
  /** Finds similar text. */
  readonly fuzzy?: boolean;
}

interface UndoEntry {
  readonly lines: readonly EditLine[];
  readonly group: number;
  readonly cursor: Cursor;
  readonly picked: PickState | undefined;
}
interface ScreenRow {
  readonly type: 'top' | 'bottom' | 'line' | 'excluded' | 'hex' | 'ruler' | 'empty';
  readonly index: number;
  readonly count: number;
  readonly part?: number;
}

const FLAG_TEXT: Readonly<Record<string, string>> = {
  note: '=NOTE=', msg: '==MSG>', info: '======', cols: '=COLS>',
  prof: '=PROF>', bnds: '=BNDS>', tabs: '=TABS>', mask: '=MASK>',
};
export const LC_WIDTH = 6;
/** First column of the text, when no block lines are before it: see textCol. */
const TEXT_COL = 8;
/** A line that was asked for from outside is shown as this line of the window, counted from 1. */
const ARRIVAL_ROW = 10;
/** Block lines of each level. Two levels side by side never have the same color. */
const BLOCK_COLORS: readonly Color[] = ['blue', 'yellow', 'pink', 'turquoise'];
/** Marks a line command position the user has not typed on. */
const UNTYPED = '\0';
const UNDO_LIMIT = 500;
/** Commands that go to another screen. This session must not run what is typed after them. */
const LEAVES_SCREEN = /^\s*(BUILTIN\s+)*(SPLIT|SWAP|START|AI)(?=\s|$)/i;

/** Data lines that others replace. `start` counts data lines from 0, before any of the changes. */
export interface LineChange {
  readonly start: number;
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

export interface SessionOptions {
  /** What Enter does in the data area: ISPF processing, or a new line. */
  enterMode: 'ispf' | 'newline';
  pad: string;
  delimiter: string;
}

export class EditSession {
  readonly store = new LineStore();
  /** The lines that the user picked with the line commands P and PP. */
  readonly picked = new PickedLines(this.store);
  profile: EditProfile;
  cursor: Cursor = { zone: 'cmd', id: 0, col: 0 };
  /** Array index of the first displayed line; -1 shows the Top of Data marker. */
  top = -1;
  /** First displayed screen column of the text. It is the same for all lines, so it is no text index. */
  left = 0;
  command = '';
  scrollAmount = 'CSR';
  message: Message | undefined;
  private readonly long = new LongText();
  /** True while the long form of the message is on the screen. */
  get showLong(): boolean {
    return this.long.shown;
  }
  set showLong(on: boolean) {
    this.long.hide();
    if (on) this.long.next();
  }
  alarm = false;
  insertMode = true;
  private insertDefault = true;
  showCols = false;
  find: FindState | undefined;
  /** Set when a search ran off the end, so that the next repeat wraps. */
  wrapPending = false;
  lastWasChange = false;
  highlightFind = false;
  /** The line of arriveAt(). Its place is kept while the window gets its size, until the first key. */
  private arrived: { readonly line: EditLine; readonly place: boolean } | undefined;
  findCounts: readonly [number, number] = [0, 0];
  changeCounts: readonly [number, number] = [0, 0];
  excludeCounts: readonly [number, number] = [0, 0];
  seekCounts: readonly [number, number] = [0, 0];
  readonly lineCommands = new Map<number, string>();
  /** C, M, A, B or O commands that still wait for their other half. */
  marks: Marks = {};
  readonly definitions = new Map<string, { kind: 'MACRO' | 'ALIAS' | 'NOP' | 'DISABLED'; target: string }[]>();
  /** Nesting level of the running macro; 0 when the user is in control. */
  macroLevel = 0;
  readonly macroLabels = new Map<string, number>();
  closed: 'saved' | 'unchanged' | 'cancelled' | undefined;
  /** END or CANCEL was entered, and the application asks the user about the changes. */
  asked = false;
  anchor: { id: number; col: number } | undefined;
  language: HiliteLanguage = 'DEFAULT';
  /** The language for SHOWBLOCKS, which HILITE OFF does not turn off. */
  blockLanguage: HiliteLanguage = 'DEFAULT';
  /** The command line holds a macro, which may use line commands of its own. */
  macroCommandPending = false;
  /** Insert lines were opened during this Enter, so they must stay. */
  insertedLines = false;
  /** SAVE FORCE overwrites a file that another program changed. */
  forceSave = false;
  rows = 24;
  cols = 80;

  private saved: readonly EditLine[] = [];
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private redoVersion = -1;
  private group = 1;
  private markKey = '';
  private readonly typed = new Set<number>();
  /** Lines that were typed on. With CAPS, the next Enter changes them to upper case. */
  get typedLines(): ReadonlySet<number> {
    return this.typed;
  }
  private editedSpecial = false;
  private layout: ScreenRow[] = [];
  /** Where the last screen had the command field, and the first column of the command in it. */
  private commandLine: CommandLine = { col: 14, width: 48, scroll: 75 };
  private commandShift = 0;
  private history: string[] = [];
  private historyAt = -1;
  /**
   * The screen column that Up and Down keep. A wide character can hold the cursor a column
   * before it, so the column is remembered as long as nothing else moves the cursor.
   */
  private goal: { readonly id: number; readonly col: number; readonly column: number } | undefined;
  /** Where the last typed text ended. The next piece of an unfinished cluster goes exactly there. */
  private typedTo: { readonly id: number; readonly col: number } | undefined;

  constructor(
    readonly name: string,
    readonly type: string,
    lines: readonly LoadedLine[],
    readonly host: EditHost,
    readonly options: SessionOptions = { enterMode: 'ispf', pad: ' ', delimiter: ';' },
    readonly readOnly = false,
  ) {
    this.profile = { ...defaultProfile(type), ...host.loadProfile(type) };
    this.store.replaceAll(lines.map((l) => this.store.make(l.text, 'data', l.eol === undefined ? {} : { eol: l.eol })));
    this.saved = this.store.snapshot();
    this.refreshLanguage();
  }

  refreshLanguage(): void {
    const h = this.profile.hilite;
    this.language = h === 'AUTO' ? detectLanguage(this.type, this.store.lines) : h;
    this.blockLanguage = h === 'OFF' ? detectLanguage(this.type, this.store.lines) : this.language;
  }

  // ---------------------------------------------------------------- state

  get bounds(): Bounds {
    const fixed = this.profile.lrecl || Infinity;
    return { left: this.profile.left - 1, right: Math.min(this.profile.right || Infinity, fixed) };
  }

  setMessage(short: string, long = short, severity: Message['severity'] = 'info'): void {
    this.message = { short, long, severity };
    this.showLong = false;
    this.alarm = severity === 'error';
  }

  dataLines(): EditLine[] {
    return this.store.lines.filter((l) => l.kind === 'data');
  }

  /** The insert setting of the profile, or of the application when the profile has none. */
  get insertSetting(): boolean {
    return this.profile.insert ?? this.insertDefault;
  }

  setInsertDefault(insert: boolean): void {
    this.insertDefault = insert;
    this.insertMode = this.insertSetting;
  }

  isDirty(): boolean {
    const now = this.store.lines;
    if (now === this.saved) return false;
    // Front ends ask after every key, and comparing a large file takes time.
    if (this.dirtyCheck?.version !== this.store.version || this.dirtyCheck.saved !== this.saved) {
      const a = this.saved.filter((l) => l.kind === 'data');
      const b = this.dataLines();
      const dirty = a.length !== b.length || a.some((l, i) => l !== b[i] && l.text !== b[i]?.text);
      this.dirtyCheck = { version: this.store.version, saved: this.saved, dirty };
    }
    return this.dirtyCheck.dirty;
  }
  private dirtyCheck: { version: number; saved: readonly EditLine[]; dirty: boolean } | undefined;

  markSaved(): void {
    this.saved = this.store.snapshot();
  }

  async save(): Promise<void> {
    if (this.readOnly) throw new CommandError('Read only', 'SAVE is not allowed in browse');
    // Taken before the wait, so that later typing still counts as a change.
    const written = this.store.snapshot();
    await this.host.save(this);
    this.saved = written;
  }

  saveProfile(): void {
    if (!this.profile.locked) this.host.saveProfile(this.profile);
  }

  // ----------------------------------------------------------------- undo

  /** Records the state before a change. Repeated typing with one key is one step. */
  checkpoint(key: string): void {
    if (key && key === this.markKey) return;
    this.markKey = key;
    const lines = this.store.snapshot();
    // Scrolling and other steps without a change must not use up the history.
    if (this.undoStack.at(-1)?.lines === lines) this.undoStack.pop();
    this.undoStack.push({ lines, group: this.group, cursor: { ...this.cursor }, picked: this.picked.save() });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
  }

  endStep(): void {
    this.markKey = '';
  }

  /** The UNDO command reverses everything since the previous Enter; the native key one step. */
  undo(wholeInteraction: boolean): boolean {
    this.dropStaleRedo();
    const now = this.store.snapshot();
    while (this.undoStack.at(-1)?.lines === now) this.undoStack.pop();
    let entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push({ lines: now, group: entry.group, cursor: { ...this.cursor }, picked: this.picked.save() });
    while (wholeInteraction && this.undoStack.at(-1)?.group === entry.group) {
      entry = this.undoStack.pop() ?? entry;
    }
    this.restore(entry);
    return true;
  }

  /** Redo is possible only while nothing has changed since the last undo. */
  private dropStaleRedo(): void {
    if (this.store.version !== this.redoVersion) this.redoStack = [];
  }

  redo(): boolean {
    this.dropStaleRedo();
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push({ lines: this.store.snapshot(), group: entry.group, cursor: { ...this.cursor }, picked: this.picked.save() });
    this.restore(entry);
    return true;
  }

  private restore(entry: UndoEntry): void {
    this.store.restore(entry.lines);
    this.picked.restore(entry.picked);
    this.redoVersion = this.store.version;
    this.markKey = '';
    if (this.store.indexOf(entry.cursor.id) >= 0) this.cursor = { ...entry.cursor };
    this.clampTop();
    // The next key would otherwise change a place that cannot be seen.
    const index = this.cursorIndex();
    if (index < 0) return;
    this.showLine(index);
    if (this.cursor.zone === 'text') this.showColumn();
  }

  // -------------------------------------------------------------- layout

  get dataRows(): number {
    return Math.max(1, this.rows - 2 - (this.showCols ? 1 : 0));
  }
  /** Screen column where the text starts: after the line numbers, the block lines and a blank. */
  private get textCol(): number {
    return TEXT_COL + this.blockWidth;
  }
  get textWidth(): number {
    return this.cols - this.textCol;
  }

  private readonly blocks = new BlockFinder();
  /** Columns for block lines as the last screen had them, which is what a mouse click refers to. */
  private blockWidth = 0;
  private deepest = 0;
  /** Enter or a scroll command has come since the last screen, so the text may move sideways. */
  private gutterMoves = false;
  private deepestLanguage: HiliteLanguage | undefined;

  /**
   * Reads the blocks again after a change, and decides how many columns their lines take:
   * one for each level of the file, but at most a tenth of the width, so that the text keeps
   * most of it. All lines of the file count, so the text does not jump while scrolling. Nor
   * does it while typing, when a block has no end yet: the columns change only when every
   * block is complete, or with a command or the Enter key.
   */
  private updateBlocks(): void {
    const lang = this.blockLanguage;
    const on = this.profile.showBlocks && hasBlocks(lang);
    // SHOWBLOCKS was off, or another language needs other columns.
    const fresh = this.deepestLanguage !== lang;
    this.deepestLanguage = on ? lang : undefined;
    if (!on) this.blocks.clear();
    else {
      this.blocks.update(this.store.lines, this.store.version, lang);
      const { depth, complete } = this.blocks;
      const wider = depth > this.deepest && (complete || this.gutterMoves);
      const narrower = depth < this.deepest && complete && this.gutterMoves;
      if (fresh || wider || narrower) this.deepest = depth;
    }
    if (!on) this.deepest = 0;
    this.gutterMoves = false;
    const width = Math.min(this.deepest, Math.floor(this.cols / 10));
    if (width === this.blockWidth) return;
    this.blockWidth = width;
    if (this.cursor.zone === 'text') this.showColumn();
  }

  /** First and last index of the excluded block around `index`. */
  excludedRun(index: number): [number, number] {
    const lines = this.store.lines;
    let a = index;
    let b = index;
    while (lines[a - 1]?.excluded) a--;
    while (lines[b + 1]?.excluded) b++;
    return [a, b];
  }

  /** Index of the row after (or before) the row at `index`, treating an excluded block as one row. */
  step(index: number, direction: 1 | -1): number {
    const line = this.store.at(index);
    if (direction === 1) {
      const end = line?.excluded ? this.excludedRun(index)[1] : index;
      return Math.min(this.store.length, end + 1);
    }
    const before = index - 1;
    return this.store.at(before)?.excluded ? this.excludedRun(before)[0] : Math.max(-1, before);
  }

  private rowHeight(index: number): number {
    const line = this.store.at(index);
    return this.profile.hex && line && !line.excluded && (line.kind === 'data' || line.kind === 'insert') ? 4 : 1;
  }

  clampTop(): void {
    this.top = Math.max(-1, Math.min(this.store.length, this.top));
    if (this.store.at(this.top)?.excluded) this.top = this.excludedRun(this.top)[0];
  }

  private buildLayout(): ScreenRow[] {
    this.clampTop();
    const out: ScreenRow[] = [];
    if (this.showCols) out.push({ type: 'ruler', index: -1, count: 0 });
    const total = this.rows - 2;
    let i = this.top;
    while (out.length < total) {
      if (i > this.store.length) {
        out.push({ type: 'empty', index: i, count: 0 });
        continue;
      }
      if (i < 0) out.push({ type: 'top', index: -1, count: 0 });
      else if (i === this.store.length) out.push({ type: 'bottom', index: i, count: 0 });
      else if (this.store.at(i)?.excluded) {
        const [a, b] = this.excludedRun(i);
        out.push({ type: 'excluded', index: a, count: b - a + 1 });
      } else {
        out.push({ type: 'line', index: i, count: 1 });
        for (let p = 1; p < this.rowHeight(i) && out.length < total; p++) out.push({ type: 'hex', index: i, count: 1, part: p });
      }
      i = i === this.store.length ? i + 1 : this.step(i, 1);
    }
    return out;
  }

  private idAt(row: ScreenRow): number {
    return row.type === 'top' ? TOP_ID : row.type === 'bottom' ? BOTTOM_ID : this.store.at(row.index)?.id ?? 0;
  }

  /** The line in each row of the window. */
  visibleIds(): number[] {
    return this.buildLayout().map((r) => this.idAt(r));
  }

  /** Array index the cursor is on, or -1 when it is not on a line. */
  cursorIndex(): number {
    if (this.cursor.zone !== 'lc' && this.cursor.zone !== 'text') return -1;
    return this.cursor.id < 0 ? -1 : this.store.indexOf(this.cursor.id);
  }

  firstDisplayedData(): number {
    for (let i = Math.max(0, this.top); i < this.store.length; i++) if (this.store.at(i)?.kind === 'data') return i;
    return -1;
  }

  isVisible(index: number): boolean {
    return this.buildLayout().some((r) => r.type !== 'empty' && r.type !== 'ruler' && r.type !== 'top' && index >= r.index && index < r.index + Math.max(1, r.count));
  }

  /** Puts the cursor on data, scrolling only when the place is off screen. */
  show(index: number, col: number): void {
    const line = this.store.at(index);
    if (!line) return;
    this.cursor = { zone: 'text', id: line.id, col };
    this.showLine(index);
    this.showColumn();
  }

  /** Scrolls only when the line is off screen. */
  private showLine(index: number): void {
    // ISPF shows a line found off screen as the second data line.
    if (!this.isVisible(index)) this.top = this.step(index, -1);
    // With HEX ON the line before it can fill a low window.
    if (!this.isVisible(index)) this.top = index;
  }

  /**
   * Shows a line that was asked for from outside, such as `ispf file +23`: as the tenth
   * line, or in the middle of a low window, and highlighted until the next Enter.
   */
  arriveAt(index: number, col: number): void {
    if (this.store.at(index)?.excluded) this.store.update(index, { excluded: false });
    const line = this.store.at(index);
    if (!line) return;
    this.cursor = { zone: 'text', id: line.id, col: clusterStart(line.text, Math.min(col, line.text.length)) };
    this.arrived = { line, place: true };
    this.placeArrived();
    this.showColumn();
  }

  private placeArrived(): void {
    const index = this.arrived ? this.store.indexOf(this.arrived.line.id) : -1;
    if (index < 0) return;
    let above = Math.min(ARRIVAL_ROW, Math.ceil(this.dataRows / 2)) - 1;
    this.top = index;
    // Near the top of the file there are fewer lines above it, and with HEX ON each has four rows.
    while (this.top >= 0) {
      const previous = this.step(this.top, -1);
      above -= this.rowHeight(previous);
      if (above < 0) break;
      this.top = previous;
    }
  }

  /** Text of the line with the cursor. */
  private get cursorText(): string {
    return this.store.at(this.cursorIndex())?.text ?? '';
  }

  /** Start of the cluster at a screen column of the text. One that is cut at the left edge is skipped. */
  private indexAt(text: string, column: number): number {
    const map = columnMap(text);
    const index = map.toIndex(column);
    return map.toColumn(index) < this.left ? map.cluster(index)[1] : index;
  }

  /** Scrolls sideways until the whole character at the cursor is visible. */
  private showColumn(): void {
    const w = this.textWidth;
    const map = columnMap(this.cursorText);
    const col = map.toColumn(this.cursor.col);
    const last = map.toColumn(map.cluster(this.cursor.col)[1]) - 1;
    if (col < this.left) this.left = Math.max(0, col - Math.floor(w / 2));
    else if (last >= this.left + w) this.left = col - Math.floor(w / 2);
  }

  // -------------------------------------------------------------- scroll

  scroll(direction: 'UP' | 'DOWN' | 'LEFT' | 'RIGHT', amountText = ''): boolean {
    const amount = (amountText || this.scrollAmount || 'CSR').toUpperCase();
    this.gutterMoves = true;
    const vertical = direction === 'UP' || direction === 'DOWN';
    const page = vertical ? this.dataRows : this.textWidth;
    const kind = /^\d+$/.test(amount) ? 'N' : amount.charAt(0);
    let n = page;
    if (kind === 'N') n = Number(amount);
    else if (kind === 'H') n = Math.max(1, Math.floor(page / 2));
    else if (kind === 'D') n = Math.max(1, page - 1);
    const onData = this.cursor.zone === 'text' || this.cursor.zone === 'lc';

    if (!vertical) {
      let target = direction === 'LEFT' ? this.left - n : this.left + n;
      if (kind === 'M') target = direction === 'LEFT' ? 0 : this.longest() - page;
      if (kind === 'C' && this.cursor.zone === 'text') {
        const at = columnMap(this.cursorText).toColumn(this.cursor.col);
        if (direction === 'RIGHT' && at > this.left) target = at;
        if (direction === 'LEFT' && at < this.left + page - 1) target = at - page + 1;
      }
      // Scrolling stops at a bound first; the next request goes past it.
      const b = this.bounds;
      if (direction === 'LEFT' && this.left > b.left && target < b.left && kind !== 'M') target = b.left;
      this.left = Math.max(0, target);
      if (this.cursor.zone === 'text') {
        const text = this.cursorText;
        const at = columnMap(text).toColumn(this.cursor.col);
        const column = Math.max(this.left, Math.min(this.left + page - 1, at));
        if (column !== at) this.cursor.col = this.indexAt(text, column);
      }
      return true;
    }

    const before = this.top;
    const cursorAt = this.cursor.id === BOTTOM_ID ? this.store.length : this.cursorIndex();
    const rowOf = this.buildLayout().findIndex((r) => r.type !== 'ruler' && r.index === cursorAt);
    if (direction === 'DOWN') {
      if (kind === 'M') {
        this.top = this.lastPageTop();
      } else if (kind === 'C' && onData && cursorAt > this.top) {
        this.top = cursorAt;
      } else {
        for (let i = 0; i < n && this.top < this.store.length; i++) this.top = this.step(this.top, 1);
      }
    } else if (kind === 'M') {
      this.top = -1;
    } else {
      let count = n;
      if (kind === 'C' && onData && rowOf >= 0 && rowOf < this.dataRows - 1) count = this.dataRows - 1 - (rowOf - (this.showCols ? 1 : 0));
      for (let i = 0; i < count && this.top > -1; i++) this.top = this.step(this.top, -1);
    }
    this.clampTop();
    this.keepCursorVisible();
    return before !== this.top;
  }

  private longest(): number {
    return this.store.lines.reduce((m, l) => Math.max(m, textColumns(l.text)), 0);
  }

  private lastPageTop(): number {
    let at = this.store.length;
    for (let used = 1; at > -1; ) {
      const previous = this.step(at, -1);
      used += this.rowHeight(previous);
      if (used > this.dataRows) break;
      at = previous;
    }
    return at;
  }

  private keepCursorVisible(): void {
    if (this.cursor.zone !== 'text' && this.cursor.zone !== 'lc') return;
    const rows = this.buildLayout();
    if (rows.some((r) => r.type !== 'empty' && r.type !== 'ruler' && this.idAt(r) === this.cursor.id)) return;
    // A line that was hidden is behind the row that stands for it.
    const index = this.cursorIndex();
    const first = rows.find((r) => r.type === 'excluded' && index >= r.index && index < r.index + r.count) ?? rows.find((r) => r.type === 'line') ?? rows.find((r) => r.type === 'top' || r.type === 'bottom' || r.type === 'excluded');
    if (first) this.cursor.id = this.idAt(first);
  }

  // --------------------------------------------------------------- input

  /** Handles one event. `keys` maps function keys to commands. */
  async handle(event: InputEvent, keys: (n: number) => string = () => ''): Promise<void> {
    const { top } = this;
    if (event.type !== 'resize') this.alarm = false;
    if (event.type !== 'resize' && this.arrived) this.arrived = event.type === 'key' && event.key === 'Enter' ? undefined : { ...this.arrived, place: false };
    if (event.type === 'text' || event.type === 'paste' || event.type === 'key') this.long.hideOver(this.screenPosition().row);
    switch (event.type) {
      case 'text': this.type_(event.text); break;
      case 'paste': this.pasteText(event.text); break;
      case 'mouse': this.mouse(event.action, event.at.row, event.at.col); break;
      case 'wheel': this.scroll(event.lines > 0 ? 'DOWN' : 'UP', String(Math.abs(event.lines))); break;
      case 'resize': this.resize(event.rows, event.cols); break;
      case 'edit': await this.editAction(event.action); break;
      case 'function': await this.runKey(keys(event.number)); break;
      case 'key':
        switch (event.key) {
          case 'Enter': await this.enter(); break;
          case 'PageUp': await this.runKey('UP PAGE'); break;
          case 'PageDown': await this.runKey('DOWN PAGE'); break;
          default: this.move(event.key, !!event.shift);
        }
    }
    if (event.type === 'resize') return;
    // Nobody should type into a line that cannot be seen. After scrolling the cursor goes to a
    // visible line. When HEX or COLS took rows, the line of the cursor comes back into view.
    if (this.top === top && this.cursorIndex() >= 0) this.showLine(this.cursorIndex());
    this.keepCursorVisible();
  }

  resize(rows: number, cols: number): void {
    const wanted = { rows: Math.max(MIN_ROWS, rows), cols: Math.max(MIN_COLS, cols) };
    if (wanted.rows === this.rows && wanted.cols === this.cols) return;
    const { zone } = this.cursor;
    const onLine = zone === 'text' || zone === 'lc';
    const visible = (): boolean => this.layout.some((r) => r.type !== 'empty' && r.type !== 'ruler' && this.idAt(r) === this.cursor.id);
    // The rows as they are in the old size. A line that was out of view there stays so.
    this.layout = this.buildLayout();
    const keep = onLine && visible();
    Object.assign(this, wanted);
    if (this.arrived?.place) this.placeArrived();
    this.layout = this.buildLayout();
    // In a lower window the line of the cursor can be below the last row: scroll only as far as needed.
    while (keep && !visible() && this.top < this.store.length) {
      this.top = this.step(this.top, 1);
      this.layout = this.buildLayout();
    }
    if (zone === 'text') this.showColumn();
  }

  /** New, empty files open with blank insert lines that fill the screen. */
  fillEmpty(): void {
    if (this.readOnly || this.store.dataCount || this.store.lines.some((l) => l.kind === 'insert')) return;
    const n = Math.max(1, this.rows - 4);
    const wasSaved = this.store.lines === this.saved;
    this.store.splice(this.store.length, 0, Array.from({ length: n }, () => this.store.make(this.profile.maskLine, 'insert')));
    if (wasSaved) this.markSaved();
  }

  /** A function key keeps what is typed on the command line as the operand of its command. */
  async runKey(command: string): Promise<void> {
    if (!command) return;
    const typed = this.command.trim();
    const verb = command.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
    if (['UP', 'DOWN', 'LEFT', 'RIGHT'].includes(verb)) {
      if (!typed || /^(\d+|M|MAX|P|PAGE|H|HALF|C|CSR|D|DATA)$/i.test(typed)) {
        this.command = '';
        await this.enter(typed ? `${verb} ${typed}` : command, true);
      } else {
        await this.enter();
        if (!this.closed && this.message?.severity !== 'error') await this.enter(command, true);
      }
      return;
    }
    if (verb === 'RETRIEVE') {
      this.retrieve();
      return;
    }
    if (verb === 'HELP') {
      if (!this.message || !this.long.next()) this.long.hide();
      return;
    }
    await this.enter(typed ? `${command} ${typed}` : command);
  }

  private retrieve(): void {
    if (!this.history.length) return;
    this.historyAt = (this.historyAt + 1) % this.history.length;
    this.command = this.history[this.historyAt] ?? '';
    this.cursor = { zone: 'cmd', id: 0, col: this.command.length };
  }

  /** Processes the screen: typed data first, then line commands, then the command line. */
  async enter(override?: string, scrolling = false): Promise<void> {
    const typedCommand = override ?? this.command;
    this.gutterMoves = true;
    this.message = undefined;
    this.asked = false;
    this.endStep();
    this.anchor = undefined;
    const wasText = this.cursor.zone === 'text';
    const at = this.cursorIndex();

    // The optional modern mode: Enter in the data area starts a new line.
    if (this.options.enterMode === 'newline' && wasText && at >= 0 && !this.readOnly && !typedCommand.trim() && !this.lineCommands.size) {
      this.breakLine(at);
      return;
    }

    this.checkpoint('');
    this.insertedLines = false;
    const commands = splitCommands(typedCommand.replace(/^\s*&/, ''), this.options.delimiter);
    // RESET and CANCEL must work even when a line command is wrong.
    if (clearsLineCommands(commands[0] ?? '')) this.clearLineCommands();
    this.macroCommandPending = commands.some((c) => isMacroName(this, c));
    let failed = false;
    try {
      // Checked before anything runs, so that the line is refused as a whole.
      const leaves = commands.slice(0, -1).map((c) => LEAVES_SCREEN.exec(c)?.[2]).find(Boolean);
      if (leaves) throw new CommandError(`${leaves.toUpperCase()} must be last`, 'The commands after it are for the other screen. Enter them there.');
      this.applyTyped();
      // A macro decides itself when typed line commands run: see MACRO and PROCESS.
      if (!isMacroName(this, commands[0] ?? '')) this.processTyped();
    } catch (e) {
      this.report(e);
      failed = true;
    }
    if (!failed && typedCommand.trim()) {
      if (!override) {
        this.history = [typedCommand, ...this.history.filter((h) => h !== typedCommand)].slice(0, 30);
        this.historyAt = -1;
      }
      const keep = typedCommand.trimStart().startsWith('&');
      let remaining = '';
      for (const [i, one] of commands.entries()) {
        const rc = await this.execute(one);
        if (this.closed) return;
        if (this.asked) {
          // Whoever goes back to editing finds everything as it was. Commands after END are dropped.
          this.command = '';
          this.macroCommandPending = false;
          this.group++;
          return;
        }
        if (rc >= 12) {
          remaining = commands.slice(i).join(this.options.delimiter);
          break;
        }
      }
      if (!override || !scrolling) this.command = keep ? typedCommand : override ? '' : remaining;
    }
    if (this.macroCommandPending) {
      this.macroCommandPending = false;
      // Whatever the macro did not use runs now, and unknown commands are reported.
      const message = this.message as Message | undefined;
      if (!failed && message?.severity !== 'error') {
        try {
          this.processTyped();
          this.message = message;
        } catch (e) {
          this.report(e);
        }
      }
    }
    if (this.marks.pending && !this.message) {
      this.setMessage(this.marks.pending, 'A line command is waiting for its other half. RESET cancels it.', 'warning');
    }
    const redoable = this.store.version === this.redoVersion;
    if (!failed && !scrolling && !this.insertedLines) this.finishInserts(wasText ? at : -1);
    this.fillEmpty();
    // Blank insert lines that go or come here are no change of the user, so REDO stays possible.
    if (redoable) this.redoVersion = this.store.version;
    this.clampTop();
    if (this.cursor.id > 0 && this.store.indexOf(this.cursor.id) < 0) this.cursor = { zone: 'cmd', id: 0, col: 0 };
    this.group++;
  }

  /** Runs the typed line commands. Throws CommandError and runs none when one is wrong. */
  processTyped(): void {
    if (processLineCommands(this).inserted) this.insertedLines = true;
  }

  /**
   * Replaces data lines as one step for UNDO, and shows the first change. The changes must
   * be in the order of the file. Replaced lines keep their labels and line ends.
   */
  applyChanges(changes: readonly LineChange[]): void {
    if (this.readOnly) throw new CommandError('Read only', 'The file is open for browsing and cannot be changed');
    this.endStep();
    this.group++;
    this.checkpoint('');
    const limit = this.profile.lrecl;
    // Text that is too long for fixed-length records is kept and flagged, never cut.
    const flag = (text: string): 'ERR' | 'CHG' => (limit && text.length > limit ? 'ERR' : 'CHG');
    const make = (texts: readonly string[]): EditLine[] => texts.map((t) => this.store.make(t, 'data', { flag: flag(t) }));
    const empty = !this.store.dataCount;
    const out: EditLine[] = [];
    let at = 0;
    let n = 0;
    let first: number | undefined;
    /** Lines that a change adds after a picked line. They stand for picked text, so they are picked too. */
    const grown: number[] = [];
    /** New lines without old ones go in front of the data line that now has their place. */
    const insertHere = (): void => {
      for (let c = changes[at]; c && !c.removed.length && c.start === n; c = changes[++at]) { first ??= out.length; for (const l of make(c.added)) out.push(l); }
    };
    for (const line of this.store.lines) {
      if (line.kind !== 'data') {
        // The lines for typing into an empty file have served their purpose.
        if (!empty || line.kind !== 'insert') out.push(line);
        continue;
      }
      insertHere();
      const change = changes[at];
      const k = change ? n - change.start : -1;
      n++;
      if (!change || k < 0) { out.push(line); continue; }
      first ??= out.length;
      const text = change.added[k];
      if (text === undefined) this.lineCommands.delete(line.id);
      else out.push({ ...line, text, flag: flag(text), excluded: false, fresh: false });
      if (k < change.removed.length - 1) continue;
      const more = make(change.added.slice(change.removed.length));
      if (more.length && this.picked.has(line.id)) for (const l of more) grown.push(l.id);
      for (const l of more) out.push(l);
      at++;
    }
    insertHere();
    this.store.replaceAll(out);
    if (grown.length) this.picked.add(grown);
    this.fillEmpty();
    // After a deletion at the end there is no line at that place any more.
    const shown = Math.min(first ?? 0, this.store.length - 1);
    this.clampTop();
    this.show(shown, 0);
    // What is typed next belongs to another step.
    this.endStep();
    this.group++;
  }

  clearLineCommands(): void {
    this.lineCommands.clear();
    this.marks = {};
  }

  /** Takes commands out of the list for RETRIEVE, when they hold something that must not be shown again. */
  forgetCommands(which: (command: string) => boolean): void {
    this.history = this.history.filter((h) => !which(h));
    this.historyAt = -1;
  }

  /** Runs one primary command; errors become messages. Returns the return code. */
  async execute(command: string): Promise<number> {
    try {
      return await executePrimary(this, command);
    } catch (e) {
      return this.report(e);
    }
  }

  report(e: unknown): number {
    if (e instanceof CommandError) {
      this.setMessage(e.short, e.long, e.rc >= 8 ? 'error' : 'warning');
      return e.rc;
    }
    this.setMessage('Command failed', e instanceof Error ? e.message : String(e), 'error');
    return 20;
  }

  /** Applies CAPS, and reads back edited =BNDS>, =TABS> and =MASK> lines. */
  applyTyped(): void {
    if (this.profile.caps) {
      for (const id of this.typed) {
        const i = this.store.indexOf(id);
        const line = this.store.at(i);
        if (line?.kind === 'data') this.store.update(i, { text: line.text.toUpperCase() });
      }
    }
    this.typed.clear();
    if (!this.editedSpecial) return;
    for (const line of this.store.lines) {
      if (line.kind === 'mask') this.profile.maskLine = line.text.trimEnd();
      if (line.kind === 'tabs') this.profile.tabsLine = line.text.trimEnd();
      if (line.kind === 'bnds') {
        const l = line.text.indexOf('<');
        const r = line.text.indexOf('>');
        if (l >= 0 && r >= 0 && r <= l) throw new CommandError('Invalid bounds', 'The < must be to the left of the >');
        this.profile.left = l < 0 ? 1 : l + 1;
        this.profile.right = r < 0 ? 0 : r + 1;
      }
    }
    this.editedSpecial = false;
    this.saveProfile();
  }

  /**
   * Removes insert lines that were never typed on. If the user was typing on the
   * last inserted line, another one opens so that entry can continue.
   */
  private finishInserts(cursorIndex: number): void {
    const current = this.store.at(cursorIndex);
    const next = this.store.at(cursorIndex + 1);
    const again = current?.kind === 'data' && current.fresh && next?.kind !== 'insert' && this.cursor.zone === 'text' && this.cursor.id === current.id;
    const continueEmpty = current?.kind === 'data' && current.fresh && next?.kind === 'insert';
    if (this.store.lines.some((l) => l.kind === 'insert')) {
      const onInsert = this.store.at(this.cursorIndex())?.kind === 'insert';
      const anchorIndex = this.cursorIndex();
      let previous = 0;
      for (let i = anchorIndex; onInsert && i >= 0; i--) if (this.store.at(i)?.kind !== 'insert') { previous = this.store.at(i)?.id ?? 0; break; }
      this.store.replaceAll(this.store.lines.filter((l) => l.kind !== 'insert'));
      if (onInsert) this.cursor = previous ? { zone: 'lc', id: previous, col: 0 } : { zone: 'cmd', id: 0, col: 0 };
    }
    if (current && (again || continueEmpty)) {
      const i = this.store.indexOf(current.id);
      this.store.update(i, { fresh: false });
      this.insertLines(i + 1, 1, current.text.length - current.text.trimStart().length);
    }
  }

  /** Adds blank insert lines and puts the cursor on the first. */
  insertLines(index: number, count: number, indent: number): void {
    const mask = this.profile.maskLine;
    const add = Array.from({ length: count }, () => this.store.make(mask, 'insert'));
    this.store.splice(index, 0, add);
    const first = add[0];
    if (!first) return;
    this.cursor = { zone: 'text', id: first.id, col: indent };
    if (!this.isVisible(index)) this.top = this.step(this.top, 1);
    if (!this.isVisible(index)) this.show(index, indent);
  }

  private breakLine(index: number): void {
    const line = this.store.at(index);
    if (!line || (line.kind !== 'data' && line.kind !== 'insert')) return;
    this.checkpoint('');
    const at = clusterStart(line.text, this.cursor.col);
    const head = line.text.slice(0, at);
    const indent = /^\s*/.exec(head)?.[0] ?? '';
    const { eol } = line;
    const next = this.store.make(indent + line.text.slice(at).trimStart(), 'data', eol === undefined ? {} : { eol });
    this.store.update(index, { text: at < line.text.length ? head.trimEnd() : line.text, kind: 'data' });
    this.store.splice(index + 1, 0, [next]);
    this.followSplit(line, head, next, line.text.slice(at));
    this.show(index + 1, indent.length);
    this.group++;
  }

  /** Tells the selection that `line` was split: it kept `head`, and `below` has `tail`. */
  private followSplit(line: EditLine, head: string, below: EditLine | undefined, tail: string): void {
    this.picked.follow([
      { line, from: [{ id: line.id, text: head }], emptied: !!tail.trim() },
      ...(below ? [{ line: below, from: [{ id: line.id, text: tail }] }] : []),
    ]);
  }

  // ------------------------------------- operations shared with macros

  setLabel(index: number, name: string, level: number): void {
    // A label name exists once per level, so setting it again moves it.
    this.removeLabel(name, level);
    const others = (this.store.at(index)?.labels ?? []).filter((l) => l.level !== level);
    this.store.update(index, { labels: [...others, { name, level }] });
  }

  /** Removes a label and tells whether it existed. */
  removeLabel(name: string, level: number): boolean {
    const i = this.store.lines.findIndex((l) => l.labels?.some((x) => x.name === name && x.level === level));
    if (i < 0) return false;
    this.dropLabels(i, (l) => l.name === name && l.level === level);
    return true;
  }

  dropLabels(index: number, test: (label: Label) => boolean): void {
    const labels = this.store.at(index)?.labels;
    if (!labels?.some(test)) return;
    const rest = labels.filter((l) => !test(l));
    this.store.update(index, { labels: rest.length ? rest : undefined });
  }

  /** The label of the innermost level that is visible from the current one. */
  labelOf(line: EditLine | undefined): Label | undefined {
    return line?.labels?.filter((l) => l.level <= this.macroLevel).sort((a, b) => b.level - a.level)[0];
  }

  /** Data shift of one line; false when the text could not move all the way. */
  shiftData(index: number, amount: number): boolean {
    const line = this.store.at(index);
    if (line?.kind !== 'data') return true;
    const r = dataShift(line.text, amount, this.bounds);
    this.store.update(index, r.complete ? { text: r.text } : { text: r.text, flag: 'ERR' });
    return r.complete;
  }

  shiftColumns(index: number, amount: number): void {
    const line = this.store.at(index);
    if (line?.kind === 'data') this.store.update(index, { text: columnShift(line.text, amount, this.bounds) });
  }

  /** Reflows the paragraph that starts at `index`. Returns the number of lines it became. */
  textFlow(index: number, width?: number): number {
    const b = this.bounds;
    const count = this.paragraphAt(index);
    const lines = this.store.lines.slice(index, index + count);
    if (!lines.length) return 0;
    const to = Math.min(b.right, width || (b.right === Infinity ? this.cols - TEXT_COL : b.right));
    const out = flow(lines.map((l) => l.text), to, b);
    const eol = lines[0]?.eol;
    const flowed = out.map((t, i) => {
      const old = lines[i];
      return old ? { ...old, text: t } : this.store.make(t, 'data', eol === undefined ? {} : { eol });
    });
    // Asked before the change, because the only picked line can be gone after it and its text in another one.
    const { any } = this.picked;
    this.store.splice(index, count, flowed);
    if (any) this.followFlow(lines, flowed, b);
    return out.length;
  }

  /**
   * Text of picked lines may be in other lines after a reflow. A reflow only changes the blanks
   * between the words, so the count of the other characters in front of a piece of text tells
   * which line it was in. Text outside of the bounds stays on its line.
   */
  private followFlow(before: readonly EditLine[], after: readonly EditLine[], b: Bounds): void {
    const spans = (lines: readonly EditLine[]): { text: string; at: { from: number; to: number; outside: string }[] } => {
      let text = '';
      const at = lines.map((line) => {
        const [start, body, end] = splitAtBounds(line.text, b);
        const from = text.length;
        text += body.replace(/\s+/g, '');
        return { from, to: text.length, outside: start + end };
      });
      return { text, at };
    };
    const old = spans(before);
    const now = spans(after);
    // Should this ever not be a plain reflow, then every line may have text of every other one.
    const same = old.text === now.text;
    const unsure = !same && before.some((l) => !this.picked.has(l.id)) ? before.filter((l) => !this.picked.has(l.id)) : before;
    let first = 0;
    this.picked.follow(after.map((line, i) => {
      if (!same) return { line, from: unsure };
      const here = now.at[i]!;
      const own = before[i];
      const from = own ? [{ id: own.id, text: old.at[i]!.outside }] : [];
      while (first < before.length && old.at[first]!.to <= here.from) first++;
      for (let k = first; k < before.length && old.at[k]!.from < here.to; k++) {
        from.push({ id: before[k]!.id, text: old.text.slice(Math.max(here.from, old.at[k]!.from), Math.min(here.to, old.at[k]!.to)) });
      }
      return { line, from };
    }));
  }

  /** Number of lines in the paragraph that starts at `index`. */
  paragraphAt(index: number): number {
    const texts: string[] = [];
    for (let i = index; i < this.store.length; i++) {
      const line = this.store.at(i);
      if (line?.kind !== 'data' || line.excluded) break;
      texts.push(line.text);
      // Stop reading as soon as the paragraph has ended.
      if (texts.length > 2 && paragraphLength(texts.slice(0, 2).concat(line.text), this.bounds) < 3) break;
    }
    return texts.length ? paragraphLength(texts, this.bounds) : 0;
  }

  /** Splits a line at `col` and leaves `blank` insert lines between the halves. */
  textSplit(index: number, col: number, blank: number): void {
    const line = this.store.at(index);
    if (line?.kind !== 'data') return;
    const left = clusterStart(line.text, this.bounds.left);
    const right = clusterStart(line.text, this.bounds.right);
    const before = line.text.slice(0, left);
    const body = line.text.slice(left, right === Infinity ? undefined : right);
    const after = right === Infinity ? '' : line.text.slice(right);
    const at = Math.max(0, clusterStart(line.text, col) - left);
    const indent = ' '.repeat(body.length - body.trimStart().length);
    const rest = body.slice(at).trimStart();
    // With text beyond the bound, the blanks before it were only filler.
    const tail = after ? rest.trimEnd() : rest;
    const head = body.slice(0, at).trimEnd();
    // Text outside the bounds stays on the first line.
    this.store.update(index, { text: before + (after ? head.padEnd(body.length) + after : head) });
    const below = tail.trim() ? this.store.make(' '.repeat(left) + indent + tail, 'data', { eol: line.eol }) : undefined;
    if (below) this.store.splice(index + 1, 0, [below]);
    this.followSplit(line, before + head + after, below, tail);
    // After that, so that these are picked only when they are between two picked halves or inside of a block.
    const add = Array.from({ length: blank }, () => this.store.make(this.profile.maskLine, 'insert'));
    this.store.splice(index + 1, 0, add);
    const first = add[0];
    if (first) this.cursor = { zone: 'text', id: first.id, col: left + indent.length };
  }

  rulerText(): string {
    return ruler(0, this.cols - TEXT_COL);
  }

  boundsText(): string {
    const { left, right } = this.profile;
    const line = ' '.repeat(left - 1) + '<';
    return right ? line.padEnd(right - 1) + '>' : line;
  }

  // ---------------------------------------------------------- cursor keys

  private screenPosition(): { row: number; col: number } {
    const c = this.cursor;
    if (c.zone === 'cmd') return { row: 1, col: this.commandLine.col + columnMap(this.command).toColumn(c.col) - this.commandShift };
    if (c.zone === 'scroll') return { row: 1, col: (this.commandLine.scroll ?? this.commandLine.col) + c.col };
    const i = this.layout.findIndex((r) => (r.type === 'line' || r.type === 'top' || r.type === 'bottom' || r.type === 'excluded') && this.idAt(r) === c.id);
    if (i < 0) return { row: 1, col: this.commandLine.col };
    return { row: i + 2, col: c.zone === 'lc' ? 1 + c.col : this.textCol + columnMap(this.cursorText).toColumn(c.col) - this.left };
  }

  /** Moves the cursor to the field nearest to a screen position. */
  private place(row: number, col: number): void {
    if (row <= 1) {
      const { scroll } = this.commandLine;
      this.cursor = scroll !== undefined && col >= scroll
        ? { zone: 'scroll', id: 0, col: Math.min(3, col - scroll) }
        : { zone: 'cmd', id: 0, col: Math.max(0, Math.min(this.command.length, columnMap(this.command).toIndex(this.commandShift + col - this.commandLine.col))) };
      return;
    }
    let r = Math.min(row - 2, this.layout.length - 1);
    while (r > 0 && ['empty', 'hex', 'ruler'].includes(this.layout[r]?.type ?? '')) r--;
    const at = this.layout[r];
    if (!at || at.type === 'ruler') return;
    const id = this.idAt(at);
    this.cursor = col < this.textCol - 1 || at.type !== 'line'
      ? { zone: 'lc', id, col: Math.max(0, Math.min(LC_WIDTH - 1, col - 1)) }
      : { zone: 'text', id, col: this.indexAt(this.store.at(at.index)?.text ?? '', this.left + Math.max(0, col - this.textCol)) };
  }

  private mouse(action: 'down' | 'drag', row: number, col: number): void {
    this.endStep();
    this.layout = this.buildLayout();
    if (action === 'down') {
      this.anchor = undefined;
      this.place(row, col);
      return;
    }
    // A selection that starts in the line numbers begins at the start of that line's text.
    const leaves = col >= this.textCol || (row > 1 && row !== this.screenPosition().row);
    if (this.cursor.zone === 'lc' && leaves && this.store.at(this.cursorIndex())) {
      this.cursor = { zone: 'text', id: this.cursor.id, col: this.indexAt(this.cursorText, this.left) };
    }
    if (this.cursor.zone === 'text') this.anchor ??= { id: this.cursor.id, col: this.cursor.col };
    if (this.anchor) this.place(Math.max(2, row), Math.max(this.textCol, col));
  }

  private move(key: string, shift: boolean): void {
    this.layout = this.buildLayout();
    const c = this.cursor;
    const arrows = ['Up', 'Down', 'Left', 'Right', 'Home', 'End'];
    if (arrows.includes(key)) {
      this.endStep();
      if (shift && c.zone === 'text') this.anchor ??= { id: c.id, col: c.col };
      else this.anchor = undefined;
    }
    const line = this.store.at(this.cursorIndex());
    switch (key) {
      case 'Up':
      case 'Down': this.moveVertical(key); break;
      case 'Left':
        if (c.col > 0) c.col = clusterStart(c.zone === 'cmd' ? this.command : c.zone === 'text' ? line?.text ?? '' : '', c.col - 1);
        else if (c.zone === 'text') this.cursor = { zone: 'lc', id: c.id, col: LC_WIDTH - 1 };
        break;
      case 'Right':
        if (c.zone === 'lc' && c.col === LC_WIDTH - 1) { if (line && !line.excluded) this.cursor = { zone: 'text', id: c.id, col: this.indexAt(line.text, this.left) }; }
        else if (c.zone === 'cmd') c.col = Math.min(this.command.length, columnMap(this.command).cluster(c.col)[1]);
        else if (c.zone === 'scroll') c.col = Math.min(3, c.col + 1);
        else c.col = columnMap(c.zone === 'text' ? line?.text ?? '' : '').cluster(c.col)[1];
        break;
      case 'Home':
        if (c.zone === 'text' && c.col > 0) c.col = 0;
        else this.cursor = { zone: 'cmd', id: 0, col: 0 };
        break;
      case 'End':
        if (c.zone === 'cmd') c.col = this.command.length;
        else if (line && c.zone === 'text') c.col = line.text.trimEnd().length;
        break;
      case 'Insert': this.insertMode = !this.insertMode; break;
      case 'Tab': this.tab(); break;
      case 'BackTab': this.backTab(); break;
      case 'Escape': this.anchor = undefined; break;
      case 'Backspace': this.erase(-1); break;
      case 'Delete': this.erase(1); break;
      case 'EraseEof': this.eraseToEnd(); break;
    }
    if (this.cursor.zone === 'text') this.showColumn();
  }

  private moveVertical(key: 'Up' | 'Down'): void {
    const p = this.screenPosition();
    const delta = key === 'Down' ? 1 : -1;
    let row = p.row + delta;
    while (['hex', 'ruler'].includes(this.layout[row - 2]?.type ?? '')) row += delta;
    const next = this.layout[row - 2];
    if (key === 'Down' && (!next || next.type === 'empty')) {
      if (next || this.top >= this.store.length) return;
      this.top = this.step(this.top, 1);
      this.layout = this.buildLayout();
      row = this.rows - 1;
    } else if (key === 'Up' && row < 2 + (this.showCols ? 1 : 0) && this.top > -1) {
      this.top = this.step(this.top, -1);
      this.layout = this.buildLayout();
      row = 2 + (this.showCols ? 1 : 0);
    }
    const c = this.cursor;
    const kept = this.goal?.id === c.id && this.goal.col === c.col ? this.goal.column : undefined;
    const column = c.zone === 'text' ? kept ?? p.col - this.textCol + this.left : undefined;
    this.place(row, p.col);
    if (column === undefined || this.cursor.zone !== 'text') return;
    this.cursor.col = this.indexAt(this.cursorText, column);
    this.goal = { id: this.cursor.id, col: this.cursor.col, column };
  }

  /** Tab goes to the next tab stop when TABS is on, otherwise to the next input field. */
  private tab(): void {
    this.endStep();
    const c = this.cursor;
    if (c.zone === 'text' && this.profile.tabs) {
      // The =TABS> line shows its stops in screen columns.
      const text = this.cursorText;
      for (let i = columnMap(text).toColumn(c.col) + 1; i <= this.profile.tabsLine.length; i++) {
        // A hardware tab (*) reserves its own column, so the stop is one column later.
        if (this.profile.tabsLine.charAt(i - 1) === '*' || '-_'.includes(this.profile.tabsLine.charAt(i) || ' ')) {
          const at = columnMap(text).toIndex(i);
          // A stop in the middle of a wide character that starts at the cursor leads nowhere.
          if (at <= c.col) continue;
          c.col = at;
          return;
        }
      }
    }
    if (c.zone === 'cmd' && this.commandLine.scroll !== undefined) { this.cursor = { zone: 'scroll', id: 0, col: 0 }; return; }
    const line = this.store.at(this.cursorIndex());
    if (c.zone === 'lc' && line && !line.excluded) { this.cursor = { zone: 'text', id: c.id, col: this.indexAt(line.text, this.left) }; return; }
    const from = c.zone === 'scroll' || c.zone === 'cmd' ? -1 : this.screenPosition().row - 2;
    const next = this.layout.slice(from + 1).find((r) => this.isTabStop(r));
    this.cursor = next ? { zone: 'lc', id: this.idAt(next), col: 0 } : { zone: 'cmd', id: 0, col: 0 };
  }

  /** Tab skips the stars at TOP OF DATA, unless a file without lines has no other place for a command. */
  private isTabStop(row: (typeof this.layout)[number]): boolean {
    if (['hex', 'ruler', 'empty'].includes(row.type)) return false;
    return this.idAt(row) !== TOP_ID || !this.store.length;
  }

  private backTab(): void {
    this.endStep();
    const c = this.cursor;
    if (c.zone === 'text') { this.cursor = { zone: 'lc', id: c.id, col: 0 }; return; }
    if (c.zone === 'scroll') { this.cursor = { zone: 'cmd', id: 0, col: 0 }; return; }
    const from = c.zone === 'cmd' ? this.layout.length : this.screenPosition().row - 2;
    const previous = this.layout.slice(0, from).reverse().find((r) => this.isTabStop(r));
    if (!previous) this.cursor = { zone: 'cmd', id: 0, col: 0 };
    else this.cursor = { zone: previous.type === 'line' ? 'text' : 'lc', id: this.idAt(previous), col: previous.type === 'line' ? this.indexAt(this.store.at(previous.index)?.text ?? '', this.left) : 0 };
  }

  // -------------------------------------------------------------- typing

  private editable(index: number): EditLine | undefined {
    const line = this.store.at(index);
    if (!line || this.readOnly || line.excluded || !['data', 'insert', 'bnds', 'tabs', 'mask'].includes(line.kind)) {
      this.alarm = true;
      return undefined;
    }
    return line;
  }

  /** Replaces a line's text from the keyboard; an insert line becomes data. */
  private setText(index: number, text: string): void {
    const line = this.store.at(index);
    if (!line) return;
    if (line.kind === 'insert') this.store.update(index, { kind: 'data', text, fresh: true });
    else this.store.update(index, { text, flag: line.flag === 'ERR' ? undefined : line.flag });
    if (line.kind === 'data' || line.kind === 'insert') this.typed.add(line.id);
    else this.editedSpecial = true;
  }

  private type_(text: string, insert = false): void {
    const c = this.cursor;
    if (c.zone === 'cmd') {
      const next = typeInto(this.command, c.col, text, this.insertMode);
      this.command = next.text;
      c.col = next.at;
      return;
    }
    if (c.zone === 'scroll') {
      if (!isPlain(text)) { this.alarm = true; return; }
      const old = this.scrollAmount.padEnd(4);
      const value = c.col === 0 ? text : old.slice(0, c.col) + text;
      this.scrollAmount = value.slice(0, 4).trim().toUpperCase();
      c.col = Math.min(3, c.col + text.length);
      return;
    }
    if (c.zone === 'lc') {
      this.typeLineCommand(text);
      return;
    }
    if (this.anchor) this.deleteSelection();
    const index = this.cursorIndex();
    const line = this.editable(index);
    if (!line) return;
    this.checkpoint(`type${line.id}`);
    const { id, col } = this.cursor;
    const at = this.typedTo?.id === id && this.typedTo.col === col ? col : clusterStart(line.text, col);
    const { text: next, at: end } = typeInto(line.text, at, text, insert || (this.insertMode && this.insertsHere()));
    if (this.profile.lrecl && next.trimEnd().length > this.profile.lrecl && line.kind !== 'bnds') {
      this.alarm = true;
      return;
    }
    this.setText(index, next);
    this.cursor.col = end;
    this.typedTo = { id, col: end };
    this.showColumn();
  }

  /** False where typing always replaces: line commands, the scroll amount, and BOUNDS and TABS lines. */
  private insertsHere(): boolean {
    const { zone } = this.cursor;
    if (zone === 'cmd') return true;
    const kind = this.store.at(this.cursorIndex())?.kind;
    return zone === 'text' && kind !== 'bnds' && kind !== 'tabs';
  }

  private typeLineCommand(text: string): void {
    const c = this.cursor;
    const chars = [...(this.lineCommands.get(c.id) ?? UNTYPED.repeat(LC_WIDTH)).padEnd(LC_WIDTH, UNTYPED)];
    for (const ch of text) {
      if (c.col >= LC_WIDTH) break;
      // Line commands and labels have one column for each character.
      if (!isPlain(ch)) { this.alarm = true; continue; }
      chars[c.col] = ch.toUpperCase();
      if (c.col === LC_WIDTH - 1) break;
      c.col++;
    }
    this.lineCommands.set(c.id, chars.join(''));
  }

  private erase(direction: 1 | -1): void {
    const c = this.cursor;
    if (c.zone === 'cmd') {
      const at = direction < 0 ? c.col - 1 : c.col;
      if (at < 0) return;
      const [from, to] = columnMap(this.command).cluster(at);
      this.command = this.command.slice(0, from) + this.command.slice(to);
      c.col = from;
      return;
    }
    if (c.zone === 'scroll') {
      this.scrollAmount = '';
      c.col = 0;
      return;
    }
    if (c.zone === 'lc') {
      if (direction < 0 && c.col > 0) c.col--;
      const old = this.lineCommands.get(c.id);
      const chars = [...(old ?? UNTYPED.repeat(LC_WIDTH))];
      // Erasing on an existing label blanks it, which is how ISPF removes one.
      chars[c.col] = this.store.at(this.store.indexOf(c.id))?.labels ? ' ' : UNTYPED;
      const value = chars.join('');
      if (value === UNTYPED.repeat(LC_WIDTH)) this.lineCommands.delete(c.id);
      else this.lineCommands.set(c.id, value);
      return;
    }
    if (this.anchor) { this.deleteSelection(); return; }
    const index = this.cursorIndex();
    const line = this.editable(index);
    if (!line) return;
    if (direction < 0 && c.col === 0) { this.joinWithPrevious(index); return; }
    this.checkpoint(`type${line.id}`);
    const [at, to] = columnMap(line.text).cluster(direction < 0 ? c.col - 1 : c.col);
    if (at < line.text.length) {
      const overtype = line.kind === 'bnds' || line.kind === 'tabs';
      this.setText(index, line.text.slice(0, at) + (overtype ? ' ' : '') + line.text.slice(to));
    }
    c.col = at;
    this.showColumn();
  }

  /** Backspace at column 1 joins two lines, as in other desktop editors. */
  private joinWithPrevious(index: number): void {
    const line = this.store.at(index);
    const previous = this.store.at(index - 1);
    if (line?.kind !== 'data' || previous?.kind !== 'data' || previous.excluded) return;
    this.checkpoint('');
    const col = previous.text.length;
    this.store.update(index - 1, { text: previous.text + line.text, eol: line.eol });
    this.store.splice(index, 1);
    this.picked.follow([{ line: previous, from: [previous, line] }]);
    this.show(index - 1, col);
  }

  private eraseToEnd(): void {
    const c = this.cursor;
    if (c.zone === 'cmd') { this.command = this.command.slice(0, clusterStart(this.command, c.col)); return; }
    if (c.zone === 'lc') { this.lineCommands.set(c.id, ' '.repeat(LC_WIDTH)); return; }
    if (c.zone !== 'text') return;
    const index = this.cursorIndex();
    const line = this.editable(index);
    if (!line) return;
    this.checkpoint('');
    this.setText(index, line.text.slice(0, clusterStart(line.text, c.col)));
  }

  // ----------------------------------------------- selection, clipboard

  private selection(): { a: number; ac: number; b: number; bc: number } | undefined {
    if (!this.anchor || this.cursor.zone !== 'text') return undefined;
    const i = this.store.indexOf(this.anchor.id);
    const j = this.cursorIndex();
    if (i < 0 || j < 0) return undefined;
    const forward = i < j || (i === j && this.anchor.col <= this.cursor.col);
    const [a, ac, b, bc] = forward ? [i, this.anchor.col, j, this.cursor.col] : [j, this.cursor.col, i, this.anchor.col];
    if (a === b && ac === bc) return { a, ac, b, bc };
    // FIND can leave the cursor inside a cluster; a selection holds whole ones.
    return { a, ac: clusterStart(this.store.at(a)?.text ?? '', ac), b, bc: clusterEnd(this.store.at(b)?.text ?? '', bc) };
  }

  selectedText(): string {
    const s = this.selection();
    if (!s) return '';
    const out: string[] = [];
    for (let i = s.a; i <= s.b; i++) {
      const line = this.store.at(i);
      // Excluded and special lines are not visible text, so they are not copied.
      if (!line || line.excluded || (line.kind !== 'data' && line.kind !== 'insert')) continue;
      out.push(line.text.slice(i === s.a ? s.ac : 0, i === s.b ? s.bc : undefined));
    }
    return out.join('\n');
  }

  private deleteSelection(): void {
    const s = this.selection();
    this.anchor = undefined;
    const first = s && this.store.at(s.a);
    if (!s || !first || this.readOnly) return;
    this.checkpoint('');
    if (s.a === s.b) {
      if (!this.editable(s.a)) return;
      this.setText(s.a, first.text.slice(0, s.ac) + first.text.slice(s.bc));
    } else {
      const last = this.store.at(s.b);
      if (first.kind !== 'data' || last?.kind !== 'data') { this.alarm = true; return; }
      const keep: EditLine[] = [];
      // Hidden and special lines inside the selection stay: the user cannot see them.
      for (let i = s.a + 1; i < s.b; i++) {
        const l = this.store.at(i);
        if (l && (l.excluded || l.kind !== 'data')) keep.push(l);
      }
      this.store.update(s.a, { text: first.text.slice(0, s.ac).padEnd(Math.min(s.ac, first.text.length)) + last.text.slice(s.bc) });
      this.store.splice(s.a + 1, s.b - s.a, keep);
      // The rest of the last line is in the first one now.
      this.picked.follow([{ line: first, from: [{ id: first.id, text: first.text.slice(0, s.ac) }, { id: last.id, text: last.text.slice(s.bc) }] }]);
    }
    this.show(s.a, s.ac);
  }

  /** `insert` keeps the text of the line also while typing replaces text. */
  private pasteText(text: string, insert = false): void {
    const parts = text.replace(/\r\n?/g, '\n').split('\n');
    if (this.cursor.zone !== 'text') {
      // One line is a command for the command line; everything else is text for the file.
      if (this.cursor.zone !== 'lc' && parts.length === 1) this.type_(text.replace(/\t/g, ' '));
      else this.pasteAtLine(text, parts);
      return;
    }
    if (parts.length === 1) {
      this.endStep();
      this.type_(text, insert);
      this.endStep();
      return;
    }
    if (this.anchor) this.deleteSelection();
    const index = this.cursorIndex();
    const line = this.editable(index);
    if (!line || (line.kind !== 'data' && line.kind !== 'insert')) return;
    this.checkpoint('');
    const at = clusterStart(line.text, this.cursor.col);
    const head = line.text.padEnd(at).slice(0, at);
    const tail = line.text.slice(at);
    const last = parts.pop() ?? '';
    this.store.update(index, { kind: 'data', text: head + (parts.shift() ?? '') });
    // A trailing line break in the clipboard must not add an empty line after the text.
    const below = last || tail ? this.store.make(last + tail) : undefined;
    if (below) this.store.splice(index + 1, 0, [below]);
    this.followSplit(line, head, below, tail);
    // After that, so that pasted lines are picked only between two picked halves or inside of a block.
    this.store.splice(index + 1, 0, parts.map((p) => this.store.make(p)));
    const end = index + parts.length + (below ? 1 : 0);
    this.show(end, below ? last.length : this.store.at(end)?.text.length ?? 0);
  }

  /**
   * Pastes with the cursor in the line numbers or on the command line. The text goes to the
   * line of the cursor, or to the first one on the screen, and never into the line numbers.
   */
  private pasteAtLine(text: string, parts: string[]): void {
    if (this.readOnly) { this.alarm = true; return; }
    this.layout = this.buildLayout();
    let index: number;
    if (this.cursor.zone !== 'lc') {
      const first = this.layout.find((r) => r.type === 'line' || r.type === 'excluded' || r.type === 'bottom');
      index = first?.index ?? 0;
    }
    else if (this.cursor.id === TOP_ID) index = 0;
    else if (this.cursor.id === BOTTOM_ID) index = this.store.length;
    else index = this.cursorIndex();
    const line = this.store.at(index);
    const onLine = this.cursor.id !== TOP_ID && line && !line.excluded;
    // A new or empty line takes the text itself, and one piece of text goes to the start of the line.
    if (onLine && (line.kind === 'insert' || (line.kind === 'data' && (parts.length === 1 || !line.text.trim())))) {
      this.cursor = { zone: 'text', id: line.id, col: 0 };
      this.pasteText(text, true);
      return;
    }
    this.checkpoint('');
    if (parts.length > 1 && !parts.at(-1)) parts.pop();
    this.store.splice(index, 0, parts.map((p) => this.store.make(p)));
    const last = index + parts.length - 1;
    this.show(last, parts.at(-1)?.length ?? 0);
  }

  private async editAction(action: 'undo' | 'redo' | 'cut' | 'copy' | 'selectAll'): Promise<void> {
    switch (action) {
      case 'undo': if (!this.undo(false)) this.setMessage('No more to undo'); break;
      case 'redo': if (!this.redo()) this.setMessage('No more to redo'); break;
      case 'copy':
      case 'cut': {
        const text = this.selectedText();
        if (!text) {
          this.setMessage('Nothing selected', 'Select text with the mouse or with Shift and the arrow keys first');
          break;
        }
        await this.host.clipboardWrite('DEFAULT', text.split('\n'));
        if (action === 'copy') this.setMessage('Text copied');
        if (action === 'cut') this.deleteSelection();
        break;
      }
      case 'selectAll': {
        const visible = this.store.lines.filter((l) => l.kind === 'data' && !l.excluded);
        const first = visible[0];
        const last = visible.at(-1);
        if (!first || !last) return;
        this.anchor = { id: first.id, col: 0 };
        this.cursor = { zone: 'text', id: last.id, col: last.text.length };
      }
    }
  }

  // -------------------------------------------------------------- render

  render(): ScreenFrame {
    const g = new Grid(this.rows, this.cols);
    this.updateBlocks();
    this.layout = this.buildLayout();
    const range = `${String(this.left + 1).padStart(3, '0')} ${String(this.left + this.textWidth).padStart(3, '0')}`;
    drawTitleRow(g, {
      kind: this.readOnly ? 'BROWSE' : 'EDIT', dashes: '----',
      // A long path keeps its end, where the file name is.
      name: (width) => keepEnd(this.name, width),
      message: messageText(this.message?.short ?? ''), tails: [`COLUMNS ${range}`, `COL ${range}`, range, ''],
    });

    this.commandLine = drawCommandLine(g);
    const { col, width, scroll } = this.commandLine;
    // The field for SCROLL goes away in a very narrow window, and the cursor with it.
    if (scroll === undefined && this.cursor.zone === 'scroll') this.cursor = { zone: 'cmd', id: 0, col: 0 };
    this.commandShift = this.cursor.zone === 'cmd' ? fieldShift(this.command, this.cursor.col, width) : 0;
    g.field(1, col, width, sliceColumns(this.command, this.commandShift, width), 'red');
    if (scroll !== undefined) g.field(1, scroll, 4, this.scrollAmount, 'red');

    const color = highlighter(this.store.lines, Math.max(0, this.top), this.language);
    const matcher = this.findMatcher();
    this.layout.forEach((row, i) => this.renderRow(g, i + 2, row, color, matcher));
    this.renderBlocks(g);
    this.renderSelection(g);

    if (this.message) this.long.draw(g, this.message.long);
    return g.frame(this.screenPosition(), `${this.name} - ISPF`, { insertMode: this.insertMode && this.insertsHere(), alarm: this.alarm });
  }

  private findMatcher(): ((text: string) => [number, number][]) | undefined {
    const f = this.find;
    if (!f || !this.highlightFind) return undefined;
    const { re, cols } = this.compiled(f);
    return (text) => {
      const out: [number, number][] = [];
      for (let h = nextHit(re, text, 0, cols); h && out.length < 200; h = nextHit(re, text, h.end, cols)) out.push([h.start, h.end]);
      return out;
    };
  }

  /** Supplied by the primary command module, which owns how strings are compiled. */
  compiled: (f: FindState) => { re: RegExp | FuzzyMatcher; cols: Columns } = () => {
    throw new Error('find engine not initialized');
  };

  private renderRow(g: Grid, at: number, row: ScreenRow, color: ReturnType<typeof highlighter>, matcher: ReturnType<EditSession['findMatcher']>): void {
    const id = this.idAt(row);
    const typed = this.lineCommands.get(id);
    // Picked lines are marked in the line numbers, so the text keeps its colors, FIND hits and
    // selection. Reversed cells can be seen in every theme, also in one color or without any.
    const picked = this.picked.any && this.rowPicked(row);
    const prefix = (base: string, fg: Color = 'red'): void => {
      const lcStyle: Style = { fg: typed ? 'red' : fg, input: true, ...(picked ? { reverse: true } : {}) };
      g.put(at, 1, base.padEnd(LC_WIDTH).slice(0, LC_WIDTH), lcStyle);
      if (typed) [...typed].forEach((ch, i) => { if (ch !== UNTYPED) g.put(at, 1 + i, ch, lcStyle); });
    };
    const w = this.textWidth;
    if (row.type === 'empty') return;
    if (row.type === 'ruler') {
      g.put(at, 1, '=COLS>', { fg: 'red' });
      g.put(at, this.textCol, ruler(this.left, w), { fg: 'white' });
      return;
    }
    if (row.type === 'top' || row.type === 'bottom') {
      prefix('******');
      // These rows look the same with and without block lines.
      const wide = this.cols - TEXT_COL;
      const label = fitting(row.type === 'top' ? [' TOP OF DATA ', ' TOP '] : [' BOTTOM OF DATA ', ' BOTTOM '], wide);
      const side = Math.floor((wide - label.length) / 2);
      g.put(at, TEXT_COL, ('*'.repeat(side) + label).padEnd(wide, '*'), { fg: 'blue' });
      return;
    }
    if (row.type === 'excluded') {
      prefix('- - - ');
      const label = fitting([` ${row.count} LINE(S) NOT DISPLAYED `, ` ${row.count} HIDDEN `, ` ${row.count} `], w);
      g.put(at, this.textCol, '-  '.repeat(w).slice(0, Math.max(0, w - label.length)) + label, { fg: 'white' });
      return;
    }
    const line = this.store.at(row.index);
    if (!line) return;
    if (row.type === 'hex') {
      if (row.part === 3) { g.put(at, this.textCol, '-'.repeat(w), { fg: 'blue' }); return; }
      g.put(at, this.textCol, hexDigits(line.text, this.left, w, row.part === 1 ? 0 : 1), { fg: 'turquoise' });
      return;
    }
    if (line.kind === 'insert') prefix("''''''");
    else if (line.kind !== 'data') prefix(FLAG_TEXT[line.kind] ?? '');
    else if (this.labelOf(line)) prefix(this.labelOf(line)?.name ?? '');
    else if (line.flag) prefix(`==${line.flag}>`);
    // As in ISPF, only the line with the cursor has a red number.
    else prefix(String(this.store.numberAt(row.index)).padStart(LC_WIDTH, '0').slice(-LC_WIDTH), this.cursor.zone !== 'cmd' && this.cursor.id === line.id ? 'red' : picked ? 'yellow' : 'green');

    const editable = !this.readOnly && ['data', 'insert', 'bnds', 'tabs', 'mask'].includes(line.kind);
    const text = line.kind === 'cols' ? ruler(0, Math.max(this.left + w, 80)) : line.text;
    const fg: Color = line.kind === 'data' || line.kind === 'insert' ? 'green' : line.kind === 'note' ? 'blue' : 'white';
    const base: Style = { fg, input: editable };
    g.put(at, this.textCol, sliceColumns(text, this.left, w), base);
    if (line.kind !== 'data') return;
    const map = columnMap(text);
    const paint = (start: number, end: number, change: (s: Style) => Style): void => {
      if (end <= start) return;
      const a = Math.max(map.toColumn(start), this.left);
      // Through the last column of the last cluster, also when the text ends inside it.
      const b = Math.min(map.toColumn(map.cluster(end - 1)[1]), this.left + w);
      if (b > a) g.restyle(at, this.textCol + a - this.left, b - a, change);
    };
    // Lines are never changed in place, so the highlight also ends when this one is edited.
    const arrived = this.arrived?.line === line;
    for (const s of color(row.index)) paint(s.start, s.end, (x) => ({ ...x, fg: s.fg }));
    if (arrived) g.restyle(at, this.textCol, w, (x) => ({ ...x, fg: 'white', reverse: true }));
    // FIND with the operand for picked lines marks nothing outside of them.
    const hits = this.find?.picked && !picked ? undefined : matcher?.(line.text);
    for (const [a, b] of hits ?? []) paint(a, b, (x) => ({ ...x, fg: 'white', reverse: !arrived }));
  }

  /** True for a picked line, and for hidden lines of which at least one is picked. */
  private rowPicked(row: ScreenRow): boolean {
    for (let i = row.index; i < row.index + row.count; i++) if (this.picked.has(this.store.at(i)?.id)) return true;
    return false;
  }

  /** The block lines, in the columns between the line numbers and the text. */
  private renderBlocks(g: Grid): void {
    if (!this.blockWidth) return;
    const rows = this.layout.map((row, i) => {
      if (row.type === 'line') return { first: row.index, last: row.index };
      if (row.type === 'excluded') return { first: row.index, last: row.index + row.count - 1 };
      // HEX rows are between their line and the next one, so only blocks that go on pass them.
      return row.type === 'hex' && i > 0 ? { first: row.index + 0.5, last: row.index + 0.5 } : undefined;
    });
    blockLines(this.blocks.blocks, rows, this.blockWidth).forEach((columns, i) => columns.forEach((ch, level) => {
      if (ch !== ' ') g.put(i + 2, TEXT_COL - 1 + level, ch, { fg: BLOCK_COLORS[level % BLOCK_COLORS.length] ?? 'blue' });
    }));
  }

  private renderSelection(g: Grid): void {
    const s = this.selection();
    if (!s) return;
    this.layout.forEach((row, i) => {
      if (row.type !== 'line' || row.index < s.a || row.index > s.b) return;
      const text = this.store.at(row.index)?.text ?? '';
      const map = columnMap(text);
      const from = row.index === s.a ? map.toColumn(s.ac) : 0;
      const to = row.index === s.b ? map.toColumn(s.bc) : Math.max(from + 1, textColumns(text));
      const a = Math.max(from, this.left) - this.left;
      const b = Math.min(to - this.left, this.textWidth);
      if (b > a) g.restyle(i + 2, this.textCol + a, b - a, (x) => ({ ...x, reverse: true }));
    });
  }
}

/** First visible column of an input field, so that the whole character at the cursor can be seen. */
export function fieldShift(value: string, cursor: number, width: number): number {
  const map = columnMap(value);
  return Math.max(0, map.toColumn(map.cluster(cursor)[1]) - width);
}

/**
 * One of the two HEX rows. A column has room for two digits, one above the other. A wide
 * character has two columns, so its four digits fit: those of 漢 (6F22) are 62 above F2.
 * Question marks stand for a character whose code has no room, such as an emoji.
 */
function hexDigits(text: string, from: number, width: number, digit: 0 | 1): string {
  const map = columnMap(text);
  // Whole clusters first, also those that are cut at the edges; then exactly the visible columns.
  const start = map.toIndex(from);
  const visible = text.slice(start, map.cluster(map.toIndex(from + width))[1]);
  let out = '';
  eachCluster(visible, (cluster, columns) => {
    const code = cluster.length === 1 ? cluster.charCodeAt(0) : Infinity;
    if (code >= 256 ** columns) { out += '?'.repeat(columns); return; }
    const hex = code.toString(16).toUpperCase().padStart(2 * columns, '0');
    for (let c = 0; c < columns; c++) out += hex.charAt(2 * c + digit);
  });
  const first = from - map.toColumn(start);
  return out.slice(first, first + width);
}

/** ----+----1----+----2 ruler starting at 0-based column `left`. */
export function ruler(left: number, width: number): string {
  let out = '';
  for (let c = left + 1; c <= left + width; c++) {
    out += c % 10 === 0 ? String((c / 10) % 10) : c % 5 === 0 ? '+' : '-';
  }
  return out;
}

export function commandText(raw: string): string {
  return raw.replaceAll(UNTYPED, '').trim().toUpperCase();
}
