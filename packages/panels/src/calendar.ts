import type { Grid } from '@ispf/core';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = 'Su Mo Tu We Th Fr Sa';
const WIDTH = WEEKDAYS.length;
/** Empty columns between the calendar and the right border of the window. */
const MARGIN = 2;
/** The month, the weekdays, up to six weeks and the day of the year. Always reserved in full, so that scrolling through the months does not move it. */
const HEIGHT = 9;
const DAY_MS = 86_400_000;

/** Days since 1 January, which is day 1. In UTC, because a day with a clock change has 23 or 25 hours. */
export function dayOfYear(date: Date): number {
  return (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / DAY_MS + 1;
}

/** The weeks of a month as rows of day numbers, from Sunday to Saturday. 0 is a day of another month. */
export function monthWeeks(year: number, month: number): number[][] {
  const blanks = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  return Array.from({ length: Math.ceil((blanks + days) / 7) }, (_, week) => Array.from({ length: 7 }, (_, i) => {
    const day = week * 7 + i + 1 - blanks;
    return day >= 1 && day <= days ? day : 0;
  }));
}

/** A calendar in the free area at the right of a menu. LEFT (F10) and RIGHT (F11) go to other months. */
export class Calendar {
  /** The month that is shown, counted from the current one. */
  private offset = 0;
  private shown = false;

  /** `reverse` tells whether today needs more than its color to be seen. */
  constructor(private readonly enabled: () => boolean, private readonly options: { readonly now?: () => Date; readonly reverse?: () => boolean } = {}) {}

  /** True when the command was for the calendar. Without a visible calendar the keys do what they do elsewhere. */
  command(text: string): boolean {
    const step = { LEFT: -1, RIGHT: 1 }[text.trim().toUpperCase()];
    if (!step || !this.shown) return false;
    this.offset += step;
    return true;
  }

  /** Draws it into the first free area below row `from`. Nothing is drawn when the window has no room for it. A `measuring` frame is not shown to the user. */
  draw(g: Grid, from: number, measuring = false): void {
    const col = g.cols - WIDTH - MARGIN;
    const row = this.enabled() && col >= 0 ? this.freeRow(g, from, col) : undefined;
    if (!measuring) this.shown = row !== undefined;
    if (row === undefined) return;
    const today = this.options.now?.() ?? new Date();
    const reverse = this.options.reverse?.() ?? false;
    // Day 1, because 31 January plus one month would be in March.
    const first = new Date(today.getFullYear(), today.getMonth() + this.offset, 1);
    const title = `${MONTHS[first.getMonth()]}   ${first.getFullYear()}`;
    g.put(row, col + Math.ceil((WIDTH - title.length) / 2), title, { fg: 'blue' });
    g.put(row + 1, col, WEEKDAYS, { fg: 'green' });
    monthWeeks(first.getFullYear(), first.getMonth()).forEach((week, w) => week.forEach((day, i) => {
      const isToday = this.offset === 0 && day === today.getDate();
      if (day) g.put(row + 2 + w, col + i * 3, String(day).padStart(2), { fg: isToday ? 'red' : 'white', reverse: isToday && reverse });
    }));
    // The day of today, also below another month.
    const last = row + 2 + monthWeeks(first.getFullYear(), first.getMonth()).length;
    g.put(last, col + 3, 'Day of year', { fg: 'blue' });
    g.put(last, col + 15, String(dayOfYear(today)), { fg: 'turquoise' });
  }

  /** The first row with enough empty rows below it, one empty row above it and an empty column beside it. */
  private freeRow(g: Grid, from: number, col: number): number | undefined {
    let empty = 0;
    for (let row = from; row < g.rows; row++) {
      empty = g.text(row).slice(Math.max(0, col - 1)).trim() ? 0 : empty + 1;
      if (empty === HEIGHT + 1) return row - HEIGHT + 1;
    }
    return undefined;
  }
}
