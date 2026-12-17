import type { Run } from '@ispf/core';

/** Sizes and positions, kept apart from the window code so that they can be tested. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Makes a window small enough for the free part of a display and moves it inside. */
export function placeIn(area: Box, wanted: Box): Box {
  const width = Math.min(wanted.width, area.width);
  const height = Math.min(wanted.height, area.height);
  const inside = (at: number, start: number, room: number): number => Math.round(Math.max(start, Math.min(at, start + room)));
  return { x: inside(wanted.x, area.x, area.width - width), y: inside(wanted.y, area.y, area.height - height), width, height };
}

export const DEFAULT_SIZE = 15;
export const clampSize = (size: number): number => Math.min(40, Math.max(7, size));

/**
 * The text size after a key or menu command. `drawn` is smaller than the chosen
 * size when the window has no room for it. Larger then changes nothing, and
 * Smaller starts from what the user sees, so that every step is visible.
 */
export function nextSize(chosen: number, drawn: number, how: 'in' | 'out' | 'reset'): number {
  if (how === 'reset') return DEFAULT_SIZE;
  if (how === 'in') return drawn < chosen ? chosen : clampSize(chosen + 1);
  return clampSize(Math.min(chosen, Math.ceil(drawn)) - 1);
}

/** A part of a row that is drawn in a box of its own, `cols` columns wide. */
export interface Piece {
  readonly text: string;
  readonly cols: number;
  /** One character whose width in the font is not exactly one column. */
  readonly alone: boolean;
}

/**
 * Splits a run so that every character with an unusual width stands alone. The second
 * column of a wide character is an empty cell: see Run.cells.
 */
export function segments(run: Pick<Run, 'text' | 'cells'>, isNormal: (ch: string) => boolean): Piece[] {
  if (!run.cells && /^[ -~]*$/.test(run.text)) return run.text ? [{ text: run.text, cols: run.text.length, alone: false }] : [];
  const cells = run.cells ?? run.text.split('');
  const out: Piece[] = [];
  let normal = '';
  const flush = (): void => {
    if (normal) out.push({ text: normal, cols: normal.length, alone: false });
    normal = '';
  };
  cells.forEach((cell, i) => {
    const wide = cells[i + 1] === '';
    if (cell === '') return;
    if (!wide && cell.length === 1 && isNormal(cell)) { normal += cell; return; }
    flush();
    out.push({ text: cell, cols: wide ? 2 : 1, alone: true });
  });
  flush();
  return out;
}
