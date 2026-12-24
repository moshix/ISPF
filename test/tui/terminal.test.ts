import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Terminal } from '@xterm/headless';
import { build } from 'esbuild';
import { builtInFiles } from '../../scripts/builtinfiles.mjs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const usable = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty, termios']).status === 0;

type Step = [name: string, value: string | number | number[] | null];
interface Result { statuses: string[]; output: string; restored: boolean | null }

const LEFT = '\x1b[?1049l';
const READY: Step[] = [['expect', 'hello world'], ['wait', 0.3]];

/** The real program in a real pseudo terminal. */
describe.skipIf(!usable)('terminal session', () => {
  let folder = '';
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'ispf-pty-'));
    writeFileSync(join(folder, 'a.txt'), `hello world\n${'line\n'.repeat(100)}`);
    await build({
      entryPoints: ['packages/cli/src/main.ts'], outfile: join(folder, 'ispf.mjs'),
      bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', define: builtInFiles(),
    });
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  async function play(steps: Step[], args = [join(folder, 'a.txt')]): Promise<Result> {
    const job = {
      command: [process.execPath, join(folder, 'ispf.mjs'), ...args], steps,
      env: { ISPF_HOME: join(folder, 'home'), TERM: 'xterm-256color', COLORTERM: '', TERM_PROGRAM: '', SSH_CONNECTION: '', SSH_TTY: '' },
    };
    const { stdout } = await promisify(execFile)('python3', [join('test', 'tui', 'terminal_job.py'), JSON.stringify(job)]);
    return JSON.parse(stdout) as Result;
  }

  test('F3 leaves and restores the terminal', async () => {
    const r = await play([...READY, ['send', '\x1bOR'], ['status', 5]]);
    expect(r.statuses).toEqual(['exit 0']);
    expect(r.output).toContain(LEFT);
    expect(r.restored).toBe(true);
  });

  test('without an alternate screen the prompt goes below the last panel', async () => {
    const { output } = await play([...READY, ['send', '\x1bOR'], ['status', 5]]);
    const after = async (text: string): Promise<{ row: number; line: string }> => {
      const term = new Terminal({ rows: 24, cols: 80, allowProposedApi: true });
      await new Promise<void>((done) => { term.write(`$ ispf\r\n${text}[prompt]`, done); });
      const { active } = term.buffer;
      return { row: active.cursorY, line: active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? '' };
    };
    // GNU screen ignores the request for the alternate screen.
    expect(await after(output.replace(/\x1b\[\?1049[hl]/g, ''))).toEqual({ row: 23, line: '[prompt]' });
    // Elsewhere the prompt comes back to where the editor was started.
    expect(await after(output)).toEqual({ row: 1, line: '[prompt]' });
  });

  test('the process ends when the terminal disappears', async () => {
    expect((await play([...READY, ['close', null], ['status', 5]])).statuses[0]).toMatch(/^exit /);
  });

  for (const [signal, code] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131]] as const) {
    test(signal, async () => {
      const r = await play([...READY, ['signal', signal], ['status', 5]]);
      expect(r.statuses).toEqual([`exit ${code}`]);
      expect(r.output).toContain(LEFT);
      expect(r.restored).toBe(true);
    });
  }

  test('a stop from outside hands the terminal back and continues later', async () => {
    const stopped = await play([...READY, ['signal', 'SIGTSTP'], ['status', 5]]);
    expect(stopped.statuses).toEqual(['stopped']);
    expect(stopped.output).toContain(LEFT);
    expect(stopped.restored).toBe(true);
    const r = await play([
      ['send', '\x1b[?0u'], ...READY, ['signal', 'SIGTSTP'], ['status', 5], ['resize', [30, 100]], ['signal', 'SIGCONT'],
      ['expect', '\x1b[>5u'], ['expect', 'hello world'], ['wait', 0.3], ['send', '\x1bOR'], ['status', 5],
    ]);
    expect(r.statuses).toEqual(['stopped', 'exit 0']);
    expect(r.restored).toBe(true);
  });

  test('the screen follows the size of the terminal', async () => {
    const r = await play([...READY, ['resize', [40, 120]], ['expect', 'hello world'], ['wait', 0.3]]);
    const t = new Terminal({ rows: 40, cols: 120, allowProposedApi: true });
    await new Promise<void>((done) => t.write(r.output.slice(r.output.lastIndexOf('\x1b[2J')), done));
    const rows = Array.from({ length: 40 }, (_, i) => t.buffer.active.getLine(i)?.translateToString() ?? '');
    expect(rows.some((row) => row.trimEnd().length > 100)).toBe(true);
    expect(rows.slice(24).every((row) => row.trim() !== '')).toBe(true);
  });

  test('an error message cannot control the terminal', async () => {
    const r = await play([['status', 5]], ['--\x1b[2Jx']);
    expect(r.statuses).toEqual(['exit 2']);
    expect(r.output).toContain('?[2Jx');
    expect(r.output).not.toContain('\x1b');
  });
});
