import { displayChar, type Position, type ScreenFrame, type Theme } from '@ispf/core';
import { sgr, type ColorLevel } from './color.ts';

export interface RendererOptions {
  readonly color: ColorLevel;
  /** The linux console knows neither window titles nor the usual cursor shapes. */
  readonly linuxConsole?: boolean;
}

/** Characters that displayChar lets through but that terminals draw with no or two columns. */
const WRONG_WIDTH = /^[\p{Emoji_Presentation}\u06de\u1160-\u11ff\u2329\u232a\u2630-\u2637\u268a-\u268f\ua960-\ua97c\ud7b0-\ud7ff\uffe0-\uffe6]$/u;

/**
 * The last guard before the terminal: exactly one printable, one-column
 * character. File text must never be able to send a control sequence.
 */
export function safeChar(ch: string): string {
  if (ch >= ' ' && ch <= '~') return ch;
  const shown = displayChar(ch);
  if (/^[\p{C}\p{M}]$/u.test(shown)) return '.';
  if (/^\p{Z}$/u.test(shown)) return ' ';
  return WRONG_WIDTH.test(shown) ? '▯' : shown;
}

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
        for (let i = 0; i < run.text.length; i++, col++) {
          if (col < 0 || col >= cols) continue;
          chars[r * cols + col] = safeChar(run.text.charAt(i));
          styles[r * cols + col] = style;
        }
      }
    }

    let cells = full ? `${blank}\x1b[2J` : '';
    let style = full ? blank : '';
    let next = -1;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i] ?? ' ';
      const wanted = styles[i] ?? blank;
      if (!full && ch === this.chars[i] && wanted === this.styles[i]) continue;
      if (i !== next) cells += `\x1b[${Math.floor(i / cols) + 1};${(i % cols) + 1}H`;
      if (wanted !== style) cells += style = wanted;
      cells += ch;
      // Terminals disagree about the width of some symbols, so after any
      // non-ASCII character the next cell gets an explicit position.
      next = ch <= '~' && (i + 1) % cols !== 0 ? i + 1 : -1;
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
    return `\x1b]2;${Array.from(title, safeChar).join('')}\x07`;
  }
}
