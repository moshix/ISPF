/**
 * A line difference for COMPARE: which lines of `a` (the other file) and of `b` (the edited
 * file) have no partner on the other side. Lines are matched in order, as a longest common
 * subsequence would, but long files are not compared cell by cell:
 *
 * 1. Equal lines at the start and the end are taken off first.
 * 2. In a long range, lines that occur exactly once on each side are anchors (patience diff).
 *    The longest run of anchors that are in the same order on both sides splits the range
 *    into smaller ones, which are compared again.
 * 3. A short range, or one without anchors, gets the Myers O(ND) algorithm, which is fast when
 *    the sides differ in few lines. It stops after a fixed amount of work; the rest of the
 *    range then counts as replaced, which is correct, only not the smallest difference.
 */

/** Lines a[aStart, aEnd) were replaced by b[bStart, bEnd). One of the two may be empty. */
export interface Hunk {
  readonly aStart: number;
  readonly aEnd: number;
  readonly bStart: number;
  readonly bEnd: number;
}

/** Ranges longer than this look for anchors before Myers runs. */
const ANCHOR_SIZE = 2000;
/**
 * Steps that Myers may take for one range before it gives up. The copies of v for the way
 * back grow with the steps too: at most about twice as many numbers, here 32 MB.
 */
const MYERS_BUDGET = 4_000_000;

export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  // Equal texts get equal numbers, so that the work below compares numbers, not strings.
  const ids = new Map<string, number>();
  const intern = (lines: readonly string[]): Int32Array => {
    const out = new Int32Array(lines.length);
    lines.forEach((l, i) => {
      let id = ids.get(l);
      if (id === undefined) ids.set(l, (id = ids.size));
      out[i] = id;
    });
    return out;
  };
  const x = intern(a);
  const y = intern(b);
  const out: Hunk[] = [];
  // A stack instead of recursion: anchors can split a range many times.
  const work: [number, number, number, number][] = [[0, x.length, 0, y.length]];
  while (work.length) {
    let [aLo, aHi, bLo, bHi] = work.pop()!;
    while (aLo < aHi && bLo < bHi && x[aLo] === y[bLo]) { aLo++; bLo++; }
    while (aLo < aHi && bLo < bHi && x[aHi - 1] === y[bHi - 1]) { aHi--; bHi--; }
    if (aLo === aHi || bLo === bHi) {
      if (aLo < aHi || bLo < bHi) out.push({ aStart: aLo, aEnd: aHi, bStart: bLo, bEnd: bHi });
      continue;
    }
    if (aHi - aLo + bHi - bLo > ANCHOR_SIZE) {
      const anchors = uniqueAnchors(x, y, aLo, aHi, bLo, bHi);
      if (anchors.length) {
        // The gaps between the anchors, pushed in reverse so that they come out in order.
        let [pa, pb] = [aHi, bHi];
        for (let k = anchors.length - 1; k >= 0; k--) {
          const [ia, ib] = anchors[k]!;
          work.push([ia + 1, pa, ib + 1, pb]);
          [pa, pb] = [ia, ib];
        }
        work.push([aLo, pa, bLo, pb]);
        continue;
      }
    }
    const hunks = myers(x, y, aLo, aHi, bLo, bHi);
    if (hunks) for (const h of hunks) out.push(h);
    else out.push({ aStart: aLo, aEnd: aHi, bStart: bLo, bEnd: bHi });
  }
  return mergeHunks(out.sort((p, q) => p.aStart - q.aStart || p.bStart - q.bStart));
}

/** Joins hunks that touch, so that each block of differences is one hunk. */
function mergeHunks(hunks: readonly Hunk[]): Hunk[] {
  const out: Hunk[] = [];
  for (const h of hunks) {
    const last = out.at(-1);
    if (last && last.aEnd === h.aStart && last.bEnd === h.bStart) out[out.length - 1] = { ...last, aEnd: h.aEnd, bEnd: h.bEnd };
    else out.push(h);
  }
  return out;
}

/**
 * Pairs of positions of lines that occur once in each range, and in the same order on both
 * sides: the longest increasing subsequence of their positions in `b`, in O(n log n).
 */
function uniqueAnchors(x: Int32Array, y: Int32Array, aLo: number, aHi: number, bLo: number, bHi: number): [number, number][] {
  // Per text: how often in a, how often in b, and where. -1 marks "more than once".
  const inA = new Map<number, number>();
  for (let i = aLo; i < aHi; i++) inA.set(x[i]!, inA.has(x[i]!) ? -1 : i);
  const inB = new Map<number, number>();
  for (let j = bLo; j < bHi; j++) {
    const id = y[j]!;
    if (inA.get(id) === undefined || inA.get(id)! < 0) continue;
    inB.set(id, inB.has(id) ? -1 : j);
  }
  const pairs: [number, number][] = [];
  for (let i = aLo; i < aHi; i++) {
    const j = inB.get(x[i]!);
    if (j !== undefined && j >= 0 && inA.get(x[i]!) === i) pairs.push([i, j]);
  }
  if (!pairs.length) return [];
  // Patience sorting: tails[k] is the pair that ends the best run of length k + 1.
  const tails: number[] = [];
  const before = new Int32Array(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p++) {
    const j = pairs[p]![1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) before[p] = tails[lo - 1]!;
    tails[lo] = p;
  }
  const out: [number, number][] = [];
  for (let p = tails.at(-1) ?? -1; p >= 0; p = before[p]!) out.push(pairs[p]!);
  return out.reverse();
}

/**
 * The Myers algorithm for one range. `v[k]` is the furthest x on diagonal k = x - y after d
 * differences; a copy of v is kept for each d, so that the path can be followed back. Returns
 * undefined when the budget runs out.
 */
function myers(x: Int32Array, y: Int32Array, aLo: number, aHi: number, bLo: number, bHi: number): Hunk[] | undefined {
  const n = aHi - aLo;
  const m = bHi - bLo;
  const max = n + m;
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let steps = 0;
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    const next = v;
    for (let k = -d; k <= d; k += 2) {
      // Down (an insertion from b) or right (a deletion from a), whichever reaches further.
      let px = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let py = px - k;
      while (px < n && py < m && x[aLo + px] === y[bLo + py]) { px++; py++; steps++; }
      next[offset + k] = px;
      steps++;
      if (px >= n && py >= m) { found = d; break; }
    }
    v = next;
    if (steps > MYERS_BUDGET) return undefined;
  }
  // Back from the end: at each d, which diagonal did the path come from?
  const moves: ('a' | 'b' | '=')[] = [];
  let px = n;
  let py = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d]!;
    // prev holds v for d - 1 at diagonals -d .. d, shifted by d + 1.
    const at = (k: number): number => prev[k + d + 1]!;
    const k = px - py;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const sx = at(pk);
    const sy = sx - pk;
    const startX = down ? sx : sx + 1;
    const startY = startX - k;
    while (px > startX && py > startY) { moves.push('='); px--; py--; }
    moves.push(down ? 'b' : 'a');
    px = sx;
    py = sy;
  }
  // The moves are in reverse; consecutive moves that are no '=' form one hunk.
  const hunks: Hunk[] = [];
  let ia = aLo + px;
  let ib = bLo + py;
  let open: { aStart: number; aEnd: number; bStart: number; bEnd: number } | undefined;
  for (let i = moves.length - 1; i >= 0; i--) {
    const mv = moves[i]!;
    if (mv === '=') {
      if (open) hunks.push(open);
      open = undefined;
      ia++;
      ib++;
      continue;
    }
    open ??= { aStart: ia, aEnd: ia, bStart: ib, bEnd: ib };
    if (mv === 'a') open.aEnd = ++ia;
    else open.bEnd = ++ib;
  }
  if (open) hunks.push(open);
  return hunks;
}
