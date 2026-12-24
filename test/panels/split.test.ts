import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PICK, frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-app-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  exited = false;
  clip = '';
  private changed = 0;
  app: App;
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
  it('F2 on the command line leaves only the title of the first screen, and F9 swaps', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'file a\n');
    await d.app.openFile('a.txt');
    expect(await d.send(d.f(2))).toContain('PRIMARY OPTION MENU');
    expect(d.text).not.toContain('file a');
    expect(d.text.split('\n')[1]).toMatch(/^\. \. \./);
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
      expect(lines).toHaveLength(rows);
      expect(cursor.row).toBeLessThan(lines.length);
    }
  });

  it('each screen has its own picked lines, also in browse', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo\nthree\n');
    writeFileSync(join(d.dir, 'b.txt'), 'four\nfive\n');
    await d.app.openFile('a.txt');
    await d.send(click(3, 1), `${PICK.line}2`);
    expect(await d.enter()).toContain('2 LINES PICKED');
    await d.send(d.f(2));
    await d.app.openFile('b.txt', { browse: true });
    await d.enter('cut');
    expect(d.clip).toBe('four\nfive');
    // F2 divided the window at the cursor in row 3, so line 2 of this file is in row 8.
    await d.send(click(8, 1), PICK.line);
    expect(await d.enter()).toContain('1 LINE PICKED');
    await d.send(d.key('Home'));
    await d.enter('cut');
    expect(d.clip).toBe('five');
    await d.send(d.f(9), d.key('Home'));
    await d.enter('cut');
    expect(d.clip).toBe('one\ntwo');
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

/** Needs the REXX helper and an installed Regina, as the macro tests do. */
const rexx = existsSync(helper);
function macro(d: Driver, name: string, ...commands: string[]): void {
  writeFileSync(join(d.dir, `${name.toLowerCase()}.rexx`), `/* REXX */\naddress ISREDIT\n'MACRO'\n${commands.map((c) => `'${c}'`).join('\n')}\n`);
  d.state.settings.macroFolders = [d.dir];
}

describe('commands after one that goes to another screen', () => {
  it('are refused as a whole', async () => {
    const d = await twoFiles();
    for (const line of ['swap;end', 'save;SWAP NEXT;=x', 'split new;=3.4', 'builtin swap;end', 'start;=x']) {
      await d.enter(line);
      expect(d.text, line).toMatch(/(SWAP|SPLIT|START) MUST BE LAST/);
      expect(d.text).toContain('file b');
      expect(d.app.openFiles).toHaveLength(2);
      await d.send(d.key('Home'), d.key('EraseEof'));
    }
    await d.enter('c file new;swap');
    expect(d.text).toContain('file a');
  });

  it.skipIf(!rexx)('end the session of the macro that contains them', async () => {
    const d = await twoFiles();
    macro(d, 'OTHER', 'swap', 'end');
    await d.enter('c file two');
    await d.send(d.key('Home'), d.key('Home'));
    await d.enter('other');
    // b.txt was saved and closed; a.txt is visible and still works.
    expect(readFileSync(join(d.dir, 'b.txt'), 'utf8')).toBe('two b\n');
    expect(d.app.openFiles).toEqual([expect.stringMatching(/a\.txt$/)]);
    expect(d.text).toContain('file a');
    await d.enter('end');
    expect(d.app.openFiles).toEqual([]);
  });

  it.skipIf(!rexx)('jump in the screen of the macro that contains them', async () => {
    const d = await twoFiles();
    macro(d, 'OTHER', 'swap', '=2');
    await d.enter('other');
    expect(d.app.openFiles).toEqual([expect.stringMatching(/a\.txt$/)]);
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    await d.send(d.f(9));
    expect(d.text).toContain('file a');
  });
});

describe('leaving a changed file', () => {
  const read = (d: Driver, name: string): string => readFileSync(join(d.dir, name), 'utf8');
  /** a.txt is open and changed, as after `ispf a.txt`. The question is only asked with AUTOSAVE OFF. */
  async function changed(confirm = true, autosave = !confirm): Promise<Driver> {
    const d = new Driver();
    d.state.settings.confirmLeave = confirm;
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo\n');
    const e = new App({
      state: d.state, cwd: d.dir, helper, terminal: 'TEST', clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => undefined, onExit: () => void (d.exited = true),
    });
    d.app = e;
    e.resize(24, 80);
    await e.openFile('a.txt');
    if (!autosave) await command(d, 'autosave off');
    await d.send(click(4, 10), 'X');
    expect(d.text).toContain('twXo');
    return d;
  }
  const command = async (d: Driver, text: string): Promise<string> => { await d.send(d.key('Home'), d.key('Home')); return d.enter(text); };

  it('F3 asks, and S saves and ends the application', async () => {
    const d = await changed();
    await d.send(d.f(3));
    expect(d.text).toContain('CONFIRM LEAVE');
    expect(d.text).toMatch(/FILE: {4}a\.txt/);
    expect([d.exited, read(d, 'a.txt')]).toEqual([false, 'one\ntwo\n']);
    await d.enter('s');
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'one\ntwXo\n']);
  });

  it('ignores an answer that was typed before the question was visible', async () => {
    const d = await changed();
    // All of this is waiting before the panel is opened.
    for (const e of [d.f(3), { type: 'text', text: 'd' }, d.key('Enter')] as const) d.app.handle(e);
    await expect.poll(() => d.app.busy).toBe(false);
    // The panel is open now, but nothing was drawn since.
    d.app.handle({ type: 'text', text: 'd' });
    d.app.handle(d.key('Enter'));
    await d.settle();
    expect(d.text).toMatch(/CONFIRM LEAVE[^]*===>\n/);
    expect([d.exited, d.app.hasUnsavedChanges()]).toEqual([false, true]);
    await d.enter('d');
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'one\ntwo\n']);
  });

  it('shows the question in a part with four rows', async () => {
    const d = await changed();
    await d.send(click(4, 8), d.f(2));
    await d.send(d.f(9));
    await d.send(d.f(3));
    const rows = d.text.split('\n').slice(0, 4);
    expect(rows.join('\n')).toMatch(/CONFIRM LEAVE[^]*a\.txt[^]*S saves, D discards/);
    const { cursor } = d.app.render();
    expect(cursor.row).toBe(3);
    await d.send('x');
    expect(d.text.split('\n')[3]).toMatch(/===> x/i);
  });

  it('D leaves without saving', async () => {
    const d = await changed();
    await d.send(d.f(3));
    await d.enter('D');
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'one\ntwo\n']);
    expect(d.state.findRecovery(join(d.dir, 'a.txt'))).toEqual([]);
  });

  it.each(['F3', 'Enter'])('%s goes back to editing with nothing lost', async (how) => {
    const d = await changed();
    const before = d.app.render();
    await d.send(d.f(3));
    await d.enter('q');
    expect(d.text).toContain('ENTER S OR D');
    expect(d.exited).toBe(false);
    await d.send(d.key('Backspace'), d.key('EraseEof'), how === 'F3' ? d.f(3) : d.key('Enter'));
    const after = d.app.render();
    expect([frameText(after), after.cursor, after.insertMode]).toEqual([frameText(before), before.cursor, before.insertMode]);
    expect(d.app.hasUnsavedChanges()).toBe(true);
    await d.send({ type: 'edit', action: 'undo' });
    expect(d.text).toContain('000002 two');
    // Now there is nothing to ask.
    await d.send(d.f(3));
    expect(d.exited).toBe(true);
  });

  it('every way out asks, and goes on to its target after the answer', async () => {
    for (const [way, target] of [['=3.4', 'DATA SET LIST UTILITY'], ['=2', 'EDIT - ENTRY PANEL'], ['=x', undefined], ['return', undefined], ['end', undefined]] as const) {
      const d = await changed();
      await command(d, way);
      expect(d.text, way).toContain('CONFIRM LEAVE');
      // Going back drops the target; END afterwards only ends.
      await d.send(d.f(3));
      expect(d.text, way).toContain('twXo');
      expect(d.exited).toBe(false);
      await command(d, way);
      await d.enter('s');
      expect(read(d, 'a.txt'), way).toBe('one\ntwXo\n');
      if (target) expect(d.text).toContain(target);
      expect(d.exited, way).toBe(!target);
    }
  });

  it('drops the jump when the user goes on editing', async () => {
    const d = await changed();
    await command(d, '=3.4');
    await d.send(d.f(3), d.f(3));
    await d.enter('d');
    expect(d.exited).toBe(true);
  });

  it('commands after END are dropped', async () => {
    const d = await changed();
    await command(d, 'end;c one ONE');
    await d.send(d.f(3));
    expect(d.text).toContain('000001 one');
  });

  it('does not ask without changes, in browse, or after SAVE', async () => {
    const d = await changed();
    await command(d, 'save;end');
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'one\ntwXo\n']);
    for (const browse of [true, false]) {
      const e = new Driver();
      writeFileSync(join(e.dir, 'a.txt'), 'one\n');
      await e.app.openFile('a.txt', { browse });
      await e.send(e.f(3));
      expect(e.text).toContain('PRIMARY OPTION MENU');
    }
  });

  it('asks for each changed file of several screens by its name', async () => {
    const d = await twoFiles();
    await d.enter('autosave off');
    await d.enter('c file two');
    await d.send(d.f(9));
    await d.enter('autosave off');
    await d.enter('c file one');
    await command(d, '=x');
    expect(d.text).toMatch(/FILE: {4}a\.txt/);
    await d.enter('s');
    expect([d.exited, read(d, 'a.txt')]).toEqual([false, 'one a\n']);
    expect(d.text).toContain('two b');
    await command(d, '=x');
    expect(d.text).toMatch(/FILE: {4}b\.txt/);
    await d.enter('d');
    expect([d.exited, read(d, 'b.txt')]).toEqual([true, 'file b\n']);
  });

  it('CANCEL never asks and drops the changes, whatever the settings are', async () => {
    for (const [confirm, autosave] of [[true, true], [true, false], [false, true], [false, false]] as const) {
      const d = await changed(confirm, autosave);
      await command(d, 'cancel');
      expect([d.exited, read(d, 'a.txt')], `${confirm} ${autosave}`).toEqual([true, 'one\ntwo\n']);
      expect(d.state.findRecovery(join(d.dir, 'a.txt'))).toEqual([]);
    }
  });

  it('with AUTOSAVE ON every way out saves without a question', async () => {
    for (const [way, target] of [['=3.4', 'DATA SET LIST UTILITY'], ['=x', undefined], ['return', undefined], ['end', undefined]] as const) {
      const d = await changed(true, true);
      await command(d, way);
      expect(d.text, way).not.toContain('CONFIRM LEAVE');
      expect(read(d, 'a.txt'), way).toBe('one\ntwXo\n');
      if (target) expect(d.text).toContain(target);
      expect(d.exited, way).toBe(!target);
    }
  });

  it('stays in the editor when saving with AUTOSAVE fails, also for =X', async () => {
    const d = await changed(true, true);
    writeFileSync(join(d.dir, 'a.txt'), 'changed by another program\n');
    await command(d, '=x');
    expect(d.exited).toBe(false);
    expect(d.text).toContain('twXo');
    expect(read(d, 'a.txt')).toBe('changed by another program\n');
    expect(d.app.hasUnsavedChanges()).toBe(true);
  });

  it('=X that could not save is forgotten: leaving the file later only goes one panel back', async () => {
    const d = await changed(true, true);
    writeFileSync(join(d.dir, 'b.txt'), 'file b\n');
    await command(d, 'edit b.txt');
    await command(d, 'c file FILE');
    writeFileSync(join(d.dir, 'b.txt'), 'changed by another program\n');
    await command(d, '=x');
    expect([d.exited, read(d, 'a.txt'), read(d, 'b.txt')]).toEqual([false, 'one\ntwo\n', 'changed by another program\n']);
    expect(d.text).toContain('FILE b');
    // The command that failed is still in its field.
    await d.send(d.key('Home'), d.key('Home'), d.key('EraseEof'));
    await command(d, 'cancel');
    expect(d.exited).toBe(false);
    expect(d.text).toContain('twXo');
  });

  it('=X from a panel above the file runs what was typed in the line numbers before it saves', async () => {
    const d = await changed(true, true);
    await d.send(click(3, 0), 'd');
    await d.send(d.f(1));
    expect(d.text).toContain('TUTORIAL');
    await d.enter('=x');
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'twXo\n']);
  });

  it('a panel above the file does not hide the question', async () => {
    const d = await changed();
    await command(d, 'keys');
    await d.send(d.key('BackTab'));
    await d.enter('=x');
    expect(d.text).toContain('CONFIRM LEAVE');
    await d.send(d.key('BackTab'));
    await d.enter('=x');
    expect(d.text).toContain('CONFIRM LEAVE');
    expect(d.exited).toBe(false);
  });

  it('stays in the editor when saving fails', async () => {
    const d = await changed();
    writeFileSync(join(d.dir, 'a.txt'), 'changed by another program\n');
    await d.send(d.f(3));
    await d.enter('s');
    expect(d.exited).toBe(false);
    expect(d.text).toContain('twXo');
    expect(d.app.render().alarm).toBe(true);
    expect(read(d, 'a.txt')).toBe('changed by another program\n');
    expect(d.app.hasUnsavedChanges()).toBe(true);
  });

  it('CONFIRM LEAVE NO gives the decision back to AUTOSAVE and CANCEL', async () => {
    const d = await changed(false);
    await d.send(d.f(3));
    expect([d.exited, read(d, 'a.txt')]).toEqual([true, 'one\ntwXo\n']);
    const e = await changed(false);
    await command(e, 'cancel');
    expect([e.exited, read(e, 'a.txt')]).toEqual([true, 'one\ntwo\n']);
    const f = await changed(false);
    await command(f, 'autosave off');
    await command(f, 'end');
    expect(f.exited).toBe(false);
    expect(f.text).toContain('DATA CHANGED');
  });

  it('option 0.1 has the setting, which is on for everybody at first', async () => {
    const d = new Driver();
    mkdirSync(d.state.folder, { recursive: true });
    writeFileSync(join(d.state.folder, 'settings.json'), '{"pfKeys":12}');
    expect(new StateStore(d.state.folder).settings).toMatchObject({ pfKeys: 12, confirmLeave: true });
    await d.enter('0.1');
    expect(d.text).toMatch(/CONFIRM LEAVE {5}===> YES/);
    for (let i = 0; i < 6; i++) await d.send(d.key('Tab'));
    await d.send(d.key('EraseEof'), 'no', d.key('Enter'));
    expect(d.text).toContain('SETTINGS SAVED');
    expect(new StateStore(d.state.folder).settings.confirmLeave).toBe(false);
  });

  it.skipIf(!rexx)('a macro is never asked', async () => {
    for (const [verb, text] of [['end', 'one\ntwXo\n'], ['cancel', 'one\ntwo\n']] as const) {
      const d = await changed(true, true);
      macro(d, 'OUT', verb);
      await command(d, 'out');
      expect([d.exited, read(d, 'a.txt')], verb).toEqual([true, text]);
    }
  });
});

describe.skipIf(process.platform === 'win32')('terminal in option 6', () => {
  it('SWAP LIST ends a command that ignores Ctrl+C', async () => {
    const d = new Driver();
    await d.enter('6');
    await d.enter('trap "" INT QUIT HUP; echo pid=$$; while :; do sleep 1; done');
    await until(d, /pid=\d+/);
    const pid = Number(/pid=(\d+)/.exec(d.text)?.[1]);
    expect(d.app.commandRunning).toBe(true);
    d.app.handle({ type: 'control', letter: 'c' });
    await d.send(d.f(2));
    await d.enter('swap list');
    expect(d.text).toMatch(/1 +COMMAND - trap/);
    await d.send(d.key('Down'), d.key('Down'), 'C', d.key('Enter'));
    expect(d.text).toContain('NO COMMAND RUNNING');
    await d.send(d.key('Home'), d.key('Down'), 'C', d.key('Enter'));
    expect(d.text).toContain('COMMAND STOPPED');
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
    await expect.poll(() => d.app.commandRunning, { timeout: 8000 }).toBe(false);
  });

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

describe('files of the command line', () => {
  /** An application that has not shown anything yet, as after `ispf file`. */
  function fresh(rows: number, cols = 80): Driver {
    const d = new Driver();
    for (const name of ['a', 'b']) writeFileSync(join(d.dir, `${name}.txt`), Array.from({ length: 60 }, (_, i) => `${name} line ${i + 1}\n`).join(''));
    const { onChange, onExit } = { onChange: () => undefined, onExit: () => void (d.exited = true) };
    d.app = new App({ state: d.state, cwd: d.dir, helper, terminal: 'TEST', clipboard: { read: async () => '', write: async () => undefined }, onChange, onExit });
    d.app.resize(rows, cols);
    return d;
  }
  /** The screen rows with a highlight over the whole width of the text. */
  const marked = (d: Driver): string[] => d.app.render().lines.flatMap((runs) => {
    const bright = runs.filter((r) => r.reverse).map((r) => r.text).join('');
    return bright.length > 20 ? [bright.trim()] : [];
  });

  it('shows the line of +LINE as the tenth one and highlights it until Enter', async () => {
    const d = fresh(40);
    await d.app.openFile('a.txt', { line: 23, col: 3 });
    // Title and command line are above the first line.
    expect(d.text.split('\n')[2 + 9]).toContain('000023 a line 23');
    expect(d.app.render().cursor).toEqual({ row: 11, col: 10 });
    expect(marked(d)).toEqual(['a line 23']);
    await d.send(d.f(8));
    await d.send(d.f(7));
    expect(marked(d)).toEqual(['a line 23']);
    await d.enter();
    expect(marked(d)).toEqual([]);
  });

  it('ends the highlight when the line is changed', async () => {
    const d = fresh(24);
    await d.app.openFile('a.txt', { line: 23 });
    await d.send('x');
    expect(d.text).toContain('000023 xa line 23');
    expect(marked(d)).toEqual([]);
  });

  it('keeps the place of the line while the window gets its size, and works near the ends of a file', async () => {
    const d = fresh(24);
    await d.app.openFile('a.txt', { line: 23 });
    d.app.resize(50, 60);
    expect(d.text.split('\n')[11]).toContain('a line 23');
    d.app.resize(12, 40);
    expect(d.text.split('\n')[2 + 4]).toContain('a line 23');
    const top = fresh(24);
    await top.app.openFile('a.txt', { line: 3 });
    expect(top.text).toContain('TOP OF DATA');
    expect(marked(top)).toEqual(['a line 3']);
    const end = fresh(24);
    await end.app.openFile('a.txt', { line: 99 });
    expect(end.text).toContain('NO LINE 99');
    expect(marked(end)).toEqual(['a line 60']);
  });

  it('opens two files one above the other, with the line in the middle at any height', async () => {
    const d = fresh(24);
    await d.app.openTwo({ name: 'a.txt', options: { line: 23 } }, { name: 'b.txt', options: { line: 40 } });
    for (const rows of [24, 41, 12, 100]) {
      d.app.resize(rows, 80);
      const lines = d.text.split('\n');
      expect(lines).toHaveLength(rows);
      expect(lines.findIndex((l) => l.startsWith('. . .'))).toBe(Math.floor((rows - 1) / 2));
      expect(marked(d)).toEqual(['a line 23', 'b line 40']);
    }
    expect(d.app.currentFile?.path).toBe(join(d.dir, 'a.txt'));
    await d.send(d.f(9));
    expect(d.app.currentFile?.path).toBe(join(d.dir, 'b.txt'));
    await d.send(d.f(3));
    expect([d.exited, d.text.includes('. . .'), d.app.currentFile?.path]).toEqual([false, false, join(d.dir, 'a.txt')]);
    await d.send(d.f(3));
    expect(d.exited).toBe(true);
  });

  it('opens a new second file, and refuses to edit the same file twice', async () => {
    const d = fresh(30);
    await d.app.openTwo({ name: 'a.txt' }, { name: 'new.txt' });
    expect(d.app.openFiles.map((f) => f.slice(d.dir.length + 1))).toEqual(['a.txt', 'new.txt']);
    const same = fresh(30);
    await same.app.openTwo({ name: 'a.txt' }, { name: 'a.txt' });
    expect(same.app.openFiles).toHaveLength(1);
    expect(same.text).toContain('a line 1');
  });

  it('shows the line with HEX ON, when it is excluded, and with a column after its end', async () => {
    for (const rows of [4, 7, 24, 50]) {
      const d = fresh(rows);
      d.state.saveProfile({ ...d.state.loadProfile('TXT'), hex: true });
      await d.app.openFile('a.txt', { line: 23, col: 5000 });
      const { cursor, lines } = d.app.render();
      expect(lines[cursor.row]?.map((r) => r.text).join('')).toContain('000023 a line 23');
      expect(marked(d)).toEqual(['a line 23']);
      expect(cursor.col).toBe(8 + 'a line 23'.length);
    }
    const d = fresh(24);
    await d.app.openFile('a.txt');
    await d.enter('exclude all');
    d.app.goTo(23);
    expect(marked(d)).toEqual(['a line 23']);
    expect(d.text.match(/NOT DISPLAYED/g)).toHaveLength(2);
  });

  it('keeps each file on its own screen when an initial macro splits or swaps', async () => {
    for (const command of ['SWAP', 'SPLIT', 'START']) {
      const d = fresh(30);
      writeFileSync(join(d.dir, 'MIX.rexx'), `/* REXX */\naddress isredit 'MACRO'\naddress isredit 'BUILTIN ${command}'\naddress isredit '${command}'\nexit 0\n`);
      d.state.settings.macroFolders = [d.dir];
      d.state.saveProfile({ ...d.state.loadProfile('TXT'), imacro: 'MIX' });
      await d.app.openTwo({ name: 'a.txt' }, { name: 'b.txt' });
      await d.settle();
      expect(d.app.currentFile?.path).toBe(join(d.dir, 'a.txt'));
      await d.send(d.f(9));
      expect(d.app.currentFile?.path).toBe(join(d.dir, 'b.txt'));
    }
  });

  it('shows the place that UNDO goes back to', async () => {
    const d = fresh(24);
    await d.app.openFile('a.txt', { line: 3 });
    await d.send('x');
    await d.send(d.f(8), d.f(8));
    expect(d.text).not.toContain('xa line 3');
    d.app.handle({ type: 'edit', action: 'undo' });
    await d.settle();
    const { cursor, lines } = d.app.render();
    expect(lines[cursor.row]?.map((r) => r.text).join('')).toContain('000003 a line 3');
  });

  it('keeps the line with the cursor in view when HEX or COLS takes rows', async () => {
    for (const command of ['hex on', 'cols']) {
      const d = fresh(24);
      await d.app.openFile('a.txt');
      await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 14 } }, command);
      // The last row of the window, then Enter. The cursor stays on this line.
      const clicked = d.text.split('\n')[23]?.slice(0, 18);
      await d.send({ type: 'mouse', action: 'down', at: { row: 23, col: 12 } }, d.key('Enter'));
      const { cursor, lines } = d.app.render();
      const line = lines[cursor.row]?.map((r) => r.text).join('') ?? '';
      expect(line.slice(0, 18).trimEnd(), command).toBe(clicked?.trimEnd());
      await d.send('#');
      expect(d.text.split('\n')[cursor.row], command).toContain('#');
    }
  });

  it('leaves the cursor at a line that was just hidden', async () => {
    const d = fresh(24);
    await d.app.openFile('a.txt');
    await d.send(click(10, 1), 'xx', click(12, 1), 'xx', d.key('Enter'));
    const { cursor, lines } = d.app.render();
    expect(lines[cursor.row]?.map((r) => r.text).join('')).toContain('3 LINE(S) NOT DISPLAYED');
  });
});
