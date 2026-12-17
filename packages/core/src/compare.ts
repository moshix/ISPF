import { diffLines, type Hunk } from './diff.ts';
import { compareKey } from './numbers.ts';
import type { Token } from './primary.ts';
import { CommandError } from './search.ts';
import type { EditSession } from './session.ts';
import type { EditLine } from './store.ts';

/**
 * COMPARE, after "COMPARE—Edit Compare" in chapter 10 of z/OS ISPF Edit and Edit Macros:
 * lines that exist only in the edited data get labels .OAAAA, .OAAAB, ... and are shown in
 * blue; lines that exist only in the other file are inserted as information lines, which are
 * never saved. An information line that stands for a changed line is flagged ==CHG>, one for
 * a line that is gone ==MDL>. RESET or RESET SPECIAL removes them, MD makes one data, and
 * RESET LABEL removes the labels.
 */

/** The labels that COMPARE gives. The HILITE colors are off on lines with them. */
export const COMPARE_LABEL = /^\.O[A-Z]{4}$/;
const LABELS = 26 ** 4;

/** .OAAAA for 0, .OAAAB for 1, and so on. */
function labelName(n: number): string {
  let out = '';
  for (let i = 0; i < 4; i++, n = Math.floor(n / 26)) out = String.fromCharCode(65 + (n % 26)) + out;
  return `.O${out}`;
}

/** Lines above and below the differences that COMPARE ... EXCLUDE shows. ISPF sets it on a panel. */
const DEFAULT_CONTEXT = 3;
const contexts = new WeakMap<EditSession, number>();

const EXCLUDE_WORDS = new Set(['X', 'EX', 'EXC', 'EXCLUDE', 'EXCLUDED']);

export async function compare(s: EditSession, tokens: readonly Token[]): Promise<number> {
  let name: Token | undefined;
  let exclude = false;
  let session = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const up = t.quoted ? '' : t.text.toUpperCase();
    if (EXCLUDE_WORDS.has(up)) {
      exclude = true;
      // In place of the field on the panel of ISPF: a number right after EXCLUDE.
      const n = tokens[i + 1];
      if (n && !n.quoted && /^\d+$/.test(n.text)) {
        if (Number(n.text) > 12) throw new CommandError('Invalid number', 'COMPARE EXCLUDE shows 0 to 12 lines around each difference');
        contexts.set(s, Number(n.text));
        i++;
      }
    } else if (up === 'SESSION' || up === '*') session = true;
    else if (up === 'NEXT') throw new CommandError('NEXT not available', 'COMPARE NEXT needs a library concatenation, which files here do not have. Name the file to compare with', 12);
    else if (up === 'SAVE' || up === 'SYSIN' || /^VOL\(/.test(up) || up === '/') throw new CommandError('Operand not supported', `${up} belongs to SuperC on z/OS. Here COMPARE takes a file, a member, * or SESSION, and EXCLUDE`, 12);
    else if (name) throw new CommandError('Too many operands', 'COMPARE takes one file name. Put quotes around a name that contains blanks', 12);
    else name = t;
  }
  const context = contexts.get(s) ?? DEFAULT_CONTEXT;
  if (session && name) throw new CommandError('Conflicting operands', `Use COMPARE ${name.text} or COMPARE *, not both`, 12);
  if (!session && !name) {
    if (exclude) return excludeAround(s, context);
    throw new CommandError('Enter a file name', 'COMPARE needs a member, a file, or * for the saved version. COMPARE X alone hides the lines away from labels and information lines', 12);
  }
  // A member name may come as (member or (member), as in ISPF.
  const target = name && !name.quoted ? name.text.replace(/^\((.*?)\)?$/, '$1') : name?.text ?? '';
  let other: readonly string[];
  if (session) other = s.savedLines();
  else {
    try {
      other = await s.host.readText(target, s);
    } catch (e) {
      // For a macro, as in ISPF: 8 means that the file was not found or could not be read.
      if (e instanceof CommandError) throw new CommandError(e.short, e.long, 8);
      throw e;
    }
  }
  const what = session ? 'the saved version' : target;
  const { onlyHere, onlyThere } = mark(s, other);
  if (exclude) excludeAround(s, context);
  if (!onlyHere && !onlyThere) {
    s.setMessage('No differences', `The data is the same as ${what}`);
    return 0;
  }
  const first = s.store.lines.findIndex((l) => (l.kind === 'info' && l.compared) || l.labels?.some((x) => x.level === 0 && COMPARE_LABEL.test(x.name)));
  if (first >= 0 && !s.isVisible(first)) { s.top = first; s.clampTop(); }
  s.setMessage(`${onlyHere + onlyThere} line(s) differ`, `${onlyHere} line(s) only here have labels .Oxxxx; ${onlyThere} line(s) only in ${what} are shown as information lines ==CHG> and ==MDL>. RESET removes them, and MD makes one a data line`);
  return 0;
}

/** Removes the marks of an earlier COMPARE, then marks the differences to `other`. */
function mark(s: EditSession, other: readonly string[]): { onlyHere: number; onlyThere: number } {
  const key = compareKey(s);
  const old = s.store.lines;
  const data: string[] = [];
  for (const l of old) if (l.kind === 'data') data.push(key(l.text));
  const hunks = diffLines(other.map(key), data);
  const out: EditLine[] = [];
  let label = 0;
  let onlyHere = 0;
  let onlyThere = 0;
  let h = 0;
  let labelUntil = -1;
  const addInfo = (hunk: Hunk): void => {
    const flag = hunk.bEnd > hunk.bStart ? 'CHG' : 'MDL';
    for (let i = hunk.aStart; i < hunk.aEnd; i++) out.push(s.store.make(other[i] ?? '', 'info', { compared: flag }));
    onlyThere += hunk.aEnd - hunk.aStart;
    labelUntil = Math.max(labelUntil, hunk.bEnd);
  };
  let d = 0;
  for (const line of old) {
    // What an earlier COMPARE added goes away.
    if (line.kind === 'info' && line.compared) continue;
    let next = line;
    const own = line.labels?.filter((x) => !(x.level === 0 && COMPARE_LABEL.test(x.name)));
    if (own?.length !== line.labels?.length) next = { ...line, labels: own?.length ? own : undefined };
    if (line.kind === 'data') {
      for (; h < hunks.length && hunks[h]!.bStart === d; h++) addInfo(hunks[h]!);
      if (d < labelUntil) {
        onlyHere++;
        // A label of the user stays: a line has one label per level.
        if (!next.labels?.some((x) => x.level === 0) && label < LABELS) next = { ...next, labels: [...(next.labels ?? []), { name: labelName(label++), level: 0 }] };
      }
      d++;
    }
    out.push(next);
  }
  for (; h < hunks.length; h++) addInfo(hunks[h]!);
  s.store.replaceAll(out);
  return { onlyHere, onlyThere };
}

/**
 * COMPARE EXCLUDE: hides every data line except those with labels, and `n` lines above and
 * below them and above and below information lines. A difference array over the data line
 * numbers marks the ranges in one pass.
 */
function excludeAround(s: EditSession, n: number): number {
  const lines = s.store.lines;
  const count = s.store.dataCount;
  const cover = new Int32Array(count + 1);
  const keep = (from: number, to: number): void => {
    const a = Math.max(0, from);
    const b = Math.min(count - 1, to);
    if (a > b) return;
    cover[a]!++;
    cover[b + 1]!--;
  };
  let d = 0;
  for (const line of lines) {
    if (line.kind === 'data') {
      if (line.labels?.some((x) => x.level <= s.macroLevel)) keep(d - n, d + n);
      d++;
    } else if (line.kind === 'info') {
      // Between data lines d - 1 and d: n lines above it and n lines below.
      keep(d - n, d + n - 1);
    }
  }
  const out = lines.slice();
  let changed = false;
  let shown = 0;
  d = 0;
  lines.forEach((line, i) => {
    if (line.kind !== 'data') return;
    shown += cover[d]!;
    d++;
    const excluded = shown <= 0;
    if (!!line.excluded === excluded) return;
    out[i] = { ...line, excluded };
    changed = true;
  });
  if (changed) s.store.replaceAll(out);
  s.clampTop();
  return 0;
}
