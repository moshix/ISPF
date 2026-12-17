import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StateStore } from '@ispf/files';
import { App, VERSION } from '@ispf/panels';
import { cleanText, runTerminal } from '@ispf/tui';
import { USAGE, UsageError, parseCommandLine, type EditRequest } from './args.ts';
import { embeddedHelper } from './embedded.ts';
import { openWindow } from './window.ts';

function helperPath(stateFolder: string): string {
  const chosen = process.env['ISPF_REXX_HELPER'];
  if (chosen) return chosen;
  const name = process.platform === 'win32' ? 'ispf-rexx.exe' : 'ispf-rexx';
  try {
    return embeddedHelper(stateFolder) ?? join(dirname(fileURLToPath(import.meta.url)), 'native', name);
  } catch {
    // For example a full disk or a read-only home folder. Editing works without the helpers,
    // and the message about a missing one then names the folder that cannot be written.
    return join(stateFolder, 'helpers', name);
  }
}

function currentFolder(): string {
  try {
    return process.cwd();
  } catch {
    throw new Error('The current folder does not exist any more');
  }
}

async function editInTerminal(request: EditRequest, cwd: string): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Input and output must be a terminal. Use --window to open the desktop window');
  }
  if (process.env['TERM'] === 'dumb') throw new Error('This terminal (TERM=dumb) cannot show full screens');
  const state = new StateStore();
  const { file, browse, line, col, second } = request;
  const helper = helperPath(state.folder);
  await runTerminal(
    (host) => new App({ ...host, state, cwd, helper }),
    (app) => {
      if (file === undefined) return app.start();
      if (!second) return app.openFile(file, { browse, line, col });
      return app.openTwo({ name: file, options: { browse, line, col } }, { name: second.file, options: { browse, line: second.line, col: second.col } });
    },
  );
  return 0;
}

async function main(): Promise<number> {
  const request = parseCommandLine(process.argv.slice(2));
  if (request.action === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (request.action === 'version') {
    process.stdout.write(`ispf ${VERSION}\n`);
    return 0;
  }
  const cwd = currentFolder();
  if (!request.window) return editInTerminal(request, cwd);
  const { file, browse, line, col, wait, newWindow } = request;
  return openWindow({ file, cwd, browse, line, col, wait, newWindow });
}

// Not awaited at the top level, which the single-file program does not allow.
async function run(): Promise<void> {
  try {
    const code = await main();
    // Programs started by the editor may still be running, so the process does not wait
    // for them. Empty writes let output to a pipe finish first.
    process.stdout.write('', () => process.exit(code));
  } catch (error) {
    const message = cleanText(error instanceof Error ? error.message : String(error));
    const usage = error instanceof UsageError;
    process.stderr.write(`ispf: ${message}\n${usage ? "Try 'ispf --help'.\n" : ''}`, () => process.exit(usage ? 2 : 1));
  }
}

void run();
