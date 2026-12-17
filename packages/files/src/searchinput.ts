import { CommandError } from '@ispf/core';
import { MONTHS } from './library.ts';

/** What the fields of the SEARCH-FOR panel mean. Each function throws a CommandError that explains what to type. */

/** Name patterns, separated by commas, semicolons or blanks. Quotes keep a name with blanks together. */
export function parsePatterns(text: string): string[] {
  const parts = text.match(/'[^']+'|"[^"]+"|[^\s,;]+/g) ?? [];
  return parts.map((part) => {
    // dist/ is a usual way to write the name of a folder.
    const name = part.replace(/^(['"])(.+)\1$/, '$2').replace(/[/\\]+$/, '');
    if (!name || /[/\\]/.test(name)) throw new CommandError('Invalid name pattern', 'Type names such as *.ts or dist, without the folders above them');
    return name;
  });
}

const EXAMPLE = 'Type a date such as 28/June/2026 or 2026/06/28, or 7D for 7 days ago';

/**
 * The start of a local day: 28/June/2026, 28-Jun-2026, 2026/06/28, or 7D for the day that
 * was 7 days ago. 06/07/2026 is refused, because it is June in some countries and July in others.
 */
export function parseDay(text: string, now = new Date()): Date | undefined {
  const value = text.trim();
  if (!value) return undefined;
  const ago = /^(\d{1,5})\s*D$/i.exec(value);
  if (ago) return new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(ago[1]));
  const named = /^(\d{1,2})[\s/-]+([a-z]{3,})[\s/-]+(\d{4})$/i.exec(value);
  const numbers = /^(\d{4})([/-])(\d{1,2})\2(\d{1,2})$/.exec(value);
  if (!named && !numbers) {
    if (/^\d{1,2}[\s/.-]+\d{1,2}[\s/.-]+\d{2,4}$/.test(value)) throw new CommandError('Ambiguous date', 'Day or month first? Type the month as a word, such as 28/June/2026');
    throw new CommandError('Invalid date', EXAMPLE);
  }
  const [year, month, day] = named
    ? [Number(named[3]), MONTHS.findIndex((m) => m.toLowerCase().startsWith(named[2]!.toLowerCase())), Number(named[1])]
    : [Number(numbers![1]), Number(numbers![3]) - 1, Number(numbers![4])];
  const date = new Date(year, month, day);
  // A Date takes 31/June for 1/July, and the year 26 for 1926.
  if (month < 0 || year < 1900 || date.getMonth() !== month || date.getDate() !== day) throw new CommandError('Invalid date', EXAMPLE);
  return date;
}

/** Moments from the start of the first day to just before the day after the last one. */
export function parseDays(from: string, to: string, now = new Date()): { readonly changedFrom?: number; readonly changedTo?: number } {
  const first = parseDay(from, now);
  const last = parseDay(to, now);
  if (first && last && first > last) throw new CommandError('FROM is after TO', `No day is from ${showDay(first)} to ${showDay(last)}`);
  return {
    ...(first && { changedFrom: first.getTime() }),
    // Not 24 hours: the days when clocks change are shorter or longer.
    ...(last && { changedTo: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime() }),
  };
}

const showDay = (d: Date): string => `${d.getDate()}/${MONTHS[d.getMonth()]}/${d.getFullYear()}`;

const UNITS = ['', 'K', 'M', 'G'];

/** A number of bytes such as 500, 10K, 1.5M or 2G. */
export function parseSize(text: string): number | undefined {
  const value = text.trim();
  if (!value) return undefined;
  const m = /^(\d{1,15}(?:\.\d+)?|\.\d+)\s*([KMG]?)B?$/i.exec(value);
  if (!m) throw new CommandError('Invalid size', 'Type a number of bytes, or a number with K, M or G such as 1.5M');
  return Math.round(Number(m[1]) * 1024 ** UNITS.indexOf(m[2]!.toUpperCase()));
}

export function parseSizes(from: string, to: string): { readonly sizeFrom?: number; readonly sizeTo?: number } {
  const sizeFrom = parseSize(from);
  const sizeTo = parseSize(to);
  if (sizeFrom !== undefined && sizeTo !== undefined && sizeFrom > sizeTo) throw new CommandError('FROM is larger than TO', `No size is from ${from.trim()} to ${to.trim()}`);
  return { ...(sizeFrom !== undefined && { sizeFrom }), ...(sizeTo !== undefined && { sizeTo }) };
}
