import { diffLines, type Hunk } from './diff.ts';

/**
 * Unified differences for option 3.12, in the form of `diff -u` that `patch` and `git apply`
 * read. A side is a list of lines that keep their line end: '\n', or '\r\n', where the CR is
 * part of the line as for GNU diff; only the last line may have none. Lines with different
 * ends are different lines, so that a patch also changes the ends exactly.
 */

/** The lines of a text, each with its line end. An empty text has no lines. */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', start)) {
    out.push(text.slice(start, at + 1));
    start = at + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** A line without its line end, for the screen. */
export const withoutEnd = (line: string): string => line.replace(/\r?\n$/, '');

export interface LineOptions {
  readonly ignoreCase?: boolean;
  /** Blanks count as one, and blanks at the end of a line not at all, as for diff -b. */
  readonly ignoreBlanks?: boolean;
}

/**
 * What lines are compared by, when the options let some differences pass: lines with the
 * same key are equal. Undefined compares the lines themselves.
 */
export function lineKey(options: LineOptions): ((line: string) => string) | undefined {
  const { ignoreCase, ignoreBlanks } = options;
  if (!ignoreCase && !ignoreBlanks) return undefined;
  return (line) => {
    // \s also takes the CR and LF of the line end, which then do not count either.
    let key = ignoreBlanks ? line.replace(/\s+/g, ' ').replace(/ $/, '') : line;
    if (ignoreCase) key = key.toLowerCase();
    return key;
  };
}

/** The differences between two sides, with the options. */
export function compareLines(a: readonly string[], b: readonly string[], options: LineOptions = {}): Hunk[] {
  const key = lineKey(options);
  return key ? diffLines(a.map(key), b.map(key)) : diffLines(a, b);
}

/** Differences that are close together, with the equal lines around them: one @@ section. */
export interface HunkGroup {
  readonly aStart: number;
  readonly aEnd: number;
  readonly bStart: number;
  readonly bEnd: number;
  readonly changes: readonly Hunk[];
}

/**
 * Puts differences into sections with `context` equal lines before and after each one.
 * Two differences with at most twice as many equal lines between them share a section, so
 * that no line is in two of them. Between two differences the equal lines are as many on
 * each side, which is why one count serves both.
 */
export function groupHunks(hunks: readonly Hunk[], aLength: number, context: number): HunkGroup[] {
  const out: HunkGroup[] = [];
  let changes: Hunk[] = [];
  const close = (): void => {
    const first = changes[0];
    const last = changes.at(-1);
    if (!first || !last) return;
    // Before the first difference of a file, both sides have the same equal lines: aStart === bStart.
    const before = Math.min(context, first.aStart);
    const after = Math.min(context, aLength - last.aEnd);
    out.push({ aStart: first.aStart - before, aEnd: last.aEnd + after, bStart: first.bStart - before, bEnd: last.bEnd + after, changes });
    changes = [];
  };
  for (const h of hunks) {
    const last = changes.at(-1);
    if (last && h.aStart - last.aEnd > 2 * context) close();
    changes.push(h);
  }
  close();
  return out;
}

/**
 * A range of a @@ line as GNU diff writes it: an empty range names the line before it, which
 * is 0 at the start of a file, and a range of one line has no length.
 */
export function unifiedRange(start: number, length: number): string {
  if (length === 0) return `${start},0`;
  return length === 1 ? `${start + 1}` : `${start + 1},${length}`;
}

export const hunkHeader = (g: HunkGroup): string => `@@ -${unifiedRange(g.aStart, g.aEnd - g.aStart)} +${unifiedRange(g.bStart, g.bEnd - g.bStart)} @@`;

/** ' ' for an equal line, '-' for one only in a, '+' for one only in b. */
export type LineMark = ' ' | '-' | '+';

/**
 * Visits the lines of a section in order. An equal line has its text from b, which differs
 * from the one in a only when the options let differences pass. `ai` and `bi` are the
 * positions in a and b: of the line itself, or where it would be on the side without it.
 */
export function visitGroup(g: HunkGroup, a: readonly string[], b: readonly string[], visit: (mark: LineMark, line: string, ai: number, bi: number) => void): void {
  let ai = g.aStart;
  let bi = g.bStart;
  const equal = (aEnd: number): void => {
    for (; ai < aEnd; ai++, bi++) visit(' ', b[bi]!, ai, bi);
  };
  for (const h of g.changes) {
    equal(h.aStart);
    for (; ai < h.aEnd; ai++) visit('-', a[ai]!, ai, bi);
    for (; bi < h.bEnd; bi++) visit('+', b[bi]!, ai, bi);
  }
  equal(g.aEnd);
}

export const NO_NEWLINE = '\\ No newline at end of file';

/**
 * The @@ sections of one file, as text of a patch. A last line without a line end gets one
 * here, and a line `\ No newline at end of file` says that it has none in the file.
 */
export function patchBody(a: readonly string[], b: readonly string[], groups: readonly HunkGroup[]): string {
  const parts: string[] = [];
  for (const g of groups) {
    parts.push(hunkHeader(g), '\n');
    visitGroup(g, a, b, (mark, line) => {
      parts.push(mark, line);
      if (!line.endsWith('\n')) parts.push('\n', NO_NEWLINE, '\n');
    });
  }
  return parts.join('');
}

/**
 * A path in a header line. As git does it, names with a control character, a quote or a
 * backslash are in quotes, with escapes; others stay as they are, also with blanks, which
 * the tab before the time sets apart.
 */
export function patchName(name: string): string {
  if (!/[\0-\x1f\x7f"\\]/.test(name)) return name;
  const escapes: Readonly<Record<string, string>> = { '"': '\\"', '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r', '\x07': '\\a', '\b': '\\b', '\f': '\\f', '\v': '\\v' };
  return `"${name.replace(/[\0-\x1f\x7f"\\]/g, (ch) => escapes[ch] ?? `\\${ch.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`;
}

/** The time of a header as GNU diff writes it, in local time: 2026-12-17 18:02:37.977366551 -0600. */
export function patchTime(nanoseconds: bigint): string {
  const ms = Number(nanoseconds / 1_000_000n);
  const t = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  const offset = -t.getTimezoneOffset();
  const zone = `${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}${two(Math.abs(offset) % 60)}`;
  const fraction = String(((nanoseconds % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n).padStart(9, '0');
  return `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())}.${fraction} ${zone}`;
}

/** The time that GNU diff gives a file that does not exist. */
export const NO_FILE_TIME = '1970-01-01 00:00:00.000000000 +0000';
