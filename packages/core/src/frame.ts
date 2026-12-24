import { eachGlyph, expandTabs, glyph, isPlain, sliceColumns, type Glyph } from './width.ts';

/** The only contract between the editor core and the two front ends. */
export type Color = 'white' | 'blue' | 'green' | 'red' | 'yellow' | 'pink' | 'turquoise';

export interface Style {
  readonly fg: Color;
  /** Input fields get a slightly lighter background, as in ISPF emulator themes. */
  readonly input?: boolean;
  readonly reverse?: boolean;
  /** Underscored: the fields of panels, and the line number before lines that HIDE took away. */
  readonly underline?: boolean;
}

export interface Run extends Style {
  readonly text: string;
  /**
   * One entry for each column, joined they are `text`. An entry holds a whole cluster, such
   * as a letter with its accents; the second column of a wide one is an empty string.
   * Without this list every UTF-16 unit of `text` is one column.
   */
  readonly cells?: readonly string[];
}

/** The content of each column of a run. */
export const runCells = (run: Run): readonly string[] => run.cells ?? run.text.split('');

export interface Position {
  readonly row: number;
  readonly col: number;
}

export interface ScreenFrame {
  readonly rows: number;
  readonly cols: number;
  /** One list of styled runs per row. Each row has exactly `cols` columns: see Run.cells. */
  readonly lines: readonly (readonly Run[])[];
  readonly cursor: Position;
  readonly insertMode: boolean;
  readonly alarm: boolean;
  readonly title: string;
  /**
   * The active panel is a terminal. Keys that are shortcuts elsewhere, such as Ctrl+C
   * and Ctrl+Z, must then be sent as `control` events and Escape must not wait.
   */
  readonly rawKeys?: boolean;
}

export type NamedKey =
  | 'Enter' | 'Tab' | 'BackTab' | 'Escape' | 'Backspace' | 'Delete' | 'Insert'
  | 'Home' | 'End' | 'PageUp' | 'PageDown' | 'Up' | 'Down' | 'Left' | 'Right'
  | 'EraseEof'
  /** Ctrl with Left or Right: to the start of the previous or the next word of the line. */
  | 'WordLeft' | 'WordRight'
  /** Ctrl+0 and Ctrl+$: to the first or the last character of the line. */
  | 'LineStart' | 'LineEnd'
  /** Ctrl+G: to the first line of data; pressed twice quickly, to the last one. */
  | 'Top';

export type InputEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'key'; readonly key: NamedKey; readonly shift?: boolean }
  | { readonly type: 'function'; readonly number: number }
  | { readonly type: 'mouse'; readonly action: 'down' | 'drag'; readonly at: Position }
  | { readonly type: 'wheel'; readonly lines: number }
  | { readonly type: 'paste'; readonly text: string }
  /** Paste what is on the system clipboard, for front ends that do not read it themselves. */
  | { readonly type: 'pasteClipboard' }
  | { readonly type: 'edit'; readonly action: 'undo' | 'redo' | 'cut' | 'copy' | 'selectAll' }
  /** Ctrl with a small letter or one of `@[\\]^_`. Sent only while `rawKeys` is set. */
  | { readonly type: 'control'; readonly letter: string }
  | { readonly type: 'resize'; readonly rows: number; readonly cols: number };

const SAME = (a: Style, b: Style): boolean =>
  a.fg === b.fg && !!a.input === !!b.input && !!a.reverse === !!b.reverse && !!a.underline === !!b.underline;

/** What the screen shows for a single character. Only the display changes: the file's text is never touched. */
export function displayChar(ch: string): string {
  return ch >= ' ' && ch <= '~' ? ch : glyph(ch).text;
}

/** A mutable character grid that is turned into an immutable frame. */
export class Grid {
  /** One cluster for each column; the second column of a wide one is empty, as in Run.cells. */
  private readonly chars: string[][];
  private readonly styles: Style[][];

  constructor(readonly rows: number, readonly cols: number) {
    const blank: Style = { fg: 'blue' };
    this.chars = Array.from({ length: rows }, () => new Array<string>(cols).fill(' '));
    this.styles = Array.from({ length: rows }, () => new Array<Style>(cols).fill(blank));
  }

  put(row: number, col: number, text: string, style: Style): void {
    const chars = this.chars[row];
    const styles = this.styles[row];
    if (!chars || !styles) return;
    // Tabs reach to the tab stops of the text itself; the data area sends them already expanded.
    if (text.includes('\t')) text = expandTabs(text);
    if (isPlain(text)) {
      const first = Math.max(0, -col);
      const end = Math.min(text.length, this.cols - col);
      if (first >= end) return;
      this.freeEdges(chars, col + first, col + end);
      for (let i = first; i < end; i++) {
        chars[col + i] = displayChar(text.charAt(i));
        styles[col + i] = style;
      }
      return;
    }
    let at = col;
    eachGlyph(text, (shown) => {
      this.cell(row, at, shown, style);
      at += shown.width;
    });
  }

  /** Writes one cluster. When only half of a wide one is on the grid, that half is blank. */
  cell(row: number, col: number, shown: Pick<Glyph, 'text' | 'width'>, style: Style): void {
    const chars = this.chars[row];
    const styles = this.styles[row];
    const end = col + shown.width;
    if (!chars || !styles || end <= 0 || col >= this.cols) return;
    const whole = col >= 0 && end <= this.cols;
    this.freeEdges(chars, Math.max(0, col), Math.min(this.cols, end));
    for (let c = Math.max(0, col); c < Math.min(this.cols, end); c++) {
      chars[c] = !whole ? ' ' : c === col ? shown.text : '';
      styles[c] = style;
    }
  }

  /** Writing over one half of a wide character makes the other half blank. */
  private freeEdges(chars: string[], from: number, to: number): void {
    if (chars[from] === '') chars[from - 1] = ' ';
    if (chars[to] === '') chars[to] = ' ';
  }

  /** Writes an input field: the value padded to the field width, underscored so that an empty one can be seen too. */
  field(row: number, col: number, width: number, value: string, fg: Color): void {
    this.put(row, col, sliceColumns(value, 0, width), { fg, input: true, underline: true });
  }

  restyle(row: number, col: number, length: number, change: (s: Style) => Style): void {
    const styles = this.styles[row];
    const chars = this.chars[row];
    if (!styles || !chars || length <= 0) return;
    let first = Math.max(0, col);
    let end = Math.min(this.cols, col + length);
    // Both halves of a wide character always look the same.
    if (first < end && chars[first] === '') first--;
    if (first < end && chars[end] === '') end++;
    for (let c = first; c < end; c++) {
      const s = styles[c];
      if (s) styles[c] = change(s);
    }
  }

  text(row: number): string {
    return (this.chars[row] ?? []).join('');
  }

  frame(cursor: Position, title: string, extra: { insertMode?: boolean; alarm?: boolean } = {}): ScreenFrame {
    const lines = this.chars.map((chars, r) => {
      const runs: Run[] = [];
      const styles = this.styles[r] ?? [];
      let start = 0;
      for (let c = 1; c <= chars.length; c++) {
        const a = styles[start];
        const b = styles[c];
        if (a && (c === chars.length || !b || !SAME(a, b))) {
          const cells = chars.slice(start, c);
          const run: Run = { text: cells.join(''), fg: a.fg, input: !!a.input, reverse: !!a.reverse, ...(a.underline ? { underline: true } : {}) };
          runs.push(cells.every((cell) => cell.length === 1) ? run : { ...run, cells });
          start = c;
        }
      }
      return runs;
    });
    return {
      rows: this.rows, cols: this.cols, lines, title,
      cursor: {
        row: Math.max(0, Math.min(this.rows - 1, cursor.row)),
        col: Math.max(0, Math.min(this.cols - 1, cursor.col)),
      },
      insertMode: extra.insertMode ?? true, alarm: extra.alarm ?? false,
    };
  }
}

export function frameText(frame: ScreenFrame): string[] {
  return frame.lines.map((runs) => runs.map((r) => r.text).join('').trimEnd());
}

/** Short messages are in upper case, as in ISPF, except strings in quotes, whose case matters. */
export function messageText(short: string): string {
  return short.replace(/'[^']*'|[^']+/g, (part) => (part.startsWith("'") ? part : part.toUpperCase()));
}
