import type { ScreenFrame } from '@ispf/core';
import { FormScreen, type FormSpec, type Navigator } from '../screen.ts';

/** What options 4 and 8 of Dialog Test need besides the usual panels. */

/**
 * A panel whose texts change while it is open, such as the current row of a table. A FormScreen asks
 * for its rows only when the window has another size. So this one is laid out for another width first
 * whenever `stamp` gives something new; nobody sees that frame, and all fields keep their contents.
 */
export class LiveForm extends FormScreen {
  private last: string;

  constructor(spec: FormSpec, nav: Navigator, private readonly stamp: () => string) {
    super(spec, nav);
    this.last = stamp();
  }

  override render(rows: number, cols: number, sign = true): ScreenFrame {
    const now = this.stamp();
    if (now !== this.last) {
      this.last = now;
      super.render(rows, cols + 1, sign);
    }
    return super.render(rows, cols, sign);
  }
}

/** The navigator of a panel, with another way to handle commands. The rest changes nothing. */
export function intercept(nav: Navigator, command: (text: string) => Promise<boolean>): Navigator {
  return {
    keyCommand: nav.keyCommand, command,
    back: (message) => nav.back(message), push: (screen) => nav.push(screen), isTop: (screen) => nav.isTop(screen),
    get measuring() { return nav.measuring; },
    get cropped() { return nav.cropped; },
    get tooSmall() { return nav.tooSmall; },
  };
}

/** The first word of a command in upper case, and what follows it. */
export function splitCommand(text: string): { readonly verb: string; readonly operand: string } {
  const m = /^\s*(\S*)\s*([^]*)$/.exec(text);
  return { verb: (m?.[1] ?? '').toUpperCase(), operand: (m?.[2] ?? '').trim() };
}
