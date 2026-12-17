import type { Grid, Style } from './frame.ts';
import { eachCluster, keepStart, padColumns, sliceColumns, textColumns } from './width.ts';

/** The smallest screen that is laid out. A smaller window shows a part of it. */
export const MIN_ROWS = 4;
export const MIN_COLS = 20;

const WHITE: Style = { fg: 'white' };

/** Breaks one line at blanks into rows of at most `width` columns. Longer words are cut. */
export function wrapLine(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = '';
  let used = 0;
  /** Length of `row` up to its last blank; 0 while it has only its indentation or one word. */
  let wordAt = 0;
  eachCluster(text, (cluster, columns) => {
    if (used + columns > width && row) {
      if (cluster === ' ') {
        rows.push(row);
        [row, used, wordAt] = ['', 0, 0];
        return;
      }
      const word = wordAt ? row.slice(wordAt) : '';
      rows.push(wordAt ? row.slice(0, wordAt).trimEnd() : row);
      [row, used, wordAt] = [word, textColumns(word), 0];
    }
    // Only the first row keeps the indentation.
    if (cluster === ' ' && !row && rows.length) return;
    row += cluster;
    used += columns;
    if (cluster === ' ' && row.trim()) wordAt = row.length;
  });
  if (row || !rows.length) rows.push(row);
  return rows;
}

/** The first text that fits, for texts with a longer and a shorter form. The last one is cut when it has to be. */
export function fitting(texts: readonly string[], width: number): string {
  return texts.find((t) => textColumns(t) <= width) ?? keepStart(texts.at(-1) ?? '', Math.max(0, width));
}

/** Where the command line has its fields. A very narrow screen has no field for SCROLL. */
export interface CommandLine {
  /** First column and columns of the command field. */
  readonly col: number;
  readonly width: number;
  /** First column of the scroll amount, which has four columns. */
  readonly scroll?: number;
}

/** A command field with fewer columns gives way to shorter labels. */
const LEAST_COMMAND = 20;
const LONG_LABEL = 'COMMAND ===>';
const SHORT_LABEL = '===>';

/** Draws the labels of the command line, the longest for which the command keeps enough room. */
export function drawCommandLine(g: Grid): CommandLine {
  const scroll = g.cols - 5;
  for (const [label, scrollLabel] of [[LONG_LABEL, 'SCROLL ===>'], [LONG_LABEL, 'SCR>'], [SHORT_LABEL, 'SCR>']] as const) {
    const at = scroll - scrollLabel.length - 1;
    const col = label.length + 2;
    const width = at - col - 1;
    if (width < LEAST_COMMAND) continue;
    g.put(1, 1, label, WHITE);
    g.put(1, at, scrollLabel, WHITE);
    return { col, width, scroll };
  }
  g.put(1, 1, SHORT_LABEL, WHITE);
  const col = SHORT_LABEL.length + 2;
  return { col, width: Math.max(1, g.cols - col - 1) };
}

/** Columns for a short message: enough for nearly all, and the name of the file stays visible next to it. */
export const messageWidth = (cols: number): number => Math.max(1, Math.min(cols - 2, Math.max(36, cols - 40)));

/** The parts of a title row such as `EDIT ---- name ------- COLUMNS 001 072`. */
export interface TitleRow {
  readonly kind: string;
  /** The line between the kind and the name. */
  readonly dashes: string;
  /** The name in at most so many columns. Not set: the title has only its kind. */
  readonly name?: (width: number) => string;
  /** A message for the right corner. It has priority over everything else. */
  readonly message?: string;
  /** What is there without a message, the longest form first. */
  readonly tails: readonly string[];
}

/** Columns that a name should have before the rest of the row gets more than its shortest form. */
const USEFUL_NAME = 16;

/** Draws the title of a file or a list: what it is on the left, a message or the position on the right. */
export function drawTitleRow(g: Grid, { kind, dashes, name, message, tails }: TitleRow): void {
  const full = name?.(Infinity) ?? '';
  const wanted = kind.length + (full ? Math.min(textColumns(full), USEFUL_NAME) + 4 : 0);
  /** Columns from column 1 to the blank before the right part. */
  const roomFor = (tail: string): number => g.cols - textColumns(tail) - 3;
  const tail = message ? keepStart(message, messageWidth(g.cols)) : tails.find((t) => roomFor(t) >= wanted) ?? tails.at(-1) ?? '';
  const room = roomFor(tail);
  const line = [` ${dashes} `, ' - '].find((l) => room - kind.length - l.length - 1 >= Math.min(textColumns(full), USEFUL_NAME)) ?? ' - ';
  const space = room - kind.length - line.length - 1;
  const left = full && space >= Math.min(4, textColumns(full)) ? `${kind}${line}${name?.(space) ?? ''} ` : room >= kind.length ? `${kind} ` : '';
  if (room > 0) g.put(0, 1, sliceColumns(left, 0, room, '-'), WHITE);
  g.put(0, g.cols - textColumns(tail) - 1, tail, WHITE);
}

/**
 * The long form of a message, which HELP shows below the command line. It takes as many rows
 * as it needs. When it is longer than the screen, HELP goes on to its next part.
 */
export class LongText {
  private page = -1;
  private pages = 1;
  /** Rows that it took on the last screen. */
  private height = 0;

  get shown(): boolean {
    return this.page >= 0;
  }

  hide(): void {
    this.page = -1;
    this.pages = 1;
    this.height = 0;
  }

  /** Shows the text or its next part. False when no part is left. */
  next(): boolean {
    if (this.page + 1 >= this.pages) return false;
    this.page++;
    return true;
  }

  /** Typing needs to be seen, so the text goes away when it covers the row of the cursor. */
  hideOver(row: number): void {
    if (this.shown && row >= FIRST_LONG_ROW && row < FIRST_LONG_ROW + this.height) this.hide();
  }

  draw(g: Grid, text: string): void {
    if (!this.shown) return;
    const height = Math.max(1, g.rows - FIRST_LONG_ROW);
    let rows = wrapLine(text, g.cols - 1);
    // A text of several parts needs a column for the sign that there is more.
    if (rows.length > height) rows = wrapLine(text, g.cols - 3);
    this.pages = Math.ceil(rows.length / height);
    this.page = Math.min(this.page, this.pages - 1);
    const part = rows.slice(this.page * height, (this.page + 1) * height);
    this.height = part.length;
    part.forEach((row, i) => g.put(FIRST_LONG_ROW + i, 1, padColumns(row, g.cols - 1), WHITE));
    if (this.page < this.pages - 1) g.put(FIRST_LONG_ROW + part.length - 1, g.cols - 1, '+', WHITE);
  }
}

const FIRST_LONG_ROW = 2;
