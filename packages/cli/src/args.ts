import { parseArgs } from 'node:util';

/** A file with the line to show, counted from 1. */
export interface FilePlace {
  readonly file: string;
  readonly line?: number;
  readonly col?: number;
}

export interface EditRequest {
  readonly action: 'edit';
  readonly file?: string;
  readonly window: boolean;
  readonly wait: boolean;
  readonly newWindow: boolean;
  readonly browse: boolean;
  readonly line?: number;
  readonly col?: number;
  /** Shown below the first file, in a split screen. */
  readonly second?: FilePlace;
}

export type Request = EditRequest | { readonly action: 'help' } | { readonly action: 'version' };

/** Wrong use of the command line. */
export class UsageError extends Error {}

export const USAGE = `Usage: ispf [options] [file [+LINE]] [file [+LINE]]

Edits a file in the terminal. Without a file it shows the primary option menu.
Two files are shown one above the other. +23 shows line 23 and highlights it.

  -w, --window           open the desktop window instead of the terminal
      --wait             with --window: wait until the file is closed
      --new-window       with --window: always open another window
  +LINE[:COL]            show this line of the file and highlight it
  -g, --goto LINE[:COL]  the same for the first file
  -b, --browse           open the file read-only
      --help             show this text
      --version          show the version
  --                     everything after this is a file name

Keys: Esc then 1 to 9, 0, - or = is F1 to F12; with Shift it is F13 to F24.
`;

const OPTIONS = {
  window: { type: 'boolean', short: 'w' },
  wait: { type: 'boolean' },
  'new-window': { type: 'boolean' },
  goto: { type: 'string', short: 'g' },
  browse: { type: 'boolean', short: 'b' },
  help: { type: 'boolean' },
  version: { type: 'boolean' },
} as const;

function parse(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  } catch (error) {
    // Node adds advice after the first sentence that does not fit here.
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message.split(/\. |\n/)[0]);
  }
}

function parseGoto(text: string, option = '--goto'): { line: number; col?: number } {
  const match = /^([1-9]\d{0,8})(?::([1-9]\d{0,8}))?$/.exec(text);
  if (!match) throw new UsageError(`${option} needs LINE or LINE:COL, not '${text}'`);
  const line = Number(match[1]);
  return match[2] ? { line, col: Number(match[2]) } : { line };
}

/** The files with their +LINE, which can stand before or after the first file and after the second one. */
function parsePlaces(tokens: ReturnType<typeof parse>['tokens']): FilePlace[] {
  const places: FilePlace[] = [];
  let waiting: ReturnType<typeof parseGoto> | undefined;
  let namesOnly = false;
  for (const token of tokens) {
    if (token.kind === 'option-terminator') namesOnly = true;
    if (token.kind !== 'positional') continue;
    const { value } = token;
    // A file that is really called +23 can be given as ./+23 or after --.
    if (!namesOnly && /^\+\d/.test(value)) {
      const place = parseGoto(value.slice(1), '+');
      const last = places.at(-1);
      if (waiting || last?.line !== undefined) throw new UsageError('Give each file only one line, as in file +23');
      if (last) places[places.length - 1] = { ...last, ...place };
      else waiting = place;
      continue;
    }
    if (value === '') throw new UsageError('The file name is empty');
    places.push({ file: value, ...waiting });
    waiting = undefined;
  }
  if (waiting) throw new UsageError(`+${waiting.line} needs a file`);
  return places;
}

export function parseCommandLine(args: readonly string[]): Request {
  const { values, tokens } = parse(args);
  if (values.help) return { action: 'help' };
  if (values.version) return { action: 'version' };
  const places = parsePlaces(tokens);
  const [first, second] = places;
  if (places.length > 2) throw new UsageError('At most two files can be opened at a time');
  const window = values.window ?? false;
  if (!window && values.wait) throw new UsageError('--wait works only with --window');
  if (!window && values['new-window']) throw new UsageError('--new-window works only with --window');
  if (window && second) throw new UsageError('--window opens one file at a time');
  if (!first && values.goto !== undefined) throw new UsageError('--goto needs a file');
  if (first?.line !== undefined && values.goto !== undefined) throw new UsageError('Use either --goto or +LINE');
  if (!first && values.browse) throw new UsageError('--browse needs a file');
  return {
    action: 'edit', window,
    wait: values.wait ?? false, newWindow: values['new-window'] ?? false, browse: values.browse ?? false,
    ...first,
    ...(values.goto === undefined ? {} : parseGoto(values.goto)),
    ...(second ? { second } : {}),
  };
}
