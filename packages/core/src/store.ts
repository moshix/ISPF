export type LineKind =
  | 'data' | 'insert' | 'note' | 'msg' | 'info'
  | 'cols' | 'prof' | 'bnds' | 'tabs' | 'mask';

export interface Label {
  readonly name: string;
  /** 0 is the user; macros own labels at their nesting level. */
  readonly level: number;
}

/** Lines are immutable: an edit always replaces the object. Undo depends on this. */
export interface EditLine {
  readonly id: number;
  readonly kind: LineKind;
  readonly text: string;
  /** The ending read from the file; undefined means "use the file's usual ending". */
  readonly eol?: string;
  readonly excluded?: boolean;
  readonly flag?: 'CHG' | 'ERR';
  /** At most one label per level, so a macro never replaces a label of the user. */
  readonly labels?: readonly Label[];
  /** Came from an I command, so Enter opens another line after it. */
  readonly fresh?: boolean;
  /** An information line of COMPARE: the other file's text of a changed line, or of one that is gone. */
  readonly compared?: 'CHG' | 'MDL';
}

/** Is told about each change of the order or the kind of lines, right after it. */
export interface StoreWatcher {
  spliced(index: number, removed: readonly EditLine[], added: readonly EditLine[]): void;
  replaced(): void;
  kindChanged(before: EditLine, now: EditLine): void;
}

/**
 * The line buffer. Undo snapshots share the array until the next change
 * (copy-on-write), so a snapshot is free and a long macro copies only once.
 */
export class LineStore {
  private items: EditLine[] = [];
  private shared = false;
  private nextId = 1;
  private hint = 0;
  /** Array index of each data line; rebuilt only after lines are added, removed or change kind. */
  private dataIndex: Int32Array | undefined;
  /** Goes up on every change. */
  version = 0;
  watcher: StoreWatcher | undefined;

  get lines(): readonly EditLine[] {
    return this.items;
  }

  get length(): number {
    return this.items.length;
  }

  /** The highest line id in use. */
  get lastId(): number {
    return this.nextId - 1;
  }

  make(text: string, kind: LineKind = 'data', extra: Partial<EditLine> = {}): EditLine {
    return { ...extra, id: this.nextId++, kind, text };
  }

  snapshot(): readonly EditLine[] {
    this.shared = true;
    return this.items;
  }

  restore(lines: readonly EditLine[]): void {
    this.items = lines as EditLine[];
    this.shared = true;
    this.touch(true);
  }

  private own(): void {
    if (this.shared) {
      this.items = this.items.slice();
      this.shared = false;
    }
  }

  private touch(structure: boolean): void {
    this.version++;
    if (structure) this.dataIndex = undefined;
  }

  at(index: number): EditLine | undefined {
    return this.items[index];
  }

  indexOf(id: number): number {
    // Most lookups hit the same area again, so look near the last hit first.
    for (let i = Math.max(0, this.hint - 4); i < Math.min(this.items.length, this.hint + 64); i++) {
      if (this.items[i]?.id === id) return (this.hint = i);
    }
    const found = this.items.findIndex((l) => l.id === id);
    if (found >= 0) this.hint = found;
    return found;
  }

  update(index: number, change: Partial<Omit<EditLine, 'id'>>): void {
    const old = this.items[index];
    if (!old) return;
    const line = { ...old, ...change };
    const keys = Object.keys(change) as (keyof typeof change)[];
    if (keys.every((k) => old[k] === line[k])) return;
    this.own();
    this.items[index] = line;
    this.touch(old.kind !== line.kind);
    if (old.kind !== line.kind) this.watcher?.kindChanged(old, line);
  }

  splice(index: number, remove: number, add: readonly EditLine[] = []): EditLine[] {
    if (index < 0 || index > this.items.length) throw new RangeError(`line index ${index} is outside the file`);
    if (!remove && !add.length) return [];
    this.own();
    let removed: EditLine[];
    if (add.length < 10000) {
      removed = this.items.splice(index, remove, ...add);
    } else {
      // Spreading a huge array into splice would overflow the call stack.
      removed = this.items.slice(index, index + remove);
      this.items = this.items.slice(0, index).concat(add, this.items.slice(index + remove));
    }
    this.touch(true);
    this.watcher?.spliced(index, removed, add);
    return removed;
  }

  replaceAll(lines: EditLine[]): void {
    this.items = lines;
    this.shared = false;
    this.touch(true);
    this.watcher?.replaced();
  }

  private index(): Int32Array {
    if (!this.dataIndex) {
      const out = new Int32Array(this.items.length);
      let n = 0;
      for (let i = 0; i < this.items.length; i++) if (this.items[i]?.kind === 'data') out[n++] = i;
      this.dataIndex = out.subarray(0, n);
    }
    return this.dataIndex;
  }

  get dataCount(): number {
    return this.index().length;
  }

  /** Array index of data line `n` (1-based), or -1. */
  dataAt(n: number): number {
    return this.index()[n - 1] ?? -1;
  }

  /** How many data lines are at or before `index`: the line number of a data line. */
  numberAt(index: number): number {
    const data = this.index();
    let lo = 0;
    let hi = data.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((data[mid] ?? 0) <= index) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
