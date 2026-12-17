/**
 * TE, text entry: the user types one long piece of text into a free area below a line. It
 * wraps over the rows of the area as on a typewriter, and Enter flows it into lines.
 *
 * The text is kept as one string, never as rows, so that a window of another width only shows
 * it wrapped differently and nothing is lost. A line break in it ("\n") is where the user moved
 * the cursor to a row below the end of the text: the text after it does not join the text before.
 */
import { flow, type Bounds } from './text.ts';
import { columnMap, eachCluster, padColumns, textColumns } from './width.ts';

export interface EntryRow {
  /** String indexes of the row in the text: `end` is exclusive. */
  readonly start: number;
  readonly end: number;
  /** Screen columns that the row uses. */
  readonly columns: number;
  /** The last row of its piece: a line break or the end of the text follows it. */
  readonly last: boolean;
}

export interface EntryPlace {
  readonly row: number;
  readonly col: number;
}

/**
 * The rows of the text in an area `width` columns wide. A wide character that does not fit at
 * the end of a row goes to the next one, so its row has one column less. Every piece has at
 * least one row, also an empty one.
 */
export function entryRows(text: string, width: number): EntryRow[] {
  const rows: EntryRow[] = [];
  let start = 0;
  for (const piece of text.split('\n')) {
    let rowStart = start;
    let used = 0;
    let at = start;
    eachCluster(piece, (cluster, columns) => {
      if (used > 0 && used + columns > width) {
        rows.push({ start: rowStart, end: at, columns: used, last: false });
        rowStart = at;
        used = 0;
      }
      used += columns;
      at += cluster.length;
    });
    rows.push({ start: rowStart, end: at, columns: used, last: true });
    // The line break itself belongs to no row.
    start = at + 1;
  }
  return rows;
}

/**
 * Row and column of a string index. An index at the end of a full row that goes on is the
 * start of the next row; at the end of a piece it is after the last character of its row.
 */
export function placeOf(text: string, rows: readonly EntryRow[], index: number): EntryPlace {
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    if (index >= row.start && (index < row.end || (index === row.end && row.last))) {
      return { row: r, col: textColumns(text.slice(row.start, index)) };
    }
  }
  const last = rows.length - 1;
  return { row: last, col: rows[last]?.columns ?? 0 };
}

/**
 * String index at a row and column of the area, or undefined for a place after the end of a
 * piece, where typing first has to add blanks or a line break. A column in the second half
 * of a wide character is that character.
 */
export function indexAt(text: string, rows: readonly EntryRow[], place: EntryPlace): number | undefined {
  const row = rows[place.row];
  if (!row) return undefined;
  if (place.col >= row.columns) {
    // A row that goes on has nothing after its end but the gap of a wide character.
    if (!row.last || place.col === row.columns) return row.end;
    return undefined;
  }
  return row.start + columnMap(text.slice(row.start, row.end)).toIndex(place.col);
}

/**
 * Makes a place after the end of a piece real: blanks up to the column, and line breaks for
 * rows below the text. Returns the new text and the index at the place.
 */
export function reach(text: string, rows: readonly EntryRow[], place: EntryPlace): { text: string; index: number } {
  const row = rows[place.row];
  if (row) {
    // After the end of a piece: blanks to the column, in front of the line break that follows.
    const blanks = ' '.repeat(Math.max(0, place.col - row.columns));
    return { text: text.slice(0, row.end) + blanks + text.slice(row.end), index: row.end + blanks.length };
  }
  const breaks = '\n'.repeat(place.row - rows.length + 1);
  const blanks = ' '.repeat(place.col);
  return { text: text + breaks + blanks, index: text.length + breaks.length + blanks.length };
}

/**
 * The lines that the text becomes. Each piece is flowed on its own, like TF, between the left
 * bound and `right`: blanks in it stay, and its indentation is kept. A blank piece between
 * two others is a blank line, which starts a new paragraph. Blank pieces at the start and
 * the end are only the unused area. Mask characters outside of the bounds are added.
 */
export function entryLines(text: string, b: Bounds, right: number, mask = ''): string[] {
  const pieces = text.split('\n').map((p) => p.trimEnd());
  let first = 0;
  let end = pieces.length;
  while (first < end && !pieces[first]) first++;
  while (end > first && !pieces[end - 1]) end--;
  // Typed text is all inside the bounds, so nothing of it is outside a right bound.
  const inside: Bounds = { left: b.left, right: Infinity };
  const lines: string[] = [];
  for (const piece of pieces.slice(first, end)) {
    if (!piece) lines.push('');
    else for (const line of flow([' '.repeat(b.left) + piece], right, inside)) lines.push(line);
  }
  return lines.map((line) => withMask(line.trimEnd(), b, mask));
}

/** Puts the characters of the mask that are outside of the bounds around a line. */
function withMask(line: string, b: Bounds, mask: string): string {
  const before = mask.slice(0, b.left);
  const after = b.right === Infinity ? '' : mask.slice(b.right);
  if (!before.trim() && !after.trim()) return line;
  const body = line.slice(b.left);
  const start = before.padEnd(b.left);
  if (!after.trim()) return start + body;
  return start + padColumns(body, b.right - b.left) + after;
}
