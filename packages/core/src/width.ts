/**
 * Characters as people see them, and the screen columns they take.
 *
 * Text is indexed in UTF-16 units, as JavaScript strings are. A cluster is what the user
 * takes for one character: a letter with its accents, a flag, or an emoji family. The
 * cursor never stops inside one. Each cluster takes one or two screen columns, except a tab,
 * which reaches to the next tab stop.
 */

export const DEFAULT_TAB_SIZE = 4;
export const MAX_TAB_SIZE = 8;

/** Columns between tab stops, from 1 to MAX_TAB_SIZE. One setting for the whole editor; see setTabSize. */
let tabSize = DEFAULT_TAB_SIZE;

/** The columns between tab stops that apply now. */
export function getTabSize(): number {
  return tabSize;
}

/**
 * Sets the columns between tab stops. An edit session sets its own size before it draws or
 * takes a key, so two split screens can differ. The maps of lines with tabs are kept per
 * size (see columnMap), so switching back and forth makes nothing again.
 */
export function setTabSize(size: number): void {
  tabSize = Math.min(MAX_TAB_SIZE, Math.max(1, Math.trunc(size) || 1));
}

/** Unicode 16 East Asian Width W and F, in hexadecimal. Gaps of unassigned characters are filled. */
const WIDE_RANGES = `1100-115f 231a-231b 2329-232a 23e9-23ec 23f0 23f3 25fd-25fe 2614-2615 2630-2637 2648-2653 267f 268a-268f
2693 26a1 26aa-26ab 26bd-26be 26c4-26c5 26ce 26d4 26ea 26f2-26f3 26f5 26fa 26fd 2705 270a-270b 2728 274c 274e 2753-2755 2757
2795-2797 27b0 27bf 2b1b-2b1c 2b50 2b55 2e80-303e 3041-3247 3250-a4c6 a960-a97c ac00-d7a3 f900-faff fe10-fe19 fe30-fe6b
ff01-ff60 ffe0-ffe6 16fe0-1b2fb 1d300-1d376 1f004 1f0cf 1f18e 1f191-1f19a 1f200-1f320 1f32d-1f335 1f337-1f37c 1f37e-1f393
1f3a0-1f3ca 1f3cf-1f3d3 1f3e0-1f3f0 1f3f4 1f3f8-1f43e 1f440 1f442-1f4fc 1f4ff-1f53d 1f54b-1f54e 1f550-1f567 1f57a 1f595-1f596
1f5a4 1f5fb-1f64f 1f680-1f6c5 1f6cc 1f6d0-1f6d2 1f6d5-1f6df 1f6eb-1f6ec 1f6f4-1f6fc 1f7e0-1f7f0 1f90c-1f93a 1f93c-1f945
1f947-1f9ff 1fa70-1faf8 20000-3fffd`;
const parseRanges = (text: string): [number, number][] => text.split(/\s+/).map((part) => {
  const [from = '', to = from] = part.split('-');
  return [parseInt(from, 16), parseInt(to, 16)];
});
const WIDE = parseRanges(WIDE_RANGES);

/** Marks, invisible format characters, and the Hangul vowels and finals that join the letter before them. */
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}ᅠ-ᇿힰ-퟿]$/u;

/** Columns that one code point adds, as terminals count them. Ambiguous characters take one. */
export function codePointWidth(code: number): 0 | 1 | 2 {
  if (code < 0x300) return 1;
  const atom = ATOM[code];
  if (atom === 1 || atom === 2) return atom;
  if (ZERO.test(String.fromCodePoint(code))) return 0;
  let low = 0;
  let high = WIDE.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [from, to] = WIDE[mid] ?? [0, 0];
    if (code < from) high = mid - 1;
    else if (code > to) low = mid + 1;
    else return 2;
  }
  return 1;
}

/**
 * The common characters that never join with each other, so that two of them in a row are
 * two clusters. They are the fast path: only what is left goes through the slow segmenter.
 */
const NARROW_ATOMS = parseRanges('0-2ff 370-482 48a-52f 5d0-5ea 2010-2027 2030-203b 20a0-20bf 2190-2211 2500-259f');
const WIDE_ATOMS = parseRanges('3001-3029 3041-3096 309b-30ff 3400-4dbf 4e00-9fff ac00-d7a3 ff01-ff60');
const ATOM = new Uint8Array(0x10000);
for (const [from, to] of NARROW_ATOMS) ATOM.fill(1, from, to + 1);
for (const [from, to] of WIDE_ATOMS) ATOM.fill(2, from, to + 1);

/**
 * Text in which every UTF-16 unit is one cluster of one column: index and column are the same.
 * A tab is one cluster too, but its width depends on where it starts, so it is not plain.
 */
const PLAIN = new RegExp(`^[${NARROW_ATOMS.map(([from, to]) => `\\u${from.toString(16).padStart(4, '0')}-\\u${to.toString(16).padStart(4, '0')}`).join('')}]*$`);
export const isPlain = (text: string): boolean => PLAIN.test(text) && !text.includes('\t');

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Calls `visit` with the start and end of each cluster. */
function eachSpan(text: string, visit: (start: number, end: number) => void): void {
  const atom = (i: number): number => ATOM[text.charCodeAt(i)] ?? 0;
  let i = 0;
  while (i < text.length) {
    if (atom(i) && (i + 1 === text.length || atom(i + 1))) {
      visit(i, ++i);
      continue;
    }
    // A part for the segmenter ends between two characters that certainly do not join.
    let end = i + 1;
    while (end < text.length && !(atom(end - 1) && atom(end))) end++;
    for (const { segment, index } of segmenter.segment(text.slice(i, end))) {
      let at = i + index;
      const to = at + segment.length;
      // Some format characters belong to the cluster after them. They get a placeholder of their own.
      while (to - at > 1 && /^[\p{Cc}\p{Cf}]/u.test(text.slice(at, at + 2))) {
        const next = at + ((text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1);
        visit(at, next);
        at = next;
      }
      if (at < to) visit(at, to);
    }
    i = end;
  }
}

// ---------------------------------------------------------------- display

/** One cluster as the screen shows it. */
export interface Glyph {
  readonly text: string;
  readonly width: 1 | 2;
  /** Columns in a terminal that does not join the code points; more than `width` for an emoji family. */
  readonly reach: number;
}

/** More marks than this on one letter are not shown: a file could hold millions of them. */
const MAX_PARTS = 16;
const JOINERS = /[‌‍]+$/;
const glyphs = new Map<string, Glyph>();

/**
 * What the screen shows for a cluster. File text must never be able to control the
 * terminal, so control characters, bidi controls, lone surrogates and lone marks become
 * placeholders, and invisible characters inside a cluster are dropped unless they join it.
 */
export function glyph(cluster: string): Glyph {
  let found = glyphs.get(cluster);
  if (!found) {
    found = makeGlyph(cluster);
    if (glyphs.size >= 5000) glyphs.clear();
    if (cluster.length < 64) glyphs.set(cluster, found);
  }
  return found;
}

function makeGlyph(cluster: string): Glyph {
  const one = (text: string): Glyph => ({ text, width: 1, reach: 1 });
  const first = cluster.codePointAt(0) ?? 0x20;
  const base = String.fromCodePoint(first);
  // A tab is drawn as blanks; the column map gives it the width up to the next tab stop.
  if (first === 9) return one(' ');
  // Surrogates and private characters, then everything else without a visible form.
  if (/^[\p{Cs}\p{Co}]/u.test(base)) return one('▯');
  if (/^[\p{C}\p{M}\p{Zl}\p{Zp}]/u.test(base)) return one('.');
  // Half of a Hangul syllable: terminals draw it without a column of its own.
  if (codePointWidth(first) === 0) return one('▯');
  if (first !== 0x3000 && /^\p{Z}/u.test(base)) return one(' ');

  let text = '';
  let reach = 0;
  let parts = 0;
  for (const ch of cluster.length > 64 ? cluster.slice(0, 64) : cluster) {
    if (++parts > MAX_PARTS) break;
    const code = ch.codePointAt(0) ?? 0;
    // The black flag spells its country with invisible tags, for example for Scotland.
    const joins = code === 0x200c || code === 0x200d || (first === 0x1f3f4 && code >= 0xe0020 && code <= 0xe007f);
    if (/\p{C}/u.test(ch) && !joins) continue;
    text += ch;
    reach += codePointWidth(code);
  }
  text = text.replace(JOINERS, '');
  // Variation selector 16 asks for the colored picture, which is always wide.
  if (text.includes('️') && /^\p{Emoji}/u.test(base)) reach = Math.max(2, reach);
  return { text, width: reach >= 2 ? 2 : 1, reach: Math.max(1, reach) };
}

/** Calls `visit` with each cluster of the text as it is shown. */
export function eachGlyph(text: string, visit: (shown: Glyph) => void): void {
  eachSpan(text, (start, end) => visit(glyph(text.slice(start, end))));
}

/**
 * Calls `visit` with each cluster as it is in the text, and its width on the screen. A tab
 * reaches to the next tab stop, counted from the start of the text.
 */
export function eachCluster(text: string, visit: (cluster: string, width: number) => void): void {
  let column = 0;
  eachSpan(text, (start, end) => {
    const cluster = text.slice(start, end);
    const width = cluster === '\t' ? tabSize - (column % tabSize) : glyph(cluster).width;
    column += width;
    visit(cluster, width);
  });
}

// ---------------------------------------------------- index and column

/**
 * Converts between text indexes and screen columns of one line, both counted from 0.
 * Past the end of the text every index is one blank column.
 */
export interface ColumnMap {
  /** First column of the cluster that holds the index. */
  toColumn(index: number): number;
  /** Start of the cluster that covers the column. */
  toIndex(column: number): number;
  /** Start and end of the cluster that holds the index. */
  cluster(index: number): readonly [number, number];
}

const IDENTITY: ColumnMap = { toColumn: (n) => n, toIndex: (n) => n, cluster: (n) => [n, n + 1] };

/** Numbers of one entry in SparseMap.runs. */
const ENTRY = 5;

/**
 * Holds only the clusters that are not one unit in one column. Between them index and
 * column grow together. Equal clusters in a row share an entry, so a line of Japanese text
 * needs as little memory as one character: first index, first column, units and columns of
 * one cluster, and how many there are.
 */
class SparseMap implements ColumnMap {
  private readonly runs: Int32Array;

  constructor(text: string) {
    const runs: number[] = [];
    let column = 0;
    let [nextIndex, units, columns] = [-1, 0, 0];
    eachSpan(text, (start, end) => {
      const code = end - start === 1 ? text.charCodeAt(start) : -1;
      // A tab reaches to the next tab stop, so its width depends on the column it starts in.
      // Two tabs in a row after the first stop are equal, so they share an entry like other clusters.
      const width = code === 9 ? tabSize - (column % tabSize) : (code >= 0 && ATOM[code]) || glyph(text.slice(start, end)).width;
      if (width !== 1 || end - start !== 1) {
        if (start === nextIndex && end - start === units && width === columns) runs[runs.length - 1]!++;
        else runs.push(start, column, end - start, width, 1);
        [nextIndex, units, columns] = [end, end - start, width];
      }
      column += width;
    });
    this.runs = Int32Array.from(runs);
  }

  /** Memory for the map, roughly, in bytes. */
  get size(): number {
    return this.runs.byteLength;
  }

  /** Start of the last entry whose first index (field 0) or first column (field 1) is at most `wanted`, or -1. */
  private last(field: 0 | 1, wanted: number): number {
    let low = 0;
    let high = this.runs.length / ENTRY;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.runs[mid * ENTRY + field]! <= wanted) low = mid + 1;
      else high = mid;
    }
    return (low - 1) * ENTRY;
  }

  private entry(at: number): { start: number; column: number; units: number; width: number; count: number } {
    const { runs } = this;
    return { start: runs[at]!, column: runs[at + 1]!, units: runs[at + 2]!, width: runs[at + 3]!, count: runs[at + 4]! };
  }

  toColumn(index: number): number {
    const i = this.last(0, index);
    if (i < 0) return index;
    const { start, column, units, width, count } = this.entry(i);
    const nth = Math.floor((index - start) / units);
    return nth < count ? column + nth * width : column + count * width + index - start - count * units;
  }

  toIndex(wanted: number): number {
    const i = this.last(1, wanted);
    if (i < 0) return wanted;
    const { start, column, units, width, count } = this.entry(i);
    const nth = Math.floor((wanted - column) / width);
    return nth < count ? start + nth * units : start + count * units + wanted - column - count * width;
  }

  cluster(index: number): readonly [number, number] {
    const i = this.last(0, index);
    if (i < 0) return [index, index + 1];
    const { start, units, count } = this.entry(i);
    const nth = Math.floor((index - start) / units);
    return nth < count ? [start + nth * units, start + (nth + 1) * units] : [index, index + 1];
  }
}

/**
 * The lines on the screen are asked for again and again, so their maps are kept, the
 * newest last. Every key in a line makes a new text, so the limit is memory and not a number of lines.
 */
const maps = new Map<string, SparseMap>();
const MAX_MEMORY = 64_000_000;
let memory = 0;
const memoryOf = (text: string, map: SparseMap): number => 200 + 2 * text.length + map.size;

export function columnMap(text: string): ColumnMap {
  if (isPlain(text)) return IDENTITY;
  // Only the map of a line with tabs depends on the tab size, so only its key holds the size.
  const key = text.includes('\t') ? `${tabSize}\0${text}` : text;
  let map = maps.get(key);
  if (!map) {
    map = new SparseMap(text);
    maps.set(key, map);
    memory += memoryOf(key, map);
    for (const [old, its] of maps) {
      if (memory <= MAX_MEMORY || old === key) break;
      maps.delete(old);
      memory -= memoryOf(old, its);
    }
  }
  return map;
}

/** Columns that the text takes. */
export function textColumns(text: string): number {
  return columnMap(text).toColumn(text.length);
}

/** The index itself when it is between two clusters, otherwise the start of its cluster. */
export function clusterStart(text: string, index: number): number {
  // A tab is one unit like any plain character; only its width needs the map.
  if (PLAIN.test(text)) return index;
  return columnMap(text).cluster(index)[0];
}

/** The index itself when it is between two clusters, otherwise the end of its cluster. */
export function clusterEnd(text: string, index: number): number {
  if (PLAIN.test(text)) return index;
  const [start, end] = columnMap(text).cluster(index);
  return index === start ? index : end;
}

// ------------------------------------------------------------------ words

/** 0 for a blank, 1 for a letter, digit or underscore, 2 for any other character. */
function wordClass(cluster: string): 0 | 1 | 2 {
  if (/^\s/u.test(cluster)) return 0;
  return /^[\p{L}\p{N}\p{M}_]/u.test(cluster) ? 1 : 2;
}

/**
 * Indexes where the words of the text start. A word is a run of letters and digits, or a
 * run of other characters that are not blank, so `a.b(c)` has the words a . b ( c ).
 */
export function wordStarts(text: string): number[] {
  const starts: number[] = [];
  let previous = 0;
  // Whole clusters, so that an accent or a joined emoji never starts a word of its own.
  eachSpan(text, (start, end) => {
    const kind = wordClass(text.slice(start, end));
    if (kind && kind !== previous) starts.push(start);
    previous = kind;
  });
  return starts;
}

/** Start of the next word after `index`; after the last word, the end of the text without trailing blanks. */
export function nextWordStart(text: string, index: number): number {
  return wordStarts(text).find((s) => s > index) ?? Math.max(index, text.trimEnd().length);
}

/** Start of the word before `index`, or of the word that `index` is inside; 0 when there is none. */
export function previousWordStart(text: string, index: number): number {
  return wordStarts(text).findLast((s) => s < index) ?? 0;
}

/**
 * The part of the text in `width` columns from column `from`, filled up with `pad`. A wide
 * character that is cut at either side leaves blanks, so the result is always `width` wide.
 * Tabs become the blanks they reach over, so the result can be drawn from any column.
 */
export function sliceColumns(text: string, from: number, width: number, pad = ' '): string {
  if (width <= 0) return '';
  const map = columnMap(text);
  if (map === IDENTITY) return text.slice(from, from + width).padEnd(width, pad);
  const first = map.toIndex(from);
  // The first column can be inside a wide character or a tab: its columns in view are blanks.
  const cut = map.toColumn(first) < from;
  const start = cut ? map.cluster(first)[1] : first;
  // A tab reaches over up to MAX_TAB_SIZE columns, more than a narrow slice may have.
  const lead = cut ? Math.min(width, Math.max(0, map.toColumn(start) - from)) : 0;
  const end = Math.max(start, Math.min(text.length, map.toIndex(from + width)));
  // After the blanks of a cut tab or wide character, an accent that comes first must not join them.
  const kept = lead ? afterBlank(text, start, end, map) : { shown: '', next: start };
  const shown = ' '.repeat(lead) + kept.shown + expandTabs(text, kept.next, end, map);
  const used = lead + Math.max(0, map.toColumn(end) - map.toColumn(start));
  return shown + (end < text.length ? ' ' : pad).repeat(Math.max(0, width - used));
}

/** True when the text would become part of a blank put before it, counted as the screen counts clusters. */
function joinsBlank(text: string): boolean {
  // Plain characters and wide ones of fixed width never join what is before them.
  if (text.length === 1 && ATOM[text.charCodeAt(0)]) return false;
  let spans = 0;
  eachSpan(` ${text}`, () => spans++);
  return spans === 1;
}

/**
 * The clusters from `at` on, as they can follow a blank. A tab or the edge of a cut character
 * ends a cluster, but a blank does not: an accent there would join the blank before it and the
 * text would lose a column. Such a cluster is drawn as its placeholder. A placeholder that would
 * join a blank too, such as a skin tone modifier, becomes a dot filled up to its width. The next
 * cluster can join the placeholder in the same way, as an accent after a joiner does, so this
 * goes on until a cluster can stand as it is. `next` is where the text goes on from there.
 */
function afterBlank(text: string, at: number, end: number, map: ColumnMap): { shown: string; next: number } {
  let shown = '';
  let next = at;
  for (;;) {
    const cluster = text.slice(next, Math.min(map.cluster(next)[1], end));
    if (cluster === '' || cluster === '\t' || !joinsBlank(cluster)) return { shown, next };
    const { text: drawn, width } = glyph(cluster);
    shown += joinsBlank(drawn) ? '.'.padEnd(width) : drawn;
    next += cluster.length;
  }
}

/**
 * The text from `start` to `end` with each tab replaced by the blanks it takes at its place
 * in the whole text. Without a map the text is measured from its own start. A cluster right
 * after a tab that would join the blanks is replaced by its placeholder: see afterBlank.
 */
export function expandTabs(text: string, start = 0, end = text.length, map = columnMap(text)): string {
  const part = text.slice(start, end);
  if (!part.includes('\t')) return part;
  let out = '';
  let from = start;
  for (let at = text.indexOf('\t', start); at >= 0 && at < end; at = text.indexOf('\t', at + 1)) {
    out += text.slice(from, at) + ' '.repeat(map.toColumn(at + 1) - map.toColumn(at));
    from = at + 1;
    const kept = afterBlank(text, from, end, map);
    out += kept.shown;
    from = kept.next;
  }
  return out + text.slice(from, end);
}

/** The start of a text, at most `width` columns wide. */
export function keepStart(text: string, width: number): string {
  return textColumns(text) <= width ? text : sliceColumns(text, 0, width).trimEnd();
}

/** Like padEnd, counted in columns. A longer text stays as it is. */
export function padColumns(text: string, width: number, fill = ' '): string {
  return text + fill.repeat(Math.max(0, width - textColumns(text)));
}

/** The end of a text that is wider than `width`, with dots in front: for paths, whose file name is at the end. */
export function keepEnd(text: string, width: number): string {
  const total = textColumns(text);
  if (total <= width) return text;
  const map = columnMap(text);
  const from = total - Math.max(0, width - 3);
  const at = map.toIndex(from);
  return `...${text.slice(map.toColumn(at) < from ? map.cluster(at)[1] : at)}`;
}

// ---------------------------------------------------------------- typing

/**
 * Puts typed text into a line at index `at`. Overtyping replaces as many columns as the
 * text takes, so the text after it keeps its place; what is left over of a wide character
 * becomes blanks, and a tab that is only partly typed over stays, narrower. An input method or a slow line can send a cluster in pieces. A piece
 * that only extends the character before it takes no column, so it replaces nothing.
 */
export function typeInto(text: string, at: number, typed: string, insert: boolean): { readonly text: string; readonly at: number } {
  const base = text.padEnd(at);
  const before = base.slice(0, at);
  const end = at + typed.length;
  if (insert) return { text: before + typed + base.slice(at), at: end };
  const from = textColumns(before);
  const to = from + Math.max(0, textColumns(before + typed) - from);
  const map = columnMap(base);
  let rest = to === from ? at : Math.max(at, map.toIndex(to));
  let blank = '';
  if (to !== from && rest < base.length && map.toColumn(rest) < to) {
    const after = map.cluster(rest)[1];
    if (base.charAt(rest) === '\t') {
      // The typed text ends inside a tab. The tab stays in the file and still reaches the same
      // stop, only narrower, so the text after it keeps its place and gofmt or make see no blanks.
    } else {
      // The rest of a wide character becomes blanks, so the text after it stays put.
      blank = ' '.repeat(Math.max(1, map.toColumn(after) - to));
      rest = after;
    }
  }
  return { text: before + typed + blank + base.slice(rest), at: end };
}
