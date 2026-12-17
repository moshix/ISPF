import { textColumns, type Color } from '@ispf/core';
import type { TutorialPart } from './tutorialtext.ts';

/** Text of one color, with the place in the unwrapped text that it comes from. */
export interface Piece {
  readonly col: number;
  readonly text: string;
  readonly fg: Color;
  /** Index into `lines` of the layout, and into that line. */
  readonly line: number;
  readonly at: number;
}
export interface TutorialRow {
  readonly pieces: readonly Piece[];
  /** The first row of a heading, a paragraph or a term. Only there a page may start. */
  readonly starts: boolean;
  readonly heading: boolean;
  /** The next text belongs to this one, such as the terms below a heading. */
  readonly leads: boolean;
}
export interface TutorialLayout {
  /** Each text without line breaks, so that a search does not depend on the width. */
  readonly lines: readonly string[];
  readonly rows: readonly TutorialRow[];
}

/** Headings stand out to the left of the text. */
const INDENT = 2;
const GAP = 2;
/** Columns between two columns of a grid. */
const GRID_GAP = 4;
const GRID_COLUMNS = 3;
/** Where descriptions would get less, they go below their terms. */
const LEAST_DESCRIPTION = 24;

const BLANK: TutorialRow = { pieces: [], starts: false, heading: false, leads: false };

/** Takes the `[[...]]` out of a text, and tells which parts had them. */
function readMarks(source: string): { text: string; typed: [start: number, end: number][] } {
  let text = '';
  const typed: [number, number][] = [];
  source.split(/\[\[(.*?)\]\]/).forEach((part, i) => {
    // The odd parts are those that were between brackets.
    if (i % 2) typed.push([text.length, text.length + part.length]);
    text += part;
  });
  return { text, typed };
}

/** Breaks a text at blanks into [start, end] parts of at most `width` characters. Longer words are cut. */
function wrap(text: string, typed: readonly (readonly [number, number])[], width: number): [number, number][] {
  // A command keeps its operands on the same row, unless it is too long for one.
  const solid = typed.reduce((t, [a, b]) => (b - a > width ? t : t.slice(0, a) + t.slice(a, b).replaceAll(' ', ' ') + t.slice(b)), text);
  const rows: [number, number][] = [];
  for (let from = 0; from < text.length;) {
    let end = Math.min(text.length, from + width);
    if (end < text.length && solid.charAt(end) !== ' ') {
      const blank = solid.lastIndexOf(' ', end);
      if (blank > from) end = blank;
    }
    rows.push([from, end]);
    while (solid.charAt(end) === ' ') end++;
    from = end;
  }
  return rows.length ? rows : [[0, 0]];
}

/** Puts the parts of a topic into rows of at most `width` columns. All terms of a topic have the same width. */
export function layoutTutorial(parts: readonly TutorialPart[], width: number, leastDescription = LEAST_DESCRIPTION): TutorialLayout {
  const lines: string[] = [];
  const rows: TutorialRow[] = [];
  const room = Math.max(1, width - INDENT);
  const termWidth = Math.max(0, ...parts.flatMap((p) => ('terms' in p && !p.grid ? p.terms.map(([t]) => textColumns(t)) : [])));
  const below = room - termWidth - GAP < leastDescription;

  /** Adds a text whose line may start with a term or a dash of `before` characters. */
  const add = (source: string, col: number, fg: Color, options: { before?: string; mark?: string; heading?: boolean; leads?: boolean; under?: Piece } = {}): void => {
    const { text, typed } = readMarks(source);
    const before = options.before ?? '';
    const line = lines.length;
    lines.push(before + text);
    wrap(text, typed, Math.max(1, width - col)).forEach(([from, to], i) => {
      const pieces: Piece[] = i || !options.under ? [] : [{ ...options.under, line }];
      // The row in pieces: what is typed has its own color.
      let at = from;
      const take = (end: number, color: Color): void => {
        if (end > at) pieces.push({ col: col + at - from, text: text.slice(at, end), fg: color, line, at: before.length + at });
        at = Math.max(at, end);
      };
      for (const [a, b] of typed) {
        take(Math.min(to, a), fg);
        if (at < b) take(Math.min(to, b), 'turquoise');
      }
      take(to, fg);
      rows.push({ pieces, starts: i === 0, heading: !!options.heading, leads: !!options.leads });
    });
  };
  const term = (text: string, col: number): Piece => ({ col, text, fg: 'turquoise', line: lines.length, at: 0 });

  const grid = (terms: readonly (readonly [string, string])[]): void => {
    const first = Math.max(...terms.map(([t]) => textColumns(t)));
    const cell = first + GAP + Math.max(...terms.map(([, d]) => textColumns(d)));
    const columns = Math.max(1, Math.min(GRID_COLUMNS, Math.floor((room + GRID_GAP) / (cell + GRID_GAP))));
    const height = Math.ceil(terms.length / columns);
    for (let r = 0; r < height; r++) {
      const pieces: Piece[] = [];
      for (let c = 0; c < columns; c++) {
        const entry = terms[c * height + r];
        if (!entry) continue;
        const col = INDENT + c * (cell + GRID_GAP);
        pieces.push(term(entry[0], col), { col: col + first + GAP, text: entry[1], fg: 'green', line: lines.length, at: entry[0].length + GAP });
        lines.push(`${entry[0]}${' '.repeat(GAP)}${entry[1]}`);
      }
      rows.push({ pieces, starts: true, heading: false, leads: false });
    }
  };

  parts.forEach((part) => {
    // What a heading or a text with a colon leads to follows without a blank row.
    if (rows.length && !rows.at(-1)?.leads) rows.push(BLANK);
    if ('heading' in part) add(part.heading, 0, 'white', { heading: true, leads: true });
    else if ('text' in part) add(part.text, INDENT, 'green', { leads: part.text.endsWith(':') });
    else if ('warning' in part) add(part.warning, INDENT, 'yellow');
    else if ('bullets' in part) for (const b of part.bullets) add(b, INDENT + 2, 'green', { before: '- ', under: { ...term('-', INDENT), fg: 'green' } });
    else if ('example' in part) for (const e of part.example) add(`[[${e}]]`, INDENT, 'turquoise');
    else if (part.grid) grid(part.terms);
    else {
      for (const [name, description] of part.terms) {
        const before = name + ' '.repeat(GAP);
        const under = term(name, INDENT);
        if (!below) { add(description, INDENT + termWidth + GAP, 'green', { before, under }); continue; }
        // A narrow screen: the term has its own rows, and the description is a bit further right.
        const line = lines.length;
        wrap(name, [], room).forEach(([a, b], i) => rows.push({ pieces: [{ ...under, text: name.slice(a, b), line, at: a }], starts: i === 0, heading: false, leads: false }));
        const top = rows.length;
        add(description, INDENT * 2, 'green', { before });
        const next = rows[top];
        if (next) rows[top] = { ...next, starts: false };
      }
    }
  });
  return { lines, rows };
}

/**
 * The first rows of the pages of `height` rows. A page ends before a heading when that does not
 * leave it half empty, otherwise before a paragraph or a term, so that nothing is cut in two.
 */
export function pageStarts(rows: readonly TutorialRow[], height: number): number[] {
  const starts = [0];
  for (let from = 0; rows.length - from > height;) {
    // On a very low screen a single text can be longer than a page, and is then cut.
    let next = from + height;
    let found: number | undefined;
    for (let i = from + height; i > from + height / 2; i--) {
      const row = rows[i];
      if (row?.heading && row.starts) { found = i; break; }
    }
    if (found === undefined) {
      for (let i = from + height; i > from; i--) {
        // What a heading or a text with a colon leads to stays with it. The page can also end before a blank row.
        if ((rows[i]?.starts || !rows[i]?.pieces.length) && !rows[i - 1]?.leads) { found = i; break; }
      }
    }
    next = found ?? next;
    // Blank rows at the top of a page say nothing.
    while (next < rows.length && !rows[next]?.pieces.length) next++;
    if (next >= rows.length) break;
    starts.push(next);
    from = next;
  }
  return starts;
}
