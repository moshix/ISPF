import { runCells, type InputEvent, type NamedKey, type Position, type ScreenFrame } from '@ispf/core';
import { nextField, type Screen } from './screen.ts';

const ARROWS: Partial<Record<NamedKey, readonly [rows: number, cols: number]>> = { Up: [-1, 0], Down: [1, 0], Left: [0, -1], Right: [0, 1] };
const ERASING: readonly NamedKey[] = ['Backspace', 'Delete', 'EraseEof'];

/** For each column of a row, whether it belongs to an input field. */
const inputColumns = (frame: ScreenFrame, row: number): boolean[] =>
  (frame.lines[row] ?? []).flatMap((run) => runCells(run).map(() => !!run.input));

const within = (frame: ScreenFrame, at: Position): boolean => at.row >= 0 && at.row < frame.rows && at.col >= 0 && at.col < frame.cols;

const clamped = (frame: ScreenFrame, at: Position): Position => ({ row: Math.min(at.row, frame.rows - 1), col: Math.min(at.col, frame.cols - 1) });

/**
 * Lets the cursor go to every row and column, as on a terminal, also where a panel has no
 * field. A panel knows only places in its own fields. So an arrow key goes to the panel first,
 * and when the panel has no place to go, the cursor moves by one cell and its position is kept
 * here. As soon as it reaches a field, a click there gives it back to the panel.
 */
export class FreeCursor {
  /** Positions in rows and columns of the panel's part of the window. A panel without one has the cursor itself. */
  private readonly places = new WeakMap<Screen, Position>();
  /** The panel in which something was just typed outside of its fields. */
  private refused: Screen | undefined;

  /** `draw` makes the frame of the panel with the cursor where the panel has it. */
  constructor(private readonly draw: (screen: Screen) => ScreenFrame) {}

  release(screen: Screen): void {
    this.places.delete(screen);
  }

  /** The cursor comes from another part of the window. */
  async enter(screen: Screen, at: Position): Promise<void> {
    this.release(screen);
    if (screen.ownsKeys) return;
    if (screen.spot === undefined) {
      if (screen.cursorTo) screen.cursorTo(at);
      else await screen.handle({ type: 'mouse', action: 'down', at });
    } else await this.land(screen, at, true);
  }

  /** True when the cursor is at a place that the user chose outside of the fields. */
  has(screen: Screen): boolean {
    return screen.spot !== undefined && this.places.has(screen);
  }

  /** Puts the cursor at a place outside of the fields. */
  put(screen: Screen, at: Position): void {
    this.places.set(screen, at);
  }

  /** For a panel whose first row moves in the window. */
  shift(screen: Screen, rows: number): void {
    const place = this.places.get(screen);
    if (place) this.places.set(screen, { row: Math.max(0, place.row + rows), col: place.col });
  }

  /** The frame of a panel with the cursor where the user sees it. */
  show(screen: Screen, frame: ScreenFrame): ScreenFrame {
    const place = screen.spot === undefined ? undefined : this.places.get(screen);
    // The window can have become smaller since the cursor was moved.
    return place ? { ...frame, cursor: clamped(frame, place), alarm: frame.alarm || this.refused === screen } : frame;
  }

  /** Handles an event for the panel. `keeps` is set for commands that need the place after them, such as SPLIT. */
  async handle(screen: Screen, event: InputEvent, keeps: boolean): Promise<void> {
    this.refused = undefined;
    const before = screen.spot;
    // For example a running program, which has all keys and its own cursor.
    if (before === undefined) this.release(screen);
    const free = this.places.has(screen);

    if (before !== undefined && event.type === 'mouse' && event.action === 'down') {
      this.release(screen);
      await screen.handle(event);
      // The panel takes the nearest field of the row. In a row without one the cursor goes to the click itself.
      // A row without text, such as TOP OF DATA, has one only for line commands, so there it goes to the click too.
      if (screen.spot === undefined) return;
      const { cursor } = this.draw(screen);
      if (cursor.row !== event.at.row || (screen.cursorPlace?.textless && event.at.col > cursor.col)) this.places.set(screen, event.at);
      return;
    }

    const arrow = event.type === 'key' ? ARROWS[event.key] : undefined;
    if (before !== undefined && arrow && event.type === 'key') {
      // With Shift the arrows select text, which only the panel can do.
      if (event.shift) this.release(screen);
      const start = free ? undefined : screen.cursorPlace;
      if (!free || event.shift) await screen.handle(event);
      if (event.shift) return;
      if (screen.spot !== before) {
        // The cursor keeps its column also where the row has no text for it, as at the end of a file.
        const now = arrow[0] ? screen.cursorPlace : undefined;
        if (start && now && now.col !== start.col && (now.textless || this.jumpedRight(screen, start, now))) this.places.set(screen, { row: now.row, col: start.col });
        return;
      }
      await this.step(screen, arrow[0], arrow[1]);
      return;
    }

    if (!free) { await screen.handle(event); return; }

    switch (event.type) {
      case 'text': case 'paste': break;
      case 'function': await this.handleThenRelease(screen, event, keeps); return;
      case 'key':
        if (event.key === 'Enter') { await this.handleThenRelease(screen, event, keeps); return; }
        if (event.key === 'Tab' || event.key === 'BackTab') { await this.tab(screen, event); return; }
        if (ERASING.includes(event.key)) break;
        if (event.key !== 'Insert' && event.key !== 'Escape') this.release(screen);
        await this.handleAndCompare(screen, event, before);
        return;
      default: await this.handleAndCompare(screen, event, before); return;
    }

    // At TOP or BOTTOM OF DATA a paste adds lines to the file, in whatever column the cursor is.
    const own = screen.cursorPlace;
    if (event.type === 'paste' && own?.textless && own.row === this.places.get(screen)?.row) {
      this.release(screen);
      await screen.handle(event);
      return;
    }
    // Typing or erasing. The panel still has a place in some field that the user does not look
    // at, for example the last line of a list, where a D would delete a file.
    if (!this.inField(screen)) { this.refused = screen; return; }
    // After the end of a value there is nothing to erase, so the cursor only moves.
    if (event.type === 'key' && event.key === 'Backspace') { await this.step(screen, 0, -1); return; }
    this.release(screen);
    await screen.handle(event);
  }

  /** SPLIT can also be typed, so the place must still be known while the command runs. */
  private async handleThenRelease(screen: Screen, event: InputEvent, keeps: boolean): Promise<void> {
    const place = this.places.get(screen);
    if (place && !keeps && screen.pointAt) screen.pointAt(clamped(this.draw(screen), place));
    try {
      await screen.handle(event);
    } finally {
      if (!keeps) this.release(screen);
    }
  }

  /** An event that moves the cursor of the panel, such as undo, shows it there again. */
  private async handleAndCompare(screen: Screen, event: InputEvent, before: string | undefined): Promise<void> {
    await screen.handle(event);
    if (screen.spot !== before) this.release(screen);
  }

  /**
   * From the line numbers, Up goes to the command field, which starts further to the right. A row
   * that takes the cursor in every column is no such jump: there the editor returns to an earlier column.
   */
  private jumpedRight(screen: Screen, from: Position, to: Position): boolean {
    return to.col > from.col && !screen.takesRow?.(to.row) && !inputColumns(this.draw(screen), to.row)[from.col];
  }

  private async step(screen: Screen, rows: number, cols: number): Promise<void> {
    const frame = this.draw(screen);
    const from = clamped(frame, this.places.get(screen) ?? frame.cursor);
    // At the edge a panel with more rows scrolls under the cursor.
    const scrolled = rows !== 0 && !!screen.nudge?.(rows, from.row);
    const to = scrolled ? from : { row: from.row + rows, col: from.col + cols };
    if (within(frame, to)) await this.land(screen, to, rows !== 0);
  }

  /** Puts the cursor at a position: in the field there, or else outside of the fields. */
  private async land(screen: Screen, at: Position, vertical: boolean): Promise<void> {
    const wholeRow = screen.takesRow?.(at.row) ?? false;
    if (wholeRow || inputColumns(this.draw(screen), at.row)[at.col]) {
      await screen.handle({ type: 'mouse', action: 'down', at });
      const { cursor } = this.draw(screen);
      // After the end of a value the panel has no place. Without a free one, Right would never leave an empty field.
      const near = vertical && wholeRow && !screen.cursorPlace?.textless;
      if (cursor.row === at.row && (cursor.col === at.col || near)) { this.release(screen); return; }
    }
    this.places.set(screen, at);
  }

  /** True when the cursor is in the field where the panel has its own, only after the end of the value. */
  private inField(screen: Screen): boolean {
    const frame = this.draw(screen);
    const place = this.places.get(screen);
    if (!place) return true;
    const at = clamped(frame, place);
    const own = frame.cursor;
    if (at.row !== own.row) return false;
    const between = inputColumns(frame, at.row).slice(Math.min(at.col, own.col), Math.max(at.col, own.col) + 1);
    return between.every(Boolean);
  }

  /** Tab goes to the next field after the cursor and BackTab to the one before it, around the ends of the screen. */
  private async tab(screen: Screen, event: InputEvent & { type: 'key' }): Promise<void> {
    const back = event.key === 'BackTab';
    const place = this.places.get(screen);
    this.release(screen);
    // Before any frame is drawn: the AI panel must see this Tab at the screen that the user saw.
    if (place && screen.tabFrom?.(place, back)) return;
    // The editor has tab stops and fields of its own in its rows of text, but not in the rows above them.
    if (!place || screen.tabFrom || screen.takesRow?.(place.row)) { await screen.handle(event); return; }
    const frame = this.draw(screen);
    const fields = frame.lines.flatMap((_, row) => {
      if (screen.takesRow?.(row)) return [];
      const input = inputColumns(frame, row);
      return input.flatMap((is, col): Position[] => (is && !input[col - 1] ? [{ row, col }] : []));
    });
    const at = clamped(frame, place);
    if (screen.takesRow) {
      // Beyond the fields above the text the editor goes on by itself, from the field nearest to the cursor.
      const after = (p: Position): boolean => p.row > at.row || (p.row === at.row && p.col > at.col);
      const near = back ? fields.findLast((p) => !after(p)) : fields.find(after);
      const edge = near ?? (back ? fields[0] : fields.at(-1));
      if (edge) await screen.handle({ type: 'mouse', action: 'down', at: edge });
      if (!near) await screen.handle(event);
      return;
    }
    const next = nextField(fields, at, back);
    await screen.handle(next ? { type: 'mouse', action: 'down', at: next } : event);
  }
}
