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

/** Splits text so that every character with an unusual width stands alone. */
export function segments(text: string, isNormal: (ch: string) => boolean): string[] {
  if (/^[ -~]*$/.test(text)) return text ? [text] : [];
  const out: string[] = [];
  let normal = '';
  for (const ch of text) {
    if (isNormal(ch)) { normal += ch; continue; }
    if (normal) out.push(normal);
    out.push(ch);
    normal = '';
  }
  if (normal) out.push(normal);
  return out;
}
