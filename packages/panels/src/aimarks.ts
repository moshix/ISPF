import { codePointWidth, columnMap, eachGlyph, glyph, type LineChange } from '@ispf/core';

/**
 * Makes the lines of a proposal readable to the last character. Somebody who decides about
 * a change must see it, also when it is only a blank of another kind or an invisible mark.
 */

/** A part of a line as the proposal shows it. */
export interface Piece {
  readonly text: string;
  /** Stands for something that has no form of its own. Drawn in reverse, to differ from the same text in the file. */
  readonly mark: boolean;
  /** For `<U+00A0>` and the like: the code of the character, such as "U+00A0". */
  readonly code?: string;
  /** Marked, but usual at this place, so it is no reason for a warning. */
  readonly usual?: boolean;
}

/** What is usual in front of or behind U+3000, the blank of Japanese and Chinese text: their characters, and symbols. */
const EAST_ASIAN = /[\p{Script=Han}\p{No}\u2010-\u2027\u2030-\u205e\u2100-\u27bf\u2900-\u2bff\u{1f000}-\u{1faff}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Hangul}\u3001-\u303f\u30fb\u30fc\uff01-\uff60]/u;
/** Scripts in which U+200C and U+200D belong to the spelling, as in Persian and Hindi. */
const JOINING = '[\\p{scx=Arabic}\\p{scx=Syriac}\\p{scx=Mongolian}\\p{scx=Devanagari}\\p{scx=Bengali}\\p{scx=Gurmukhi}\\p{scx=Gujarati}\\p{scx=Oriya}\\p{scx=Tamil}\\p{scx=Telugu}\\p{scx=Kannada}\\p{scx=Malayalam}\\p{scx=Sinhala}\\p{scx=Khmer}]';
/** Words are not separated in these scripts, and U+200B shows where a line can be broken. */
const UNSPACED = '[\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]';
const MONGOLIAN = '\\p{Script=Mongolian}';
/** The selectors that choose the form of a character in front of them, as in Japanese names. */
const IDEOGRAPH = '(?<=\\p{Script=Han})[\\ufe00-\\ufe02\\u{e0100}-\\u{e01ef}]';
const PICTURE = '\\p{Extended_Pictographic}(?:[\\ufe0e\\ufe0f]|\\p{Emoji_Modifier})?';

/**
 * Finds everything that needs a mark. The first group is in normal use and is passed over:
 * emoji with their joiners and selectors, number keys, the flags of England, Scotland and
 * Wales, and what the spelling of other languages needs. The others are runs of U+3000, tabs, and characters
 * that show nothing: blanks other than the normal one, control and format characters,
 * fillers, variation selectors, and the empty Braille pattern.
 */
const SPECIAL = new RegExp([
  `(\\u{1f3f4}\\u{e0067}\\u{e0062}[\\u{e0061}-\\u{e007a}]{3}\\u{e007f}|${PICTURE}(?:\\u200d${PICTURE})+|${PICTURE}|[0-9#*]\\ufe0f\\u20e3|(?<=${JOINING})[\\u200c\\u200d](?![\\u200c\\u200d])|(?<=${UNSPACED})\\u200b(?=${UNSPACED})|(?<=${MONGOLIAN})(?:[\\u180b-\\u180f]|\\u202f(?=${MONGOLIAN}))|${IDEOGRAPH})`,
  '(\\u3000+)',
  '(\\t)',
  '(?! )[\\p{Zs}\\p{Zl}\\p{Zp}\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u2800]',
].join('|'), 'gu');

const PLAIN = /^[ -~]*$/;

/**
 * Letters and signs that look like one of ASCII: first Cyrillic, then Greek, then signs.
 * Each pair is the character and what it looks like. This is no complete list.
 */
const TWINS = new Map(('\u0410A\u0412B\u0415E\u0405S\u0406I\u0408J\u041aK\u041cM\u041dH\u041eO\u0420P\u0421C\u0422T\u0423Y\u0425X\u050cG\u051aQ\u051cW\u0474V\u0430a\u0435e\u043eo\u0440p\u0441c\u0443y\u0445x\u0455s\u0456i\u0458j\u0501d\u051bq\u051dw\u04bbh\u04cfl\u0391A\u0392B\u0395E\u0396Z\u0397H\u0399I\u039aK\u039cM\u039dN\u039fO\u03a1P\u03a4T\u03a5Y\u03a7X\u03bfo\u03f2c\u03f3j'
  + '\u2010-\u2011-\u2012-\u2212-\u2215/\u2044/\u2216\\\u02b9\'\u02bc\'\u2032\'\u201a,\u2024.\u2217*\u01c3!\u2223|\u2236:\ua789:\u0589:\u2039<\u203a>').match(/../gu)?.map((p): [string, string] => [p.charAt(0), p.charAt(1)]));
const FOREIGN_LETTER = /[\u0370-\u052f]/;
/** A line that is more likely code than prose. There, a sign that only looks like the right one is an error. */
const CODE = /[={}<>[\]\\|&_;$]|\(\)|^\s*(?:#|\/\/|\*|--)/;

/** Places of characters that look like another one and do not belong there, with their positions in the text. */
function twins(text: string): ReadonlySet<number> {
  const found = new Set<number>();
  // A few letters of another alphabet in a word are wrong, such as a Cyrillic one in "admin". Whole words are not.
  for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    if (!FOREIGN_LETTER.test(word) || !/[A-Za-z]/.test(word)) continue;
    const latin = word.match(/[A-Za-z]/g)?.length ?? 0;
    const foreign = word.match(new RegExp(FOREIGN_LETTER, 'g'))?.length ?? 0;
    for (let i = 0; i < word.length; i++) {
      const ch = word.charAt(i);
      // Greek letters in front of Latin ones are usual in formulas, so the other direction is only for Cyrillic.
      if (latin >= foreign ? TWINS.has(ch) : /[A-Za-z]/.test(ch) && /[\u0400-\u052f]/.test(word)) found.add(index + i);
    }
  }
  if (CODE.test(text)) for (let i = 0; i < text.length; i++) { const ch = text.charAt(i); if (TWINS.has(ch) && !FOREIGN_LETTER.test(ch)) found.add(i); }
  return found;
}

/**
 * Places of marks and letters that the screen leaves out: what has no letter to join, such as
 * an accent or an emoji skin tone after a blank, and what is too much for one letter. Format
 * characters have their own rules.
 */
function hidden(text: string): number[] {
  const found: number[] = [];
  // On the screen a blank stands in front of the line, and control characters take one column
  // like a blank. Anything that joins these is not drawn.
  const probe = ` ${text.replace(/\p{Cc}/gu, ' ')}`;
  const map = columnMap(probe);
  for (let at = 0; at < probe.length; ) {
    const [start, end] = map.cluster(at);
    const cluster = probe.slice(start, end);
    // A spacing mark (Mc) that is a cluster of its own has a column.
    if ((end - start > 1 || /^\p{M}/u.test(cluster)) && !/^\p{Mc}/u.test(cluster)) {
      const alone = /^[\s\p{C}\p{M}]/u.test(cluster);
      const shown = glyph(cluster).text;
      let place = start - 1;
      let drawn = 0;
      for (const ch of cluster) {
        if (!alone && shown.startsWith(ch, drawn)) drawn += ch.length;
        else if (!/[\s\p{C}]/u.test(ch)) found.push(place);
        place += ch.length;
      }
    }
    at = Math.max(end, at + 1);
  }
  return found;
}

/** A no-break blank where French puts one. */
function frenchBlank(text: string, at: number): boolean {
  return /[\u00a0\u202f]/.test(text.charAt(at)) && (/[?!:;\u00bb%\u20ac]/.test(text.charAt(at + 1)) || text.charAt(at - 1) === '\u00ab' || (/\d/.test(text.charAt(at - 1)) && /\d/.test(text.charAt(at + 1))));
}
const codeOf = (ch: string): string => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The pieces of one line. From `from` to `to` every character outside of ASCII is shown as
 * its code, because the line looks like another one there.
 */
export function markLine(text: string, from = 0, to = 0): Piece[] {
  // A loop from the end: the pattern / +$/ would start again at each blank of a long run.
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === ' ') end--;
  const pieces: Piece[] = [];
  // In code such a blank is an error, also at a place where French has one.
  const prose = !CODE.test(text);
  const odd = PLAIN.test(text) ? new Set<number>() : new Set([...twins(text), ...hidden(text)]);
  const plain = (a: number, b: number): void => {
    let at = a;
    if (odd.size) {
      for (let i = a; i < b; i++) {
        if (!odd.has(i)) continue;
        if (at < i) pieces.push({ text: text.slice(at, i), mark: false });
        const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
        code(ch);
        at = i + ch.length;
      }
    }
    if (at < b) pieces.push({ text: text.slice(at, b), mark: false });
  };
  const code = (ch: string, usual = false): void => { pieces.push({ text: `<${codeOf(ch)}>`, mark: true, code: codeOf(ch), ...(usual ? { usual } : {}) }); };
  const scan = (start: number, stop: number): void => {
    let at = start;
    SPECIAL.lastIndex = start;
    // The pattern sees the whole line, so that a match also depends on its neighbors.
    for (let m = SPECIAL.exec(text); m && m.index < stop; m = SPECIAL.exec(text)) {
      const [found, usual, wide, tab] = m;
      if (usual !== undefined) continue;
      const next = m.index + found.length;
      // One at the end of a line is as invisible as any other blank there.
      if (wide !== undefined && next < end && (EAST_ASIAN.test([...text.slice(Math.max(0, m.index - 2), m.index)].at(-1) ?? '') || EAST_ASIAN.test(String.fromCodePoint(text.codePointAt(next) ?? 0)))) continue;
      plain(at, m.index);
      if (tab !== undefined) pieces.push({ text: '\u00bb', mark: true });
      else for (const ch of found) code(ch, prose && frenchBlank(text, m.index));
      at = next;
    }
    plain(at, stop);
  };
  if (PLAIN.test(text)) plain(0, end);
  else {
    scan(0, Math.min(from, end));
    for (const ch of text.slice(from, to)) { if (PLAIN.test(ch)) pieces.push({ text: ch, mark: false }); else code(ch); }
    scan(to, end);
  }
  if (end < text.length) pieces.push({ text: '\u00b7'.repeat(text.length - end), mark: true });
  return pieces;
}

/** Equal for two lines that nobody can tell apart on the screen. */
function look(pieces: readonly Piece[]): string {
  let out = '';
  for (const { text, mark } of pieces) {
    if (mark) { out += `\u0001${text}`; continue; }
    if (PLAIN.test(text)) { out += text; continue; }
    eachGlyph(text, (g) => {
      const shown = g.text.replace(/\p{Variation_Selector}/gu, '');
      const base = TWINS.get(shown) ?? shown;
      // Two columns are only noted when the character does not have them by itself: a selector can widen it.
      out += base === '\u3000' ? '  ' : g.width > codePointWidth(base.codePointAt(0) ?? 0) ? `${base}\u0002` : base;
    });
  }
  // A letter with its accent can be one character or two.
  return out.normalize('NFC');
}

/** Marks two different lines that look the same at the place where they differ. */
function markPair(a: string, b: string): [Piece[], Piece[]] {
  const [x, y] = [[...a], [...b]];
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const from = x.slice(0, head).join('').length;
  const rest = x.slice(x.length - tail).join('').length;
  return [markLine(a, from, a.length - rest), markLine(b, from, b.length - rest)];
}

/** A code in a line, with the characters around it. */
interface Mark {
  readonly code: string;
  readonly place: string;
  used: boolean;
}

/**
 * Codes that are in the new lines and not in the old ones at that place. One that only
 * moved to another line counts as new: in both lines nobody would see it.
 */
function newCodes(before: readonly (readonly Piece[])[], after: readonly (readonly Piece[])[]): string[] {
  /** The warnings of one line, with the characters around each. */
  const marksOf = (pieces: readonly Piece[]): Mark[] => pieces.flatMap(({ code, usual }, i) =>
    (code && !usual ? [{ code, place: `${[...(pieces[i - 1]?.text ?? '')].at(-1) ?? ''}\n${code}\n${[...(pieces[i + 1]?.text ?? '')][0] ?? ''}`, used: false }] : []));
  if (!after.some((p) => p.some((x) => x.code))) return [];
  const add = (lists: Map<string, Mark[]>, name: string, m: Mark): void => { const list = lists.get(name); if (list) list.push(m); else lists.set(name, [m]); };
  /** Takes the next one that explains nothing yet. Used ones leave the list, so a line with very many takes no longer. */
  const take = (list: Mark[] | undefined): boolean => {
    for (let m = list?.pop(); m; m = list?.pop()) if (!m.used) { m.used = true; return true; }
    return false;
  };
  const old = before.map(marksOf);
  const places = new Map<string, Mark[]>();
  for (const m of old.flat()) add(places, m.place, m);
  const out: string[] = [];
  after.forEach((pieces, i) => {
    const same = new Map<string, Mark[]>();
    for (const m of old[i] ?? []) add(same, m.code, m);
    for (const { code, place } of marksOf(pieces)) {
      // Each old one explains a single new one: in the line at the same position, or between the same characters.
      if (!take(same.get(code)) && !take(places.get(place))) out.push(code);
    }
  });
  return out;
}

/** A change with its lines as they are shown. */
export interface MarkedChange {
  readonly start: number;
  readonly removed: readonly (readonly Piece[])[];
  readonly added: readonly (readonly Piece[])[];
}

export interface MarkedChanges {
  readonly changes: readonly MarkedChange[];
  /** Codes of the characters that a user would overlook and that were not in the old lines. */
  readonly hidden: readonly string[];
}

/** Prepares the changes for the screen. */
export function markChanges(changes: readonly LineChange[]): MarkedChanges {
  const hidden = new Set<string>();
  const marked = changes.map(({ start, removed, added }): MarkedChange => {
    const before = removed.map((t) => markLine(t));
    const after = added.map((t) => markLine(t));
    // Different plain lines always look different, so this is only for the others.
    if (![...removed, ...added].every((t) => PLAIN.test(t))) {
      const looks = new Map(before.map((p, i) => [look(p), i]));
      after.forEach((p, i) => {
        const same = looks.get(look(p));
        const [a, b] = [removed[same ?? -1], added[i]];
        if (same !== undefined && a !== undefined && b !== undefined && a !== b) [before[same], after[i]] = markPair(a, b);
      });
    }
    for (const code of newCodes(before, after)) hidden.add(code);
    return { start, removed: before, added: after };
  });
  return { changes: marked, hidden: [...hidden] };
}
