/**
 * The search of FIND … FUZZY: places in a line that are similar to a string.
 *
 * A line is read as symbols. Letters are compared without case and accents, or exactly with the
 * operand CAPS. One or two blanks, underscores, hyphens or periods between words are one separator,
 * and the string knows where its own words begin: customer_name, "customer name" and customerName
 * are the same. Separators at the ends of the string do not count: "_name " is "name". Each missing, extra or wrong letter, each pair of swapped letters, and a separator
 * inside a word is one mistake.
 *
 * How many mistakes are allowed depends on the length; see toleranceOf(). A place that begins or
 * ends in the middle of a word gets one less for each of the two ends. Without that rule, "count"
 * would find "cont" in every content, context and continue. The end before a plural s counts as the
 * end of the word. In strings of 3 or 4 letters the first letter must be right: "for" would find every
 * "or", and "text" every "next". Places without a mistake are always found, as with FIND.
 */
import type { Columns, Context, Hit } from './search.ts';
import { columnMap, isPlain } from './width.ts';

/** Mistakes that are allowed in a string with this many letters and digits. */
export function toleranceOf(letters: number): 0 | 1 | 2 | 3 {
  return letters < 3 ? 0 : letters < 7 ? 1 : letters < 12 ? 2 : 3;
}

// ----------------------------------------------------------------- symbols

/** Kinds of characters. Everything up to DIGIT is part of a word. */
const LETTER = 1;
const UPPER = 2;
/** Scripts without blanks between words: every character can begin or end a word. */
const UNSPACED = 3;
const DIGIT = 4;
/** Other characters, such as a bracket. They are never a mistake: only the same one in the string matches. */
const OTHER = 5;
const SEPARATOR = 6;
/** Accents and invisible characters belong to the symbol before them. */
const MARK = 7;

const SEPARATORS = ' \t_-.\u00a0\u2010\u2011';
const APOSTROPHES = "'\u2019";
const UNSPACED_SCRIPT = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function classify(ch: string): number {
  if (SEPARATORS.includes(ch)) return SEPARATOR;
  if (/[\p{M}\p{Cf}]/u.test(ch)) return MARK;
  if (/\p{N}/u.test(ch)) return DIGIT;
  if (!/\p{L}/u.test(ch)) return OTHER;
  return UNSPACED_SCRIPT.test(ch) ? UNSPACED : /\p{Lu}/u.test(ch) ? UPPER : LETTER;
}

/** Upper case by the rule that FIND has from regular expressions: one character stays one, and only ASCII becomes ASCII. */
function upper(ch: string): string {
  const up = ch.toUpperCase();
  return up.length !== 1 || (ch > '\x7f' && up <= '\x7f') ? ch : up;
}

/** The letter without its accent. From U+2000 on, a mark makes another letter, as in Japanese. */
function withoutAccent(ch: string): string {
  const parts = ch > '\x7f' && ch < '\u2000' ? ch.normalize('NFD') : ch;
  return parts.length > 1 && /^.\p{M}+$/u.test(parts) ? parts.charAt(0) : ch;
}

/** Kind (upper bits) and compared character of each UTF-16 unit, filled in when one is first seen. */
type Units = Uint32Array;
const ANY_CASE: Units = new Uint32Array(0x10000);
const EXACT_CASE: Units = new Uint32Array(0x10000);
function unitInfo(units: Units, unit: number): number {
  const known = units[unit]!;
  if (known) return known;
  const ch = String.fromCharCode(unit);
  const letter = withoutAccent(ch);
  return (units[unit] = (classify(ch) << 16) | (units === EXACT_CASE ? letter : upper(letter)).charCodeAt(0));
}

/** The symbols of one line. The arrays are used again for the next line. */
interface Symbols {
  count: number;
  /** Compared character, 0 for a separator, or -1 for a gap that is too wide for one. */
  code: Int32Array;
  kind: Uint8Array;
  /** Where each symbol is in the text. */
  start: Int32Array;
  end: Int32Array;
}
const symbolsFor = (size: number): Symbols => ({ count: 0, code: new Int32Array(size), kind: new Uint8Array(size), start: new Int32Array(size), end: new Int32Array(size) });

/** Separators that may stand together. More of them, such as the gap between two columns, end a place. */
const MAX_RUN = 2;

function readSymbols(text: string, out: Symbols, maxRun: number, units: Units): void {
  const kindAt = (i: number): number => (i < text.length ? unitInfo(units, text.charCodeAt(i)) >>> 16 : 0);
  let n = 0;
  let i = 0;
  while (i < text.length) {
    const unit = text.charCodeAt(i);
    const info = unitInfo(units, unit);
    let kind = info >>> 16;
    let code = info & 0xffff;
    let end = i + 1;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      code = text.codePointAt(i) ?? unit;
      if (code > 0xffff) {
        end = i + 2;
        kind = classify(String.fromCodePoint(code));
      }
    }
    if (kind === MARK && n) {
      out.end[n - 1] = end;
      i = end;
      continue;
    }
    if (kind === SEPARATOR) {
      while (kindAt(end) === SEPARATOR) end++;
      if (end - i > maxRun) kind = OTHER;
      code = kind === OTHER ? -1 : 0;
    } else if (kind === OTHER && APOSTROPHES.includes(text.charAt(i)) && n && out.kind[n - 1]! <= DIGIT && kindAt(end) > 0 && kindAt(end) <= DIGIT) {
      // The one in don't is inside a word; others are quotes.
      kind = SEPARATOR;
      code = 0;
    }
    out.code[n] = code;
    out.kind[n] = kind === MARK ? OTHER : kind;
    out.start[n] = i;
    out.end[n++] = end;
    i = end;
  }
  out.count = n;
}

/** True when a word, or a part of one as in customerName, begins at symbol `i` or ends before it. */
function isEdge(s: Symbols, i: number): boolean {
  if (i <= 0 || i >= s.count) return true;
  const a = s.kind[i - 1]!;
  const b = s.kind[i]!;
  if (a > DIGIT || b > DIGIT || a === UNSPACED || b === UNSPACED) return true;
  if ((a === DIGIT) !== (b === DIGIT)) return true;
  if (b !== UPPER) return false;
  // customer|Name, and HTTP|Server: the last capital belongs to the word after it.
  return a === LETTER || (i + 1 < s.count && s.kind[i + 1] === LETTER);
}

/** Like isEdge, for the end of a place: customer|s ends there too. */
function endsWord(s: Symbols, i: number): boolean {
  if (isEdge(s, i)) return true;
  const code = s.code[i]!;
  return (code === PLURAL || code === SMALL_PLURAL) && isEdge(s, i + 1);
}

// ----------------------------------------------------------------- matcher

const PLURAL = 'S'.charCodeAt(0);
const SMALL_PLURAL = 's'.charCodeAt(0);
const alphanumeric = (text: string, i: number): boolean => /^[A-Za-z0-9]$/.test(text.charAt(i));

/*
 * A way to a cell of the table is one number, so that the smaller number is the better way. It has,
 * from the highest digits: mistakes plus ends inside a word, mistakes alone, and the start. With the
 * same mistakes, the longer place wins: a-bcd and not bcd for "abcd".
 */
const PLACES = 2 ** 40;
const MISTAKE = 9 * PLACES;
const INSIDE = 8 * PLACES;

/** Bits of an entry in the table of the filter; the lower ones are the places of the character in the string. */
const FILTER_LENGTH = 28;
const SKIP = 1 << 28;
const BARRIER = 1 << 29;
const KNOWN = 1 << 30;

/** Characters that can be nothing or a separator, depending on those beside them. The filter ignores them. */
const isSkipped = (kind: number, code: number): boolean => kind === SEPARATOR || kind === MARK || APOSTROPHES.includes(String.fromCodePoint(code));

/** Lines whose places are remembered: the ones on the screen are asked for with each key. */
const REMEMBERED = 300;

/** Ends the search in a line that was made to overlap endlessly; two passes are enough for real text. */
const MAX_PASSES = 10;

/** Says whether a place may begin, or end, with a symbol. */
type Check = (symbol: number) => boolean;

export class FuzzyMatcher {
  /** Mistakes allowed in this string. */
  readonly tolerance: number;
  /** The string is too short to find it without its first letter. */
  private readonly keepsFirst: boolean;
  private readonly units: Units;
  private readonly codes: readonly number[];
  /** The start of the string for mayMatch(), without characters that it skips. */
  private readonly filter: readonly number[];
  /** True where a new word of the string begins: a separator there is free. */
  private readonly breaks: readonly boolean[];
  private readonly maxRun: number;
  private readonly masks = new Int32Array(0x10000);
  private readonly remembered = new Map<string, { readonly cols: Columns; readonly hits: readonly Hit[] }>();
  private symbols = symbolsFor(1024);

  /** With `exactCase`, a letter in the other case is a wrong letter. */
  constructor(text: string, private readonly context: Context = 'CHARS', exactCase = false) {
    this.units = exactCase ? EXACT_CASE : ANY_CASE;
    const string = text.trim();
    this.maxRun = (string.match(/[ \t_.\-\u00a0\u2010\u2011]+/g) ?? []).reduce((most, run) => Math.max(most, run.length), MAX_RUN);
    const s = symbolsFor(string.length);
    readSymbols(string, s, this.maxRun, this.units);
    const codes: number[] = [];
    const breaks: boolean[] = [];
    let letters = 0;
    for (let i = 0; i < s.count; i++) {
      if (s.kind[i] === SEPARATOR) continue;
      if (s.kind[i]! <= DIGIT) letters++;
      codes.push(s.code[i]!);
      breaks.push(codes.length > 1 && isEdge(s, i));
    }
    this.codes = codes;
    this.filter = codes.filter((code) => !isSkipped(classify(String.fromCodePoint(code)), code)).slice(0, FILTER_LENGTH);
    this.breaks = breaks;
    this.tolerance = toleranceOf(letters);
    this.keepsFirst = letters < 5;
  }

  /** False for a string of separators only, which has nothing that could be similar. */
  get usable(): boolean {
    return this.codes.length > 0;
  }

  /** First place that starts at or after `from`. */
  next(text: string, from: number, cols: Columns): Hit | undefined {
    const hits = this.hits(text, cols);
    return hits[firstFrom(hits, from)];
  }

  /** Last place that starts before `before`. */
  previous(text: string, before: number, cols: Columns): Hit | undefined {
    const hits = this.hits(text, cols);
    return hits[firstFrom(hits, before) - 1];
  }

  /**
   * All places in the line, from left to right and without overlaps. They do not depend on the
   * cursor, so NEXT, PREV, ALL and the marks on the screen always agree.
   */
  hits(text: string, cols: Columns): readonly Hit[] {
    const known = this.remembered.get(text);
    if (known && known.cols.start === cols.start && known.cols.end === cols.end && known.cols.exact === cols.exact) return known.hits;
    const hits = this.usable && this.mayMatch(text) ? this.search(text, cols) : [];
    if (hits.length || text.length > 500) {
      if (this.remembered.size >= REMEMBERED) this.remembered.clear();
      this.remembered.set(text, { cols, hits });
    }
    return hits;
  }

  private mask(unit: number): number {
    const info = unitInfo(this.units, unit);
    const kind = info >>> 16;
    let mask = KNOWN;
    if (isSkipped(kind, unit)) mask |= SKIP;
    else mask |= this.places(info & 0xffff) | (kind === OTHER ? BARRIER : 0);
    return (this.masks[unit] = mask);
  }

  private places(code: number): number {
    let places = 0;
    for (let i = 0; i < this.filter.length; i++) if (this.filter[i] === code) places |= 1 << i;
    return places;
  }

  /**
   * A fast test that only says no when the line has nothing similar; most lines end here.
   *
   * It is the algorithm of Wu and Manber. Bit i of `r1` says that the first i + 1 characters of
   * the string match with at most one mistake up to here, and all these bits move on together in
   * a few operations. Separators do not exist here, the ends of words do not count, and of a long
   * string only the start is used: all of that can only let more lines through.
   */
  private mayMatch(text: string): boolean {
    const { masks, tolerance } = this;
    if (!this.filter.length) return true;
    const done = 1 << (this.filter.length - 1);
    let [r0, r1, r2, r3] = [0, 1, 3, 7];
    // The values one character earlier, for two swapped letters.
    let [p0, p1, p2, before] = [0, 0, 0, 0];
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      let mask = masks[unit]! || this.mask(unit);
      if (mask & SKIP) continue;
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const code = text.codePointAt(i) ?? 0;
        if (code > 0xffff) {
          const kind = classify(String.fromCodePoint(code));
          i++;
          if (isSkipped(kind, code)) continue;
          mask = this.places(code) | (kind === OTHER ? BARRIER : 0);
        }
      }
      const n0 = ((r0 << 1) | 1) & mask;
      if (n0 & done) return true;
      if (tolerance) {
        // All ones unless the character is one that cannot be a mistake.
        const open = mask & BARRIER ? 0 : -1;
        const swap = (mask << 1) & before;
        const n1 = (((r1 << 1) | 1) & mask) | ((r0 | (r0 << 1) | 1) & open) | (n0 << 1) | 1 | (((p0 << 2) | 2) & swap);
        if (n1 & done) return true;
        if (tolerance > 1) {
          const n2 = (((r2 << 1) | 1) & mask) | ((r1 | (r1 << 1) | 1) & open) | (n1 << 1) | 1 | (((p1 << 2) | 2) & swap);
          if (n2 & done) return true;
          if (tolerance > 2) {
            r3 = (((r3 << 1) | 1) & mask) | ((r2 | (r2 << 1) | 1) & open) | (n2 << 1) | 1 | (((p2 << 2) | 2) & swap);
            if (r3 & done) return true;
          }
          p2 = r2;
          r2 = n2;
        }
        p1 = r1;
        r1 = n1;
      }
      p0 = r0;
      r0 = n0;
      before = mask;
    }
    return false;
  }

  private search(text: string, cols: Columns): readonly Hit[] {
    if (this.symbols.code.length < text.length) this.symbols = symbolsFor(text.length);
    const s = this.symbols;
    // The arrays for a very long line are not kept.
    if (text.length > 1_000_000) this.symbols = symbolsFor(1024);
    readSymbols(text, s, this.maxRun, this.units);
    const taken = new Uint8Array(s.count);
    const { context } = this;
    const canStart: Check = (i) => {
      const at = s.start[i]!;
      if (cols.exact ? at !== cols.start : at < cols.start) return false;
      return context === 'CHARS' || alphanumeric(text, at - 1) === (context === 'SUFFIX');
    };
    const canEnd: Check = (i) => {
      const at = s.end[i]!;
      if (!cols.exact && at > cols.end) return false;
      return context === 'CHARS' || alphanumeric(text, at) === (context === 'PREFIX');
    };
    const places = this.exactPlaces(s, taken, canStart, canEnd);
    // Each pass knows one place for each end. The few that overlap a better one can have a shorter place beside it.
    for (let pass = 0, again = this.tolerance > 0; again && pass < MAX_PASSES; pass++) again = this.similarPlaces(s, taken, canStart, canEnd, places);
    places.sort((a, b) => a[0] - b[0]);

    // A place takes whole clusters. It is left out if that makes it cross the columns or the place before it.
    const map = isPlain(text) ? undefined : columnMap(text);
    const hits: Hit[] = [];
    let last = 0;
    for (const [from, to] of places) {
      let start = s.start[from]!;
      let end = s.end[to - 1]!;
      if (map) {
        start = map.cluster(start)[0];
        end = map.cluster(end - 1)[1];
        if (start < last || (cols.exact ? start !== cols.start : start < cols.start || end > cols.end)) continue;
      }
      hits.push({ start, end });
      last = end;
    }
    return hits;
  }

  /** Places without a mistake, anywhere in a word. Their symbols are marked as taken. */
  private exactPlaces(s: Symbols, taken: Uint8Array, canStart: Check, canEnd: Check): [number, number][] {
    const { codes, breaks } = this;
    const out: [number, number][] = [];
    for (let i = 0; i < s.count; i++) {
      if (s.code[i] !== codes[0] || s.kind[i] === SEPARATOR || !canStart(i)) continue;
      let at = i + 1;
      let matched = 1;
      for (; matched < codes.length && at < s.count; at++) {
        if (s.kind[at] === SEPARATOR) {
          if (!breaks[matched]) break;
        } else if (s.code[at] === codes[matched]) matched++;
        else break;
      }
      if (matched < codes.length || !canEnd(at - 1)) continue;
      out.push([i, at]);
      taken.fill(1, i, at);
      i = at - 1;
    }
    return out;
  }

  /**
   * Adds the places with mistakes, the best ones first. True if another pass could find more.
   * This is the usual table of edit distances, one column for each symbol of the line: cell i
   * is the best way to match the first i characters
   * of the string with a place that ends here. Cells with too many mistakes are not computed, so
   * the work for a symbol hardly depends on the length of the string.
   */
  private similarPlaces(s: Symbols, taken: Uint8Array, canStart: Check, canEnd: Check, places: [number, number][]): boolean {
    const { codes, breaks, tolerance, keepsFirst } = this;
    const m = codes.length;
    const limit = (tolerance * 8 + 7) * PLACES;
    let older = new Float64Array(m + 1).fill(Infinity);
    let old = new Float64Array(m + 1).fill(Infinity);
    let now = new Float64Array(m + 1).fill(Infinity);
    // The highest cell of each column that is not infinite.
    let [nowTop, olderTop, oldTop] = [-1, -1, -1];
    /** The way that starts at symbol `t`, before any character of the string. */
    const begin = (t: number): number =>
      t < s.count && !taken[t] && s.kind[t] !== SEPARATOR && canStart(t) ? (isEdge(s, t) ? t : INSIDE + t) : Infinity;
    const found: { key: number; from: number; to: number }[] = [];
    old[0] = begin(0);
    for (let i = 0; i <= m && old[i]! < limit; i++) {
      oldTop = i;
      if (i < m && !keepsFirst && old[i]! + MISTAKE < limit) old[i + 1] = old[i]! + MISTAKE;
    }

    for (let t = 0; t < s.count; t++) {
      const code = s.code[t]!;
      const kind = s.kind[t]!;
      const separator = kind === SEPARATOR;
      // Any other symbol that is not in the string ends all places.
      const word = kind <= DIGIT;
      const swaps = word && t > 0 && !taken[t - 1] && s.kind[t - 1]! <= DIGIT;
      const before = swaps ? s.code[t - 1]! : -1;
      const reach = taken[t] ? 0 : Math.max(oldTop + 1, olderTop + 2);
      // Cell 0 can also hold an extra character in front of the string, which WORD needs.
      const extraFirst = word && !taken[t] && !keepsFirst ? old[0]! + MISTAKE : Infinity;
      now[0] = Math.min(extraFirst < limit ? extraFirst : Infinity, begin(t + 1));
      let top = now[0] < Infinity ? 0 : -1;
      let i = 1;
      for (; i <= m; i++) {
        // The first character can be missing or wrong only in a longer string.
        const fixed = keepsFirst && i === 1;
        let best = fixed ? Infinity : now[i - 1]! + MISTAKE;
        if (i <= reach) {
          if (separator) {
            if (i < m) best = Math.min(best, old[i]! + (breaks[i] ? 0 : MISTAKE));
          } else {
            if (codes[i - 1] === code) best = Math.min(best, old[i - 1]!);
            else if (word && !fixed) best = Math.min(best, old[i - 1]! + MISTAKE);
            if (word) best = Math.min(best, old[i]! + MISTAKE);
            if (swaps && i > 1 && codes[i - 2] === code && codes[i - 1] === before) best = Math.min(best, older[i - 2]! + MISTAKE);
          }
        } else if (best >= limit && !fixed) break;
        now[i] = best < limit ? best : Infinity;
        if (best < limit) top = i;
      }
      // The array still has the column from three symbols ago, which may have been longer.
      for (; i <= nowTop; i++) now[i] = Infinity;
      if (top === m && !separator && !taken[t] && canEnd(t)) {
        const key = now[m]! + (endsWord(s, t + 1) ? 0 : INSIDE);
        if (key < limit) found.push({ key: Math.floor(key / PLACES), from: key % PLACES, to: t + 1 });
      }
      [older, old, now] = [old, now, older];
      [nowTop, olderTop, oldTop] = [olderTop, oldTop, top];
    }

    found.sort((a, b) => a.key - b.key || a.from - b.from || b.to - a.to);
    // A place is hardly longer than the string, so looking at each symbol is cheap.
    const overlapping = found.filter(({ from, to }) => {
      if (taken.subarray(from, to).includes(1)) return true;
      taken.fill(1, from, to);
      places.push([from, to]);
      return false;
    });
    return overlapping.length < found.length && overlapping.some(({ to }) => !taken[to - 1]);
  }
}

/** Number of the first hit that starts at or after `from`. */
function firstFrom(hits: readonly Hit[], from: number): number {
  let low = 0;
  let high = hits.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (hits[mid]!.start < from) low = mid + 1;
    else high = mid;
  }
  return low;
}

let recent: { readonly text: string; readonly context: Context; readonly exactCase: boolean; readonly matcher: FuzzyMatcher } | undefined;
/** The matcher for a string. The last one is kept, with its remembered lines: F5 asks for the same one again. */
export function fuzzyMatcher(text: string, context: Context, exactCase: boolean): FuzzyMatcher {
  if (recent?.text !== text || recent.context !== context || recent.exactCase !== exactCase) {
    recent = { text, context, exactCase, matcher: new FuzzyMatcher(text, context, exactCase) };
  }
  return recent.matcher;
}
