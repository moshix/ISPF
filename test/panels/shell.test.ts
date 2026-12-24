import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { frameText, runCells, type InputEvent, type NamedKey, type ScreenFrame } from '@ispf/core';
import type { Navigator } from '@ispf/panels';
import { ShellScreen, nearestColor, shellCommand, type ShellResult } from '../../packages/panels/src/shellscreen.ts';

const helper = resolve('dist/native/ispf-rexx');
const usable = process.platform !== 'win32' && existsSync(resolve('dist/native/ispf-pty'));
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ispf-shell-')));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// The login shells of the tests read this instead of the user's own profile.
writeFileSync(join(folder, '.bash_profile'), "PS1='$ '\n");

const open = new Set<Shell>();

/** A shell panel with a front end around it that only looks at the text. */
class Shell {
  readonly commands: string[] = [];
  readonly copied: string[] = [];
  backs = 0;
  changes = 0;
  result: ShellResult | undefined;
  rows = 24;
  cols = 80;
  readonly screen: ShellScreen;

  constructor(command: string, size: { rows: number; cols: number } = { rows: 24, cols: 80 }, env: NodeJS.ProcessEnv = {}) {
    Object.assign(this, size);
    const nav: Navigator = {
      keyCommand: (n) => `KEY${n}`,
      command: async (text) => { this.commands.push(text); return true; },
      back: () => void this.backs++, push: () => undefined, measuring: false, cropped: false, tooSmall: false, isTop: () => true,
    };
    this.screen = ShellScreen.start({
      command, cwd: folder, helper, env: { ...process.env, SHELL: '/bin/sh', HOME: folder, HISTFILE: '', ...env },
      onCopy: (text) => void this.copied.push(text), onChange: () => void this.changes++, onExit: (r) => { this.result = r; open.delete(this); },
    }, nav);
    open.add(this);
    this.render();
  }

  render(): ScreenFrame { return this.screen.render(this.rows, this.cols); }
  get text(): string { return frameText(this.render()).join('\n').trimEnd(); }

  async send(...events: (InputEvent | string)[]): Promise<void> {
    for (const e of events) await this.screen.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
  }
  async enter(text: string): Promise<void> { await this.send(text, key('Enter')); }

  async until(what: string, test: () => boolean): Promise<void> {
    const end = Date.now() + 10_000;
    while (!test()) {
      if (Date.now() > end) throw new Error(`No ${what} in:\n${this.text}\n${JSON.stringify(this.result)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  async see(pattern: RegExp): Promise<void> { await this.until(String(pattern), () => pattern.test(this.text)); }
  async exit(): Promise<ShellResult> {
    await this.until('end', () => this.result !== undefined);
    return this.result!;
  }
}

const key = (name: NamedKey, shift = false): InputEvent => ({ type: 'key', key: name, ...(shift ? { shift } : {}) });
const control = (letter: string): InputEvent => ({ type: 'control', letter });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

describe('commands for the shell', () => {
  it('starts a shell by its name and gives everything else to the shell', () => {
    const env = { SHELL: '/bin/zsh', ComSpec: 'C:\\W\\cmd.exe' };
    expect(shellCommand(' bash ', env, 'darwin')).toEqual(['bash', '-l']);
    expect(shellCommand('/bin/sh', env, 'linux')).toEqual(['/bin/sh', '-l']);
    expect(shellCommand('bash x.sh', env, 'linux')).toEqual(['/bin/zsh', '-c', 'bash x.sh']);
    expect(shellCommand('ls | wc', {}, 'linux')).toEqual(['/bin/sh', '-c', 'ls | wc']);
    expect(shellCommand('powershell', env, 'win32')).toEqual(['powershell']);
    expect(shellCommand('dir "a b"', env, 'win32')).toEqual(['"C:\\W\\cmd.exe" /d /s /c "dir "a b""']);
  });
  it('finds the named color with the same hue', () => {
    const cases = [[255, 0, 0, 'red'], [255, 135, 0, 'yellow'], [0, 135, 0, 'green'], [0, 175, 175, 'turquoise'], [0, 95, 255, 'blue'], [215, 0, 215, 'pink'], [250, 250, 250, 'white'], [90, 90, 90, 'blue']] as const;
    for (const [r, g, b, name] of cases) expect(nearestColor([r, g, b]), `${r},${g},${b}`).toBe(name);
  });
});

describe.skipIf(!usable)('shell panel', () => {
  afterAll(async () => {
    for (const s of open) s.screen.stop();
    await sleep(300);
  });

  it('runs a command and gives its whole output and return code', async () => {
    const s = new Shell('echo hello; printf "%0100d\\n" 7; echo "é 漢 x"; pwd; exit 3');
    const r = await s.exit();
    expect(r).toEqual({ status: '*** Return code 3', text: ['hello', '7'.padStart(100, '0'), 'é 漢 x', folder], fullScreen: false, interactive: false });
    expect(s.screen.running).toBe(false);
    expect(s.render().rawKeys).toBe(false);
    for (const row of s.render().lines) expect(row.flatMap(runCells)).toHaveLength(80);
  });

  it('shows and copies wide characters', async () => {
    const s = new Shell('printf "日本😀e\\314\\201한|\\n👨‍👩‍👧|\\n❤️|\\n"');
    await s.exit();
    const rows = s.render().lines.map((row) => row.flatMap(runCells));
    expect(rows[0]?.slice(0, 10)).toEqual(['日', '', '本', '', '😀', '', 'e\u0301', '한', '', '|']);
    // Programs count each code point, so the panel does the same: a family is shown as its members.
    expect(rows[1]?.slice(0, 7)).toEqual(['👨', '', '👩', '', '👧', '', '|']);
    expect(rows[2]?.slice(0, 2)).toEqual(['❤', '|']);
    for (const row of rows) expect(row).toHaveLength(80);
    await s.screen.handle({ type: 'mouse', action: 'down', at: { row: 0, col: 3 } });
    await s.screen.handle({ type: 'mouse', action: 'drag', at: { row: 0, col: 4 } });
    expect(s.screen.selectedText()).toBe('本😀');
    expect(s.render().lines[0]?.filter((r) => r.reverse).map((r) => r.text)).toEqual(['本😀']);
  });

  it('loses no output at the end', async () => {
    for (let i = 0; i < 25; i++) {
      const r = await new Shell('seq 1 5000; printf last').exit();
      expect(r.text).toHaveLength(5001);
      expect(r.text.at(-1)).toBe('last');
    }
  });

  it('reports signals, missing programs and a missing helper', async () => {
    expect((await new Shell('kill -TERM $$').exit()).status).toBe('*** Stopped (SIGTERM)');
    expect((await new Shell('nonexistent-command').exit()).status).toBe('*** Return code 127');
    expect((await new Shell('true', undefined, { SHELL: '/nonexistent/sh' }).exit()).status).toContain('could not run: /nonexistent/sh: No such file');
    let status = '';
    const nav: Navigator = { keyCommand: () => '', command: async () => true, back: () => undefined, push: () => undefined, measuring: false, cropped: false, tooSmall: false, isTop: () => true };
    ShellScreen.start({ command: 'true', cwd: folder, helper: '/nonexistent/x', env: {}, onChange: () => undefined, onExit: (r) => { status = r.status; } }, nav);
    expect(status).toBe('');
    await sleep(50);
    expect(status).toContain('helper is missing');
  });

  it('does not wait for a program left in the background', async () => {
    const start = Date.now();
    const r = await new Shell('sleep 30 & echo $!').exit();
    expect(Date.now() - start).toBeLessThan(3000);
    try { process.kill(Number(r.text[0]), 'SIGKILL'); } catch { /* ended by the hangup */ }
  });

  it('shows colors and reversed text', async () => {
    const s = new Shell('printf "\\033[31mred\\033[0m \\033[7mrev\\033[0m \\033[44;37mbg\\033[0m \\033[38;5;208morange\\033[0m \\033[38;2;0;200;0mtrue\\033[0m plain"; sleep 5');
    await s.see(/plain/);
    const runs = s.render().lines[0]!.filter((r) => r.text.trim());
    expect(runs.map((r) => [r.text.trim(), r.fg, r.reverse])).toEqual([
      ['red', 'red', false], ['rev', 'white', true], ['bg', 'blue', true], ['orange', 'yellow', false], ['true', 'green', false], ['plain', 'white', false],
    ]);
    s.screen.stop();
    await s.exit();
  });

  it('is a live shell: typing, Tab, history and exit', async () => {
    writeFileSync(join(folder, 'uniquename.txt'), 'content of the file\n');
    const s = new Shell('bash');
    await s.see(/\$$/);
    expect(s.render().rawKeys).toBe(true);
    await s.enter('echo $((6*7)) $TERM; tty | cut -c1-5; echo "[$-]"');
    await s.see(/^42 xterm-256color\n\/dev\/\n\[.*i.*\]/m);
    await s.send('cat uniq', key('Tab'));
    await s.see(/cat uniquename\.txt/);
    await s.send(key('Enter'));
    await s.see(/^content of the file/m);
    await s.send(control('r'), '6*7');
    // Bash can lose a Ctrl+C that comes while it still searches, so each step is awaited.
    await s.see(/reverse-i-search\)`6\*7'/);
    await s.send(control('c'));
    await s.see(/\n\$$/);
    await s.send(control('l'));
    await s.enter('sleep 30');
    await sleep(200);
    await s.send(control('z'));
    await s.see(/Stopped/);
    await s.enter('kill %1; cat');
    await s.enter('typed');
    await s.see(/typed\ntyped/);
    await s.send(control('d'));
    await s.enter('exit 4');
    expect((await s.exit()).status).toBe('*** Return code 4');
  });

  it('starts with the real size and follows it', async () => {
    const s = new Shell('stty size; while read x; do stty size; done', { rows: 17, cols: 93 });
    await s.see(/17 93/);
    [s.rows, s.cols] = [31, 120];
    s.render();
    await s.enter('');
    await s.see(/31 120/);
    await s.send(control('d'));
    expect((await s.exit()).status).toBe('*** Return code 0');
  });

  it('gives a full-screen program its keys, and the main screen comes back', async () => {
    // Shows the bytes of each key on the alternate screen, with application cursor keys.
    writeFileSync(join(folder, 'keys.sh'), 'echo before; stty raw -echo; printf "\\033[?1049h\\033[H\\033[?1h\\033[?2004hready"; dd bs=1 count=$1 2>/dev/null | od -An -c | tr -s " " | tr -d "\\n\\r"; sleep 1; printf "\\033[?1049l"; stty sane; echo after');
    const keys: [InputEvent | string, string][] = [
      [key('Escape'), '033'], [':', ':'], [key('Up'), '033 O A'], [key('Left', true), '033 [ 1 ; 2 D'], [key('Backspace'), '177'], [key('BackTab'), '033 [ Z'],
      [{ type: 'function', number: 1 }, '033 O P'], [{ type: 'function', number: 5 }, '033 [ 1 5 ~'], [{ type: 'function', number: 24 }, '033 [ 2 4 ; 2 ~'],
      [control('c'), '003'], [control('['), '033'], [control('@'), '\\\\0'], [key('EraseEof'), '005'], [{ type: 'wheel', lines: -2 }, '033 O A 033 O A'],
      [{ type: 'paste', text: 'a\nb\x1b[201~' }, '033 [ 2 0 0 ~ a \\\\r b [ 2 0 1 ~ 033 [ 2 0 1 ~'],
    ];
    const wanted = keys.map(([, bytes]) => bytes).join(' ').replaceAll('\\\\', '\\');
    const s = new Shell(`sh keys.sh ${wanted.split(' ').length}`);
    await s.see(/^ready/);
    expect(s.text).not.toContain('before');
    await s.send(...keys.map(([event]) => event));
    await s.until('keys', () => s.text.includes('2 0 1 ~') || s.result !== undefined);
    expect(s.text.replace(/\s/g, '')).toBe(`ready ${wanted}`.replace(/\s/g, ''));
    const r = await s.exit();
    expect(r.fullScreen).toBe(true);
    expect(r.text).toEqual(['before', 'after']);
  });

  it('loses no keys before a Ctrl+C that arrives together with them', async () => {
    // Straight to the helper, because only one write makes sure that it reads all keys at once.
    const program = spawn(process.env['ISPF_PTY_HELPER'] || resolve('dist/native/ispf-pty'), [String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'] });
    const part = (bytes: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      return Buffer.concat([length, bytes]);
    };
    let output = '';
    program.stdout.setEncoding('latin1').on('data', (text: string) => { output += text; });
    const shown = async (text: string): Promise<void> => {
      for (const end = Date.now() + 5000; !output.includes(text);) {
        if (Date.now() > end) throw new Error(`No ${text} in: ${JSON.stringify(output)}`);
        await sleep(10);
      }
    };
    try {
      const script = 'stty raw -echo; echo ready; dd bs=1 count=4 2>/dev/null | od -An -c | tr -s " "';
      program.stdin.write(part(Buffer.concat([Buffer.from('S'), ...['24', '80', '/bin/sh', '-c', script].map((x) => part(Buffer.from(x)))])));
      await shown('ready');
      program.stdin.write(Buffer.concat(['a', 'b', '\x03', 'c'].map((x) => part(Buffer.from(`I${x}`)))));
      await shown('a b 003 c');
    } finally {
      // The helper hangs up and ends its program when its input ends.
      program.stdin.end();
    }
  });

  it('keeps F2 and F9 for the editor', async () => {
    const s = new Shell('sleep 30');
    await s.send({ type: 'function', number: 2 }, { type: 'function', number: 9 }, { type: 'function', number: 3 });
    expect(s.commands).toEqual(['SPLIT', 'SWAP']);
    s.screen.stop();
    expect((await s.exit()).status).toBe('*** Stopped (SIGHUP)');
    await s.send({ type: 'function', number: 3 }, key('Enter'));
    expect(s.commands.at(-1)).toBe('KEY3');
    expect(s.backs).toBe(1);
  });

  it('scrolls back and copies selected text', async () => {
    const s = new Shell('seq 1 100; printf "%0100d" 5; sleep 30');
    await s.see(/05$/m);
    await s.send({ type: 'wheel', lines: -50 });
    expect(s.text).toMatch(/^29\n/);
    await s.send({ type: 'mouse', action: 'down', at: { row: 1, col: 1 } });
    expect(s.screen.selectedText()).toBe('');
    await s.send({ type: 'mouse', action: 'drag', at: { row: 3, col: 0 } });
    expect(s.screen.selectedText()).toBe('0\n31\n3');
    expect(s.render().lines[2]![0]).toMatchObject({ text: expect.stringMatching(/^31 +$/) as string, reverse: true });
    await s.send(control('c'));
    expect(s.copied).toEqual(['0\n31\n3']);
    expect(s.screen.running).toBe(true);
    // A wrapped line is one line again.
    await s.send({ type: 'wheel', lines: 500 }, { type: 'edit', action: 'selectAll' }, { type: 'edit', action: 'copy' });
    expect(s.copied[1]!.trimEnd().split('\n').slice(-2)).toEqual(['100', '5'.padStart(100, '0')]);
    await s.send(control('c'));
    expect((await s.exit()).status).toBe('*** Stopped (SIGINT)');
  });

  it('survives a flood, and Ctrl+C ends it', async () => {
    const before = process.memoryUsage().rss;
    const s = new Shell('bash');
    await s.see(/\$$/);
    await s.enter('yes "a line of the flood that fills a good part of the screen"');
    const changes = s.changes;
    let longest = 0;
    for (const end = Date.now() + 2000; Date.now() < end;) {
      const start = Date.now();
      await sleep(5);
      s.render();
      longest = Math.max(longest, Date.now() - start);
    }
    expect(s.changes - changes).toBeLessThan(140);
    expect(longest).toBeLessThan(250);
    const start = Date.now();
    await s.send(control('c'));
    // The system can show ^C before the last output of the flood, so only the prompt counts.
    await s.see(/\n\$$/);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(process.memoryUsage().rss - before).toBeLessThan(400e6);
    await s.enter('exit');
    expect((await s.exit()).text[0]).toBe('*** Earlier output was dropped');
  });

  it('Ctrl+C works while a program does not read a large paste', async () => {
    const s = new Shell('echo ready; while :; do sleep 1; done');
    await s.see(/ready/);
    await s.send({ type: 'paste', text: 'x'.repeat(500_000) });
    await sleep(200);
    await s.send(control('c'));
    expect((await s.exit()).status).toMatch(/SIGINT|130/);
  });

  it('stop ends programs that ignore the hangup', async () => {
    const s = new Shell('trap "" HUP; sleep 60 & echo $$ $!; while :; do sleep 1; done');
    await s.see(/\d+ \d+/);
    const pids = /(\d+) (\d+)/.exec(s.text)!.slice(1).map(Number);
    s.screen.stop();
    expect((await s.exit()).status).toBe('*** Stopped (SIGKILL)');
    await s.until('end of all', () => !pids.some(alive));
  });

  it('Ctrl+C, the size and stop arrive although more is pasted than the program reads', async () => {
    const paste: InputEvent = { type: 'paste', text: 'x'.repeat(3_000_000) };
    // Without -icanon the terminal throws away a line that is too long, and nothing has to wait.
    const script = 'stty -icanon -echo; trap "" HUP; trap "echo got int; stty size" INT; sleep 60 & echo $$ $!; while :; do sleep 0.1; done';
    const s = new Shell(script);
    await s.see(/\d+ \d+/);
    const pids = /(\d+) (\d+)/.exec(s.text)!.slice(1).map(Number);
    await s.send(paste, paste, paste);
    [s.rows, s.cols] = [30, 90];
    s.render();
    await s.send(control('c'));
    await s.see(/got int\n30 90/);
    await s.send(paste, paste, paste);
    s.screen.stop();
    // This status comes from the helper. If it did not answer, it would be killed and the programs would stay.
    expect((await s.exit()).status).toBe('*** Stopped (SIGKILL)');
    await s.until('end of all', () => !pids.some(alive));
  });

  it('stop ends a command that ignores the hangup when its shell has ended first', async () => {
    const s = new Shell('bash');
    await s.see(/\$$/);
    await s.enter(`sh -c 'trap "" HUP; echo pid $$; while :; do sleep 1; done'`);
    await s.see(/^pid \d+/m);
    const pid = Number(/^pid (\d+)/m.exec(s.text)![1]);
    s.screen.stop();
    await s.exit();
    await s.until('end of the command', () => !alive(pid));
  });

  it('nothing stays behind when the editor is killed', async () => {
    const script = join(folder, 'editor.mjs');
    await build({ entryPoints: ['packages/panels/src/shellscreen.ts'], outfile: join(folder, 'panel.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error' });
    writeFileSync(script, `
      import { ShellScreen } from './panel.mjs';
      const screen = ShellScreen.start({ command: 'bash', cwd: ${JSON.stringify(folder)}, helper: ${JSON.stringify(helper)}, env: process.env,
        onChange() { process.stdout.write(screen.render(24, 80).lines.map((l) => l.map((r) => r.text).join('')).join('\\n')); }, onExit() {} }, {});
      screen.render(24, 80);
      screen.handle({ type: 'paste', text: 'sleep 61 & yes | sleep 62 & echo pids $$ $(jobs -p) end; sleep 63\\n' });`);
    const editor = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    editor.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    const found = (): string | undefined => /pids (\d[\d ]*) end/.exec(out.replaceAll('\n', ' '))?.[1];
    for (let i = 0; i < 400 && !found(); i++) await sleep(25);
    const pids = found()?.split(/ +/).map(Number) ?? [];
    expect(pids).toHaveLength(3);
    const helperPid = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pids[0])]).toString());
    expect([helperPid, ...pids].every(alive)).toBe(true);
    editor.kill('SIGKILL');
    for (let i = 0; i < 200 && [helperPid, ...pids].some(alive); i++) await sleep(25);
    expect([helperPid, ...pids].filter(alive)).toEqual([]);
  });
});
