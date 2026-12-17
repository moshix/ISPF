import type { EditLine, LineStore, StoreWatcher } from './store.ts';

/** The names of picking lines. They are defined only here; commands, messages and help use these. */
export const PICK = {
  /** Line command for one line, or for several with a number. */
  line: 'P',
  /** Line command for the first and last line of a block. */
  block: 'PP',
  /** Operand that limits FIND and others to the picked lines. RESET with it ends the selection. */
  operand: 'PICKED',
} as const;

/** One picked data line, as other parts of the application see it. */
export interface PickedLine {
  readonly id: number;
  /** Line number, counted from 1. */
  readonly number: number;
  readonly text: string;
  readonly hidden: boolean;
}

/**
 * All lines that were ever picked with one selection. A line gets a number when it joins; the
 * lines picked by the user have 0. Numbers are only added, so the log can be shared.
 */
interface PickLog {
  readonly order: Map<number, number>;
  last: number;
  /** The block of a line, when it is not block 0: each P and each pair of PP picks one block. */
  readonly blocks: Map<number, number>;
  lastBlock: number;
}

/**
 * An immutable state of the selection. It costs next to nothing, so each undo step has one:
 * the log is shared, and a state only says which numbers of it count. These are several spans
 * after an UNDO, because what was undone stays in the log.
 */
export interface PickState {
  /** Tells one selection of the user from the next. It stays the same while the lines change. */
  readonly mark: number;
  readonly log: PickLog;
  readonly spans: readonly (readonly [from: number, to: number])[];
}

/** Text that a command moved from one line into another, or left where it was. */
export interface MovedText {
  readonly line: EditLine;
  /** Where the text that the line has now comes from, also from the line itself. Typed text has no source. */
  readonly from: readonly { readonly id: number; readonly text: string }[];
  /** All text that the line had is in another line now. */
  readonly emptied?: boolean;
}

/** A line that joins, and the block it belongs to. */
interface Joining {
  readonly line: EditLine;
  readonly block: number;
}

function holds(state: PickState, id: number): boolean {
  const n = state.log.order.get(id);
  if (n === undefined) return false;
  // The last span is the likely one for a line that joined.
  for (let i = state.spans.length - 1; i >= 0; i--) {
    const [from, to] = state.spans[i]!;
    if (n >= from) return n <= to;
  }
  return false;
}

const lines = (n: number): string => `${n} line${n === 1 ? '' : 's'}`;

/**
 * The lines that the user picked with P or PP. They are known by their ids, so they stay
 * picked wherever they go. Ids of deleted lines are kept: UNDO can bring those lines back.
 *
 * A selection must never grow by a line that the user did not mean, because AI sends picked
 * lines to an outside service. So only these lines join it:
 * - Lines that are typed, copied, moved, pasted or read in between two lines of one block: a
 *   block is what one P or one pair of PP picked. Between lines picked separately nothing joins.
 * - Lines that take over text of a picked line, such as the second half of a split line. The
 *   other way round, a line leaves when a command puts only text of other lines into it.
 * - Lines that another part of the application adds by name, with add().
 * Lines that come back by UNDO or REDO never join. They are as they were at that time, and a
 * selection made since then stays exactly as it was picked.
 *
 * The store reports each change at once, so the result does not depend on who asks when.
 */
export class PickedLines implements StoreWatcher {
  private state: PickState | undefined;
  /** The newest selection that the user made, with all lines as they were then, until someone takes it. */
  private choice: { readonly mark: number; readonly ids: ReadonlySet<number>; readonly lines: readonly EditLine[] } | undefined;
  private marks = 0;
  /** Number of the newest selection that the user made. */
  get lastMark(): number {
    return this.marks;
  }
  /** The user picked lines, and did not end that. See `expected`. */
  private wanted = false;
  /** Lines with a higher id are not yet in the store, as far as this class knows. */
  private newest = 0;
  /** Number of picked data lines; undefined when it must be counted again. */
  private total: number | undefined;

  constructor(private readonly store: LineStore) {
    store.watcher = this;
  }

  /** True when at least one data line is picked. */
  get any(): boolean {
    return this.count > 0;
  }

  /** Number of picked data lines, including the hidden ones. */
  get count(): number {
    if (!this.state) return 0;
    return (this.total ??= this.store.lines.reduce((n, l) => (l.kind === 'data' && this.has(l.id) ? n + 1 : n), 0));
  }

  /** Number of picked lines that are excluded from the screen. */
  get hidden(): number {
    return this.any ? this.store.lines.reduce((n, l) => (l.excluded && l.kind === 'data' && this.has(l.id) ? n + 1 : n), 0) : 0;
  }

  /** True when data lines that are not picked are between the picked ones. */
  get hasGaps(): boolean {
    if (!this.any) return false;
    const picked = this.store.lines.filter((l) => l.kind === 'data').map((l) => this.has(l.id));
    return picked.lastIndexOf(true) - picked.indexOf(true) + 1 > this.count;
  }

  has(id: number | undefined): boolean {
    return id !== undefined && !!this.state && holds(this.state, id);
  }

  /** The picked data lines in the order of the file. */
  lines(): PickedLine[] {
    const out: PickedLine[] = [];
    if (!this.any) return out;
    let number = 0;
    for (const l of this.store.lines) {
      if (l.kind !== 'data') continue;
      number++;
      if (this.has(l.id)) out.push({ id: l.id, number, text: l.text, hidden: !!l.excluded });
    }
    return out;
  }

  /** Such as "12 lines picked, 3 hidden"; shorter when it would not fit the 32 columns of a message. */
  summary(): string {
    const { hidden } = this;
    const text = `${lines(this.count)} picked${hidden ? `, ${hidden} hidden` : ''}`;
    return text.length > 32 ? `${this.count} picked, ${hidden} hidden` : text;
  }

  /** Starts a new selection, which replaces the old one. Each argument is a block of lines that follow each other. */
  set(...blocks: Iterable<number>[]): void {
    const log: PickLog = { order: new Map(), last: 0, blocks: new Map(), lastBlock: blocks.length - 1 };
    blocks.forEach((ids, block) => {
      for (const id of ids) {
        log.order.set(id, 0);
        if (block) log.blocks.set(id, block);
      }
    });
    this.state = { mark: ++this.marks, log, spans: [[0, 0]] };
    this.newest = this.store.lastId;
    this.total = undefined;
    this.wanted = true;
    this.choice = { mark: this.lastMark, ids: new Set(log.order.keys()), lines: this.store.snapshot() };
  }

  /** What the user picked since the last call, with all lines of that moment. */
  takeChoice(): typeof this.choice {
    const { choice } = this;
    this.choice = undefined;
    return choice;
  }

  /**
   * Ends the selection. `byUser` is false for a macro: the user then still thinks that only the
   * picked lines count.
   */
  clear(byUser = true): void {
    this.state = undefined;
    if (byUser) this.wanted = false;
  }

  /** True from the time when the user picked lines until the user ended that, also when the selection is gone. */
  get expected(): boolean {
    return this.wanted;
  }
  set expected(on: boolean) {
    this.wanted = on;
  }

  /**
   * Follows text that went to other lines. A line is picked when it has text of a picked line.
   * A line that has only text of others leaves, and a blank one stays as it is. All is decided
   * before anything changes, because a line can give its text away and get another one.
   */
  follow(moved: readonly MovedText[]): void {
    if (!this.state) return;
    const joining: Joining[] = [];
    const leaving = new Set<number>();
    for (const { line, from, emptied } of moved) {
      const texts = from.filter((f) => f.text.trim());
      const block = texts.map((f) => this.blockOf(f.id)).find((b) => b !== undefined);
      if (block !== undefined) joining.push({ line, block });
      // Inside of a block, an emptied line is still between two lines that the user picked.
      else if (this.has(line.id) && (texts.length || (emptied && !this.continues(line.id)))) leaving.add(line.id);
    }
    if (leaving.size) this.leave(leaving);
    this.join(joining);
  }

  /** True when the data line above belongs to the same block. */
  private continues(id: number): boolean {
    let i = this.store.indexOf(id) - 1;
    while (i >= 0 && this.store.at(i)?.kind !== 'data') i--;
    return this.blockOf(id) === this.blockOf(this.store.at(i)?.id);
  }

  /** Takes lines out of the selection. The undo steps share the old log, so this one gets its own. */
  private leave(ids: ReadonlySet<number>): void {
    if (!this.state) return;
    this.state = this.ownLog(this.state, ids);
    this.total = undefined;
  }

  private ownLog({ mark, log }: PickState, without?: ReadonlySet<number>): PickState {
    const own: PickLog = { order: new Map(), last: 0, blocks: new Map(), lastBlock: log.lastBlock };
    for (const id of log.order.keys()) {
      const block = this.blockOf(id);
      if (block === undefined || without?.has(id)) continue;
      own.order.set(id, 0);
      if (block) own.blocks.set(id, block);
    }
    return { mark, log: own, spans: [[0, 0]] };
  }

  /** Adds lines to the selection, if there is one. They belong to the block next to them, or to a new one. */
  add(ids: readonly number[]): void {
    const { state } = this;
    if (!state) return;
    const wanted = new Set(ids);
    const found: Joining[] = [];
    let run: EditLine[] = [];
    let before: number | undefined;
    for (const line of [...this.store.lines, undefined]) {
      const block = this.blockOf(line?.id);
      if (line && block === undefined && wanted.has(line.id)) { run.push(line); continue; }
      if (run.length) {
        const own = before ?? block ?? ++state.log.lastBlock;
        for (const l of run) found.push({ line: l, block: own });
        run = [];
      }
      before = block;
    }
    this.join(found);
  }

  /** The block of a picked line; undefined for other lines. */
  private blockOf(id: number | undefined): number | undefined {
    return id !== undefined && this.has(id) ? this.state?.log.blocks.get(id) ?? 0 : undefined;
  }

  /** Adds lines that are in the store now. */
  private join(lines: readonly Joining[]): void {
    const fresh = lines.filter((l) => !this.has(l.line.id));
    if (!this.state || !fresh.length) return;
    if (this.total !== undefined) this.total += fresh.filter((l) => l.line.kind === 'data').length;
    const { mark } = this.state;
    let { log, spans } = this.state;
    if (fresh.some((l) => log.order.has(l.line.id))) {
      // The line joined before and that was undone. Its old number may still be needed for
      // REDO, so this state goes on with a log of its own.
      ({ log, spans } = this.ownLog(this.state));
    }
    const from = log.last + 1;
    for (const { line, block } of fresh) {
      log.order.set(line.id, ++log.last);
      if (block) log.blocks.set(line.id, block);
    }
    const end = spans.at(-1);
    const next = end && end[1] === from - 1 ? [...spans.slice(0, -1), [end[0], log.last] as const] : [...spans, [from, log.last] as const];
    this.state = { mark, log, spans: next };
  }

  /** The state for an undo step. */
  save(): PickState | undefined {
    return this.state;
  }

  /**
   * Follows UNDO and REDO, after the lines of the store are restored. A selection that is
   * older or newer than the saved one is kept, because picking lines is no change to undo.
   * Lines that come back between picked ones do not join: the user did not pick them.
   */
  restore(saved: PickState | undefined): void {
    if (this.state && saved?.mark === this.state.mark) this.state = saved;
    this.total = undefined;
  }

  // ---------------------------------------------- reports from the store

  /** Lines that now are inside a picked block join it, also lines that were moved there. */
  spliced(index: number, removed: readonly EditLine[], added: readonly EditLine[]): void {
    if (!this.state) return;
    this.newest = this.store.lastId;
    if (this.total !== undefined) {
      for (const l of removed) if (l.kind === 'data' && this.has(l.id)) this.total--;
      for (const l of added) if (l.kind === 'data' && this.has(l.id)) this.total++;
    }
    if (!added.length) return;
    const stayed = new Set(removed.map((l) => l.id));
    this.enclosed(added, (id) => !stayed.has(id), this.blockOf(this.store.at(index - 1)?.id), this.blockOf(this.store.at(index + added.length)?.id));
  }

  /** All lines were replaced, by a command that removes, sorts or rewrites many of them. */
  replaced(): void {
    if (!this.state) return;
    this.total = undefined;
    const { newest } = this;
    this.newest = this.store.lastId;
    if (this.newest > newest) this.enclosed(this.store.lines, (id) => id > newest, undefined, undefined);
  }

  kindChanged(before: EditLine, now: EditLine): void {
    if (this.total === undefined || !this.has(now.id)) return;
    this.total += Number(now.kind === 'data') - Number(before.kind === 'data');
  }

  /** Joins the new lines whose nearest old lines on both sides are in the same picked block. */
  private enclosed(lines: readonly EditLine[], isNew: (id: number) => boolean, before: number | undefined, after: number | undefined): void {
    const joined: Joining[] = [];
    let waiting: EditLine[] = [];
    let last = before;
    const flush = (block: number | undefined): void => {
      if (block !== undefined && block === last) for (const line of waiting) joined.push({ line, block });
      if (waiting.length) waiting = [];
      last = block;
    };
    for (const l of lines) {
      const block = this.blockOf(l.id);
      if (block !== undefined) flush(block);
      else if (!isNew(l.id)) flush(undefined);
      else if (last !== undefined) waiting.push(l);
    }
    flush(after);
    this.join(joined);
  }
}
