import { open } from 'node:fs/promises';
import { CommandError, type Message } from '@ispf/core';
import { parsePatterns, type CompareCounts } from '@ispf/files';
import { note, type FormScreen } from './screen.ts';

/** The panel of option 3.12. All rows fit on a screen of 24 by 80. */
export const COMPARE_ROWS: readonly string[] = [
  ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
  '',
  ' NEW           ===> «new_____________________________________________________»',
  ' OLD           ===> «old_____________________________________________________»',
  '',
  ' OUTPUT        ===> «out»    (L = listing, P = patch file)',
  ' PATCH FILE    ===> «patch___________________________________________________»',
  '',
  ' CONTEXT LINES ===> «ctx»    (0 to 99)',
  ' IGNORE CASE   ===> «icase»  (Y or N)',
  ' IGNORE BLANKS ===> «iblank» (Y or N)',
  ' EXCLUDE       ===> «exclude_________________________________________________»',
  '',
  ' NEW and OLD: two files, members such as P53.WORK.JCL(TEST), or folders.',
  ' EXCLUDE leaves names out of folders, such as .git, node_modules, *.log',
  ' A blank PATCH FILE is the name of NEW with .patch, in the current folder.',
  ' The patch turns OLD into NEW: in a copy of OLD, patch -p1 < file or',
  ' git apply file. In the listing, EDIT opens the file of the cursor line.',
];

/** What the panel asks for. NEW, OLD and the patch file are checked apart. */
export interface CompareRequest {
  readonly patch: boolean;
  readonly context: number;
  readonly ignoreCase: boolean;
  readonly ignoreBlanks: boolean;
  readonly exclude: readonly string[];
}

const FIELDS = ['new', 'old', 'out', 'patch', 'ctx', 'icase', 'iblank', 'exclude'] as const;
const DEFAULTS: Readonly<Record<string, string>> = { out: 'L', ctx: '3', icase: 'N', iblank: 'N', exclude: '.git node_modules' };

/** The values of the last compare, or the defaults. */
export function compareValues(fields: Readonly<Record<string, string>>): Record<string, string> {
  return { ...DEFAULTS, ...Object.fromEntries(FIELDS.flatMap((id) => (fields[`compare.${id}`] === undefined ? [] : [[id, fields[`compare.${id}`]!]]))) };
}

export function rememberCompare(form: FormScreen, fields: Record<string, string>): void {
  for (const id of FIELDS) fields[`compare.${id}`] = form.get(id);
}

/** Y, YES, N, NO or blank for N. Undefined, with a message on the field, for anything else. */
function yesNo(form: FormScreen, id: string): boolean | undefined {
  const answer = form.get(id).toUpperCase();
  if (answer && !['Y', 'YES', 'N', 'NO'].includes(answer)) { form.fail(id, 'Enter Y or N'); return undefined; }
  return answer.startsWith('Y');
}

/** The request on the panel. Undefined, with a message on the field, when something in it is wrong. */
export function readCompare(form: FormScreen): CompareRequest | undefined {
  if (!form.get('new')) { form.fail('new', 'Enter NEW', 'Type the file, member or folder with the new version'); return undefined; }
  if (!form.get('old')) { form.fail('old', 'Enter OLD', 'Type the file, member or folder with the old version'); return undefined; }
  const out = form.get('out').toUpperCase() || 'L';
  if (out !== 'L' && out !== 'P') { form.fail('out', 'Enter L or P', 'L shows the differences in a listing, P writes them to a patch file'); return undefined; }
  const ctx = form.get('ctx') || '3';
  if (!/^\d{1,2}$/.test(ctx)) { form.fail('ctx', 'Invalid number', 'CONTEXT LINES is a number from 0 to 99: the equal lines shown around each difference'); return undefined; }
  const ignoreCase = yesNo(form, 'icase');
  if (ignoreCase === undefined) return undefined;
  const ignoreBlanks = yesNo(form, 'iblank');
  if (ignoreBlanks === undefined) return undefined;
  if (out === 'P' && (ignoreCase || ignoreBlanks)) {
    // Such a patch would leave lines as they are in OLD that differ in NEW, so it would not make NEW.
    form.fail(ignoreCase ? 'icase' : 'iblank', 'Not with a patch', 'A patch must make NEW exactly, so for P both IGNORE fields must be N. The listing (L) can ignore them.');
    return undefined;
  }
  let exclude: string[];
  try {
    exclude = parsePatterns(form.get('exclude'));
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    form.fail('exclude', e.short, e.long);
    return undefined;
  }
  return { patch: out === 'P', context: Number(ctx), ignoreCase, ignoreBlanks, exclude };
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The rows above the differences in the listing. None of them looks like a line of a difference. */
export function compareSummary(newPath: string, oldPath: string, folders: boolean, c: CompareCounts, request: CompareRequest, cut: boolean): string[] {
  const options = [request.ignoreCase && 'ignore case', request.ignoreBlanks && 'ignore blanks', request.context !== 3 && count(request.context, 'context line')].filter((o) => o);
  const left = [c.excluded && `${c.excluded} excluded`, c.links && count(c.links, 'link')].filter((o) => o);
  return [
    'SUPERCOMPARE SUMMARY',
    `NEW      ${newPath}`,
    `OLD      ${oldPath}`,
    ...(folders ? [`FILES    ${c.files} compared: ${c.changed} changed, ${c.added} added, ${c.removed} removed`] : []),
    `LINES    ${c.inserted} inserted, ${c.deleted} deleted`,
    ...(c.binary ? [`BINARY   ${count(c.binary, 'file')} with differences that are not shown`] : []),
    ...(c.unreadable ? [`NOT READ ${count(c.unreadable, 'file')}: see "Not read" below`] : []),
    ...(left.length ? [`LEFT OUT ${left.join(', ')} (links are not followed)`] : []),
    ...(options.length ? [`OPTIONS  ${options.join(', ')}`] : []),
    ...(cut ? ['CUT      The listing is too long: it ends early. A patch file (P) has everything.'] : []),
    '',
  ];
}

/** The message on the listing. */
export function listingMessage(folders: boolean, c: CompareCounts): Message {
  const files = c.changed + c.added + c.removed + c.binary;
  const short = folders ? `${count(files, 'file')} differ` : 'Files differ';
  const parts = [folders && `${c.changed} changed, ${c.added} added, ${c.removed} removed`, `${c.inserted} lines inserted, ${c.deleted} deleted`, c.unreadable && `${c.unreadable} not read`].filter((p) => p);
  return note(short, `${parts.join('; ')}. EDIT or BROWSE opens the file of the cursor line.`, c.unreadable ? 'warning' : 'info');
}

/** The message after a patch was written, with how to apply it. */
export function patchMessage(path: string, oldName: string, folders: boolean, c: CompareCounts, context: number, inside: string): Message {
  const name = path.includes(' ') ? `'${path}'` : path;
  const how = folders
    ? `Apply it in a copy of OLD: patch -p1 < ${name}, or git apply ${name}`
    : `Apply it: patch ${oldName.includes(' ') ? `'${oldName}'` : oldName} < ${name}, or git apply ${name} in the folder of OLD`;
  const files = c.changed + c.added + c.removed;
  const warnings = [
    c.binary && `${count(c.binary, 'binary file')} not in it`,
    c.unreadable && `${count(c.unreadable, 'file')} not read`,
    c.empty && `${count(c.empty, 'empty file')} added or removed only by git apply or GNU patch`,
    context === 0 && 'git apply needs --unidiff-zero for 0 context lines',
    inside && `it is in ${inside} and is left out of comparisons`,
  ].filter((w) => w);
  const facts = `${folders ? `${count(files, 'file')}, ` : ''}${c.inserted} lines inserted, ${c.deleted} deleted`;
  return note('Patch written', `${facts}. ${how}${warnings.length ? `. Note: ${warnings.join('; ')}` : ''}`, warnings.length ? 'warning' : 'info');
}

/** Bytes read to find the first line of a file that may be a patch. */
const PATCH_PROBE = 64 * 1024;

/**
 * True when the first line that is not blank starts as a patch does: diff, --- or Index:.
 * A PATCH FILE inside NEW or OLD that is not a patch is a source file typed by mistake.
 */
export async function looksLikePatch(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(PATCH_PROBE);
    const { bytesRead } = await file.read(buffer, 0, PATCH_PROBE, 0);
    const first = buffer.subarray(0, bytesRead).toString('utf8').split('\n').find((l) => l.trim()) ?? '';
    return /^(diff |--- |Index:)/.test(first);
  } finally {
    await file.close();
  }
}
