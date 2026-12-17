import { parseArgs } from 'node:util';

export interface EditRequest {
  readonly action: 'edit';
  readonly file?: string;
  readonly window: boolean;
  readonly wait: boolean;
  readonly newWindow: boolean;
  readonly browse: boolean;
  readonly line?: number;
  readonly col?: number;
}

export type Request = EditRequest | { readonly action: 'help' } | { readonly action: 'version' };

/** Wrong use of the command line. */
export class UsageError extends Error {}

export const USAGE = `Usage: ispf [options] [file]

Edits a file in the terminal. Without a file it shows the primary option menu.

  -w, --window           open the desktop window instead of the terminal
      --wait             with --window: wait until the file is closed
      --new-window       with --window: always open another window
  -g, --goto LINE[:COL]  put the cursor on this line and column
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
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // Node adds advice after the first sentence that does not fit here.
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message.split(/\. |\n/)[0]);
  }
}

function parseGoto(text: string): { line: number; col?: number } {
  const match = /^([1-9]\d{0,8})(?::([1-9]\d{0,8}))?$/.exec(text);
  if (!match) throw new UsageError(`--goto needs LINE or LINE:COL, not '${text}'`);
  const line = Number(match[1]);
  return match[2] ? { line, col: Number(match[2]) } : { line };
}

export function parseCommandLine(args: readonly string[]): Request {
  const { values, positionals } = parse(args);
  if (values.help) return { action: 'help' };
  if (values.version) return { action: 'version' };
  const [file] = positionals;
  if (positionals.length > 1) throw new UsageError('Only one file can be opened at a time');
  if (file === '') throw new UsageError('The file name is empty');
  const window = values.window ?? false;
  if (!window && values.wait) throw new UsageError('--wait works only with --window');
  if (!window && values['new-window']) throw new UsageError('--new-window works only with --window');
  if (file === undefined && values.goto !== undefined) throw new UsageError('--goto needs a file');
  if (file === undefined && values.browse) throw new UsageError('--browse needs a file');
  return {
    action: 'edit', window,
    wait: values.wait ?? false, newWindow: values['new-window'] ?? false, browse: values.browse ?? false,
    ...(file === undefined ? {} : { file }),
    ...(values.goto === undefined ? {} : parseGoto(values.goto)),
  };
}
