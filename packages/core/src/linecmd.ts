import { CommandError } from './search.ts';
import { PICK } from './picked.ts';
import { BOTTOM_ID, TOP_ID, commandText, type EditSession } from './session.ts';
import type { EditLine } from './store.ts';
import { columnShift, overlay } from './text.ts';

export interface Marks {
  /** Message to show while a command waits for its other half. */
  pending?: string;
  /** The long form of that message, when it says more than the usual one. */
  pendingLong?: string;
  source?: { readonly ids: readonly number[]; readonly move: boolean; readonly keys: readonly number[] };
  dest?: { readonly id: number; readonly after: boolean; readonly count: number; readonly key: number };
}

/** Block spellings and the single command each one stands for. */
const BLOCKS: Readonly<Record<string, string>> = {
  DD: 'D', RR: 'R', CC: 'C', MM: 'M', OO: 'O', XX: 'X', UCC: 'UC', UCUC: 'UC', LCC: 'LC', LCLC: 'LC',
  MDD: 'MD', MDMD: 'MD', '((': '(', '))': ')', '<<': '<', '>>': '>', [PICK.block]: PICK.line,
  HXX: 'HX', OOK: 'OK',
};
const ALIASES: Readonly<Record<string, string>> = {
  COL: 'COLS', BND: 'BOUNDS', BNDS: 'BOUNDS', BOU: 'BOUNDS', BOUND: 'BOUNDS', TAB: 'TABS',
};
const SINGLES = new Set(['I', 'D', 'R', 'C', 'M', 'A', 'B', 'O', 'X', 'F', 'L', 'S', '(', ')', '<', '>', 'UC', 'LC', 'TF', 'TS', 'BOUNDS', 'COLS', 'MASK', 'TABS', 'MD', 'TE', 'HX', 'AK', 'BK', 'OK', PICK.line]);
/** The destination that a copy or move needs, and with which it runs. */
const FINALS = new Set(['A', 'B', 'O']);
/**
 * AK, BK and OK (OOK for a block) are further destinations of the same copy or move. They wait
 * until a final A, B or O comes after all of them in the file: see "A, AK—Specify an After
 * destination" in z/OS ISPF Edit and Edit Macros.
 */
const MIDDLES = new Set(['AK', 'BK', 'OK']);
const isDestination = (cmd: string): boolean => FINALS.has(cmd) || MIDDLES.has(cmd);
const overlays = (cmd: string): boolean => cmd === 'O' || cmd === 'OK';
const SHIFTS = new Set(['(', ')', '<', '>']);
const SHOWS = new Set(['F', 'L', 'S']);
const CHANGES = new Set(['I', 'D', 'R', 'O', '(', ')', '<', '>', 'UC', 'LC', 'TF', 'TS', 'MD', 'M', 'C', 'A', 'B', 'AK', 'BK', 'OK', 'TE']);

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
  const block = name in BLOCKS;
  const cmd = BLOCKS[name] ?? ALIASES[name] ?? name;
  if (!m || (!block && !SINGLES.has(cmd))) throw at(s, id, 'Invalid line command', `"${raw}" is not a line command`);
  if (id === TOP_ID && !['I', 'A', 'AK', 'TE'].includes(name)) throw at(s, id, 'Invalid line command', 'Only I, A, AK and TE can be used on the Top of Data line');
  if (id === BOTTOM_ID && !['B', 'BK'].includes(name)) throw at(s, id, 'Invalid line command', 'Only B and BK can be used on the Bottom of Data line');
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
    return name in BLOCKS || name in ALIASES || SINGLES.has(name);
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
      const counted = ['D', 'R', 'C', 'M', 'O', 'OK', 'X', 'UC', 'LC', 'MD', 'HX', PICK.line].includes(e.cmd);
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
  const finals = ops.filter((o) => FINALS.has(o.cmd));
  const middles = ops.filter((o) => MIDDLES.has(o.cmd));
  if (sources.length > 1) throw at(s, sources[1]!.keys[0]!, 'Line command conflict', 'Only one copy or move can be pending');
  if (finals.length > 1) throw at(s, finals[1]!.keys[0]!, 'Line command conflict', 'Only one A, B or O destination can be used. AK, BK and OK mark further ones');
  const final = finals[0];
  // Ops are in the order of the file, so a further destination after the final one is a mistake.
  const late = final && middles.find((o) => o.from > final.from);
  if (late) throw at(s, late.keys[0]!, 'Line command conflict', 'The final A, B or O must come after all AK, BK and OK destinations');
  const entering = ops.filter((o) => o.cmd === 'TE');
  if (entering.length > 1) throw at(s, entering[1]!.keys[0]!, 'Line command conflict', 'Only one TE can be used at a time');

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
    if (o.cmd === 'HX' && !s.store.lines.slice(o.from, o.to + 1).some(hasHex)) throw at(s, o.keys[0]!, 'Invalid line command', 'HX can only be used on data lines');
  }
  const source = planned.find((o) => o.cmd === 'C' || o.cmd === 'M');
  const destinations = planned.filter((o) => isDestination(o.cmd));
  const complete = source && final ? destinations : [];
  // A line that is moved cannot also be a place for itself.
  const into = source?.cmd === 'M' ? complete.find((d) => !overlays(d.cmd) && source.ids.includes(d.keys[0]!)) : undefined;
  if (into) throw at(s, into.keys[0]!, 'Line command conflict', 'Lines cannot be moved into themselves');
  if (picks.length) s.picked.set(...picks.map((o) => o.ids));
  for (const o of picks) for (const k of o.keys) s.lineCommands.delete(k);
  let inserted = false;
  for (const o of planned) {
    if (o.cmd === PICK.line) continue;
    if (o.cmd === 'C' || o.cmd === 'M' || isDestination(o.cmd)) continue;
    inserted = run(s, o.cmd, o.ids, o.n) || inserted;
    for (const k of o.keys) s.lineCommands.delete(k);
  }

  // Half of an OOK block is a destination that is not complete yet, so the copy waits for it.
  const waiting = halfBlock !== undefined && MIDDLES.has(halfBlock.cmd);
  if (source && final && !waiting) {
    deliver(s, source.ids, source.cmd === 'M', destinations);
    for (const o of [source, ...destinations]) for (const k of o.keys) s.lineCommands.delete(k);
  } else if (source) {
    s.marks = { pending: 'MOVE/COPY pending', source: { ids: source.ids, move: source.cmd === 'M', keys: source.keys } };
    if (middles.length) s.marks.pendingLong = 'AK, BK and OK need a final A, B or O after them in the file. RESET cancels them.';
  } else if (final || middles.length) {
    s.marks = { pending: 'MOVE/COPY pending' };
    // COPY, MOVE and PASTE take one place: further destinations wait for a C or M line command.
    if (final && final.cmd !== 'O' && !middles.length) s.marks.dest = { id: final.keys[0]!, after: final.cmd === 'A', count: final.n ?? 1, key: final.keys[0]! };
    if (middles.length) s.marks.pendingLong = 'The destinations wait for a C, CC, M or MM line command. RESET cancels them.';
  }
  if (halfBlock) {
    s.marks.pending = 'Block command incomplete';
    delete s.marks.pendingLong;
  }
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
/** Lines that HEX ON shows in hexadecimal. */
const hasHex = (l: EditLine | undefined): boolean => !l?.excluded && (l?.kind === 'data' || l?.kind === 'insert');

/**
 * Copies or moves the source lines to every destination: after A and AK, before B and BK,
 * and over the lines of O and OK. A count repeats the copy at that place. A move takes the
 * lines away from their old place once, and the final destination gets the lines themselves,
 * so that their labels go with them; the other places get copies.
 */
function deliver(s: EditSession, sourceIds: readonly number[], move: boolean, dests: readonly { cmd: string; keys: readonly number[]; ids: readonly number[]; n: number | undefined }[]): void {
  const set = new Set(sourceIds);
  const lines = s.store.lines.filter((l) => set.has(l.id) && isText(l));
  const used = new Set<number>();
  for (const d of dests) if (overlays(d.cmd)) for (const id of overlayLines(s, lines, d.ids)) used.add(id);
  const places = dests.filter((d) => !overlays(d.cmd));
  if (move) {
    // A source that was only partly used for overlays stays, so that no text is lost.
    const gone = places.length ? set : used;
    s.store.replaceAll(s.store.lines.filter((l) => !gone.has(l.id)));
  }
  const final = dests.at(-1);
  for (const d of places) {
    const destId = d.keys[0]!;
    const add: EditLine[] = [];
    for (let i = 0; i < (d.n ?? 1); i++) {
      // The current text: an overlay may have changed a source line that also is a destination.
      for (const l of lines) {
        const now = s.store.at(s.store.indexOf(l.id)) ?? l;
        add.push(move && i === 0 && d === final ? l : s.store.make(now.text, 'data', { eol: l.eol, excluded: l.excluded }));
      }
    }
    s.store.splice(destinationIndex(s, destId, d.cmd.startsWith('A')), 0, add);
  }
}

/** Overlays the targets with the sources, again and again as long as there are targets. Returns the sources it used. */
function overlayLines(s: EditSession, sources: readonly EditLine[], targetIds: readonly number[]): number[] {
  if (!sources.length) return [];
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
  return sources.slice(0, k).map((l) => l.id);
}

/** Runs one command on lines given by id. Returns true when it opened insert lines. */
function run(s: EditSession, cmd: string, wanted: readonly number[], n: number | undefined): boolean {
  const { store } = s;
  const present = new Set(store.lines.map((l) => l.id));
  const ids = wanted.filter((id) => present.has(id));
  // Only I and TE work without a line, on the Top of Data marker.
  if (!ids.length && ((cmd !== 'I' && cmd !== 'TE') || wanted.length)) return false;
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
    case 'HX': s.toggleHex(ids); return false;
    case 'TE': s.startTextEntry(ids[0] ?? TOP_ID, n); return false;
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
