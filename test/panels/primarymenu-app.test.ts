import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { findRegina } from '@ispf/macro';
import { App } from '@ispf/panels';
import { builtInText } from '../../packages/panels/src/builtinfiles.ts';
import { COPYRIGHT } from '../../packages/panels/src/primarymenu.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const rexx = existsSync(helper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');
const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });

const DEFAULT = builtInText('packages/panels/panels/ISP@PRIM.panel');
const OWN = DEFAULT.replace('PRIMARY OPTION MENU', 'MENU OF MY OWN');
/** A menu with one more action for option E. */
const withE = (action: string): string => OWN.replace("E,'CMD(%ROLODEX)'", `E,'${action}'`);
/** GOTO without its label is found only when the statement runs. */
const FAILS = OWN.replace(')PROC\n', ')PROC\n  IF (&ZCMD NE &Z)\n    GOTO NOWHERE\n');
const menu = (title: string, pairs: string, init = ''): string => `)BODY\n%--- ${title} ---\n%OPTION  ===>_ZCMD                 +\n%  1 +ONE  - First\n)INIT\n${init}\n)PROC\n&ZSEL = TRANS( TRUNC(&ZCMD,'.')\n${pairs}\n' ',' '\n*,'?' )\n)END\n`;

const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
const f = (number: number): InputEvent => ({ type: 'function', number });
const click = (row: number, col: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col } });

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-menuapp-'));
  readonly panels = join(this.dir, 'panels');
  readonly state = new StateStore(join(this.dir, 'state'));
  readonly app: App;
  exited = false;
  private changed = 0;
  constructor(panels: Readonly<Record<string, string>> = {}, prepare?: (d: Driver) => void) {
    folders.push(this.dir);
    mkdirSync(this.panels, { recursive: true });
    mkdirSync(join(this.dir, 'macros'));
    this.panel(panels);
    writeFileSync(join(this.dir, 'a.txt'), 'text of a\n');
    writeFileSync(join(this.dir, 'b.txt'), 'text of b\n');
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.state.settings.macroFolders = [join(this.dir, 'macros')];
    this.state.settings.panelFolders = [this.panels];
    prepare?.(this);
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => void (this.exited = true),
    });
    this.app.resize(24, 80);
    this.app.start();
  }
  panel(panels: Readonly<Record<string, string>>): void {
    for (const [name, text] of Object.entries(panels)) writeFileSync(join(this.panels, name), text);
  }
  get changes(): number { return this.changed; }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 2); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  async send(...events: (InputEvent | string)[]): Promise<string> {
    for (const e of events) {
      this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
      // A panel that a macro opened takes keys only after it was drawn.
      await new Promise((r) => setImmediate(r));
      this.app.render();
    }
    await this.settle();
    return this.text;
  }
  async enter(text: string): Promise<string> { return this.send(text, key('Enter')); }
  get lines(): string[] { return frameText(this.app.render()); }
  get text(): string { return this.lines.join('\n'); }
  get dividers(): number[] { return this.lines.flatMap((l, row) => (/^\. \. \./.test(l) ? [row] : [])); }
}

describe('the start', () => {
  it('shows a menu at once, then the one of the user', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN });
    expect(d.changes).toBeGreaterThan(0);
    expect(d.text).toContain('PRIMARY OPTION MENU');
    await d.settle();
    expect(d.text).toContain('MENU OF MY OWN');
    expect(d.app.busy).toBe(false);
  });

  it('opens a file that is asked for right after it', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN });
    await d.app.openFile('a.txt');
    expect(d.text).toMatch(/EDIT .*a\.txt/);
    // The menu is below the file, so END goes there.
    expect(await d.send(f(3))).toContain('MENU OF MY OWN');
  });

  it('opens two files that are asked for right after it', async () => {
    const d = new Driver();
    await d.app.openTwo({ name: 'a.txt' }, { name: 'b.txt' });
    expect(d.dividers).toHaveLength(1);
    expect(d.text).toMatch(/EDIT .*a\.txt[^]*EDIT .*b\.txt/);
  });

  it('keeps the keys that were typed while the menu was read', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN.replace("2,'PGM(EDIT)'", "E2,'PGM(EDIT)'") });
    for (const e of [{ type: 'text', text: 'e2' } as const, key('Enter')]) d.app.handle(e);
    await d.settle();
    expect(d.text).toContain('EDIT - ENTRY PANEL');
  });

  it('called twice loses no keys and is one visit', async () => {
    const d = new Driver();
    d.app.handle({ type: 'text', text: '2' });
    d.app.start();
    d.app.handle(key('Enter'));
    await d.settle();
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    // The visits two and three have the text, too.
    expect(await d.send(f(3))).toContain(COPYRIGHT);
    await d.enter('2');
    expect(await d.send(f(3))).toContain(COPYRIGHT);
    await d.enter('2');
    expect(await d.send(f(3))).not.toContain(COPYRIGHT);
  });

  it.skipIf(process.platform === 'win32')('goes on with the built-in menu when the file is a pipe', async () => {
    const d = new Driver({}, (own) => { execFileSync('mkfifo', [join(own.panels, 'ISP@PRIM')]); });
    await d.settle();
    expect(d.text).toContain('ISP@PRIM NOT READABLE');
    expect(await d.enter('2')).toContain('EDIT - ENTRY PANEL');
  });
});

describe('a menu of the user in the application', () => {
  it('is there after END, a jump and a split, also when it was changed meanwhile', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN });
    await d.enter('2');
    expect(await d.send(f(3))).toContain('MENU OF MY OWN');
    d.panel({ 'ISP@PRIM': OWN.replace('MY OWN', 'TODAY').replace("3,'PGM(UTILITY)'", "U,'PGM(UTILITY)'") });
    expect(await d.enter('=')).toContain('MENU OF TODAY');
    expect(await d.enter('=u.4')).toContain('DATA SET LIST');
    // The cursor is in the folder field, where = is data.
    await d.send(key('BackTab'), key('EraseEof'));
    expect(await d.enter('=3.4')).toContain('INVALID OPTION');
    await d.send(click(12, 5), f(2));
    expect(d.dividers).toEqual([12]);
    expect(d.lines[13]).toContain('MENU OF TODAY');
    expect(await d.enter('=x')).toContain('MENU OF TODAY');
    expect(d.exited).toBe(false);
    // The click left the cursor of the upper part outside of its field.
    await d.send(key('Tab'), '=x', key('Enter'));
    expect(d.exited).toBe(true);
  });

  it('option 7 opens Dialog Test, and its jumps go to an option of it', async () => {
    const d = new Driver();
    expect(await d.enter('7')).toContain('DIALOG TEST PRIMARY OPTION MENU');
    expect(await d.send(f(3))).toContain('ISPF/PDF PRIMARY OPTION MENU');
    expect(await d.enter('=7.3')).toContain('VARIABLE DISPLAY AND SET');
  });

  it('that fails during a jump is replaced, and the jump goes on', async () => {
    const d = new Driver({ 'ISP@PRIM': FAILS });
    expect(await d.enter('=3.4')).toContain('DATA SET LIST');
    await d.send(f(3), f(3));
    expect(d.text).toContain('PRIMARY OPTION MENU');
    expect(d.text).toContain('ISP@PRIM ERROR LINE');
    expect(d.exited).toBe(false);
  });

  it('that asks to be left does not end the program after a jump', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN.replace(')PROC\n', ')PROC\n  IF (&ZCMD = 5)\n    .RESP = END\n') });
    expect(await d.enter('=5')).toContain('MENU OF MY OWN');
    expect(d.exited).toBe(false);
    await d.enter('5');
    expect(d.exited).toBe(true);
  });
});

describe('low parts of the window', () => {
  it.each([[1, 22], [2, 21], [3, 20]])('%i rows get the menu of the user and stay', async (rows, line) => {
    const d = new Driver({ 'ISP@PRIM': OWN });
    await d.settle();
    await d.send(click(line, 5), f(2));
    expect(d.dividers).toEqual([line]);
    expect(d.lines[line + 1]).toContain('MENU OF MY OWN');
    expect(d.lines).toHaveLength(line + 1 + rows);
  });

  it.each([[2, 21], [3, 20]])('%i rows stay when their menu fails', async (_rows, line) => {
    const d = new Driver({ 'ISP@PRIM': FAILS });
    await d.settle();
    await d.send(click(line, 5), f(2));
    await d.enter('2');
    expect(d.dividers).toEqual([line]);
    expect(d.lines[line + 1]).toContain('ISP@PRIM ERROR LINE');
    // The built-in menu does it now.
    expect(await d.enter('2')).toContain('EDIT - ENTRY PANEL');
  });
});

describe('ZPARENT', () => {
  it('goes to the menu that it names, but never in circles', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PGM(EDIT)'", '&ZPARENT = TWO'), TWO: menu('MENU TWO', "1,'PGM(EDIT)'", '&ZPARENT = ONE') });
    expect(await d.enter('e')).toContain('MENU ONE');
    expect(await d.send(f(3))).toContain('MENU TWO');
    expect(await d.send(f(3))).toContain('MENU OF MY OWN');
    await d.send(f(3));
    expect(d.exited).toBe(true);
  });

  it('closes the menus above one that is already open', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PANEL(TWO)'"), TWO: menu('MENU TWO', "1,'PGM(EDIT)'", '&ZPARENT = ISP@PRIM') });
    expect(await d.enter('e.1')).toContain('MENU TWO');
    expect(await d.send(f(3))).toContain('MENU OF MY OWN');
    await d.send(f(3));
    expect(d.exited).toBe(true);
  });

  it('that names a missing menu goes back as usual', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PGM(EDIT)'", '&ZPARENT = NONE') });
    await d.enter('e');
    expect(await d.send(f(3))).toContain('MENU OF MY OWN');
  });
});

describe('ZPRIM in a submenu', () => {
  it('stops RETURN and jumps there, and RETURN on it goes on', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PGM(EDIT)'\n9,'PGM(BROWSE)'", '&ZPRIM = YES') });
    expect(await d.enter('e.1')).toContain('EDIT - ENTRY PANEL');
    expect(await d.send(f(4))).toContain('MENU ONE');
    expect(await d.enter('=9')).toContain('BROWSE - ENTRY PANEL');
    await d.send(f(4));
    expect(await d.send(f(4))).toContain('MENU OF MY OWN');
  });
});

describe('where the menu comes from, in the title row', () => {
  it('is the program for the built-in menu, also beside a message', async () => {
    const d = new Driver();
    await d.settle();
    expect(d.lines[0]).toMatch(/^ \(built-in\) -+ {2}ISPF\/PDF PRIMARY OPTION MENU {2}-/);
    await d.enter('99');
    expect(d.lines[0]).toMatch(/^ \(built-in\) -+ {2}ISPF.*INVALID OPTION/);
    d.app.resize(24, 132);
    expect(d.lines[0]).toMatch(/^ ISP@PRIM\.panel \(built-in\) -+ {2}ISPF/);
  });

  it('is the file of the user, or the end of its folder', async () => {
    const d = new Driver({ 'ISP@PRIM': OWN });
    await d.settle();
    expect(d.lines[0]).toMatch(/^ \.\.\.\S*panels -+ {2}ISPF\/PDF MENU OF MY OWN {2}-/);
    d.app.resize(24, 400);
    expect(d.lines[0]).toContain(` ${join(d.panels, 'ISP@PRIM')}`);
    // Too narrow for both: the title is more important.
    d.app.resize(24, 34);
    expect(d.lines[0]).toContain('MENU OF MY OWN');
  });

  it('is not on a submenu', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PGM(EDIT)'") });
    await d.enter('e');
    expect(d.lines[0]).toMatch(/^ -+ {2}MENU ONE/);
  });
});

describe('the copyright text in the application', () => {
  it('is there on three visits: the start, after END and in a split, and not on the next one', async () => {
    const d = new Driver();
    await d.settle();
    expect(d.lines[0]!.endsWith(` ${COPYRIGHT}`)).toBe(true);
    // Keys, another size and SWAP are the same visit.
    await d.send('q', key('Backspace'), key('Down'), key('Up'));
    d.app.resize(30, 100);
    d.app.resize(24, 80);
    expect(d.lines[0]).toContain(COPYRIGHT);
    await d.enter('2');
    expect(d.text).not.toContain(COPYRIGHT);
    expect(await d.send(f(3))).toContain(COPYRIGHT);
    // A jump that does not leave the menu is no visit.
    for (const jump of ['=99', '=']) await d.enter(jump);
    // High enough for the whole menu in both parts, as MORE has priority over the text.
    d.app.resize(40, 80);
    await d.send(click(18, 5), f(2));
    expect([d.lines[0]!.includes(COPYRIGHT), d.lines[19]!.includes(COPYRIGHT)]).toEqual([true, true]);
    await d.enter('2');
    await d.send(f(3));
    expect(d.lines[19]).toContain('PRIMARY OPTION MENU');
    expect([d.lines[0]!.includes(COPYRIGHT), d.lines[19]!.includes(COPYRIGHT)]).toEqual([true, false]);
    await d.send(f(9), f(9));
    expect([d.lines[0]!.includes(COPYRIGHT), d.lines[19]!.includes(COPYRIGHT)]).toEqual([true, false]);
  });

  it('is only on the primary menu, also on the one of the user', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('PANEL(ONE)'), ONE: menu('MENU ONE', "1,'PGM(EDIT)'") });
    await d.settle();
    expect(d.lines[0]).toContain(COPYRIGHT);
    expect(await d.enter('e')).toContain('MENU ONE');
    expect(d.text).not.toContain(COPYRIGHT);
  });

  it.skipIf(!rexx)('counts coming back from the panel of a macro', async () => {
    const d = new Driver({ 'ISP@PRIM': withE('CMD(%shows)'), DIAL: ')BODY\n%A PANEL OF A MACRO\n%===>_ZCMD    +\n)END' });
    writeFileSync(join(d.dir, 'macros', 'shows.rexx'), "/* REXX */\naddress ISPEXEC 'DISPLAY PANEL(DIAL)'\n");
    await d.settle();
    for (let visit = 1; visit <= 4; visit++) {
      expect(d.lines[0]!.includes(COPYRIGHT), `visit ${visit}`).toBe(visit <= 3);
      expect(await d.enter('e')).toContain('A PANEL OF A MACRO');
      await d.send(key('Enter'));
      // What the macro has written is shown first.
      for (let i = 0; i < 2 && !d.text.includes('MENU OF MY OWN'); i++) await d.send(f(3));
      expect(d.text).toContain('MENU OF MY OWN');
    }
  });
});
