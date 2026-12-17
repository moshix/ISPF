import { CommandError } from './search.ts';
import { PICK } from './picked.ts';
import { BOTTOM_ID, TOP_ID, commandText, type EditSession } from './session.ts';
import type { EditLine } from './store.ts';
import { columnShift, overlay } from './text.ts';

export interface Marks {
  /** Message to show while a command waits for its other half. */
  pending?: string;
  source?: { readonly ids: readonly number[]; readonly move: boolean; readonly keys: readonly number[] };
  dest?: { readonly id: number; readonly after: boolean; readonly count: number; readonly key: number };
}

/** Block spellings and the single command each one stands for. */
const BLOCKS: Readonly<Record<string, string>> = {
  DD: 'D', RR: 'R', CC: 'C', MM: 'M', OO: 'O', XX: 'X', UCC: 'UC', UCUC: 'UC', LCC: 'LC', LCLC: 'LC',
  MDD: 'MD', MDMD: 'MD', '((': '(', '))': ')', '<<': '<', '>>': '>', [PICK.block]: PICK.line,
};
const ALIASES: Readonly<Record<string, string>> = {
  COL: 'COLS', BND: 'BOUNDS', BNDS: 'BOUNDS', BOU: 'BOUNDS', BOUND: 'BOUNDS', TAB: 'TABS',
};
const SINGLES = new Set(['I', 'D', 'R', 'C', 'M', 'A', 'B', 'O', 'X', 'F', 'L', 'S', '(', ')', '<', '>', 'UC', 'LC', 'TF', 'TS', 'BOUNDS', 'COLS', 'MASK', 'TABS', 'MD', PICK.line]);
const LATER = new Set(['TE', 'HX', 'HXX', 'AK', 'BK', 'OK', 'OOK']);
const SHIFTS = new Set(['(', ')', '<', '>']);
const SHOWS = new Set(['F', 'L', 'S']);
const CHANGES = new Set(['I', 'D', 'R', 'O', '(', ')', '<', '>', 'UC', 'LC', 'TF', 'TS', 'MD', 'M', 'C', 'A', 'B']);

interface Entry {
  readonly id: number;
  readonly index: number;
  readonly cmd: string;
  readonly block: boolean;
  readonly n: number | undefined;
}
interface Operation {
  readonly cmd: string;
  readonly from: number;
  readonly to: number;
  readonly n: number | undefined;
  readonly keys: readonly number[];
}

function parse(s: EditSession, id: number, raw: string): Entry {
  const index = id === TOP_ID ? -1 : id === BOTTOM_ID ? s.store.length : s.store.indexOf(id);
  const m = /^([A-Z]+|[()<>]{1,2})(\d*)$/.exec(raw);
  const name = m?.[1] ?? '';
  if (LATER.has(name)) throw at(s, id, 'Not available yet', `Line command ${name} is planned for a later release`);
  const block = name in BLOCKS;
  const cmd = BLOCKS[name] ?? ALIASES[name] ?? name;
  if (!m || (!block && !SINGLES.has(cmd))) throw at(s, id, 'Invalid line command', `"${raw}" is not a line command`);
  if (id === TOP_ID && !['I', 'A'].includes(name)) throw at(s, id, 'Invalid line command', 'Only I and A can be used on the Top of Data line');
  if (id === BOTTOM_ID && name !== 'B') throw at(s, id, 'Invalid line command', 'Only B can be used on the Bottom of Data line');
  if (m[2] === '0' && cmd !== 'TF') throw at(s, id, 'Invalid number', 'The number after a line command must be 1 or more');
  return { id, index, cmd, block, n: m[2] ? Number(m[2]) : undefined };
}

/** Creates an error and moves the cursor to the line command that caused it. */
function at(s: EditSession, id: number, short: string, long: string): CommandError {
  s.cursor = { zone: 'lc', id, col: 0 };
  return new CommandError(short, long);
}

/** Labels are handled first, because they are assignments and not operations. */
function applyLabels(s: EditSession): void {
  for (const [id, raw] of [...s.lineCommands]) {
    const text = commandText(raw);
    const index = s.store.indexOf(id);
    const line = s.store.at(index);
    if (id > 0 && !line) {
      s.lineCommands.delete(id);
    } else if (!text) {
      if (line) s.dropLabels(index, (l) => l.level === 0);
      s.lineCommands.delete(id);
    } else if (text.startsWith('.')) {
      if (!/^\.[A-Z]{1,5}$/.test(text) || text.startsWith('.Z')) throw at(s, id, 'Invalid label', 'A label is a period and 1 to 5 letters, and cannot start with Z');
      if (line?.kind !== 'data' || line.excluded) throw at(s, id, 'Invalid label', 'A label can only be put on a displayed data line');
      s.setLabel(index, text, 0);
      s.lineCommands.delete(id);
    }
  }
}

/** Last line covered by a single command with count `n` that starts at `index`. */
function rangeEnd(s: EditSession, index: number, n: number | undefined): number {
  const line = s.store.at(index);
  // On an "n Line(s) not Displayed" row the command covers the whole hidden block.
  if (line?.excluded && n === undefined) return s.excludedRun(index)[1];
  return Math.min(s.store.length - 1, index + (n ?? 1) - 1);
}

export function processLineCommands(s: EditSession): { ok: boolean; inserted: boolean } {
  s.marks = {};
  applyLabels(s);
  if (!s.lineCommands.size) return { ok: true, inserted: false };

  const known = (raw: string): boolean => {
    const name = /^([A-Z]+|[()<>]{1,2})\d*$/.exec(commandText(raw))?.[1] ?? '';
    return name in BLOCKS || name in ALIASES || SINGLES.has(name) || LATER.has(name);
  };
  // A macro can define its own line commands, so unknown ones wait until it has run.
  const usable = [...s.lineCommands].filter(([, raw]) => !s.macroCommandPending || known(raw));
  const entries = usable.map(([id, raw]) => parse(s, id, commandText(raw))).sort((a, b) => a.index - b.index);
  const changing = entries.find((e) => CHANGES.has(e.cmd) && s.readOnly && e.cmd !== 'C');
  if (changing) throw at(s, changing.id, 'Read only', 'This line command cannot be used in browse');

  const ops: Operation[] = [];
  let halfBlock: Entry | undefined;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (!e.block) {
      const counted = ['D', 'R', 'C', 'M', 'O', 'X', 'UC', 'LC', 'MD', PICK.line].includes(e.cmd);
      // TF owns its whole paragraph, so another command inside it is a conflict.
      const to = e.index < 0 ? e.index : e.cmd === 'TF' ? e.index + Math.max(1, s.paragraphAt(e.index)) - 1 : rangeEnd(s, e.index, counted && e.cmd !== 'R' ? e.n : undefined);
      ops.push({ cmd: e.cmd, from: e.index, to, n: e.n, keys: [e.id] });
      continue;
    }
    const mate = entries.findIndex((x, j) => j > i && x.block && x.cmd === e.cmd);
    if (mate < 0) {
      if (halfBlock) throw at(s, e.id, 'Block command conflict', 'Two different block commands are incomplete');
      halfBlock = e;
      continue;
    }
    const last = entries[mate]!;
    const inner = entries[i + 1];
    if (mate !== i + 1 && inner) throw at(s, inner.id, 'Line command conflict', 'A line command is inside a block that another command uses');
    let n = e.n ?? last.n;
    if (e.n !== undefined && last.n !== undefined && e.n !== last.n) {
      // For shifts the amount that is not the default of 2 wins.
      if (SHIFTS.has(e.cmd) && e.n === 2) n = last.n;
      else if (!(SHIFTS.has(e.cmd) && last.n === 2)) throw at(s, last.id, 'Conflicting amounts', 'The numbers on the first and last line of the block differ');
    }
    const end = s.store.at(last.index)?.excluded ? s.excludedRun(last.index)[1] : last.index;
    ops.push({ cmd: e.cmd, from: e.index, to: end, n, keys: [e.id, last.id] });
    i = mate;
  }
  for (let i = 1; i < ops.length; i++) {
    const a = ops[i - 1]!;
    const b = ops[i]!;
    if (b.from <= a.to && b.from >= 0) throw at(s, b.keys[0]!, 'Line command conflict', 'Two line commands cover the same line');
  }

  const sources = ops.filter((o) => o.cmd === 'C' || o.cmd === 'M');
  const dests = ops.filter((o) => ['A', 'B', 'O'].includes(o.cmd));
  if (sources.length > 1) throw at(s, sources[1]!.keys[0]!, 'Line command conflict', 'Only one copy or move can be pending');
  if (dests.length > 1) throw at(s, dests[1]!.keys[0]!, 'Line command conflict', 'Only one A, B or O destination can be used');

  // Remember lines by identity: earlier commands change the positions of later ones.
  const ids = (o: Operation): number[] => s.store.lines.slice(Math.max(0, o.from), o.to + 1).map((l) => l.id);
  const planned = ops.map((o) => ({ ...o, ids: ids(o) }));
  // All picks of one Enter make one selection, which may have gaps and replaces the old one.
  const picks = planned.filter((o) => o.cmd === PICK.line);
  for (const o of picks) {
    if (!s.store.lines.slice(o.from, o.to + 1).some(isText)) throw at(s, o.keys[0]!, 'Invalid line command', `${o.cmd} can only be used on data lines`);
  }
  // Checked before anything runs, so that a refused Enter keeps the old selection and the data.
  for (const o of planned) {
    if (SHOWS.has(o.cmd) && !s.store.at(o.from)?.excluded) throw at(s, o.keys[0]!, 'Invalid line command', `${o.cmd} can only be used on excluded lines`);
  }
  if (picks.length) s.picked.set(...picks.map((o) => o.ids));
  for (const o of picks) for (const k of o.keys) s.lineCommands.delete(k);
  let inserted = false;
  for (const o of planned) {
    if (o.cmd === PICK.line) continue;
    if (sources.some((x) => x.keys === o.keys) || dests.some((x) => x.keys === o.keys)) continue;
    inserted = run(s, o.cmd, o.ids, o.n) || inserted;
    for (const k of o.keys) s.lineCommands.delete(k);
  }

  const source = planned.find((o) => o.cmd === 'C' || o.cmd === 'M');
  const dest = planned.find((o) => ['A', 'B', 'O'].includes(o.cmd));
  if (source && dest) {
    if (dest.cmd === 'O') overlayLines(s, source.ids, dest.ids, source.cmd === 'M');
    else copyLines(s, source.ids, source.cmd === 'M', dest.keys[0]!, dest.cmd === 'A', dest.n ?? 1);
    for (const k of [...source.keys, ...dest.keys]) s.lineCommands.delete(k);
  } else if (source) {
    s.marks = { pending: 'MOVE/COPY pending', source: { ids: source.ids, move: source.cmd === 'M', keys: source.keys } };
  } else if (dest) {
    s.marks = { pending: 'MOVE/COPY pending' };
    if (dest.cmd !== 'O') s.marks.dest = { id: dest.keys[0]!, after: dest.cmd === 'A', count: dest.n ?? 1, key: dest.keys[0]! };
  }
  if (halfBlock) s.marks.pending = 'Block command incomplete';
  // A command that waits for its other half, and a message about a problem, are more important.
  if (picks.length && !s.marks.pending && !s.message) {
    const text = s.picked.summary();
    s.setMessage(text, `${text}. Used by AI, CUT, CREATE, REPLACE and SORT. RESET ends it.`);
  }
  return { ok: true, inserted };
}

/** Array index where lines go for an A or B on line `id`. */
export function destinationIndex(s: EditSession, id: number, after: boolean): number {
  if (id === TOP_ID) return 0;
  if (id === BOTTOM_ID) return s.store.length;
  const i = s.store.indexOf(id);
  if (i < 0) throw new CommandError('Line not found', 'The destination line no longer exists');
  const [a, b] = s.store.at(i)?.excluded ? s.excludedRun(i) : [i, i];
  return after ? b + 1 : a;
}

const isText = (l: EditLine | undefined): l is EditLine => l?.kind === 'data';

function copyLines(s: EditSession, ids: readonly number[], move: boolean, destId: number, after: boolean, count: number): void {
  const set = new Set(ids);
  if (move && set.has(destId)) throw at(s, destId, 'Line command conflict', 'Lines cannot be moved into themselves');
  const lines = s.store.lines.filter((l) => set.has(l.id) && isText(l));
  let index = destinationIndex(s, destId, after);
  const add: EditLine[] = [];
  for (let i = 0; i < count; i++) {
    // The first copy of a move keeps the line itself, so its label goes with it.
    for (const l of lines) add.push(move && i === 0 ? l : s.store.make(l.text, 'data', { eol: l.eol, excluded: l.excluded }));
  }
  if (move) {
    index -= s.store.lines.slice(0, index).filter((l) => set.has(l.id)).length;
    s.store.replaceAll(s.store.lines.filter((l) => !set.has(l.id)));
  }
  s.store.splice(index, 0, add);
}

function overlayLines(s: EditSession, sourceIds: readonly number[], targetIds: readonly number[], move: boolean): void {
  const sources = sourceIds.map((id) => s.store.at(s.store.indexOf(id))).filter(isText);
  if (!sources.length) return;
  let k = 0;
  for (const id of targetIds) {
    const i = s.store.indexOf(id);
    const target = s.store.at(i);
    if (!isText(target)) continue;
    const source = sources[k++ % sources.length]!;
    s.store.update(i, { text: overlay(target.text, source.text, s.bounds) });
    // A blank line that only has text of another one now is not what the user picked.
    if (s.picked.has(id)) s.picked.follow([{ line: target, from: [target, { id: source.id, text: overlay('', source.text, s.bounds) }] }]);
  }
  if (move) {
    // A source that was not used for the overlay stays, so that no text is lost.
    const gone = new Set(sources.slice(0, k).map((l) => l.id));
    s.store.replaceAll(s.store.lines.filter((l) => !gone.has(l.id)));
  }
}

/** Runs one command on lines given by id. Returns true when it opened insert lines. */
function run(s: EditSession, cmd: string, wanted: readonly number[], n: number | undefined): boolean {
  const { store } = s;
  const present = new Set(store.lines.map((l) => l.id));
  const ids = wanted.filter((id) => present.has(id));
  // Only I works without a line, on the Top of Data marker.
  if (!ids.length && (cmd !== 'I' || wanted.length)) return false;
  const first = ids[0] === undefined ? -1 : store.indexOf(ids[0]);
  const each = (change: (text: string) => string): void => {
    for (const id of ids) {
      const i = store.indexOf(id);
      const line = store.at(i);
      if (isText(line)) store.update(i, { text: change(line.text) });
    }
  };
  switch (cmd) {
    case 'I': {
      const last = ids.length ? store.indexOf(ids.at(-1)!) : -1;
      const above = store.at(last)?.text ?? '';
      s.insertLines(last + 1, n ?? 1, above.length - above.trimStart().length);
      return true;
    }
    case 'D':
      store.splice(first, ids.length);
      if (ids.includes(s.cursor.id)) {
        const next = store.at(first) ?? store.at(first - 1);
        s.cursor = next ? { zone: 'lc', id: next.id, col: 0 } : { zone: 'cmd', id: 0, col: 0 };
      }
      return false;
    case 'R': {
      const block = store.lines.slice(first, first + ids.length).filter(isText);
      const copies: EditLine[] = [];
      for (let i = 0; i < (n ?? 1); i++) for (const l of block) copies.push(store.make(l.text, 'data', { eol: l.eol, excluded: l.excluded }));
      store.splice(first + ids.length, 0, copies);
      return false;
    }
    case 'X':
      for (const id of ids) store.update(store.indexOf(id), { excluded: true });
      return false;
    case 'F': case 'L': case 'S':
      showExcluded(s, cmd, ids, n ?? 1);
      return false;
    case '(': each((t) => columnShift(t, -(n ?? 2), s.bounds)); return false;
    case ')': each((t) => columnShift(t, n ?? 2, s.bounds)); return false;
    case '<': case '>': {
      let failed = false;
      for (const id of ids) failed = !s.shiftData(store.indexOf(id), cmd === '<' ? -(n ?? 2) : n ?? 2) || failed;
      if (failed) s.setMessage('Data shifting incomplete', 'Some text could not move further; those lines are marked ==ERR>', 'warning');
      return false;
    }
    case 'UC': each((t) => t.toUpperCase()); return false;
    case 'LC': each((t) => t.toLowerCase()); return false;
    case 'TF': s.textFlow(first, n); return false;
    case 'TS': s.textSplit(first, s.cursor.id === ids[0] && s.cursor.zone === 'text' ? s.cursor.col : 0, n ?? 1); return true;
    case 'MD':
      for (const id of ids) {
        const i = store.indexOf(id);
        const kind = store.at(i)?.kind;
        if (kind === 'cols') store.update(i, { kind: 'data', text: s.rulerText() });
        else if (kind === 'note' || kind === 'msg' || kind === 'info') store.update(i, { kind: 'data' });
      }
      return false;
    case 'COLS': store.splice(first + ids.length, 0, [store.make('', 'cols')]); return false;
    case 'BOUNDS': store.splice(first + ids.length, 0, [store.make(s.boundsText(), 'bnds')]); return false;
    case 'MASK': store.splice(first + ids.length, 0, [store.make(s.profile.maskLine, 'mask')]); return false;
    case 'TABS': store.splice(first + ids.length, 0, [store.make(s.profile.tabsLine, 'tabs')]); return false;
  }
  return false;
}

function showExcluded(s: EditSession, cmd: string, ids: readonly number[], n: number): void {
  let chosen: readonly number[];
  if (cmd === 'F') chosen = ids.slice(0, n);
  else if (cmd === 'L') chosen = ids.slice(-n);
  else {
    // S shows the lines with the least indentation: the outline of the block.
    const depth = (id: number): number => {
      const t = s.store.at(s.store.indexOf(id))?.text ?? '';
      return t.trim() ? t.length - t.trimStart().length : Infinity;
    };
    chosen = ids.map((id, i) => ({ id, i, d: depth(id) })).sort((a, b) => a.d - b.d || a.i - b.i).slice(0, n).map((x) => x.id);
    // Hiding a single line saves no space, so ISPF shows that one too.
    if (ids.length - chosen.length === 1) chosen = ids;
  }
  for (const id of chosen) s.store.update(s.store.indexOf(id), { excluded: false });
}
