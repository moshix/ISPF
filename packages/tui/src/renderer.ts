import { displayChar, eachGlyph, glyph, type Position, type ScreenFrame, type Theme } from '@ispf/core';
import { sgr, type ColorLevel } from './color.ts';

export interface RendererOptions {
  readonly color: ColorLevel;
  /** The linux console knows neither window titles nor the usual cursor shapes. */
  readonly linuxConsole?: boolean;
}

/**
 * The last guard before the terminal: one printable character. File text must never be
 * able to send a control sequence.
 */
export function safeChar(ch: string): string {
  if (ch >= ' ' && ch <= '~') return ch;
  return displayChar(ch);
}

/**
 * The same guard for the content of a column, which can be a whole cluster. `next` is the
 * column after it: only there can the second half of a wide character be, and a
 * character of any other width would move the rest of the row.
 */
function safeCell(cell: string, next: string | undefined): string {
  if (cell.length === 1 && cell >= ' ' && cell <= '~') return cell;
  const shown = glyph(cell);
  return shown.width === (next === '' ? 2 : 1) ? shown.text : '▯';
}

/** Wide symbols, some of them only since Unicode 16, that older terminals draw in one column. */
const NEWLY_WIDE = /^[\u2300-\u2bff\u4dc0-\u4dff]$/;

/** Text from outside, such as a file name in an error, without anything that could control the terminal. */
export function cleanText(text: string, keepLines = false): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => (keepLines && ch === '\n' ? ch : '?'));
}

/** First visible row or column, moved only as far as the cursor requires. */
function scrollTo(first: number, cursor: number, size: number, total: number): number {
  const low = Math.max(0, cursor - size + 1);
  return Math.max(0, Math.min(Math.max(low, Math.min(first, cursor)), total - size));
}

/** Turns frames into the ANSI output that changes the previous screen into the new one. */
export class Renderer {
  private rows = 0;
  private cols = 0;
  private chars: string[] = [];
  private styles: string[] = [];
  private theme: Theme | undefined;
  private title: string | undefined;
  private tail = '';
  private top = 0;
  private left = 0;
  private frameSize = { rows: 0, cols: 0 };

  constructor(private readonly options: RendererOptions) {}

  /** The terminal content is unknown: the next render draws everything. */
  invalidate(): void {
    this.rows = 0;
    this.title = undefined;
  }

  /** The frame position shown at a terminal position, or undefined outside the frame. */
  framePosition(at: Position): Position | undefined {
    const row = at.row + this.top;
    const col = at.col + this.left;
    return row < this.frameSize.rows && col < this.frameSize.cols ? { row, col } : undefined;
  }

  /** Returns an empty string when nothing changed. */
  render(frame: ScreenFrame, theme: Theme, rows: number, cols: number): string {
    this.top = scrollTo(this.top, frame.cursor.row, rows, frame.rows);
    this.left = scrollTo(this.left, frame.cursor.col, cols, frame.cols);
    this.frameSize = { rows: frame.rows, cols: frame.cols };

    const full = rows !== this.rows || cols !== this.cols || theme !== this.theme;
    const blank = sgr(theme, { fg: 'blue' }, this.options.color);
    const chars = new Array<string>(rows * cols).fill(' ');
    const styles = new Array<string>(rows * cols).fill(blank);
    for (let r = 0; r < Math.min(rows, frame.rows - this.top); r++) {
      let col = -this.left;
      for (const run of frame.lines[r + this.top] ?? []) {
        const style = sgr(theme, run, this.options.color);
        const length = run.cells?.length ?? run.text.length;
        for (let i = 0; i < length; i++, col++) {
          if (col < 0 || col >= cols) continue;
          const cell = run.cells ? run.cells[i] ?? ' ' : run.text.charAt(i);
          const at = r * cols + col;
          styles[at] = style;
          // The second half of a wide character stays empty. Without its first half, which
          // can be left of the visible part, it is blank, and so is a first half at the edge.
          if (cell === '') chars[at] = col > 0 && glyph(chars[at - 1] ?? '').width === 2 ? '' : ' ';
          else chars[at] = run.cells?.[i + 1] === '' && col + 1 === cols ? ' ' : safeCell(cell, run.cells?.[i + 1]);
        }
      }
    }

    let cells = full ? `${blank}\x1b[2J` : '';
    let style = full ? blank : '';
    let next = -1;
    // Cells before this one are drawn again although they are the same.
    let again = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i] ?? ' ';
      const wanted = styles[i] ?? blank;
      // The terminal draws the second half of a wide character together with the first one.
      // A change of one half always changes the other half too, so none can be left behind.
      if (ch === '') continue;
      if (!full && i >= again && ch === this.chars[i] && wanted === this.styles[i]) continue;
      if (i !== next) cells += `\x1b[${Math.floor(i / cols) + 1};${(i % cols) + 1}H`;
      if (wanted !== style) cells += style = wanted;
      if (ch.length > 1 || (ch > '~' && NEWLY_WIDE.test(ch))) {
        // Terminals disagree about clusters of several code points. One that draws such a
        // cluster too narrow must not leave the old second column, so both are erased first.
        if (chars[i + 1] === '') cells += `  \x1b[${Math.floor(i / cols) + 1};${(i % cols) + 1}H`;
        // One that does not join it draws over the cells after it, so those are drawn again.
        again = Math.max(again, Math.min(i + glyph(ch).reach, (Math.floor(i / cols) + 1) * cols));
      }
      cells += ch;
      // Terminals disagree about the width of some symbols, so after any
      // non-ASCII character the next cell gets an explicit position.
      next = ch.length === 1 && ch <= '~' && (i + 1) % cols !== 0 ? i + 1 : -1;
    }

    const tail = this.cursor(frame);
    const title = this.titleSequence(frame.title);
    const changed = cells !== '' || tail !== this.tail || title !== '';
    Object.assign(this, { rows, cols, chars, styles, theme, tail });
    if (!changed) return '';
    if (!cells) return title + tail;
    return this.options.linuxConsole
      ? `\x1b[?25l${cells}${tail}\x1b[?25h`
      : `\x1b[?2026h\x1b[?25l${title}${cells}${tail}\x1b[?25h\x1b[?2026l`;
  }

  private cursor(frame: ScreenFrame): string {
    const shape = this.options.linuxConsole
      ? (frame.insertMode ? '\x1b[?0c' : '\x1b[?8c')
      : (frame.insertMode ? '\x1b[6 q' : '\x1b[2 q');
    return `${shape}\x1b[${frame.cursor.row - this.top + 1};${frame.cursor.col - this.left + 1}H`;
  }

  private titleSequence(title: string): string {
    if (title === this.title || this.options.linuxConsole) return '';
    this.title = title;
    let shown = '';
    eachGlyph(title, (part) => { shown += part.text; });
    return `\x1b]2;${shown}\x07`;
  }
}
