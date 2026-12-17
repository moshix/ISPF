/** Pure text operations behind the shift, flow and overlay commands. */
export interface Bounds {
  /** 0-based first column. */
  readonly left: number;
  /** Exclusive end column; Infinity when there is no right bound. */
  readonly right: number;
}

const split = (text: string, b: Bounds): [string, string, string] => {
  const right = Math.min(b.right, Math.max(text.length, b.left));
  return [text.slice(0, b.left), text.slice(b.left, right), text.slice(right)];
};

/** ( and ): moves every column within bounds. Characters pushed past a bound are lost. */
export function columnShift(text: string, amount: number, b: Bounds): string {
  const [before, body, after] = split(text, b);
  if (!body) return text;
  if (amount > 0) {
    let moved = ' '.repeat(amount) + body;
    if (b.right !== Infinity) moved = moved.slice(0, b.right - b.left);
    return (before + moved + after).trimEnd() === '' ? '' : before + moved + after;
  }
  const cut = body.slice(-amount);
  return before + (after ? cut.padEnd(body.length) : cut) + after;
}

/**
 * < and >: moves only the statement. A label at the left bound stays, and so does
 * a comment after two or more blanks, as long as there are spare blanks to use.
 * `complete` is false when the text stopped early to avoid losing data.
 */
export function dataShift(text: string, amount: number, b: Bounds): { text: string; complete: boolean } {
  const [before, body, after] = split(text, b);
  if (!body.trim()) return { text, complete: true };
  let start = 0;
  if (body.charAt(0) !== ' ') {
    const label = /^\S+/.exec(body)?.[0] ?? '';
    // With nothing after it, the first word is the statement itself.
    if (!body.slice(label.length).trim()) {
      if (amount < 0) return { text, complete: false };
    } else {
      start = label.length;
    }
  }
  while (body.charAt(start) === ' ') start++;
  const blanksBefore = start - (body.slice(0, start).trimEnd().length);
  const labelled = body.slice(0, start).trim() !== '';

  // The statement ends at the first run of two blanks that is outside quotes.
  let quote = '';
  let end = start;
  for (; end < body.length; end++) {
    const ch = body.charAt(end);
    if (quote) {
      if (ch === quote) quote = '';
    } else if ((ch === "'" || ch === '"') && body.indexOf(ch, end + 1) > 0) {
      quote = ch;
    } else if (ch === ' ' && (body.charAt(end + 1) === ' ' || end === body.length - 1)) {
      break;
    }
  }
  const statement = body.slice(start, end);
  const rest = body.slice(end);
  const comment = rest.trimStart();
  let gap = rest.length - comment.length;
  let lead = start;
  let complete = true;

  if (amount < 0) {
    const room = labelled ? blanksBefore - 1 : blanksBefore;
    const move = Math.min(-amount, Math.max(0, room));
    complete = move === -amount;
    lead -= move;
    if (comment) gap += move;
  } else {
    let move = amount;
    if (b.right !== Infinity) {
      const used = lead + statement.length + (comment ? 1 + comment.trimEnd().length : 0);
      const room = Math.max(0, b.right - b.left - used);
      if (move > room) {
        move = room;
        complete = false;
      }
    }
    lead += move;
    if (comment) gap = Math.max(1, gap - move);
  }
  const prefix = body.slice(0, start).trimEnd().padEnd(lead);
  let out = prefix + statement + (comment ? ' '.repeat(gap) + comment : '');
  if (after) out = out.trimEnd().length > body.length ? out.trimEnd() : out.padEnd(body.length).slice(0, body.length);
  return { text: before + out + after, complete };
}

/** O: source characters fill only the blank columns of the target, within bounds. */
export function overlay(target: string, source: string, b: Bounds): string {
  const length = Math.max(target.length, Math.min(source.length, b.right));
  let out = '';
  for (let i = 0; i < length; i++) {
    const t = target.charAt(i) || ' ';
    const s = source.charAt(i) || ' ';
    out += t === ' ' && i >= b.left && i < b.right ? s : t;
  }
  return out.length > target.length ? out.trimEnd().padEnd(target.length) : out;
}

const indent = (s: string): number => s.length - s.trimStart().length;

/** How many lines from `start` belong to one paragraph. */
export function paragraphLength(lines: readonly string[], b: Bounds): number {
  const body = lines.map((l) => l.slice(b.left, b.right === Infinity ? undefined : b.right));
  let n = 1;
  const second = body[1];
  if (second === undefined) return 1;
  const left = indent(second);
  for (; n < body.length; n++) {
    const t = body[n] ?? '';
    // Blank lines and word processor control words always end a paragraph.
    if (!t.trim() || indent(t) !== left || /^[.:&<]/.test(t)) break;
  }
  return n;
}

/** TF: refills a paragraph so that no line goes past `width`. */
export function flow(lines: readonly string[], width: number, b: Bounds): string[] {
  const right = b.right === Infinity ? undefined : b.right;
  const body = lines.map((l) => l.slice(b.left, right));
  const first = indent(body[0] ?? '');
  const rest = body.length > 1 ? indent(body[1] ?? '') : first;
  // Each word keeps the blanks in front of it. A line end counts as one blank, or two after a period.
  const words: { gap: number; text: string }[] = [];
  for (const line of body) {
    let start = true;
    for (const m of line.matchAll(/(\s*)(\S+)/g)) {
      const gap = start ? (words.at(-1)?.text.endsWith('.') ? 2 : 1) : (m[1] ?? '').length;
      words.push({ gap, text: m[2] ?? '' });
      start = false;
    }
  }
  const out: string[] = [];
  let current = ' '.repeat(first);
  let empty = true;
  for (const w of words) {
    if (!empty && current.length + w.gap + w.text.length > width - b.left) {
      out.push(current);
      current = ' '.repeat(rest);
      empty = true;
    }
    current += empty ? w.text : ' '.repeat(w.gap) + w.text;
    empty = false;
  }
  out.push(current);
  // Text outside the bounds stays on its own line, even when that line has no words left.
  for (let i = lines.length - 1; i >= out.length; i--) {
    const old = lines[i] ?? '';
    if (old.slice(0, b.left).trim() || (right !== undefined && old.slice(right).trim())) {
      while (out.length <= i) out.push('');
      break;
    }
  }
  return out.map((t, i) => {
    const old = lines[i] ?? '';
    const before = old.slice(0, b.left).padEnd(b.left);
    const after = right === undefined ? '' : old.slice(right);
    return after ? before + t.padEnd(right! - b.left) + after : before + t;
  });
}
