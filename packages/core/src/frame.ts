/** The only contract between the editor core and the two front ends. */
export type Color = 'white' | 'blue' | 'green' | 'red' | 'yellow' | 'pink' | 'turquoise';

export interface Style {
  readonly fg: Color;
  /** Input fields get a slightly lighter background, as in ISPF emulator themes. */
  readonly input?: boolean;
  readonly reverse?: boolean;
}

export interface Run extends Style {
  readonly text: string;
}

export interface Position {
  readonly row: number;
  readonly col: number;
}

export interface ScreenFrame {
  readonly rows: number;
  readonly cols: number;
  /** One list of styled runs per row. The text of each row is exactly `cols` long. */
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
  | 'EraseEof';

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
  a.fg === b.fg && !!a.input === !!b.input && !!a.reverse === !!b.reverse;

/**
 * Every column holds exactly one character. Control, combining, surrogate and
 * double-width characters would break the grid, so they are shown as a
 * placeholder. Only the display changes: the file's text is never touched.
 */
export function displayChar(ch: string): string {
  const c = ch.charCodeAt(0);
  if (c >= 0x20 && c < 0x7f) return ch;
  if (c === 9) return '»';
  if (c < 0xa0) return '.';
  if (c === 0xad || (c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e)) return '.';
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)) return '▯';
  if (c >= 0xd800 && c <= 0xfaff) return '▯';
  if (c >= 0xfe00 && c <= 0xfe6f) return '▯';
  if (c >= 0xff00 && c <= 0xff60) return '▯';
  return ch;
}

/** A mutable character grid that is turned into an immutable frame. */
export class Grid {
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
    for (let i = 0; i < text.length && col + i < this.cols; i++) {
      if (col + i < 0) continue;
      chars[col + i] = displayChar(text.charAt(i));
      styles[col + i] = style;
    }
  }

  /** Writes an input field: the value padded to the field width. */
  field(row: number, col: number, width: number, value: string, fg: Color): void {
    this.put(row, col, value.slice(0, width).padEnd(width), { fg, input: true });
  }

  restyle(row: number, col: number, length: number, change: (s: Style) => Style): void {
    const styles = this.styles[row];
    if (!styles) return;
    for (let c = Math.max(0, col); c < Math.min(this.cols, col + length); c++) {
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
          runs.push({ text: chars.slice(start, c).join(''), fg: a.fg, input: !!a.input, reverse: !!a.reverse });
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
