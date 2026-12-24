/**
 * The CLIST reader: turns source text into logical lines, following z/OS TSO/E CLISTs
 * (SA32-0978), chapter 3. It joins continued lines, removes comments, finds the label and keeps
 * the place of every character. It does not know the statements and substitutes nothing.
 *
 * Some rules depend on what a line means, which only the parser knows. The reader does not guess;
 * the parser must do the following:
 *
 * - WRITE and WRITENR show the comments on their line. Take their operand with `rawFrom`, also
 *   when the WRITE follows THEN, ELSE, WHEN (...), OTHERWISE, ERROR or ATTN. Everything else
 *   uses `text`.
 * - Between DATA and ENDDATA there are no labels: use the whole `text` and ignore `label`,
 *   `body` and the kind `label`; such a line is a command. Comments and continuation are handled there as elsewhere; `line`, `lastLine` and
 *   `ClistSource.lines` give the lines as written when that is not wanted.
 * - Elsewhere, lines of kind `label` name the next statement. Lines of kind `blank` and `comment` are not
 *   statements, but they are kept because a null line has a meaning after ENDDATA.
 * - Duplicate labels and `Label.tooLong` are errors only outside DATA, so the parser reports them.
 * - `text` and `raw` are not trimmed.
 * - Statements have no limit here. IBM's 32756 characters are deliberately not applied, because lines
 *   and records can be longer; only text.ts has a much larger limit (code 980), to protect the memory.
 */

import { ClistError } from './errors.ts';

export { ClistError } from './errors.ts';

/** A place in the source. Both numbers start at 1; the column counts UTF-16 units. */
export interface SourcePosition {
  readonly line: number;
  readonly column: number;
}

export interface Label {
  /** In uppercase, without the colon. */
  readonly name: string;
  readonly position: SourcePosition;
  /** The name has more than 31 characters. */
  readonly tooLong: boolean;
}

/**
 * A stretch of `text` that comes from one place in the source. A blank that stands for a comment
 * is a piece of its own: one character of `text`, but the whole comment in `raw`.
 */
export interface TextPiece {
  /** Offset and length in `text`. */
  readonly at: number;
  readonly length: number;
  /** Offset and length in `raw`. */
  readonly rawAt: number;
  readonly rawLength: number;
  readonly position: SourcePosition;
}

export interface LogicalLine {
  /** `label`: a label with nothing after it. `comment`: only comments. `blank`: nothing at all. */
  readonly kind: 'statement' | 'label' | 'comment' | 'blank';
  /** First and last source line, from 1. They differ when the line is continued. */
  readonly line: number;
  readonly lastLine: number;
  /** Joined text without comments, the label included. */
  readonly text: string;
  /** Joined text with its comments, for WRITE and for CONTROL SYMLIST. */
  readonly raw: string;
  readonly label: Label | undefined;
  /** Offset in `text` of the first character after the label and blanks; the length of `text` when there is none. */
  readonly body: number;
  /** In the order of `text`; empty when `text` is empty. */
  readonly pieces: readonly TextPiece[];
}

export interface ClistSource {
  /** The source lines as written, without line ends. Source line n is at index n - 1. */
  readonly lines: readonly string[];
  readonly logical: readonly LogicalLine[];
}

const MAX_LABEL = 31;
const LABEL = /^([ \t]*)([A-Za-z][A-Za-z0-9#$@_]*):/;
/** The functions whose argument is plain text, in which a comment cannot start. */
const TEXT_FUNCTION = /&(?:NR)?STR\(/iy;

const isBlank = (ch: string): boolean => ch === ' ' || ch === '\t';

/** Offset of the first character at or after `at` that is no blank, or the length of the text. */
function skipBlanks(text: string, at: number): number {
  while (at < text.length && isBlank(text.charAt(at))) at++;
  return at;
}

interface Comment {
  readonly start: number;
  readonly end: number;
}
interface ScannedLine {
  readonly comments: readonly Comment[];
  /** The continuation character at the end, which is not part of the text. */
  readonly continued: '+' | '-' | undefined;
  /** Where the text ends: at the continuation character or at the end of the line. */
  readonly end: number;
  /** Open parentheses of &STR( or &NRSTR( at the end; 0 is outside. */
  readonly depth: number;
}

/**
 * Finds the comments and the continuation character of one source line. `depth` comes from the
 * line before when that was continued, because an argument of &STR can go over several lines.
 *
 * A slash and asterisk inside &STR( ) are data; inside quotes they still start a comment, as IBM
 * documents. An &STR( that is never closed takes the rest of the statement, comments included.
 */
function scanLine(line: string, depth: number): ScannedLine {
  const comments: Comment[] = [];
  let closed = true;
  let i = 0;
  while (i < line.length) {
    const ch = line.charAt(i);
    if (depth === 0 && line.startsWith('/*', i)) {
      // The search starts after the opening, so that "/*/" does not close itself.
      const close = line.indexOf('*/', i + 2);
      closed = close >= 0;
      const end = closed ? close + 2 : line.length;
      comments.push({ start: i, end });
      i = end;
      continue;
    }
    if (ch === '&') {
      // Two ampersands are data, so &&STR( is not a call of &STR.
      if (line.charAt(i + 1) === '&') { i += 2; continue; }
      TEXT_FUNCTION.lastIndex = i;
      if (depth === 0 && TEXT_FUNCTION.test(line)) {
        depth = 1;
        i = TEXT_FUNCTION.lastIndex;
        continue;
      }
    }
    if (depth > 0) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    i++;
  }
  // A comment without an end runs to the end of the line, so a sign there belongs to the comment.
  if (closed) {
    let last = line.length - 1;
    while (last >= 0 && isBlank(line.charAt(last))) last--;
    const sign = line.charAt(last);
    if (sign === '+' || sign === '-') return { comments, continued: sign, end: last, depth };
  }
  return { comments, continued: undefined, end: line.length, depth };
}

/** Collects the source lines of one logical line. */
class LineBuilder {
  private text = '';
  private raw = '';
  private commented = false;
  private readonly pieces: TextPiece[] = [];

  constructor(private readonly line: number) {}

  /** Adds the part of a source line from `from` up to the end that the scan found. */
  add(source: string, from: number, scan: ScannedLine, line: number): void {
    const base = this.raw.length - from;
    this.raw += source.slice(from, scan.end);
    /** Where the last part that was kept of this source line ends; undefined before the first. */
    let keptEnd: number | undefined;
    const keep = (start: number, end: number): void => {
      if (start >= end) return;
      // A comment is removed without a trace, unless text touches it on both sides: DO/* */WHILE needs a blank.
      if (keptEnd !== undefined && !isBlank(source.charAt(keptEnd - 1)) && !isBlank(source.charAt(start))) {
        this.push(' ', base + keptEnd, start - keptEnd, { line, column: keptEnd + 1 });
      }
      this.push(source.slice(start, end), base + start, end - start, { line, column: start + 1 });
      keptEnd = end;
    };
    let at = from;
    for (const comment of scan.comments) {
      this.commented = true;
      keep(at, comment.start);
      at = comment.end;
    }
    keep(at, scan.end);
  }

  private push(text: string, rawAt: number, rawLength: number, position: SourcePosition): void {
    this.pieces.push({ at: this.text.length, length: text.length, rawAt, rawLength, position });
    this.text += text;
  }

  finish(lastLine: number): LogicalLine {
    const { line, text, raw, pieces } = this;
    const m = LABEL.exec(text);
    const name = m?.[2];
    const label = m && name !== undefined
      ? { name: name.toUpperCase(), position: locate({ line, pieces }, m[1]?.length ?? 0), tooLong: name.length > MAX_LABEL }
      : undefined;
    const body = skipBlanks(text, m?.[0].length ?? 0);
    const kind = body < text.length ? 'statement' : label ? 'label' : this.commented ? 'comment' : 'blank';
    return { kind, line, lastLine, text, raw, label, body, pieces };
  }
}

/** The piece that holds the character at an offset in `text`: the last one that starts at or before it. */
function pieceAt(pieces: readonly TextPiece[], offset: number): TextPiece | undefined {
  return pieces.findLast((piece) => piece.at <= offset);
}

/** The place in the source of an offset in `text`. The length of `text` gives the place after its last character. */
export function locate(logical: Pick<LogicalLine, 'line' | 'pieces'>, offset: number): SourcePosition {
  const piece = pieceAt(logical.pieces, offset);
  if (!piece) return { line: logical.line, column: 1 };
  const { line, column } = piece.position;
  return { line, column: column + Math.min(offset - piece.at, piece.length) };
}

/**
 * What follows an offset in `text`, with its comments. For WRITE, pass the offset just after the
 * statement name: a comment that touches the name is then part of the result.
 */
export function rawFrom(logical: Pick<LogicalLine, 'raw' | 'pieces'>, offset: number): string {
  // Look at the character before the offset: the one after it may stand behind a comment.
  const piece = offset > 0 ? pieceAt(logical.pieces, offset - 1) : undefined;
  if (!piece) return logical.raw;
  const used = offset - piece.at;
  return logical.raw.slice(piece.rawAt + (used >= piece.length ? piece.rawLength : used));
}

/**
 * Reads the text of a CLIST. Lines may end with LF, CR LF or CR. Line numbers in columns 1-8 or
 * at the end of the records are not removed, because they can also be data.
 * Throws ClistError when the last line is continued.
 */
export function readClist(source: string): ClistSource {
  const lines = source.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  // The end of the last line does not start another line.
  if (lines.at(-1) === '') lines.pop();

  const logical: LogicalLine[] = [];
  let open: { readonly builder: LineBuilder; readonly sign: '+' | '-'; readonly depth: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const scan = scanLine(line, open?.depth ?? 0);
    const builder = open?.builder ?? new LineBuilder(index + 1);
    // After a plus sign the blanks at the start of the next line are dropped, after a minus sign they stay.
    builder.add(line, open?.sign === '+' ? skipBlanks(line, 0) : 0, scan, index + 1);
    if (scan.continued) {
      open = { builder, sign: scan.continued, depth: scan.depth };
    } else {
      logical.push(builder.finish(index + 1));
      open = undefined;
    }
  }
  if (open) throw new ClistError(undefined, lines.length, `The last line ends with the continuation character ${open.sign}, but no line follows.`);
  return { lines, logical };
}
