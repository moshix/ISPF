/** Options 4, 5, 7 and 8 of Dialog Test. All programs are CLISTs, so no Regina is needed. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { findRegina } from '@ispf/macro';
import { App } from '@ispf/panels';

// Many steps, and each one at a breakpoint waits a little.
vi.setConfig({ testTimeout: 30_000 });

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
/** A text on the screen, where short messages are in capitals. */
const shown = (text: string): RegExp => new RegExp(text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i');
const click = (row: number, col: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col } });

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-dtest2-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  exited = false;
  private changed = 0;
  readonly app: App;
  constructor(rows = 24, cols = 80) {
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
      onChange: () => void this.changed++, onExit: () => void (this.exited = true),
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  file(name: string, ...lines: string[]): void { writeFileSync(join(this.dir, name), `${lines.join('\n')}\n`); }
  /** The editor is busy too while a program waits, so then 200 ms without a change have to do. */
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 8 : 1); ) {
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
    return text.startsWith('=') ? this.command(text) : this.send(...(text ? [text] : []), key('Enter'));
  }
  async f(number: number): Promise<string> { return this.send({ type: 'function', number }); }
  /** A command on the command line, wherever the cursor is. */
  async command(text: string): Promise<string> {
    // In a split window the lower screen is the active one, so its command line is the last.
    const row = this.lines.reduce((last, l, i) => (/^ (COMMAND|OPTION ) ===>/.test(l) ? i : last), 1);
    return this.send(click(row, 14), key('EraseEof'), text, key('Enter'));
  }
  async fill(label: string, text: string): Promise<string> {
    // A message in the title row can have the same words.
    const row = this.lines.findIndex((l) => l.includes(label) && l.indexOf('===>', l.indexOf(label)) > 0);
    expect(row, `${label} in\n${this.text}`).toBeGreaterThan(0);
    const col = this.lines[row]!.indexOf('===>', this.lines[row]!.indexOf(label)) + 5;
    return this.send(click(row, col), key('EraseEof'), text);
  }
  row(text: string): number {
    const row = this.lines.findIndex((l) => l.includes(text));
    expect(row, `${text} in\n${this.text}`).toBeGreaterThanOrEqual(0);
    return row;
  }
  async service(text: string): Promise<string> {
    await this.command('=7.6');
    return this.send(key('EraseEof'), text, key('Enter'));
  }
  /** Starts a CLIST. When it reaches a breakpoint, this comes back with that panel. */
  async run(name: string): Promise<string> { return this.service(`SELECT CMD(%${name})`); }
  /** Types values into the first row of a list, from its first field after the line command. */
  async row1(option: string, ...values: string[]): Promise<string> {
    await this.command(option);
    await this.send(click(1, 14), key('Tab'), key('Tab'));
    for (const [i, value] of values.entries()) await this.send(...(i ? [key('Tab')] : []), key('EraseEof'), value);
    return this.text;
  }
  async breakpoint(service: string, when = '', program = ''): Promise<void> {
    await this.row1('=7.8', service, when, program);
    expect(await this.f(3)).toMatch(shown('PRIMARY OPTION MENU'));
  }
  /** The table of the specification: ADAMS, BAKER, CLARK, on the disk and closed. */
  async telbook(): Promise<void> {
    this.file('clist/MAKE.clist', 'PROC 0', 'ISPEXEC TBCREATE TELBOOK KEYS(LNAME) NAMES(FNAME PHONE) REPLACE',
      ...['ADAMS JOE 1', 'BAKER ANN 2', 'CLARK TOM 3'].flatMap((line) => {
        const [last, first, phone] = line.split(' ');
        return [`SET LNAME = ${last}`, `SET FNAME = ${first}`, `SET PHONE = ${phone}`, 'ISPEXEC TBADD TELBOOK'];
      }), 'ISPEXEC TBCLOSE TELBOOK', 'EXIT CODE(&LASTCC)');
    await this.enter('7');
    expect(await this.run('MAKE')).toMatch(shown('Service rc = 0'));
  }
  /** Fills in the panel of option 4 and gives the screen after Enter. */
  async tables(option: string, fields: { readonly open?: string; readonly row?: string; readonly search?: readonly [string, string] } = {}): Promise<string> {
    if (!this.lines[0]?.includes('  TABLES  ')) await this.command('=7.4');
    await this.fill('TABLE NAME', 'TELBOOK');
    if (fields.open !== undefined) await this.fill('OPEN TABLES', fields.open);
    if (fields.row !== undefined) await this.fill('BY ROW NUMBER', fields.row);
    if (fields.search) {
      const at = this.row('BY VARIABLE') + 1;
      await this.send(click(at, 5), key('EraseEof'), fields.search[0], key('Tab'), key('EraseEof'), fields.search[1]);
    }
    return this.command(option);
  }
  get tableFile(): string { return readFileSync(join(this.dir, 'tables', 'TELBOOK.ispt'), 'utf8'); }
  get lines(): string[] { return frameText(this.app.render()); }
  get text(): string { return this.lines.join('\n'); }
}

// ----------------------------------------------------------------- option 4

describe('7.4 tables', () => {
  it('needs an option, a name and an open table', async () => {
    const d = new Driver();
    await d.telbook();
    expect(await d.command('=7.4')).toMatch(shown('ROW IDENTIFICATION'));
    expect(await d.enter()).toMatch(shown('Enter option'));
    expect(await d.command('9')).toMatch(shown('Invalid option'));
    expect(await d.command('1')).toMatch(shown('Enter table name'));
    expect(await d.tables('1', { row: '1' })).toMatch(shown('Table is not open'));
    expect(await d.tables('1', { open: 'MAYBE' })).toMatch(shown('Enter WRITE or NOWRITE'));
  });
  it('shows a row without a line command field, and goes to the next one', async () => {
    const d = new Driver();
    await d.telbook();
    const text = await d.tables('1', { open: 'NOWRITE', row: '1' });
    expect(text).toMatch(shown('DISPLAY ROW  TABLE TELBOOK  ROW 1'));
    expect(text).toMatch(/LNAME +K +ADAMS/);
    expect(text).toMatch(/FNAME +N +JOE/);
    expect(text).not.toMatch(shown("''''"));
    expect(await d.command('NEXT')).toMatch(/ROW 2[^]*BAKER/);
    await d.command('NEXT');
    expect(await d.command('NEXT')).toMatch(shown('End of table'));
    expect(await d.command('LOCATE PH*')).toMatch(shown("'PH*' found"));
    await d.command('PREV');
    await d.f(3);
    expect(d.lines[d.row('CURRENT ROW')]).toMatch(/: +2/);
  });
  it.each([['9', '1', 'Row exceeds table size'], ['0', '1', 'Row number invalid'], ['TOP', '1', 'Top is not valid'], ['X', '1', 'Invalid row identity'], ['*', '1', 'Table is at top'], ['*', '4', 'Use TOP'], ['', '1', 'Row not identified']])('refuses the row %j for option %s', async (row, option, message) => {
    const d = new Driver();
    await d.telbook();
    expect(await d.tables(option, { open: 'NOWRITE', row })).toMatch(shown(message));
  });
  it('searches from the row after the current one, and then from the top', async () => {
    const d = new Driver();
    await d.telbook();
    expect(await d.tables('1', { open: 'NOWRITE', row: '', search: ['LNAME', 'B*'] })).toMatch(/ROW 2[^]*BAKER/);
    await d.f(3);
    expect(await d.command('1')).toMatch(shown('Row not found'));
    expect(d.lines[d.row('CURRENT ROW')]).toMatch(shown('TOP'));
    expect(await d.command('1')).toMatch(shown('BAKER'));
  });
  it('asks before it deletes a row', async () => {
    const d = new Driver();
    await d.telbook();
    expect(await d.tables('2', { open: 'WRITE', row: '2' })).toMatch(shown('CONFIRM DELETE'));
    expect(await d.f(3)).toMatch(shown('Row not deleted'));
    expect(await d.command('2')).toMatch(shown('CONFIRM DELETE'));
    expect(await d.enter()).toMatch(shown('Row 2 deleted'));
    expect(d.lines[d.row('CURRENT ROW')]).toMatch(/: +1/);
  });
  it('changes a value, adds a variable to one row only, and protects names and keys', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('3', { open: 'WRITE', row: '2' });
    const at = (name: string): number => d.row(`${name}___`.slice(0, 8));
    await d.send(click(at('FNAME'), 7), 'OTHER', key('Enter'));
    expect(d.text).toMatch(shown('Key/name not modifiable'));
    expect(d.text).toMatch(shown('FNAME___'));
    await d.send(click(at('LNAME'), 1), 'D', key('Enter'));
    expect(d.text).toMatch(shown('Key/name protected'));
    await d.send(click(at('LNAME'), 1), key('EraseEof'), click(at('LNAME'), 23), key('EraseEof'), 'ADAMS');
    expect(await d.f(3)).toMatch(shown('Keys are not unique'));
    await d.send(click(at('LNAME'), 23), key('EraseEof'), 'BAKER', click(at('PHONE'), 1), 'I', key('Enter'));
    await d.send('EMAIL', key('Tab'), '日本語@x');
    expect(await d.f(3)).toMatch(shown('Row modified'));
    expect(await d.command('1')).toMatch(/EMAIL +S +日本語@x/);
    expect(await d.command('PREV')).not.toMatch(shown('EMAIL'));
  });
  it('drops all with CANCEL', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('3', { open: 'WRITE', row: '1' });
    await d.send(click(d.row('FNAME'), 23), key('EraseEof'), 'WRONG');
    expect(await d.command('CANCEL')).toMatch(shown('Operation canceled'));
    expect(await d.command('1')).toMatch(shown('JOE'));
  });
  it('lets the last of two lines with one name win', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('3', { open: 'WRITE', row: '1' });
    await d.send(click(d.row('PHONE'), 1), 'I2', key('Enter'));
    const at = d.row('PHONE');
    await d.send(click(at + 1, 7), 'NOTE', key('Tab'), 'first', click(at + 2, 7), 'NOTE', key('Tab'), 'second');
    await d.f(3);
    const text = await d.command('1');
    expect(text).toMatch(/NOTE +S +second/);
    expect(text).not.toContain('first');
  });
  it('adds a row, but an empty one only after a question', async () => {
    const d = new Driver();
    await d.telbook();
    expect(await d.tables('4', { open: 'WRITE', row: 'BOTTOM' })).toMatch(shown('AFTER ROW 3'));
    expect(await d.f(3)).toMatch(shown('CONFIRM EMPTY ROW'));
    expect(await d.f(3)).toMatch(shown('Row not added'));
    await d.send(click(d.row('LNAME'), 23), 'ADAMS');
    expect(await d.f(3)).toMatch(shown('Keys are not unique'));
    await d.send(click(d.row('LNAME'), 23), key('EraseEof'), 'DAVIS');
    expect(await d.f(3)).toMatch(shown('Row added'));
    expect(d.lines[d.row('CURRENT ROW')]).toMatch(/: +4/);
    expect(await d.tables('4', { row: 'TOP' })).toMatch(shown('AFTER TOP'));
    expect(await d.command('CANCEL')).toMatch(shown('Row not added'));
  });
  it('shows the structure and the status, also of a closed table', async () => {
    const d = new Driver();
    await d.telbook();
    expect(await d.tables('6')).toMatch(/STATUS FOR THIS SCREEN +: NOT OPEN/);
    expect(d.text).toMatch(/CURRENT ROW COUNT +: 3/);
    await d.f(3);
    const text = await d.tables('5', { open: 'NOWRITE' });
    expect(text).toMatch(/NUMBER OF NAMES: +2/);
    expect(text).toMatch(/LNAME +KEY/);
    expect(text).not.toMatch(shown("''''"));
    await d.f(3);
    expect(await d.command('6')).toMatch(/OPEN OPTION +: NOWRITE/);
    await d.f(3);
    await d.fill('TABLE NAME', 'NOSUCH');
    expect(await d.command('6')).toMatch(shown('Table not found'));
  });

  const change = async (d: Driver): Promise<void> => {
    await d.telbook();
    await d.tables('3', { open: 'WRITE', row: '1' });
    await d.send(click(d.row('FNAME'), 23), key('EraseEof'), 'CHANGED');
    await d.f(3);
  };
  it('saves a changed table after SAVE', async () => {
    const d = new Driver();
    await change(d);
    expect(await d.f(3)).toMatch(shown('SAVE CHANGED TABLES'));
    expect(await d.enter()).toMatch(shown('Enter SAVE or DISCARD'));
    expect(await d.f(3)).toMatch(shown('ROW IDENTIFICATION'));
    await d.f(3);
    expect(await d.enter('SAVE')).toMatch(shown('Table TELBOOK closed'));
    expect(d.tableFile).toContain('CHANGED');
  });
  it('leaves the file alone after DISCARD, and asks also for RETURN and a jump', async () => {
    for (const way of ['RETURN', '=7.3', '=1']) {
      const d = new Driver();
      await change(d);
      expect(await d.command(way), way).toMatch(shown('SAVE CHANGED TABLES'));
      const after = await d.enter('DISCARD');
      expect(after, way).toMatch(shown({ RETURN: 'DIALOG TEST PRIMARY', '=7.3': 'VARIABLE DISPLAY AND SET', '=1': 'BROWSE' }[way]!));
      expect(d.tableFile).not.toContain('CHANGED');
    }
  });
  it('writes over a file that has changed only after REPLACE', async () => {
    const d = new Driver();
    await change(d);
    const file = join(d.dir, 'tables', 'TELBOOK.ispt');
    const other = d.tableFile.replace('CLARK', 'OTHER');
    writeFileSync(file, other);
    await d.f(3);
    expect(await d.enter('SAVE')).toMatch(shown('Table changed on disk'));
    expect(d.tableFile).toBe(other);
    await d.send(key('EraseEof'));
    expect(await d.enter('REPLACE')).toMatch(shown('Table TELBOOK closed'));
    expect(d.tableFile).toContain('CHANGED');
  });
  it('asks nothing for NOWRITE, and does not close what a service has opened', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('2', { open: 'NOWRITE', row: '1' });
    await d.enter();
    expect(await d.f(3)).toMatch(shown('Table TELBOOK closed'));
    await d.service('TBOPEN TELBOOK NOWRITE');
    await d.tables('1', { row: '1' });
    await d.f(3);
    await d.f(3);
    expect(await d.service('TBTOP TELBOOK')).toMatch(shown('Service rc = 0'));
  });
  it('asks nothing when a row was left without a change', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('3', { open: 'WRITE', row: '1' });
    expect(await d.f(3)).toMatch(shown('Row not changed'));
    expect(await d.f(3)).toMatch(shown('Table TELBOOK closed'));
  });
  it('can be left, and writes nothing, when the file of an unchanged table is newer now', async () => {
    const d = new Driver();
    await d.telbook();
    await d.tables('1', { open: 'WRITE', row: '1' });
    await d.f(3);
    const newer = d.tableFile.replace('CLARK', 'NEWER');
    writeFileSync(join(d.dir, 'tables', 'TELBOOK.ispt'), newer);
    expect(await d.f(3)).toMatch(shown('Table TELBOOK closed'));
    expect(d.tableFile).toBe(newer);
  });
  it('does not put old values over those of another screen', async () => {
    const d = new Driver();
    await d.telbook();
    d.file('clist/OTHER.clist', 'PROC 0', 'ISPEXEC TBOPEN TELBOOK WRITE SHARE', 'SET LNAME = ADAMS', 'ISPEXEC TBGET TELBOOK', 'SET PHONE = 999', 'ISPEXEC TBPUT TELBOOK', 'EXIT CODE(&LASTCC)');
    await d.service('TBOPEN TELBOOK WRITE SHARE');
    await d.tables('3', { row: '1' });
    await d.command('START');
    await d.enter('7');
    expect(await d.run('OTHER')).toMatch(shown('Service rc = 0'));
    await d.f(9);
    await d.send(click(d.row('FNAME'), 23), key('EraseEof'), 'MINE');
    expect(await d.f(3)).toMatch(shown('Row was changed meanwhile'));
    await d.command('CANCEL');
    expect(await d.command('1')).toMatch(/JOE[^]*999/);
  });
  it('can be used in windows of every size', async () => {
    for (const [rows, cols] of [[8, 40], [12, 60], [24, 180], [60, 80]] as const) {
      const d = new Driver();
      await d.telbook();
      await d.tables('3', { open: 'NOWRITE', row: '1' });
      d.app.resize(rows, cols);
      expect(d.lines, `${rows}x${cols}`).toHaveLength(rows);
      expect(d.text).toMatch(shown('LNAME'));
      await d.command('CANCEL');
      expect(d.lines).toHaveLength(rows);
    }
  });
});

// ------------------------------------------------------------ options 5 and 7

describe('7.5 log and 7.7 traces', () => {
  it('has nothing to show at first', async () => {
    expect(await new Driver().enter('=7.5')).toMatch(shown('Log data set empty'));
  });
  it('shows what the LOG service wrote', async () => {
    const d = new Driver();
    d.file('panels/msgs/ABCX01.msg', "ABCX013 'SHORT ONE'", "'THE LONG TEXT'");
    await d.enter('7');
    expect(await d.service('LOG MSG(ABCX013)')).toMatch(shown('Service rc = 0'));
    expect(await d.command('=7.5')).toMatch(/SHORT ONE +- THE LONG TEXT/);
    expect(await d.f(3)).toMatch(shown('DIALOG TEST PRIMARY'));
  });
  it('writes nothing for the first definition, which is not active', async () => {
    const d = new Driver();
    expect(await d.enter('=7.7.1')).toMatch(/ALL_+ +NO/);
    await d.f(3);
    await d.service('VGET ZUSER');
    expect(await d.command('=7.5')).toMatch(shown('Log data set empty'));
  });
  it('traces the services of a program and of the user', async () => {
    const d = new Driver(60, 132);
    d.file('clist/TWO.clist', 'PROC 0', 'SET X = 5', 'ISPEXEC VPUT (X) SHARED', 'ISPEXEC VGET (X) SHARED');
    await d.enter('7');
    await d.row1('=7.7.1', 'ALL', 'YES', 'VPUT SELECT');
    await d.f(3);
    await d.run('TWO');
    const text = await d.command('=7.5');
    expect(text).toMatch(/SELECT\.\. BEGIN\.\.\. TEST/);
    expect(text).toMatch(shown('FUNCTION(TWO)'));
    expect(text).toMatch(/VPUT\.\.\.\. END\.\.\.\.\. +- ISPEXEC VPUT/);
    expect(text).not.toMatch(/VGET\.\.\.\. BEGIN/);
  });
  it('traces variables, and hides those of fields that are not shown', async () => {
    const d = new Driver(60, 132);
    d.file('panels/LOGON.panel', ')ATTR', ' # TYPE(INPUT) INTENS(NON)', ')BODY', '%PASSWORD ===>#PW      +', ')INIT', ')PROC', ')END');
    d.file('clist/ASK.clist', 'PROC 0', 'SET PW = OLDPASS', 'SET X = SHOWN', 'ISPEXEC DISPLAY PANEL(LOGON)', 'ISPEXEC VPUT (PW X) SHARED');
    await d.enter('7');
    await d.row1('=7.7.2', 'ALL', '', '', '', 'YES');
    await d.f(3);
    await d.run('ASK');
    await d.send(key('EraseEof'), 'NEWPASS', key('Enter'));
    const text = await d.command('=7.5');
    expect(text).toMatch(shown('VALUE(********)'));
    expect(text).toMatch(shown('VALUE(SHOWN)'));
    expect(text).not.toMatch(/OLDPASS|NEWPASS/);
  });
  it('hides the fields of a table display too', async () => {
    const d = new Driver(60, 132);
    d.file('panels/LIST.panel', ')ATTR', ' # TYPE(INPUT) INTENS(NON)', ' @ TYPE(OUTPUT)', ')BODY', '%COMMAND ===>_ZCMD         +', ')MODEL', '@K       #SECRET  +', ')INIT', ')PROC', ')END');
    d.file('clist/SHOW.clist', 'PROC 0', 'ISPEXEC TBCREATE SEC KEYS(K) NAMES(SECRET) NOWRITE', 'SET K = A', 'SET SECRET = HIDDENTEXT', 'ISPEXEC TBADD SEC', 'ISPEXEC TBTOP SEC', 'ISPEXEC TBDISPL SEC PANEL(LIST)', 'ISPEXEC TBEND SEC');
    await d.enter('7');
    // Only TBDISPL is watched here: before it nobody knows that the field is hidden.
    await d.breakpoint('TBDISPL', 'BEFORE');
    await d.run('SHOW');
    await d.row1('=7.7.2', 'ALL', '', '', '', 'YES');
    await d.f(3);
    // RETURN goes from the menu of the traces to the breakpoint.
    expect(await d.f(4)).toMatch(shown('BEFORE TBDISPL'));
    await d.command('G');
    await d.f(3);
    const text = await d.command('=7.5');
    expect(text).toMatch(shown('SECRET'));
    expect(text).not.toMatch(shown('HIDDENTEXT'));
  });
  it.each([
    ['=7.7.1', ['ALL', 'MAY'], 'Invalid active status'], ['=7.7.1', ['A B', ''], 'Invalid function name'], ['=7.7.1', ['ALL', '', 'NOSUCH'], 'Invalid service name'], ['=7.7.1', ['', 'YES'], 'Function name required'],
    ['=7.7.2', ['1X'], 'Invalid variable syntax'], ['=7.7.2', ['X', 'Q'], 'Invalid pool specified'], ['=7.7.2', ['X', 'S', 'SET'], 'Invalid operation'], ['=7.7.2', ['', 'S'], 'Variable name required'],
  ])('refuses in %s %j', async (option, values, message) => {
    const d = new Driver();
    expect(await d.row1(option, ...values).then(() => d.enter())).toMatch(shown(message));
    // CANCEL leaves all the same, and the old definitions stay.
    await d.command('CANCEL');
    expect(await d.command(option)).toMatch(/ALL_+/);
  });
});

// ----------------------------------------------------------------- option 8

const SHARE = ['PROC 0', 'SET X = 1', 'ISPEXEC VPUT (X) SHARED', 'SET RC = &LASTCC', 'ISPEXEC VGET (X) SHARED', 'WRITE X=&X RC=&RC', 'EXIT CODE(&RC)'];

describe('7.8 breakpoints: the definitions', () => {
  it.each([[['NOSUCH'], 'Invalid service name'], [['VPUT', 'LATER'], 'Invalid WHEN condition'], [['', 'BEFORE'], 'Service name not entered'], [['VPUT', '', 'A B'], 'Invalid function name'], [['VPUT', '', '', 'MAY'], 'Invalid active status']])('refuses %j', async (values, message) => {
    const d = new Driver();
    await d.row1('=7.8', ...values);
    expect(await d.enter()).toMatch(shown(message));
    expect(await d.command('QUAL')).not.toMatch(shown('QUALIFICATION PARAMETER VALUES'));
    expect(await d.command('CANCEL')).toMatch(shown('DIALOG TEST PRIMARY'));
  });
  it('makes long words of the short ones, and shows the qualification with QUAL', async () => {
    const d = new Driver();
    await d.row1('=7.8', 'display', 'b');
    expect(await d.enter()).toMatch(/DISPLAY_ +BEFORE +_+ +YES/);
    expect(await d.command('QUAL')).toMatch(shown('QUALIFICATION PARAMETER VALUES'));
    await d.send(click(d.row('DISPLAY_'), 35), 'MSG abc');
    expect(await d.command('RESUME')).toMatch(shown('*QUAL*'));
    expect(await d.command('QUAL 1')).toMatch(shown('Too many parameters'));
    await d.f(3);
    await d.command('8');
    expect(await d.command('QUAL')).toMatch(shown('MSG abc'));
  });
  it('fills the window with empty lines, which are no definitions', async () => {
    const d = new Driver(50, 100);
    const text = await d.enter('=7.8');
    expect(text.split('\n').filter((l) => l.startsWith(" ''''")).length).toBeGreaterThan(30);
    expect(d.lines[0]).toMatch(shown('0 OF 0'));
  });
});

describe('a program that waits at a breakpoint', () => {
  it('stops before and after the service, and goes on with G', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT');
    expect(await d.run('F1')).toMatch(shown('BREAKPOINT PRIMARY OPTION MENU - BEFORE VPUT'));
    expect(d.text).toMatch(shown('FUNCTION: F1'));
    expect(d.text).toMatch(shown('ISPEXEC VPUT (X) SHARED'));
    expect(d.text).not.toMatch(shown('RETURN CODE ===>'));
    expect(await d.command('G')).toMatch(shown('AFTER VPUT'));
    expect(d.lines[d.row('RETURN CODE ===>')]).toMatch(shown('0'));
    expect(await d.command('GO')).toMatch(shown('X=1 RC=0'));
  });
  it('gives the program a changed return code', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'AFTER');
    await d.run('F1');
    await d.fill('RETURN CODE', 'ABC');
    expect(await d.command('G')).toMatch(shown('Invalid return code'));
    await d.fill('RETURN CODE', '4');
    expect(await d.command('G')).toMatch(shown('X=1 RC=4'));
  });
  it('accepts a very large return code that the user did not touch', async () => {
    const d = new Driver();
    d.file('clist/BIG.clist', 'ISREDIT MACRO', 'EXIT CODE(1234567)');
    d.file('clist/F1.clist', 'ISREDIT MACRO', 'ISPEXEC CONTROL ERRORS RETURN', 'ISREDIT BIG', 'WRITE RC=&LASTCC');
    await d.enter('7');
    await d.breakpoint('ISREDIT', 'AFTER');
    await d.run('F1');
    // First ISREDIT MACRO of each of the two, and then the call.
    let text = d.text;
    for (let i = 0; i < 3 && text.includes('BREAKPOINT PRIMARY'); i++) text = await d.command('G');
    expect(text).toMatch(shown('RC=1234567'));
  });
  it('knows a CLIST that another one calls by its own name', async () => {
    const d = new Driver();
    d.file('clist/OUTER.clist', 'PROC 0', 'ISPEXEC VGET (ZUSER)', '%INNER', 'WRITE END');
    d.file('clist/INNER.clist', 'PROC 0', 'ISPEXEC VGET (ZTIME)');
    await d.enter('7');
    await d.breakpoint('VGET', 'BEFORE', 'INNER');
    expect(await d.run('OUTER')).toMatch(shown('FUNCTION: INNER'));
    expect(d.text).toMatch(shown('ZTIME'));
    expect(await d.command('G')).toMatch(shown('END'));
  });
  it('lists all variables of a CLIST, also those that no service has used', async () => {
    const d = new Driver(40, 80);
    d.file('clist/F1.clist', 'PROC 1 PARM', 'SET UNUSED = &STR(IN NO SERVICE)', 'ISPEXEC VGET (ZUSER)');
    await d.enter('7');
    await d.breakpoint('VGET', 'BEFORE');
    await d.service('SELECT CMD(%F1 ABC)');
    const text = await d.command('=7.3');
    expect(text).toMatch(/UNUSED_+ +[A-Z ]*IN NO SERVICE/);
    expect(text).toMatch(/PARM_+ +[A-Z ]*ABC/);
    expect(text).not.toMatch(shown('LASTCC'));
    await d.f(3);
    await d.command('G');
  });
  it.skipIf(!existsSync(helper) || !findRegina(''))('lists all variables of a REXX program, of its PROCEDURE only and without stems', async () => {
    const d = new Driver(40, 80);
    d.file('rexx/R1.rexx', '/* REXX */', 'outside = 1', 'call inner', 'exit', 'inner: procedure', "unused = 'IN NO SERVICE'; stem.1 = 'STEMVALUE'; averylongname = 'LONGVALUE'",
      "address ispexec 'VGET (ZUSER)'", 'return');
    await d.enter('7');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('R1');
    // Twice, because the enumeration of Regina has a state.
    for (let i = 0; i < 2; i++) {
      const text = await d.command('=7.3');
      expect(text).toMatch(/UNUSED_+ +[A-Z ]*IN NO SERVICE/);
      expect(text).not.toMatch(/OUTSIDE|STEMVALUE|LONGVALUE/);
      await d.f(3);
    }
    expect(await d.command('G')).toMatch(shown('Service rc = 0'));
  });
  it('keeps the rows that the user has selected in the program when option 6 shows the table', async () => {
    const d = new Driver();
    await d.telbook();
    d.file('panels/LIST.panel', ')ATTR', ' # TYPE(INPUT) CAPS(ON)', ' @ TYPE(OUTPUT)', ')BODY', '%THE LIST', '%COMMAND ===>#ZCMD         +', ')MODEL', '#Z+@LNAME   +', ')INIT', " .ZVARS = '(SEL)'", ')PROC', ')END');
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC TBOPEN TELBOOK NOWRITE', 'ISPEXEC TBDISPL TELBOOK PANEL(LIST)', 'SET A = &LNAME', 'ISPEXEC VGET (ZUSER)', 'ISPEXEC TBDISPL TELBOOK', 'WRITE GOT &A &LNAME', 'ISPEXEC TBCLOSE TELBOOK');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('F1');
    await d.send(click(d.row('ADAMS'), 1), 'S', click(d.row('CLARK'), 1), 'S', key('Enter'));
    expect(d.text).toMatch(shown('BEFORE VGET'));
    expect(await d.service('TBDISPL TELBOOK PANEL(LIST)')).toMatch(shown('THE LIST'));
    await d.f(3);
    await d.f(4);
    expect(await d.command('G')).toMatch(shown('GOT ADAMS CLARK'));
  });
  it('stops only for the return code of Rnn', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC VGET (ZUSER)', 'ISPEXEC VGET (NOSUCH)', 'WRITE END');
    await d.enter('7');
    await d.breakpoint('VGET', 'R8');
    expect(await d.run('F1')).toMatch(shown('NOSUCH'));
    expect(await d.command('G')).toMatch(shown('END'));
  });
  it('works with the variables of the program, and gives it a changed one', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    // A service at the breakpoint changes the variable of the program, before VPUT reads it.
    await d.service('VGET ZUSER');
    await d.command('=7.3');
    expect(d.text).toMatch(/ZUSER_+ +I/);
    await d.f(3);
    await d.command('=7.6');
    expect(await d.f(4)).toMatch(shown('BEFORE VPUT'));
    expect(await d.command('G')).toMatch(shown('X=1 RC=0'));
  });
  it('shows a variable that was changed at a stop after the service to the program', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', 'PROC 0', 'SET X = OLD', 'ISPEXEC VPUT (X) SHARED', 'WRITE X=&X');
    await d.enter('7');
    await d.breakpoint('VPUT', 'AFTER');
    await d.run('F1');
    await d.command('=7.3');
    const row = d.lines.findIndex((l) => /^.{5,8}X_+ +I /.test(l));
    expect(row).toBeGreaterThan(0);
    await d.send(click(row, d.lines[row]!.indexOf('OLD')), key('EraseEof'), 'NEW');
    expect(await d.f(3)).toMatch(shown('AFTER VPUT'));
    expect(await d.command('G')).toMatch(shown('X=NEW'));
  });
  it('does not change variables when option 4 shows a row', async () => {
    const d = new Driver();
    await d.telbook();
    d.file('clist/F1.clist', 'PROC 0', 'SET LNAME = ZZZ', 'ISPEXEC TBOPEN TELBOOK NOWRITE', 'WRITE LNAME=&LNAME');
    await d.breakpoint('TBOPEN', 'AFTER');
    await d.run('F1');
    expect(await d.tables('1', { row: '1' })).toMatch(shown('ADAMS'));
    await d.f(4);
    expect(await d.command('G')).toMatch(shown('LNAME=ZZZ'));
  });
  it('keeps a message of SETMSG for the next panel of the program', async () => {
    const d = new Driver();
    d.file('panels/P1.panel', ')BODY', '%THE PANEL ===>_A   +', ')END');
    d.file('panels/P2.panel', ')BODY', '%ANOTHER ===>_B   +', ')END');
    d.file('panels/msgs/ABCX01.msg', "ABCX013 'WAITING ONE'", "'LONG'");
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC SETMSG MSG(ABCX013)', 'ISPEXEC DISPLAY PANEL(P1)');
    await d.enter('7');
    await d.breakpoint('DISPLAY', 'BEFORE');
    await d.run('F1');
    expect(await d.service('DISPLAY PANEL(P2)')).toMatch(/ANOTHER/);
    expect(d.text).not.toMatch(shown('WAITING ONE'));
    await d.f(3);
    await d.f(4);
    expect(await d.command('G')).toMatch(/THE PANEL ===> .*WAITING ONE/);
    await d.f(3);
  });
  it('cannot be left with END, RETURN or a jump', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    expect(await d.f(3)).toMatch(shown('END has no effect'));
    expect(await d.f(4)).toMatch(shown('RETURN has no effect'));
    expect(await d.command('=2')).toMatch(shown('BEFORE VPUT'));
    await d.command('3');
    expect(await d.command('=1')).toMatch(shown('BEFORE VPUT'));
    expect(d.text).toMatch(shown('Jump has no effect'));
    expect(await d.command('G')).toMatch(shown('RC=0'));
  });
  it('shows a long call in parts', async () => {
    const d = new Driver();
    const names = Array.from({ length: 30 }, (_, i) => `NAME${i}`);
    d.file('clist/F1.clist', 'PROC 0', `ISPEXEC VGET (${names.join(' ')})`);
    await d.enter('7');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('F1');
    expect(d.text).not.toMatch(shown('NAME29'));
    for (let i = 0; i < 6; i++) await d.f(11);
    expect(d.text).toMatch(shown('NAME29'));
    expect(await d.command('EXPAND')).toMatch(/NAME0[^]*NAME29/);
  });

  it('cancels the program and Dialog Test after one question, and saves no table', async () => {
    const d = new Driver();
    await d.telbook();
    const before = d.tableFile;
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC CONTROL ERRORS RETURN', 'ISPEXEC TBOPEN TELBOOK WRITE', 'SET LNAME = ADAMS', 'ISPEXEC TBDELETE TELBOOK', 'ISPEXEC VGET (ZUSER)', 'WRITE STILL HERE');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('F1');
    expect(await d.command('C')).toMatch(shown('Cancel the suspended dialog'));
    expect(await d.enter('NO')).toMatch(shown('BEFORE VGET'));
    await d.command('=X');
    expect(await d.enter('YES')).toMatch(shown('Dialog canceled'));
    expect(d.text).not.toMatch(/STILL HERE|UNSAVED|DIALOG TEST PRIMARY|BREAKPOINT PRIMARY/);
    expect(d.exited).toBe(false);
    expect(d.tableFile).toBe(before);
    // The lock is gone, and so are the definitions.
    await d.command('=7.6');
    expect(await d.service('TBOPEN TELBOOK WRITE')).toMatch(shown('Service rc = 0'));
    expect(await d.command('=7.8')).not.toMatch(shown('VGET'));
  });

  const nested = async (): Promise<Driver> => {
    const d = new Driver();
    d.file('clist/F1.clist', 'PROC 0', 'SET X = ONE', 'ISPEXEC VPUT (X) SHARED', 'WRITE F1 HAS &X');
    d.file('clist/F2.clist', 'PROC 0', 'SET X = TWO', 'ISPEXEC VPUT (X) SHARED', 'WRITE F2 HAS &X');
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    expect(await d.run('F2')).toMatch(shown('(level 2)'));
    expect(d.text).toMatch(shown('FUNCTION: F2'));
    return d;
  };
  it('lets the inner program end first, and the outer one keeps its variables', async () => {
    const d = await nested();
    expect(await d.command('G')).toMatch(shown('F2 HAS TWO'));
    // END closes the output of F2, and F4 goes to the breakpoint where F1 waits.
    await d.f(3);
    expect(await d.f(4)).toMatch(shown('FUNCTION: F1'));
    expect(d.text).not.toMatch(shown('(level'));
    const text = await d.command('G');
    expect(text).toMatch(shown('F1 HAS ONE'));
    expect(text).not.toMatch(shown('F2 HAS'));
  });
  it('cancels all programs that wait with one question', async () => {
    const d = await nested();
    await d.command('C');
    expect(await d.enter('YES')).toMatch(shown('Dialog canceled'));
    expect(d.text).not.toMatch(/F1 HAS|F2 HAS|BREAKPOINT/);
    expect(d.app.busy).toBe(false);
  });
  it('is stopped with Escape, and Dialog Test goes on', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    await d.command('3');
    await d.send(key('Escape'));
    expect(d.text).not.toMatch(shown('BREAKPOINT PRIMARY'));
    expect(d.text).not.toMatch(shown('Dialog canceled'));
    expect(d.app.busy).toBe(false);
    expect(await d.command('=7.8')).toMatch(shown('VPUT'));
  });
  /** F1 waits at a breakpoint, and above it F2 has opened a file in which the user has typed. */
  const typed = async (macro: boolean): Promise<Driver> => {
    const d = new Driver();
    d.file('data.txt', 'FIRST LINE');
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC VGET (ZUSER)', 'WRITE F1 GOES ON');
    d.file('clist/F2.clist', 'ISREDIT MACRO', `ISREDIT EDIT ${join(d.dir, 'data.txt')}`, 'WRITE F2 GOES ON');
    d.file('clist/STOP.clist', 'ISREDIT MACRO', 'ISPEXEC VGET (ZUSER)');
    await d.enter('7');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('F1');
    expect(await d.run('F2')).toMatch(shown('FIRST LINE'));
    await d.send(click(d.row('FIRST LINE'), 10), 'TYPED');
    if (macro) expect(await d.command('STOP')).toMatch(shown('(level 2)'));
    return d;
  };
  it('keeps a file with changes above the breakpoint after Escape', async () => {
    const d = await typed(false);
    // F2 ends first, and then F1, whose panel is under the file.
    expect(await d.send(key('Escape'))).toMatch(shown('Macro F2 was stopped'));
    // The file is under the error panel.
    expect(await d.f(3)).toMatch(shown('TYPED'));
    expect(await d.send(key('Escape'))).toMatch(shown('Macro F1 was stopped'));
    expect(await d.f(3)).toMatch(shown('TYPED'));
    expect(d.app.busy).toBe(false);
  });
  it('keeps a file with changes between two breakpoints after CANCEL', async () => {
    const d = await typed(true);
    await d.command('C');
    const text = await d.enter('YES');
    expect(text).toMatch(shown('Dialog canceled'));
    expect(text).toMatch(shown('TYPED'));
    expect(text).not.toMatch(shown('F2 GOES ON'));
    expect(d.app.busy).toBe(false);
  });
  it.each([['a macro of the user in the file', false], ['the initial macro of the file', true]])('ends a program that waits for a file without saving its table, when CANCEL is for %s', async (_, initial) => {
    const d = new Driver();
    await d.telbook();
    const before = d.tableFile;
    d.file('data.txt', 'FIRST LINE');
    d.file('clist/STOP.clist', 'ISREDIT MACRO', 'ISPEXEC VGET (ZUSER)');
    d.file('clist/F2.clist', 'ISREDIT MACRO', 'ISPEXEC CONTROL ERRORS RETURN', 'ISPEXEC TBOPEN TELBOOK WRITE', 'SET LNAME = ADAMS', 'ISPEXEC TBDELETE TELBOOK',
      `ISREDIT EDIT ${join(d.dir, 'data.txt')}`, 'ISPEXEC TBCLOSE TELBOOK', 'WRITE F2 GOES ON');
    if (initial) d.state.saveProfile({ ...d.state.loadProfile('TXT'), imacro: 'STOP' });
    await d.breakpoint('VGET', 'BEFORE');
    const opened = await d.run('F2');
    if (!initial) {
      expect(opened).toMatch(shown('FIRST LINE'));
      await d.command('STOP');
    }
    expect(d.text).toMatch(shown('BEFORE VGET'));
    await d.command('C');
    expect(await d.enter('YES')).toMatch(shown('Dialog canceled'));
    expect(d.text).not.toMatch(/F2 GOES ON|UNSAVED|COMMAND FAILED/i);
    expect(d.tableFile).toBe(before);
    expect(d.app.busy).toBe(false);
    // The lock of the table is gone.
    expect(await d.command('=7')).toMatch(shown('DIALOG TEST PRIMARY'));
    expect(await d.service('TBOPEN TELBOOK WRITE')).toMatch(shown('Service rc = 0'));
  });
  it('keeps the selected rows of the waiting program when another one uses CONTROL DISPLAY SAVE alone', async () => {
    const d = new Driver();
    await d.telbook();
    d.file('panels/LIST.panel', ')ATTR', ' # TYPE(INPUT) CAPS(ON)', ' @ TYPE(OUTPUT)', ')BODY', '%THE LIST', '%COMMAND ===>#ZCMD         +', ')MODEL', '#Z+@LNAME   +', ')INIT', " .ZVARS = '(SEL)'", ')PROC', ')END');
    d.file('clist/F1.clist', 'PROC 0', 'ISPEXEC TBOPEN TELBOOK NOWRITE', 'ISPEXEC TBDISPL TELBOOK PANEL(LIST)', 'SET A = &LNAME', 'ISPEXEC VGET (ZUSER)', 'ISPEXEC TBDISPL TELBOOK', 'WRITE GOT &A &LNAME', 'ISPEXEC TBCLOSE TELBOOK');
    d.file('clist/F2.clist', 'PROC 0', 'ISPEXEC CONTROL DISPLAY SAVE', 'ISPEXEC TBDISPL TELBOOK PANEL(LIST)', 'ISPEXEC CONTROL DISPLAY SAVE', 'EXIT CODE(0)');
    await d.breakpoint('VGET', 'BEFORE');
    await d.run('F1');
    await d.send(click(d.row('ADAMS'), 1), 'S', click(d.row('CLARK'), 1), 'S', key('Enter'));
    expect(await d.run('F2')).toMatch(shown('THE LIST'));
    expect(await d.f(3)).toMatch(shown('Service rc = 0'));
    await d.f(4);
    expect(await d.command('G')).toMatch(shown('GOT ADAMS CLARK'));
  });
  it('waits only on its own split screen', async () => {
    const d = new Driver(40, 80);
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    await d.command('START');
    // The other screen has no breakpoints: its session of Dialog Test is another one.
    expect(await d.run('F1')).toMatch(shown('X=1'));
    await d.f(3);
    // The title of the other screen, which waits, is still in the first row.
    expect(await d.command('=7.8')).not.toMatch(/'''' VPUT/);
    expect(d.text).toMatch(/'''' ____/);
    expect(await d.command('SWAP')).toMatch(shown('BEFORE VPUT'));
    expect(await d.command('G')).toMatch(shown('X=1 RC=0'));
  });
  it('fits low and narrow windows', async () => {
    const d = new Driver();
    d.file('clist/F1.clist', ...SHARE);
    await d.enter('7');
    await d.breakpoint('VPUT', 'BEFORE');
    await d.run('F1');
    for (const [rows, cols] of [[8, 40], [10, 63], [24, 180], [70, 80]] as const) {
      d.app.resize(rows, cols);
      expect(d.lines, `${rows}x${cols}`).toHaveLength(rows);
      expect(d.lines[0]).toMatch(shown('BREAK'));
    }
    expect(await d.command('G')).toMatch(shown('RC=0'));
  });
});
