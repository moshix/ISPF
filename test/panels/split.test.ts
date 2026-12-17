import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-app-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  exited = false;
  clip = '';
  private changed = 0;
  readonly app: App;
  constructor() {
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => this.clip, write: async (t) => void (this.clip = t) },
      onChange: () => void this.changed++, onExit: () => void (this.exited = true),
    });
    this.app.resize(24, 80);
    this.app.start();
  }
  /** Waits until the application has been quiet for a moment. */
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      // A macro that waits for PULL stays busy, so busy only means waiting longer.
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async send(...events: (InputEvent | string)[]): Promise<string> {
    for (const e of events) this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
    await this.settle();
    return this.text;
  }
  key(key: NamedKey): InputEvent { return { type: 'key', key }; }
  f(number: number): InputEvent { return { type: 'function', number }; }
  async enter(text = ''): Promise<string> { return this.send(...(text ? [text] : []), this.key('Enter')); }
  get text(): string { return frameText(this.app.render()).join('\n'); }
}

async function twoFiles(): Promise<Driver> {
  const d = new Driver();
  writeFileSync(join(d.dir, 'a.txt'), 'file a\n');
  writeFileSync(join(d.dir, 'b.txt'), 'file b\n');
  await d.app.openFile('a.txt');
  await d.send(d.f(2));
  await d.app.openFile('b.txt');
  return d;
}
const click = (row: number, col = 20): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col } });
async function until(d: Driver, text: string | RegExp): Promise<void> {
  await expect.poll(() => d.text, { timeout: 8000 }).toMatch(text);
}

describe('insert mode', () => {
  it('is off on panels and on in the editor', async () => {
    const d = new Driver();
    const option = (): string => d.text.split('\n')[1]!;
    await d.send('abc', d.key('Home'), 'X');
    expect(option()).toMatch(/===> Xbc/);
    await d.send(d.key('Insert'), 'Y');
    expect(option()).toMatch(/===> XYbc/);
    writeFileSync(join(d.dir, 'a.txt'), 'abc\n');
    await d.app.openFile('a.txt');
    await d.send(click(3, 8), 'X');
    expect(d.text).toContain('Xabc');
  });
});

it('pastes the system clipboard into the text', async () => {
  const d = new Driver();
  writeFileSync(join(d.dir, 'a.txt'), 'one\n');
  await d.app.openFile('a.txt');
  d.clip = 'A\nB\n';
  await d.send(click(3, 2), { type: 'pasteClipboard' });
  expect(d.text).toMatch(/000001 A\n 000002 B\n 000003 one/);
});

describe('split screen', () => {
  it('F2 on the command line opens a full screen, and F9 swaps', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'file a\n');
    await d.app.openFile('a.txt');
    expect(await d.send(d.f(2))).toContain('PRIMARY OPTION MENU');
    expect(d.text).not.toContain('file a');
    expect(await d.send(d.f(9))).toContain('file a');
    expect(await d.send(d.f(9))).toContain('PRIMARY OPTION MENU');
  });

  it('keeps the changes of two files apart and saves both', async () => {
    const d = await twoFiles();
    await d.enter('c file two');
    await d.send(d.f(9));
    expect(d.text).toContain('file a');
    await d.enter('c file one');
    expect(d.app.hasUnsavedChanges()).toBe(true);
    expect(d.app.openFiles).toHaveLength(2);
    // CHANGE leaves the cursor in the text.
    await d.send(d.key('Home'), d.key('Home'));
    await d.enter('save');
    await d.send(d.f(9), d.key('Home'), d.key('Home'));
    await d.enter('save');
    expect(readFileSync(join(d.dir, 'a.txt'), 'utf8')).toBe('one a\n');
    expect(readFileSync(join(d.dir, 'b.txt'), 'utf8')).toBe('two b\n');
    expect(d.app.hasUnsavedChanges()).toBe(false);
  });

  it('does not edit one file in two screens', async () => {
    const d = await twoFiles();
    await d.app.openFile('a.txt').catch(() => undefined);
    await d.settle();
    expect(d.app.openFiles).toHaveLength(2);
    expect(d.text).toContain('FILE IN USE');
  });

  it('divides the window at the cursor, and a click changes the part', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'line\n'.repeat(40));
    await d.app.openFile('a.txt');
    await d.send(click(10), d.f(2));
    const lines = d.text.split('\n');
    expect(lines).toHaveLength(24);
    expect(lines[0]).toContain('EDIT ----');
    expect(lines[10]).toMatch(/^\. \. \./);
    expect(lines[11]).toContain('PRIMARY OPTION MENU');
    for (const row of d.app.render().lines) expect(row.map((r) => r.text).join('')).toHaveLength(80);
    expect(d.app.render().cursor.row).toBeGreaterThan(10);
    await d.send(click(4));
    expect(d.app.render().cursor.row).toBe(4);
    await d.send(d.f(9));
    expect(d.app.render().cursor.row).toBeGreaterThan(10);
  });

  it('fits windows of every size', async () => {
    const d = new Driver();
    await d.send(click(10), d.f(2));
    for (const [rows, cols] of [[8, 40], [9, 40], [24, 80], [60, 200]] as const) {
      d.app.resize(rows, cols);
      const { lines, cursor } = d.app.render();
      // Smaller windows than 16 by 60 show a smaller text instead.
      expect(lines).toHaveLength(Math.max(16, rows));
      expect(cursor.row).toBeLessThan(lines.length);
    }
  });

  it('=X closes only its own screen; the last one ends the application', async () => {
    const d = new Driver();
    await d.send(d.f(2));
    await d.enter('=x');
    expect(d.exited).toBe(false);
    expect(d.text).toContain('PRIMARY OPTION MENU');
    await d.enter('swap');
    expect(d.text).toContain('NO OTHER SCREEN');
    await d.send(d.key('Home'), d.key('EraseEof'));
    await d.enter('x');
    expect(d.exited).toBe(true);
  });

  it('SWAP LIST selects a screen, and there are at most 8', async () => {
    const d = await twoFiles();
    await d.enter('swap list');
    expect(d.text).toContain('ISPF TASK LIST');
    expect(d.text).toMatch(/1 .*EDIT - .*a\.txt/);
    expect(d.text).toMatch(/2 .*\* EDIT - .*b\.txt/);
    await d.send(d.key('Down'), 'S', d.key('Enter'));
    expect(d.text).toContain('file a');
    for (let i = 0; i < 6; i++) await d.enter('split new');
    await d.enter('split new');
    expect(d.text).toContain('TOO MANY SCREENS');
    await d.send(d.key('Home'), d.key('EraseEof'));
    await d.enter('swap 2');
    expect(d.text).toContain('file b');
  });
});

describe.skipIf(process.platform === 'win32')('terminal in option 6', () => {
  it('bash takes input, and exit goes back to the panel', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('bash');
    await d.enter('echo $((40+2))x');
    await until(d, /^ ?42x/m);
    await d.enter('exit 3');
    await until(d, 'COMMAND ENTRY PANEL');
    expect(d.text).toContain('RETURN CODE 3');
  });

  it('goes on in one half of a split screen while the other is used', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('sleep 1; echo finished$((1+1))');
    await d.send(d.f(2));
    expect(d.text.split('\n')[12]).toMatch(/^\. \./);
    await d.enter('2');
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    await until(d, 'finished2');
    await until(d, 'RETURN CODE 0');
    expect(d.text).toContain('EDIT - ENTRY PANEL');
  });

  it('Ctrl+C reaches the program, and =X leaves the other screen alone', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('echo pid=$$; exec sleep 300');
    await until(d, /pid=\d+/);
    const pid = Number(/pid=(\d+)/.exec(d.text)?.[1]);
    await d.send(d.f(2));
    await d.enter('=x');
    expect(d.exited).toBe(false);
    d.app.handle({ type: 'control', letter: 'c' });
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
  });

  it('shows output below the command, scrolls it, and takes the next command', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('seq 1 60');
    await until(d, 'RETURN CODE 0');
    expect(d.text).toContain('COMMAND ENTRY PANEL');
    expect(d.text).toMatch(/MORE: -\n/);
    expect(d.text).toMatch(/^60$/m);
    await d.send(d.f(7));
    expect(d.text).toMatch(/MORE: -\+/);
    expect(d.text).not.toMatch(/^60$/m);
    await d.send(d.f(8));
    expect(d.text).toMatch(/^60$/m);
    await d.enter('echo next; exit 4');
    await until(d, 'RETURN CODE 4');
    expect(d.text).toMatch(/^next$/m);
    expect(d.text).not.toMatch(/^60$/m);
    await d.send(d.f(12), d.f(12));
    expect(d.text).toContain('===> seq 1 60');
    for (const row of d.app.render().lines) expect(row.map((x) => x.text).join('')).toHaveLength(80);
    for (const [rows, cols] of [[16, 60], [60, 200], [24, 80]] as const) {
      d.app.resize(rows, cols);
      expect(d.app.render().lines).toHaveLength(rows);
    }
    await d.send(d.f(3));
    expect(d.text).toContain('PRIMARY OPTION MENU');
  });

  it('copies selected output', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('echo some words');
    await until(d, 'RETURN CODE 0');
    const row = d.text.split('\n').indexOf('some words');
    await d.send(click(row, 5), { type: 'mouse', action: 'drag', at: { row, col: 9 } });
    expect(d.app.selectedText()).toBe('words');
  });
});
