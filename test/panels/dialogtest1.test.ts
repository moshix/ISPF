import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App, type Navigator } from '@ispf/panels';
import { EditList, EditRow, type EditColumn } from '../../packages/panels/src/dialogtest/editlist.ts';
import { ispfLog } from '../../packages/macro/src/ispflog.ts';
import { programOf, readSelect, splitCall } from '../../packages/panels/src/dialogtest/select.ts';
import { fitValue, readHex, showValue } from '../../packages/panels/src/dialogtest/variables.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);

class Driver {
  readonly dir: string;
  readonly state: StateStore;
  exited = false;
  /** The locks of tables that were still there when the application told that it has ended. */
  locksAtExit: string[] | undefined;
  private changed = 0;
  readonly app: App;
  constructor(rows = 24, cols = 80, dir = mkdtempSync(join(tmpdir(), 'ispf-dtest-'))) {
    this.dir = dir;
    this.state = new StateStore(join(dir, 'state'));
    const { settings } = this.state;
    settings.libraryRoot = join(this.dir, 'lib');
    for (const name of ['rexx', 'clist', 'panels', 'panels/msgs', 'tables']) mkdirSync(join(this.dir, name), { recursive: true });
    settings.macroFolders = [join(this.dir, 'rexx')];
    settings.clistFolders = [join(this.dir, 'clist')];
    settings.panelFolders = [join(this.dir, 'panels')];
    settings.tableFolders = [join(this.dir, 'tables')];
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => { this.exited = true; this.locksAtExit = this.locks; },
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  file(name: string, ...lines: string[]): void { writeFileSync(join(this.dir, name), `${lines.join('\n')}\n`); }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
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
  async enter(text = ''): Promise<string> {
    // In any other field a jump would only be text.
    if (text.startsWith('=')) await this.send({ type: 'mouse', action: 'down', at: { row: 1, col: 14 } }, key('EraseEof'));
    return this.send(...(text ? [text] : []), key('Enter'));
  }
  async f(number: number): Promise<string> { return this.send({ type: 'function', number }); }
  /** Types into the field after a label. */
  async fill(label: string, text: string): Promise<string> {
    const row = this.lines.findIndex((l) => l.includes(label));
    expect(row, label).toBeGreaterThanOrEqual(0);
    const col = this.lines[row]!.indexOf('===>', this.lines[row]!.indexOf(label)) + 5;
    return this.send({ type: 'mouse', action: 'down', at: { row, col } }, key('EraseEof'), text);
  }
  /** Runs a service in 7.6 and gives the screen after it. */
  async service(text: string): Promise<string> {
    await this.enter('=7.6');
    // The panel remembers the last call.
    return this.send(key('EraseEof'), text, key('Enter'));
  }
  get locks(): string[] { return readdirSync(join(this.dir, 'tables')).filter((name) => name.endsWith('.lock')); }
  /** Opens option 7 with a table that has changes, and goes back to the menu. */
  async changedTable(): Promise<void> {
    await this.enter('7');
    expect(await this.service('TBCREATE T1 NAMES(A)')).toMatch(shown('Service rc = 0'));
    expect(await this.service('TBADD T1')).toMatch(shown('Service rc = 0'));
    await this.f(4);
  }
  get lines(): string[] { return frameText(this.app.render()); }
  get text(): string { return this.lines.join('\n'); }
}
/** A text on the screen, where short messages are in capitals. */
const shown = (text: string): RegExp => new RegExp(text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i');
const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });

describe('the menu of option 7', () => {
  it('has the options exactly as asked', async () => {
    const d = new Driver();
    const text = await d.enter('7');
    expect(text).not.toMatch(shown('Not available yet'));
    expect(d.lines[0]).toMatch(/^ -{10,}  DIALOG TEST PRIMARY OPTION MENU  -{10,}$/);
    expect(d.lines.slice(1, 13).map((l) => l.trimEnd())).toEqual([
      ' OPTION  ===>',
      '    1  FUNCTIONS       - Invoke dialog functions/selection menus',
      '    2  PANELS          - Display panels',
      '    3  VARIABLES       - Display/set variable information',
      '    4  TABLES          - Display/modify table information',
      '    5  LOG             - Browse ISPF log',
      '    6  DIALOG SERVICES - Invoke dialog services',
      '    7  TRACES          - Specify trace definitions',
      '    8  BREAKPOINTS     - Specify breakpoint definitions',
      '    T  TUTORIAL        - Display information about Dialog Test',
      '    X  EXIT            - Terminate dialog testing',
      ' Enter END command to terminate dialog testing.',
    ]);
  });
  it('goes to an option and back, with END, RETURN and jumps', async () => {
    const d = new Driver();
    expect(await d.enter('=7.3')).toMatch(shown('VARIABLE DISPLAY AND SET'));
    expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(await d.enter('9')).toMatch(shown('Invalid option'));
    await d.send(key('EraseEof'));
    expect(await d.enter('X')).toMatch(shown('ISPF'));
    expect(d.text).not.toMatch(shown('DIALOG TEST PRIMARY'));
    expect(d.exited).toBe(false);
  });
  it.each(['3', '8'])('F4 in the list of option 7.%s stores it and stays in option 7', async (option) => {
    const d = new Driver();
    await d.enter('7');
    await d.enter('3');
    await d.send({ type: 'mouse', action: 'down', at: { row: 7, col: 1 } }, 'I', key('Enter'));
    await d.send('KEPT', key('Tab'), 'S', key('Tab'), 'here');
    // From the list itself, or after END from another list.
    if (option === '3') { expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY')); expect(await d.enter('3')).toMatch(/KEPT/); return; }
    await d.f(3);
    await d.enter(option);
    expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(await d.enter('3')).toMatch(/KEPT/);
  });
  it('opens the tutorial, and F4 there comes back to this menu', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(await d.enter('T')).toMatch(shown('DIALOG TEST (OPTION 7)'));
    expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY'));
  });
  it('keeps its variables for a jump inside of it, and drops them at the end', async () => {
    const d = new Driver();
    await d.enter('7');
    await d.service('VGET NOSUCH');
    expect(await d.enter('=7.3')).toMatch(shown('NOSUCH'));
    await d.enter('=1');
    expect(await d.enter('=7.3')).not.toMatch(shown('NOSUCH'));
  });
});

describe('leaving Browse and other panels above the menu of option 7', () => {
  /** The log lies directly on the menu, and a table has changes. */
  const inLog = async (): Promise<Driver> => {
    const d = new Driver();
    ispfLog(join(d.state.folder, 'log')).message('A MESSAGE', 'for the log');
    await d.changedTable();
    expect(await d.enter('5')).toMatch(shown('A MESSAGE'));
    return d;
  };
  it('F4 goes to the menu, and the table is still there', async () => {
    const d = await inLog();
    expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(await d.service('TBQUERY T1')).toMatch(shown('Service rc = 0'));
  });
  it('=7.3 stays in the session', async () => {
    const d = await inLog();
    expect(await d.enter('=7.3')).toMatch(shown('VARIABLE DISPLAY AND SET'));
    expect(await d.service('TBQUERY T1')).toMatch(shown('Service rc = 0'));
  });
  it.each(['=3.4', '=X'])('%s asks about the table, and END stays', async (jump) => {
    const d = await inLog();
    expect(await d.enter(jump)).toMatch(shown('TABLES NOT SAVED'));
    expect(d.text).toMatch(shown('T1'));
    expect(await d.f(3)).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(d.exited).toBe(false);
    expect(await d.enter(jump)).toMatch(shown('TABLES NOT SAVED'));
    await d.enter('NO');
    if (jump === '=X') expect(d.exited).toBe(true);
    else expect(d.text).not.toMatch(shown('DIALOG TEST PRIMARY'));
    expect(d.locks).toEqual([]);
  });
  it('closes the tables before the application tells that it has ended', async () => {
    const d = new Driver();
    await d.changedTable();
    expect(d.locks).toHaveLength(1);
    await d.enter('=X');
    await d.enter('NO');
    expect(d.exited).toBe(true);
    expect(d.locksAtExit).toEqual([]);
  });
  it('tells a window that closes about a changed table, until it is saved or gone', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(d.app.hasUnsavedChanges()).toBe(false);
    await d.f(3);
    await d.changedTable();
    expect(d.app.hasUnsavedChanges()).toBe(true);
    await d.service('TBSAVE T1');
    expect(d.app.hasUnsavedChanges()).toBe(false);
    await d.service('TBADD T1');
    expect(d.app.hasUnsavedChanges()).toBe(true);
    await d.f(4);
    await d.f(3);
    await d.enter('NO');
    expect(d.app.hasUnsavedChanges()).toBe(false);
  });
});

describe('changes in 7.3 with another panel above the list', () => {
  /** Types a new variable, without Enter. */
  const typed = async (pool = 'S'): Promise<Driver> => {
    const d = new Driver();
    d.state.settings.keys['2'] = 'EXPAND';
    await d.enter('=7.3');
    await d.send({ type: 'mouse', action: 'down', at: { row: 7, col: 1 } }, 'I', key('Enter'));
    await d.send('NEWVAR', key('Tab'), pool, key('Tab'), 'its value');
    return d;
  };
  it.each([1, 2])('F4 stores them after F%i', async (opens) => {
    const d = await typed();
    expect(await d.f(opens)).not.toMatch(shown('VARIABLE DISPLAY AND SET'));
    expect(await d.f(4)).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(await d.enter('3')).toMatch(/NEWVAR_* +S +its value/);
  });
  it('a jump from the tutorial or KEYS stores them', async () => {
    for (const opens of ['HELP', 'KEYS']) {
      const d = await typed();
      await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 14 } });
      expect(await d.enter(opens)).not.toMatch(shown('VARIABLE DISPLAY AND SET'));
      expect(await d.enter('=7.6')).toMatch(shown('INVOKE DIALOG SERVICE'));
      expect(await d.enter('=7.3'), opens).toMatch(/NEWVAR_* +S +its value/);
    }
  });
  it('stops at the list when something is wrong in it', async () => {
    const d = await typed('Q');
    await d.f(1);
    expect(await d.f(4)).toMatch(shown('VARIABLE DISPLAY AND SET'));
    expect(d.text).toMatch(shown('Invalid pool'));
    expect(d.text).toMatch(shown('its value'));
  });
});

describe('7.1 functions', () => {
  it('needs exactly one name', async () => {
    const d = new Driver();
    expect(await d.enter('=7.1')).toMatch(shown('INVOKE DIALOG FUNCTION/SELECTION MENU'));
    expect(await d.enter()).toMatch(shown('Enter function name'));
    await d.fill('PANEL   ', 'AAA');
    await d.fill('CMD     ', '%BBB');
    expect(await d.enter()).toMatch(shown('Enter one name only'));
  });
  it('runs a CLIST, shows its return code and keeps the fields', async () => {
    const d = new Driver();
    d.file('clist/FOUR.clist', 'PROC 0', 'EXIT CODE(4)');
    await d.enter('=7.1');
    await d.fill('CMD     ', '%FOUR');
    expect(await d.enter()).toMatch(shown('Function rc = 4'));
    expect(d.text).toMatch(shown('%FOUR'));
  });
  it('shows a return code of 16 without the error panel', async () => {
    const d = new Driver();
    d.file('clist/BAD.clist', 'PROC 0', 'EXIT CODE(16)');
    await d.enter('=7.1');
    await d.fill('CMD     ', '%BAD');
    expect(await d.enter()).toMatch(shown('Function rc = 16'));
  });
  it('never runs a system command', async () => {
    const d = new Driver();
    await d.enter('=7.1');
    for (const command of ['ls', '/bin/ls', 'echo hello; ls', '%../x']) {
      await d.fill('CMD     ', command);
      expect(await d.enter(), command).toMatch(shown('Program not found'));
    }
  });
  it('refuses LANG, and PASSLIB without NEWAPPL', async () => {
    const d = new Driver();
    d.file('clist/OK.clist', 'PROC 0', 'EXIT CODE(0)');
    await d.enter('=7.1');
    await d.fill('CMD     ', '%OK');
    await d.fill('LANG   ', 'APL');
    expect(await d.enter()).toMatch(shown('Language invalid'));
    await d.fill('LANG   ', '');
    await d.fill('PASSLIB', 'YES');
    expect(await d.enter()).toMatch(shown('Conflicting values'));
  });
  it('takes only the application ISP', async () => {
    const d = new Driver();
    d.file('clist/OK.clist', 'PROC 0', 'EXIT CODE(0)');
    await d.enter('=7.1');
    await d.fill('CMD     ', '%OK');
    await d.fill('NEWAPPL', 'YES');
    await d.fill('ID ', 'ABC');
    expect(await d.enter()).toMatch(shown('Application not available'));
    await d.fill('ID ', 'ISP');
    expect(await d.enter()).toMatch(shown('Function rc = 0'));
  });
  it('tells the return code of a program that a tested menu starts', async () => {
    const d = new Driver();
    d.file('clist/BAD.clist', 'PROC 0', 'EXIT CODE(8)');
    d.file('panels/M1.panel', ')BODY', '%-------- TEST MENU --------', '%OPTION ===>_ZCMD   +', ')INIT', ')PROC', "  &ZSEL = TRANS(TRUNC(&ZCMD,'.')", "    1,'CMD(%BAD)'", "    *,'?')", ')END');
    await d.enter('=7.1');
    await d.fill('PANEL   ', 'M1');
    expect(await d.enter()).toMatch(shown('TEST MENU'));
    expect(await d.enter('1')).toMatch(shown('Function rc = 8'));
    expect(d.text).toMatch(shown('TEST MENU'));
  });
  it('gives a program a shared pool of its own with NEWPOOL', async () => {
    const d = new Driver();
    d.file('clist/PUT.clist', 'PROC 0', 'SET X = 2', 'ISPEXEC VPUT (X) SHARED', 'EXIT CODE(0)');
    await d.enter('=7.1');
    await d.fill('CMD     ', '%PUT');
    await d.fill('NEWPOOL', 'YES');
    expect(await d.enter()).toMatch(shown('Function rc = 0'));
    expect(await d.enter('=7.3')).not.toMatch(/X_+ +S/);
    await d.enter('=7.1');
    await d.fill('NEWPOOL', 'NO');
    await d.enter();
    expect(await d.enter('=7.3')).toMatch(/X_+ +S +2/);
  });
});

describe('7.2 panels', () => {
  const panel = [')ATTR', ')BODY', '%-------- TEST PANEL --------', '%VALUE ===>_AAA     +', ')INIT', ')PROC', ')END'];
  it('needs a panel or a message', async () => {
    const d = new Driver();
    await d.enter('=7.2');
    expect(await d.enter()).toMatch(shown('Parameter missing'));
  });
  it('shows a panel again after Enter, until END, and keeps its variables', async () => {
    const d = new Driver();
    d.file('panels/P1.panel', ...panel);
    await d.enter('=7.2');
    await d.fill('PANEL NAME', 'P1');
    expect(await d.enter()).toMatch(shown('TEST PANEL'));
    expect(await d.enter('100')).toMatch(shown('TEST PANEL'));
    expect(await d.f(3)).toMatch(shown('PANEL NAME'));
    expect(await d.enter('=7.3')).toMatch(/AAA_+ +I +100/);
  });
  it('shows the error panel for a panel that does not exist, and goes on', async () => {
    const d = new Driver();
    await d.enter('=7.2');
    await d.fill('PANEL NAME', 'NOSUCH');
    expect(await d.enter()).toMatch(shown('DIALOG ERROR'));
    expect(d.text).toMatch(shown('Panel not found'));
    expect(await d.enter()).toMatch(shown('PANEL NAME'));
  });
  it('shows a message alone', async () => {
    const d = new Driver();
    d.file('panels/msgs/ABCX01.msg', "ABCX013 'SHORT ONE'", "'THE LONG TEXT'");
    await d.enter('=7.2');
    await d.fill('MESSAGE ID', 'ABCX013');
    expect(await d.enter()).toMatch(shown('SHORT ONE'));
    expect(await d.f(1)).toMatch(shown('THE LONG TEXT'));
  });
});

describe('7.3 variables', () => {
  /** Inserts a line and types a variable into it. The cursor is in the name of the new line after I. */
  const insert = async (d: Driver, name: string, pool: string, value: string): Promise<string> => {
    await d.send({ type: 'mouse', action: 'down', at: { row: 7, col: 1 } }, 'I', key('Enter'));
    return d.send(name, key('Tab'), pool, key('Tab'), value, key('Enter'));
  };
  it('changes nothing before END, and nothing with CANCEL', async () => {
    const d = new Driver();
    await d.enter('=7.3');
    expect(await insert(d, 'abc', 'f', 'x')).toMatch(/ABC_+ +I +x/);
    await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 14 } });
    await d.enter('CANCEL');
    expect(await d.enter('3')).not.toMatch(shown('ABC'));
    await insert(d, 'abc', 'f', 'x');
    await d.f(3);
    expect(await d.enter('3')).toMatch(/ABC_+ +I +x/);
  });
  it('stores the profile pool for the next start, and deletes from it', async () => {
    const d = new Driver();
    await d.enter('=7.3');
    await insert(d, 'KEEP', 'P', '日本語 é 😀');
    await d.f(3);
    expect(d.state.loadVariables()['KEEP']).toBe('日本語 é 😀');
    await d.enter('3');
    const row = d.lines.findIndex((l) => l.includes('KEEP'));
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 1 } }, 'D', key('Enter'));
    await d.f(3);
    expect(d.state.loadVariables()['KEEP']).toBeUndefined();
  });
  it('leaves nothing of a deleted profile variable for the next start', async () => {
    const d = new Driver();
    const restarted = (): Record<string, string> => new StateStore(join(d.dir, 'state')).loadVariables();
    await d.enter('=7.3');
    await insert(d, 'GONE', 'P', '1');
    await insert(d, 'ALSO', 'P', '2');
    await d.f(3);
    expect(restarted()).toMatchObject({ GONE: '1', ALSO: '2' });
    // Another editor stores a variable of its own meanwhile.
    const other = new StateStore(join(d.dir, 'state'));
    other.saveVariables({ ...other.loadVariables(), OTHER: '3' });
    await d.enter('3');
    const row = d.lines.findIndex((l) => l.includes('GONE'));
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 1 } }, 'D', key('Enter'));
    await d.f(3);
    expect(Object.keys(restarted()).sort()).toEqual(['ALSO', 'OTHER']);
    expect(await d.service('VERASE (ALSO) PROFILE')).toMatch(shown('Service rc = 0'));
    expect(restarted()).toEqual({ OTHER: '3' });
  });
  it('knows the same system variables as the services', async () => {
    const d = new Driver(30, 90);
    const text = await d.enter('=7.3');
    for (const [name, value] of [['ZDATE', '\\d\\d/\\d\\d/\\d\\d'], ['ZVERSION', '\\S+'], ['ZSCREEND', '30'], ['ZSCREENW', '90']] as const) {
      expect(text, name).toMatch(new RegExp(`${name}_* +S N +${value}`));
      expect(await d.service(`VGET ${name}`), name).toMatch(shown('Service rc = 0'));
    }
    expect(await d.enter('=7.3')).toMatch(/ZSCREENW_* +I +90/);
  });
  it('EXPAND shows the variable of the row with the cursor, also outside of the fields', async () => {
    const d = new Driver();
    d.state.settings.keys['2'] = 'EXPAND';
    await d.enter('=7.3');
    const row = d.lines.findIndex((l) => l.includes('ZTERM'));
    const next = /^ \S+ (\w+?)_* /.exec(d.lines[row + 1]!)?.[1];
    expect(next).toBeTruthy();
    // To the column A of the row, and from there to the next row.
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 20 } }, key('Left'), key('Left'), key('Down'));
    expect(d.app.render().cursor).toEqual({ row: row + 1, col: 18 });
    expect(await d.f(2)).toContain(`VARIABLE ${next}`);
    await d.f(3);
    // The rows with the hints belong to no variable.
    await d.send({ type: 'mouse', action: 'down', at: { row: 3, col: 5 } });
    expect(await d.f(2)).toMatch(shown('Cursor not on a value'));
  });
  it('cuts a long hexadecimal value after a whole character, and it can be read back', () => {
    const value = `\n${'日'.repeat(1000)}`;
    const { text, hex, cut } = fitValue(value);
    expect({ hex, cut }).toEqual({ hex: true, cut: true });
    expect(text.length).toBeLessThanOrEqual(2048);
    const back = readHex(text) ?? '';
    expect(back.length).toBeGreaterThan(300);
    expect(value.startsWith(back)).toBe(true);
    expect(fitValue('A\nB')).toEqual({ text: "X'410A42'", hex: true, cut: false });
    expect(fitValue('x'.repeat(3000))).toMatchObject({ hex: false, cut: true });
  });
  it('refuses a hexadecimal value without its last quote', async () => {
    const d = new Driver();
    d.state.saveVariables({ CONTROL1: 'A\nB' });
    const again = new Driver(24, 80, d.dir);
    await again.enter('=7.3');
    const row = again.lines.findIndex((l) => l.includes('CONTROL1'));
    expect(again.lines[row]).toContain("X'410A42'");
    await again.send({ type: 'mouse', action: 'down', at: { row, col: 28 } }, key('EraseEof'));
    expect(await again.f(3)).toMatch(shown('Invalid hex data'));
    expect(again.state.loadVariables()['CONTROL1']).toBe('A\nB');
  });
  it('refuses R, a count, a second row of one name, and a change of a system variable', async () => {
    const d = new Driver();
    await d.enter('=7.3');
    const at = { row: 7, col: 1 };
    await d.send({ type: 'mouse', action: 'down', at }, 'R', key('Enter'));
    expect(d.text).toMatch(shown('Invalid line command'));
    await d.send({ type: 'mouse', action: 'down', at }, key('EraseEof'), 'D3', key('Enter'));
    expect(d.text).toMatch(shown('Delete not allowed'));
    await d.send({ type: 'mouse', action: 'down', at }, key('EraseEof'));
    const row = d.lines.findIndex((l) => l.includes('ZUSER'));
    const before = d.lines[row];
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 20 } }, 'QQ', key('Enter'));
    expect(d.text).toMatch(shown('Non-modifiable variable'));
    expect(d.lines[row]).toBe(before);
    await insert(d, 'TWICE', 'S', '1');
    expect(await insert(d, 'TWICE', 'S', '2')).toMatch(shown('Duplicate variable'));
    expect(await d.f(3)).toMatch(shown('VARIABLE DISPLAY AND SET'));
  });
  it('shows and reads hexadecimal', () => {
    expect(showValue('A\nB')).toEqual({ text: "X'410A42'", hex: true });
    expect(showValue('日本')).toEqual({ text: '日本', hex: false });
    expect(readHex("X'410A42'")).toBe('A\nB');
    expect(readHex('plain')).toBeUndefined();
    for (const wrong of ["X'414'", "X'0G'", "X'01FF'"]) expect(() => readHex(wrong), wrong).toThrow('Invalid hex data');
  });
});

describe('7.6 services', () => {
  it('takes a call with and without ISPEXEC, and tells the return code', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(await d.service('VGET (ZUSER)')).toMatch(shown('Service rc = 0'));
    expect(await d.service('ispexec vget nosuch')).toMatch(shown('Service rc = 8'));
    expect(d.text).toMatch(shown('VGET (ZUSER)'));
  });
  it('refuses CONTROL and services of compiled programs', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(await d.service('CONTROL ERRORS RETURN')).toMatch(shown('CONTROL not allowed'));
    expect(await d.service('VDEFINE (A)')).toMatch(shown('Use VGET, VPUT or VERASE'));
  });
  it('copies a saved call with the cursor on it, and does not run it', async () => {
    const d = new Driver();
    await d.enter('7');
    await d.service('VGET FIRST');
    await d.service('VGET SECOND');
    const row = d.lines.findIndex((l) => l.includes('=> VGET FIRST'));
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 6 } }, key('Enter'));
    expect(d.text).toMatch(shown('Retrieved'));
    expect(d.lines[4]).toMatch(shown('VGET FIRST'));
  });
  it('retrieves a saved call when the cursor stands left of it, and runs nothing', async () => {
    const d = new Driver();
    await d.enter('7');
    await d.service('VGET FIRST');
    await d.service('VGET SECOND');
    const row = d.lines.findIndex((l) => l.includes('=> VGET FIRST'));
    // From the input line to the left, and then down over the arrows of the saved lines.
    const start = d.app.render().cursor;
    await d.send(key('Left'), ...Array.from({ length: row - start.row }, () => key('Down')));
    expect(d.app.render().cursor).toEqual({ row, col: start.col - 1 });
    expect(await d.send(key('Enter'))).toMatch(shown('Retrieved'));
    expect(d.lines[4]).toMatch(shown('VGET FIRST'));
    expect(d.lines.filter((l) => l.includes('VGET SECOND'))).toHaveLength(1);
    // A line without a call never runs the one in the input line.
    await d.send({ type: 'mouse', action: 'down', at: { row: row + 2, col: 1 } });
    expect(await d.send(key('Enter'))).toMatch(shown('Nothing saved here'));
  });
  it('refuses CONTROL also behind a second ISPEXEC', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(await d.service('ISPEXEC ISPEXEC CONTROL NONDISPL END')).toMatch(shown('CONTROL not allowed'));
  });
  it('keeps tables open between calls, and asks before they are lost', async () => {
    const d = new Driver();
    await d.enter('7');
    expect(await d.service('TBCREATE TELBOOK KEYS(LNAME)')).toMatch(shown('Service rc = 0'));
    expect(await d.service('TBTOP TELBOOK')).toMatch(shown('Service rc = 0'));
    await d.f(4);
    expect(await d.f(3)).toMatch(shown('TABLES NOT SAVED'));
    expect(await d.enter()).toMatch(shown('Enter YES or NO'));
    expect(await d.enter('NO')).not.toMatch(shown('DIALOG TEST PRIMARY'));
    // The lock is gone, so another visit can make it again.
    expect(await d.service('TBCREATE TELBOOK KEYS(LNAME)')).toMatch(shown('Service rc = 0'));
  });
});

describe('operands of SELECT', () => {
  it('reads values with parentheses and quotes', () => {
    expect(readSelect("CMD(%ABC (1 2) 'a) b') NEWAPPL(ISP)")).toEqual({ command: "%ABC (1 2) 'a) b'", newPool: true });
    expect(readSelect('PGM(ABC) PARM(1 2)')).toEqual({ program: 'ABC', parameters: '1 2', newPool: false });
    expect(readSelect('')).toBeUndefined();
  });
  it.each(['CMD(%A', 'CMD(%A) PGM(B)', 'NEWPOOL', 'CMD(%A) LANG(APL)', 'CMD(%A) PASSLIB', 'CMD(%A) FOO', 'CMD(%A) NEWAPPL(XY)', 'WSCMD(ls)', 'CMD()'])('refuses %s', (text) => {
    expect(() => readSelect(text)).toThrow();
  });
  it('takes only names of programs', () => {
    expect(programOf({ command: '%ABC one two' })).toEqual({ name: 'ABC', parameters: 'one two' });
    for (const command of ['/bin/sh', './x', 'a;b', '$(x)', '..\\x']) expect(() => programOf({ command }), command).toThrow('Program not found');
    for (const words of ['ISPEXEC', 'ISPEXEC ispexec', '']) expect(splitCall(`${words} display PANEL(x)`)).toEqual({ service: 'DISPLAY', operands: 'PANEL(x)' });
  });
});

describe('EditList', () => {
  const nav: Navigator = {
    keyCommand: (n) => ({ 3: 'END', 7: 'UP', 8: 'DOWN', 10: 'LEFT', 11: 'RIGHT' })[n] ?? '', command: async () => false,
    back: () => undefined, push: () => undefined, isTop: () => true, measuring: false, cropped: false, tooSmall: false,
  };
  const yes = (): boolean => true;
  const columns: readonly EditColumn<number>[] = [
    { id: 'name', heading: 'NAME', at: 8, width: 8, key: true, input: yes, upper: true, pad: '_' },
    { id: 'when', heading: 'WHEN', at: 26, width: 6, input: yes, upper: true },
    { id: 'function', heading: 'FUNCTION', at: 42, width: 8, input: yes, upper: true },
    { id: 'text', heading: 'TEXT', at: 60, width: 18, rest: true, input: yes, most: 2048 },
  ];
  const make = (names: readonly string[]): EditList<number> => new EditList<number>({
    title: 'LIST', topic: 'MENU', columns, rows: names.map((name, i) => new EditRow(i, { name, when: 'AFTER', function: 'F1', text: '日本語 text' })),
    blank: () => new EditRow(-1, { name: '' }), copy: (row) => new EditRow(-2, row.values), check: () => undefined, end: async () => undefined,
    commands: new Set(), command: async () => undefined,
  }, nav);
  const type = async (list: EditList<number>, index: number, text: string): Promise<void> => {
    list.rows[index]!.command.value = text;
    await list.handle({ type: 'key', key: 'Enter' });
  };
  const names = (list: EditList<number>): string[] => list.rows.map((r) => r.get('name'));

  it('fits every window, and the cursor is always in it', async () => {
    for (const rows of [4, 5, 8, 24, 60]) for (const cols of [20, 30, 40, 63, 80, 180]) {
      const list = make(['A', 'B', 'C', 'D', 'E', 'F']);
      for (const event of [undefined, 8, 11, 11, 11, 10, 7] as const) {
        if (event) await list.handle({ type: 'function', number: event });
        const frame = list.render(rows, cols);
        const size = `${rows}x${cols} after ${event}`;
        expect(frame.lines.length, size).toBe(rows);
        expect(frame.cursor.row, size).toBeLessThan(rows);
        expect(frame.cursor.col, size).toBeLessThan(cols);
        await list.handle({ type: 'key', key: 'Tab' });
      }
    }
  });
  it('reaches every column of a narrow window', async () => {
    const list = make(['A']);
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const text = frameText(list.render(10, 40)).join('\n');
      for (const heading of ['WHEN', 'FUNCTION', 'TEXT']) if (text.includes(heading)) seen.add(heading);
      await list.handle({ type: 'function', number: 11 });
    }
    expect([...seen].sort()).toEqual(['FUNCTION', 'TEXT', 'WHEN']);
  });
  it('inserts, repeats and deletes', async () => {
    const list = make(['A', 'B', 'C']);
    await type(list, 0, 'I2');
    expect(names(list)).toEqual(['A', '', '', 'B', 'C']);
    await type(list, 3, 'r');
    expect(names(list)).toEqual(['A', '', '', 'B', 'B', 'C']);
    await type(list, 1, 'D99');
    expect(names(list)).toEqual(['A']);
    await type(list, 0, 'D');
    expect(names(list)).toEqual(['']);
  });
  it('can be filled with empty rows, and can be without line commands', () => {
    const row = new EditRow(0, { name: 'A', when: '', function: '', text: '' });
    const common = {
      title: 'LIST', topic: 'MENU', rows: [row], blank: () => new EditRow(-1, { name: '' }), check: () => undefined, end: async () => undefined,
      commands: new Set<string>(), command: async () => undefined,
    };
    const filled = new EditList<number>({ ...common, columns, fill: true }, nav);
    const text = frameText(filled.render(12, 80));
    expect(text.filter((l) => l.startsWith(" ''''"))).toHaveLength(9);
    expect(text[0]).toMatch(shown('ROW 1 OF 1'));
    const list = new EditList<number>({ ...common, rows: [], columns: columns.map(({ id, heading, at, width }) => ({ id, heading, at, width })), lineCommands: false }, nav);
    expect(frameText(list.render(12, 80)).join('\n')).not.toContain("''''");
    expect(list.rows).toEqual([]);
  });
  it('deletes nothing when another line command is in the range', async () => {
    const list = make(['A', 'B', 'C']);
    list.rows[1]!.command.value = 'I';
    await type(list, 0, 'D3');
    expect(names(list)).toEqual(['A', 'B', 'C']);
    expect(list.message?.short).toBe('Command conflict');
    expect(list.focused?.row).toBe(list.rows[1]);
  });
});
