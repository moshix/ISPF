import type { PickedLine } from '@ispf/core';
import type { FilePart } from './aiedits.ts';

/** The lines that the user picked, as they are at one moment. */
export interface AiSelection {
  /** Tells one selection of the user from the next. */
  readonly mark: number;
  /** In the order of the file. Never empty. */
  readonly lines: readonly PickedLine[];
}

/**
 * What a question sends of the file. The panel shows `label` and sends `text` of the same
 * object, so it cannot show one thing and send another.
 */
export interface AiScope {
  readonly text: string;
  /** Such as "12 picked lines, 3 hidden"; undefined for the whole file. */
  readonly label?: string;
  /** Undefined for the whole file. */
  readonly selection?: AiSelection;
}

/** Runs of lines that follow each other in the file. Between two parts there are lines that are not picked. */
export function partsOf({ lines }: AiSelection): FilePart[] {
  const parts: { start: number; lines: string[] }[] = [];
  for (const { number, text } of lines) {
    const last = parts.at(-1);
    if (last && last.start + last.lines.length === number - 1) last.lines.push(text);
    else parts.push({ start: number - 1, lines: [text] });
  }
  return parts;
}

/** True when the same lines with the same text are picked. They may have moved, or be hidden now. */
export const sameSelection = (a: AiSelection, b: AiSelection): boolean =>
  a.mark === b.mark && a.lines.length === b.lines.length && a.lines.every((l, i) => l.id === b.lines[i]?.id && l.text === b.lines[i]?.text);

/**
 * Ids of the lines that have another text than in `known`, or are not in it. Undefined when the
 * selection is exactly the known one, apart from the order; an empty set when only lines are missing.
 */
export function differences({ mark, lines }: AiSelection, known: { readonly mark: number; readonly texts: ReadonlyMap<number, string> } | undefined): ReadonlySet<number> | undefined {
  const texts = known?.mark === mark ? known.texts : undefined;
  const others = new Set(lines.filter((l) => texts?.get(l.id) !== l.text).map((l) => l.id));
  return others.size || lines.length !== texts?.size ? others : undefined;
}

/** Such as "12 picked lines, 3 hidden". */
export function countOf({ lines }: AiSelection): string {
  const hidden = lines.reduce((n, l) => n + (l.hidden ? 1 : 0), 0);
  return `${lines.length} picked line${lines.length === 1 ? '' : 's'}${hidden ? `, ${hidden} hidden` : ''}`;
}

const MAX_RANGES = 8;
const range = ({ start, lines }: FilePart): string => (lines.length === 1 ? `line ${start + 1}` : `lines ${start + 1} to ${start + lines.length}`);

/** Such as "line 2, lines 5 to 9". */
export function rangesOf(selection: AiSelection): string {
  const parts = partsOf(selection);
  const more = parts.length - MAX_RANGES;
  return parts.slice(0, MAX_RANGES).map(range).join(', ') + (more > 0 ? ` and ${more} more part${more === 1 ? '' : 's'}` : '');
}

/**
 * The picked lines as they are sent. Numbers are only in a header in front of each part:
 * in front of each line the AI would copy them into the old text of its edits. A header
 * starts with more equals signs than any place in the lines has, so no line can be taken for one.
 */
export function selectionText(selection: AiSelection): string {
  let longest = 4;
  for (const { text } of selection.lines) for (const [run] of text.matchAll(/=+/g)) longest = Math.max(longest, run.length);
  const fence = '='.repeat(longest + 1);
  return [...partsOf(selection).map((p) => `${fence} ${range(p)} of the file ${fence}\n${p.lines.join('\n')}`), `${fence} end of the picked lines ${fence}`].join('\n');
}
