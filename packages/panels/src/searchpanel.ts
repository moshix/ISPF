import { CommandError, type Message } from '@ispf/core';
import { MAX_HITS, USUAL_SIZE_LIMIT, parseDay, parseDays, parsePatterns, parseSize, parseSizes, type SearchOptions, type SearchResult } from '@ispf/files';
import { note, type FormScreen } from './screen.ts';

/** The panel of option 3.14. All rows fit on a screen of 24 by 80. */
export const SEARCH_ROWS: readonly string[] = [
  ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
  '',
  ' SEARCH STRING ===> «text____________________________________________________»',
  ' FOLDER        ===> «path____________________________________________________»',
  ' FILE NAMES    ===> «names___________________________________________________»',
  ' EXCLUDE FILES ===> «exclude_________________________________________________»',
  ' EXCLUDE TEXT  ===> «without_________________________________________________»',
  '',
  ' CHANGED FROM  ===> «from____________»  TO ===> «to______________»',
  ' SIZE FROM     ===> «min_____________»  TO ===> «max_____________»',
  ' EXACT CASE    ===> «case»  (YES or NO)',
  '',
  ' Blank fields set no limit. Without a search string, the files are listed.',
  ' NAMES    *.ts, *.js      EXCLUDE FILES also skips folders: dist, *.log',
  ' CHANGED  28/June/2026, or 7D for 7 days ago      SIZE  500, 10K, 1.5M or 2G',
  '',
  ' Not searched: hidden folders, node_modules, links to folders, binary files',
  ` and, when both SIZE fields are blank, files over ${USUAL_SIZE_LIMIT / 1e6} MB. F1 has more help.`,
];

/** What the panel asks for. The folder is checked apart. */
export type SearchRequest = Omit<SearchOptions, 'root' | 'signal' | 'onProgress'>;

const FIELDS = ['text', 'names', 'exclude', 'without', 'from', 'to', 'min', 'max', 'case'] as const;

/** The values of the last search. The folder is the one of the other utilities. */
export function searchValues(fields: Readonly<Record<string, string>>, folder: string): Record<string, string> {
  return { case: 'NO', ...Object.fromEntries(FIELDS.flatMap((id) => (fields[`search.${id}`] === undefined ? [] : [[id, fields[`search.${id}`]!]]))), path: fields['folder'] || folder };
}

export function rememberSearch(form: FormScreen, fields: Record<string, string>): void {
  for (const id of FIELDS) fields[`search.${id}`] = form.get(id);
  fields['folder'] = form.get('path');
}

/** The request on the panel. Undefined, with a message on the field, when something in it is wrong. */
export function readSearch(form: FormScreen): SearchRequest | undefined {
  let field = '';
  const at = <T>(id: string, read: (text: string) => T): T => {
    field = id;
    return read(form.get(id));
  };
  try {
    const names = at('names', parsePatterns).filter((n) => !/^\*+$/.test(n));
    const excludeNames = at('exclude', parsePatterns);
    // Each field alone first, so that the cursor goes to the wrong one; then both, for their order.
    at('from', (text) => parseDay(text));
    const days = at('to', (to) => parseDays(form.get('from'), to));
    at('min', parseSize);
    const sizes = at('max', (max) => parseSizes(form.get('min'), max));
    const answer = form.get('case').toUpperCase();
    if (answer && !['YES', 'Y', 'NO', 'N'].includes(answer)) { form.fail('case', 'Enter YES or NO'); return undefined; }
    const text = form.get('text');
    const excludeText = form.get('without');
    if (!text && excludeText) { form.fail('text', 'Enter a search string', 'EXCLUDE TEXT leaves out lines that were found, so it needs a search string'); return undefined; }
    if (!text && !names.length && !excludeNames.length && !Object.keys(days).length && !Object.keys(sizes).length) {
      form.fail('text', 'Enter a search string', 'Enter a search string, or names, dates or sizes to list the files');
      return undefined;
    }
    return { text, excludeText, names, excludeNames, ...days, ...sizes, exactCase: answer.startsWith('Y') };
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    form.fail(field, e.short, e.long);
    return undefined;
  }
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The labels of the fields that limit this search. In a low window the fields themselves can be out of view. */
function activeFilters(request: SearchRequest): string[] {
  const { names = [], excludeNames = [], excludeText, changedFrom, changedTo, sizeFrom, sizeTo, exactCase } = request;
  const labels: [boolean, string][] = [
    [names.length > 0, 'FILE NAMES'], [excludeNames.length > 0, 'EXCLUDE FILES'], [!!excludeText, 'EXCLUDE TEXT'],
    [(changedFrom ?? changedTo) !== undefined, 'CHANGED'], [(sizeFrom ?? sizeTo) !== undefined, 'SIZE'], [!!exactCase && !!request.text, 'EXACT CASE'],
  ];
  return labels.flatMap(([active, label]) => (active ? [label] : []));
}

/**
 * The message after a search. What was not searched is always told, so that nobody takes
 * a text for absent that is in a skipped file.
 */
export function searchMessage(result: SearchResult, request: SearchRequest): Message {
  const { hits, more, hidden, skipped } = result;
  const what = request.text ? 'line' : 'file';
  if (more) return note(`First ${count(hits.length, what)} only`, `There are more than ${MAX_HITS} ${what}s. The search stopped there: make it narrower.`, 'warning');
  const ownLimit = request.sizeFrom !== undefined || request.sizeTo !== undefined;
  const parts = [
    skipped.large && `${skipped.large} ${ownLimit ? 'with too long lines' : `over ${USUAL_SIZE_LIMIT / 1e6} MB`}`,
    skipped.unreadable && `${skipped.unreadable} unreadable`,
    skipped.binary && `${skipped.binary} binary`,
    skipped.folders && `${count(skipped.folders, 'folder')}${hits.length ? ' (F1: which)' : ''}`,
  ].filter((p) => p);
  const notSearched = parts.length ? `Not searched: ${parts.join(', ')}` : '';
  // Hidden folders and binary files are usual. These two can hide a text that the user expects.
  const missed = skipped.large + skipped.unreadable;
  if (hits.length) return note(`${count(hits.length, what)} found`, notSearched || undefined, missed ? 'warning' : 'info');
  const filters = activeFilters(request);
  const reasons = [
    request.text && hidden ? `${count(hidden, 'line')} left out by EXCLUDE TEXT` : '',
    // EXCLUDE TEXT is only a reason when it did leave out lines.
    ...(filters.length ? [`Filters: ${filters.filter((f) => f !== 'EXCLUDE TEXT').join(', ')}`].filter((f) => f !== 'Filters: ') : []),
    notSearched,
  ].filter((r) => r);
  const long = reasons.length ? reasons.join('. ') : `No line of ${count(result.files, 'file')} has "${request.text}"`;
  const limited = filters.length ? ', see F1' : '';
  const none = !request.text ? 'No files found' : hidden ? 'Only in excluded lines' : 'String not found';
  return note(`${none}${missed ? `, ${missed} not read` : limited}`, long, 'warning');
}
