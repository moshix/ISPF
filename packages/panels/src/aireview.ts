import { columnMap, eachCluster, textColumns, type Message } from '@ispf/core';
import { markLine, type Piece } from './aimarks.ts';
import type { AiScope, AiSelection } from './aiselection.ts';

/** What the user must look at before it is sent. */
export interface Review {
  readonly scope: AiScope;
  /** Ids of the picked lines that are new or changed. */
  readonly changed: ReadonlySet<number>;
  /** Since when all rows that were seen are known: the newest one came to the screen of the active part then. */
  drawn: number | undefined;
  /** Another key than Enter was pressed since then, so Enter is not a key that is held down. */
  touched: boolean;
  /** The rows of the picked lines, made for a window of `cols` columns. */
  cols: number;
  rows: readonly ReviewRow[];
  /** Number of rows that must be seen, and the ones that were on the screen. */
  total: number;
  readonly seen: Set<number>;
  /** The message that asks to look, while it is the newest one. */
  message: Message | undefined;
}

/** A row of the list of picked lines. */
export interface ReviewRow {
  readonly text: string;
  readonly changed: boolean;
  /** The first row of its line. */
  readonly first: boolean;
  /** First column and length of marks for characters that cannot be seen. */
  readonly marks: readonly (readonly [number, number])[];
}

const MIN_TEXT = 8;

/** Cuts a line to `width` columns, and tells that, and where there is room how many, characters are missing. */
function shorten(pieces: readonly Piece[], width: number): { text: string; marks: [number, number][] } {
  const whole = pieces.map((p) => p.text).join('');
  const cut = textColumns(whole) > width;
  let rest = '';
  let room = width;
  if (cut) {
    // The count gets shorter when more fits, so the longest one decides the room. A narrow window only shows a plus.
    const longest = ` (+${whole.length})`.length;
    const counts = width - longest >= MIN_TEXT;
    room = width - (counts ? longest : 1);
    rest = counts ? ` (+${whole.length - columnMap(whole).toIndex(room)})` : '+';
  }
  let text = '';
  let used = 0;
  const marks: [number, number][] = [];
  for (const piece of pieces) {
    eachCluster(piece.text, (cluster, columns) => {
      if (used + columns > room) { used = Infinity; return; }
      if (piece.mark) marks.push([used, columns]);
      text += cluster;
      used += columns;
    });
  }
  return { text: text + rest, marks };
}

/** Cuts a line of the file every `width` columns, and tells which columns are marks. */
export function cutLine(pieces: readonly Piece[], width: number): { text: string; marks: [number, number][] }[] {
  let [text, used] = ['', 0];
  let marks: [number, number][] = [];
  const rows: { text: string; marks: [number, number][] }[] = [];
  for (const piece of pieces) {
    eachCluster(piece.text, (cluster, columns) => {
      if (text && used + columns > width) { rows.push({ text, marks }); [text, used, marks] = ['', 0, []]; }
      const last = marks.at(-1);
      if (piece.mark && last && last[0] + last[1] === used) last[1] += columns;
      else if (piece.mark) marks.push([used, columns]);
      text += cluster;
      used += columns;
    });
  }
  rows.push({ text, marks });
  return rows;
}

/**
 * The rows of the picked lines. A star marks those that are not as they were when the user last
 * saw them as picked. They are complete, because text that came from another line can be anywhere
 * in them. The others are known and have one row.
 */
export function reviewRows(selection: AiSelection, changed: ReadonlySet<number>, width: number): ReviewRow[] {
  return selection.lines.flatMap(({ id, number, text, hidden }) => {
    const other = changed.has(id);
    const start = ` ${other ? '*' : ' '}${String(number).padStart(6, '0')}${hidden ? ' X' : '  '} `;
    const room = Math.max(MIN_TEXT, width - start.length - 1);
    const parts = other ? cutLine(markLine(text), room) : [shorten(markLine(text), room)];
    return parts.map((part, i) => ({
      // A row that goes on has the star too, but no number.
      text: (i ? (other ? ' *' : '').padEnd(start.length) : start) + part.text,
      changed: other, first: !i, marks: part.marks.map(([col, length]) => [start.length + col, length] as const),
    }));
  });
}

/** True when the question would send the same as the one that the user looked at. */
export const sameScope = (a: AiScope, b: AiScope): boolean => a.text === b.text && a.selection?.mark === b.selection?.mark;
