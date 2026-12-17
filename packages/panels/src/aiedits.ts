import { CommandError, type LineChange } from '@ispf/core';
import { isRecord } from './aistore.ts';

/** Replaces one piece of the file. The old text must be in the file exactly once. */
export interface AiEdit {
  readonly oldText: string;
  readonly newText: string;
}

export interface AiEdits {
  /** What the changes do, in the words of the AI. */
  readonly summary: string;
  readonly edits: readonly AiEdit[];
}

/**
 * The function that the AI calls to propose changes. Exact old text is used in place of
 * line numbers: models count lines badly, and a wrong count would change the wrong lines.
 */
export const EDIT_TOOL = {
  type: 'function', name: 'propose_edits', strict: true,
  description: 'Proposes changes of the open file. The user sees them as removed and added lines and then takes or rejects all of them together. Put all changes of one answer into a single call.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['summary', 'edits'],
    properties: {
      summary: { type: 'string', description: 'What the changes do, in one short sentence' },
      edits: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['old_text', 'new_text'],
          properties: {
            old_text: {
              type: 'string',
              description: 'Text of the file to replace, copied exactly, with all blanks, tabs and line breaks. It must occur exactly once in the file: add neighboring lines when needed. To insert, give a neighboring line here and repeat it in new_text. Only for an empty file this is empty. Edits must not overlap.',
            },
            new_text: { type: 'string', description: 'The text that takes its place; empty deletes the old text. Include the line break in both texts when whole lines are replaced, and in old_text when whole lines are deleted.' },
          },
        },
      },
    },
  },
} as const;

/** Reads the arguments of the function call. Undefined when they have another form. */
export function parseEdits(json: string): AiEdits | undefined {
  let data: unknown;
  try { data = JSON.parse(json); } catch { return undefined; }
  if (!isRecord(data) || typeof data['summary'] !== 'string' || !Array.isArray(data['edits'])) return undefined;
  const list: readonly unknown[] = data['edits'];
  const edits: AiEdit[] = [];
  for (const e of list) {
    if (!isRecord(e) || typeof e['old_text'] !== 'string' || typeof e['new_text'] !== 'string') return undefined;
    // The editor keeps the line ends of the file itself, so all forms of a line break mean the same here.
    edits.push({ oldText: e['old_text'].replaceAll('\r\n', '\n'), newText: e['new_text'].replaceAll('\r\n', '\n') });
  }
  return { summary: data['summary'], edits };
}

const refuse = (short: string, long: string): CommandError => new CommandError(short, `${long} Nothing was changed. You can ask the AI to try again.`);

/** Characters that could hide or reorder text on the screen, or break lines where the editor sees none. */
const HIDDEN = /(?![\n\t])\p{Cc}|[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/** True when the new text has more of such a character than the old one. Right-to-left text can need those that it has. */
function addsHidden({ oldText, newText }: AiEdit): boolean {
  const count = new Map<string, number>();
  for (const [ch] of oldText.matchAll(HIDDEN)) count.set(ch, (count.get(ch) ?? 0) + 1);
  for (const [ch] of newText.matchAll(HIDDEN)) {
    const left = count.get(ch) ?? 0;
    if (!left) return true;
    count.set(ch, left - 1);
  }
  return false;
}

/** Lines that follow each other in the file. */
export interface FilePart {
  /** Number of lines in front of them in the file. */
  readonly start: number;
  readonly lines: readonly string[];
}

/** An edit at its place in one part. */
interface Found {
  readonly part: number;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

/**
 * Finds the lines that the edits change. Fails, and then nothing may be changed, unless
 * every edit fits the text exactly. The result is in the order of the file.
 */
export function planEdits(lines: readonly string[], edits: readonly AiEdit[]): LineChange[] {
  return planParts([{ start: 0, lines }], edits, 'in the file');
}

/**
 * The same for lines that the user picked. The search sees nothing else, so an edit cannot
 * change other lines, and text that is also somewhere else in the file is no problem.
 */
export function planPicked(parts: readonly FilePart[], edits: readonly AiEdit[]): LineChange[] {
  return planParts(parts, edits, 'in the picked lines');
}

function planParts(parts: readonly FilePart[], edits: readonly AiEdit[], where: 'in the file' | 'in the picked lines'): LineChange[] {
  if (!edits.length) throw refuse('Proposal without changes', 'The AI proposed no edits.');
  // Every line ends with a break here, also the last one, so that an edit can name it.
  const texts = parts.map(({ lines }) => lines.map((l) => `${l}\n`).join(''));
  const found = edits.map((e, i): Found => {
    const name = edits.length > 1 ? `The old text of edit ${i + 1}` : 'The old text';
    if (addsHidden(e) || !e.newText.isWellFormed()) throw refuse('Proposal has control characters', 'The new text adds control characters or marks for the direction of text.');
    if (!e.oldText.isWellFormed()) throw refuse('Proposal does not fit the file', `${name} is not valid text.`);
    if (!e.oldText) {
      // An empty file can also consist of one empty line.
      if (texts.length > 1 || (texts[0] ?? '').length > 1 || edits.length > 1) throw refuse('Proposal does not fit', `${name} is missing.`);
      return { part: 0, start: 0, end: (texts[0] ?? '').length, newText: e.newText };
    }
    // Each part is searched by itself, so no text can reach across the lines between two parts.
    const part = texts.findIndex((t) => t.includes(e.oldText));
    if (part < 0) throw where === 'in the file' ? refuse('Proposal does not fit the file', `${name} is not in the file.`) : refuse('Proposal goes beyond selection', `${name} is not in the picked lines, or it reaches across lines that are not picked. Only picked lines can be changed.`);
    const start = (texts[part] ?? '').indexOf(e.oldText);
    // From the next character, so that an occurrence that overlaps the first one counts too.
    if ((texts[part] ?? '').includes(e.oldText, start + 1) || texts.some((t, n) => n > part && t.includes(e.oldText))) throw refuse('Proposal is not clear', `${name} occurs more than once ${where}.`);
    return { part, start, end: start + e.oldText.length, newText: e.newText };
  }).sort((a, b) => a.part - b.part || a.start - b.start);
  if (found.some((e, i) => i > 0 && e.part === found[i - 1]?.part && e.start < (found[i - 1]?.end ?? 0))) throw refuse('Proposal does not fit', 'Two of its edits overlap.');
  const changes = parts.flatMap(({ start, lines }, i) => changesOf(lines, texts[i] ?? '', found.filter((e) => e.part === i)).map((c) => ({ ...c, start: c.start + start })));
  if (!changes.length) throw refuse('Proposal without effect', `The ${where === 'in the file' ? 'file already has' : 'picked lines already have'} exactly this text.`);
  return changes;
}

/** The changed lines of one part. `found` is in the order of the text, and nothing in it overlaps. */
function changesOf(lines: readonly string[], text: string, found: readonly Found[]): LineChange[] {
  /** Character position at which each line starts; the last entry is the end of the text. */
  const starts = [0];
  for (const l of lines) starts.push((starts.at(-1) ?? 0) + l.length + 1);
  const changes: LineChange[] = [];
  let line = 0;
  for (let i = 0; i < found.length; ) {
    // Whole lines around the edit, together with later edits that touch the same lines.
    while (line + 1 < lines.length && (starts[line + 1] ?? 0) <= (found[i]?.start ?? 0)) line++;
    let end = line;
    let at = starts[line] ?? 0;
    let body = '';
    do {
      const e = found[i++];
      if (!e) break;
      body += text.slice(at, e.start) + e.newText;
      at = e.end;
      // When an edit removes or adds a line break, its end decides which line is still complete.
      while (end < lines.length && ((starts[end] ?? 0) < at || (at === starts[end] && body !== '' && !body.endsWith('\n')))) end++;
    } while (i < found.length && (found[i]?.start ?? 0) < (starts[end] ?? 0));
    body += text.slice(at, starts[end]);
    // Nothing follows the last line, so a missing break at its end only means that line.
    const added = body === '' ? [] : (body.endsWith('\n') ? body.slice(0, -1) : body).split('\n');
    changes.push(...difference(line, lines.slice(line, end), added));
    line = end;
  }
  return changes;
}

/** How many lines are changed, inserted and deleted. */
export function countLines(changes: readonly LineChange[]): { readonly changed: number; readonly inserted: number; readonly deleted: number } {
  let [changed, inserted, deleted] = [0, 0, 0];
  for (const { removed, added } of changes) {
    changed += Math.min(removed.length, added.length);
    inserted += Math.max(0, added.length - removed.length);
    deleted += Math.max(0, removed.length - added.length);
  }
  return { changed, inserted, deleted };
}

/** More than this many comparisons are not worth it: the block is then replaced as a whole. */
const MAX_CELLS = 4_000_000;

/** The changed lines between two blocks, without the lines that both have in common. */
function difference(start: number, before: readonly string[], after: readonly string[]): LineChange[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  if (!a.length && !b.length) return [];
  const first = start + head;
  if (!a.length || !b.length || a.length * b.length > MAX_CELLS) return [{ start: first, removed: a, added: b }];
  // Longest common subsequence: common[i][j] is its length for the rest of `a` from i and of `b` from j.
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? 1 + (common[(i + 1) * width + j + 1] ?? 0) : Math.max(common[(i + 1) * width + j] ?? 0, common[i * width + j + 1] ?? 0);
    }
  }
  const out: LineChange[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    const [fromA, fromB] = [i, j];
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && a[i] === b[j])) {
      if (j >= b.length || (i < a.length && (common[(i + 1) * width + j] ?? 0) >= (common[i * width + j + 1] ?? 0))) i++;
      else j++;
    }
    if (i > fromA || j > fromB) out.push({ start: first + fromA, removed: a.slice(fromA, i), added: b.slice(fromB, j) });
    while (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; }
  }
  return out;
}
