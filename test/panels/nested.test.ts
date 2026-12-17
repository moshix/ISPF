import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { findRegina } from '@ispf/macro';
import { App } from '@ispf/panels';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const rexx = existsSync(helper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-nest-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  readonly macros = join(this.dir, 'macros');
  readonly panels = join(this.dir, 'panels');
  private changed = 0;
  exited = false;
  readonly app: App;
  constructor(rows = 24, cols = 80) {
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.state.settings.macroFolders = [this.macros];
    this.state.settings.panelFolders = [this.panels];
    mkdirSync(join(this.panels, 'msgs'), { recursive: true });
    mkdirSync(this.macros, { recursive: true });
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => void (this.exited = true),
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 12 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async send(...events: (InputEvent | string)[]): Promise<string> {
    for (const e of events) {
      this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
      // A panel that was opened takes keys only after it was drawn.
      this.app.render();
    }
    await this.settle();
    return this.text;
  }
  key(key: NamedKey): InputEvent { return { type: 'key', key }; }
  f(number: number): InputEvent { return { type: 'function', number }; }
  async enter(text = ''): Promise<string> { return this.send(...(text ? [text] : []), this.key('Enter')); }
  /** A command on a clean command line: after CHANGE or an error the cursor or the old command is elsewhere. */
  async cmd(text: string): Promise<string> { return this.send(this.key('Home'), this.key('Home'), this.key('EraseEof'), text, this.key('Enter')); }
  get text(): string { return frameText(this.app.render()).join('\n'); }
  file(path: string, text: string): string {
    const full = join(this.dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
    return full;
  }
  read(path: string): string { return readFileSync(join(this.dir, path), 'utf8'); }
}

describe('EDIT, VIEW and BROWSE in an edit session', () => {
  it('edits another member of the library and comes back with F3, saving after the question', async () => {
    const d = new Driver();
    d.file('lib/P53/WORK/JCL/A', 'aaa\n');
    d.file('lib/P53/WORK/JCL/B', 'bbb\n');
    await d.app.openFile('P53.WORK.JCL(A)');
    expect(await d.enter('edit b')).toMatch(/EDIT .*P53\.WORK\.JCL\(B\)/);
    await d.cmd('c bbb xxx');
    expect(await d.send(d.f(3))).toContain('CONFIRM LEAVE');
    const back = await d.enter('s');
    expect(back).toMatch(/EDIT .*P53\.WORK\.JCL\(A\)/);
    expect(back).toContain('B SAVED');
    expect(d.read('lib/P53/WORK/JCL/B')).toBe('xxx\n');
    // The outer session goes on as it was.
    expect(back).toContain('aaa');
    expect(d.app.openFiles).toHaveLength(1);
  });

  it('asks before CANCEL drops changes, and discards only after D', async () => {
    const d = new Driver();
    d.file('a.txt', 'aaa\n');
    d.file('b.txt', 'bbb\n');
    await d.app.openFile('a.txt');
    await d.enter('edit b.txt');
    await d.cmd('c bbb yyy');
    expect(await d.cmd('cancel')).toContain('CONFIRM LEAVE');
    expect(await d.send(d.f(3))).toContain('yyy');
    await d.cmd('cancel');
    expect(await d.enter('d')).toMatch(/EDIT .*a\.txt/);
    expect(d.read('b.txt')).toBe('bbb\n');
  });

  it('refuses the file that is already edited, and allows browsing it', async () => {
    const d = new Driver();
    d.file('a.txt', 'aaa\n');
    await d.app.openFile('a.txt');
    expect(await d.enter('edit a.txt')).toContain('FILE IN USE');
    expect(await d.cmd('view a.txt')).toMatch(/BROWSE .*a\.txt/);
    expect(await d.send(d.f(3))).toMatch(/EDIT .*a\.txt/);
    expect(await d.cmd('browse missing.txt')).toContain('FILE NOT FOUND');
  });

  it('opens the Edit Command Entry panel without a name, and END of that file goes back to the session', async () => {
    const d = new Driver();
    d.file('a.txt', 'aaa\n');
    d.file('sub/c.txt', 'ccc\n');
    await d.app.openFile('a.txt');
    expect(await d.enter('edit')).toContain('EDIT COMMAND - ENTRY PANEL');
    // The field for any file or folder is seven fields after PROJECT.
    await d.send(...Array.from({ length: 7 }, () => d.key('Tab')), join(d.dir, 'sub/c.txt'));
    expect(await d.send(d.key('Enter'))).toMatch(/EDIT .*c\.txt/);
    expect(await d.send(d.f(3))).toMatch(/EDIT .*a\.txt/);
    expect(await d.enter('browse')).toContain('BROWSE COMMAND - ENTRY PANEL');
    expect(await d.send(d.f(3))).toMatch(/EDIT .*a\.txt/);
  });

  it('takes paths relative to the folder of the file, data set names in quotes, folders and member patterns', async () => {
    const d = new Driver();
    d.file('top/a.txt', 'aaa\n');
    d.file('top/sub/b.txt', 'bbb\n');
    d.file('lib/P53/WORK/JCL/M1', 'm1\n');
    d.file('lib/P53/WORK/JCL/M2', 'm2\n');
    await d.app.openFile('top/a.txt');
    expect(await d.enter('edit sub/b.txt')).toMatch(/EDIT .*b\.txt/);
    await d.send(d.f(3));
    expect(await d.enter("edit 'P53.WORK.JCL(M2)'")).toContain('m2');
    await d.send(d.f(3));
    expect(await d.enter("view 'P53.WORK.JCL(M*)'")).toMatch(/M1[\s\S]*M2/);
    await d.send(d.f(3));
    expect(await d.enter('edit sub')).toContain('DSLIST');
    await d.send(d.f(3));
    expect(d.text).toMatch(/EDIT .*a\.txt/);
  });

  it('nests deeper, and =X leaves every level, asking about each changed file', async () => {
    const d = new Driver();
    for (const n of ['a', 'b', 'c']) d.file(`${n}.txt`, `${n}${n}${n}\n`);
    await d.app.openFile('a.txt');
    await d.cmd('c aaa a1');
    await d.cmd('edit b.txt');
    await d.cmd('edit c.txt');
    await d.cmd('c ccc c1');
    expect(await d.cmd('=x')).toContain('CONFIRM LEAVE');
    await d.enter('s');
    expect(d.read('c.txt')).toBe('c1\n');
    // b has no changes, so the next question is about a.
    expect(d.text).toContain('CONFIRM LEAVE');
    expect(d.text).toContain('a.txt');
    await d.enter('d');
    expect(d.exited).toBe(true);
    expect(d.read('a.txt')).toBe('aaa\n');
  });

  it('works in one part of a split screen while the other part stays', async () => {
    const d = new Driver(30, 80);
    d.file('a.txt', 'aaa\n');
    d.file('b.txt', 'bbb\n');
    d.file('c.txt', 'ccc\n');
    await d.app.openTwo({ name: 'a.txt' }, { name: 'b.txt' });
    const both = await d.enter('edit c.txt');
    expect(both).toMatch(/EDIT .*c\.txt[\s\S]*\. \. \.[\s\S]*EDIT .*b\.txt/);
    // The file of the other part cannot be edited twice either.
    expect(await d.cmd('edit b.txt')).toContain('FILE IN USE');
    await d.send(d.f(9));
    expect(await d.cmd('edit c.txt')).toContain('FILE IN USE');
    await d.send(d.f(9));
    expect(await d.send(d.f(3))).toMatch(/EDIT .*a\.txt[\s\S]*EDIT .*b\.txt/);
  });

  it('keeps an AI conversation to each file', async () => {
    const d = new Driver();
    d.file('a.txt', 'aaa\n');
    d.file('b.txt', 'bbb\n');
    await d.app.openFile('a.txt');
    await d.enter('edit b.txt');
    // Without a key, the AI panel opens and asks for the settings, for the nested file.
    const ai = await d.enter('ai');
    expect(ai).toMatch(/b\.txt/);
    await d.send(d.f(3));
    expect(await d.send(d.f(3))).toMatch(/EDIT .*a\.txt/);
  });
});

/** A panel with a required name and a choice, and messages in the msgs folder. */
const ASK = [
  ')ATTR',
  '  ! TYPE(OUTPUT) INTENS(LOW) COLOR(TURQ)',
  ')BODY',
  '%------------------------- ASK A QUESTION -------------------------------------',
  '%COMMAND ===>_ZCMD                                                             +',
  '+',
  '+Your name  %===>_NAME                    +',
  '+Colour     %===>_COLOR   +  (RED, GREEN or BLUE)',
  '+Asked      !COUNT +',
  ')INIT',
  '  .CURSOR = NAME',
  ')PROC',
  '  VER (&NAME,NB)',
  '  VER (&COLOR,NB,LIST,RED,GREEN,BLUE,MSG=ASKM001)',
  ')END',
].join('\n');

describe.skipIf(!rexx)('panels of REXX macros', () => {
  function setup(rows = 24, cols = 80): Driver {
    const d = new Driver(rows, cols);
    writeFileSync(join(d.panels, 'ASK'), ASK);
    writeFileSync(join(d.panels, 'msgs', 'ASKM00'), "ASKM001 'Unknown colour' .ALARM=YES\n'&COLOR is not a colour of this panel'\n");
    writeFileSync(join(d.macros, 'askloop.rexx'), [
      '/* REXX */',
      "address ISPEXEC",
      'count = 0',
      'do forever',
      "  'DISPLAY PANEL(ASK)'",
      '  if rc = 8 then leave',
      '  count = count + 1',
      "  say 'Hello' name 'in' color",
      'end',
      "say 'Asked' count 'times, last' name",
    ].join('\n'));
    d.file('a.txt', 'aaa\n');
    return d;
  }

  it('displays a panel, verifies the fields, loops until END and shares the variables both ways', async () => {
    const d = setup();
    await d.app.openFile('a.txt');
    let text = await d.enter('%askloop');
    expect(text).toContain('ASK A QUESTION');
    expect(text).toMatch(/Asked +0/);
    text = await d.send(d.key('Enter'));
    expect(text).toContain('ENTER REQUIRED FIELD');
    // VER with MSG= gives its own message, also for a blank field.
    text = await d.send('Moshe', d.key('Enter'));
    expect(text).toContain('UNKNOWN COLOUR');
    text = await d.send('mauve', d.key('Enter'));
    expect(text).toContain('UNKNOWN COLOUR');
    await d.send(d.f(1));
    expect(d.text).toContain('MAUVE is not a colour of this panel');
    text = await d.send(d.key('EraseEof'), 'green', d.key('Enter'));
    // The macro asks again: the panel shows the values of its variables.
    expect(text).toMatch(/Asked +1/);
    expect(text).toMatch(/MOSHE/);
    text = await d.send(d.f(3));
    expect(text).toContain('REXX OUTPUT');
    expect(text).toContain('Hello MOSHE in GREEN');
    expect(text).toContain('Asked 1 times, last MOSHE');
  });

  it('ignores keys that were typed before the panel was drawn', async () => {
    const d = setup();
    await d.app.openFile('a.txt');
    for (const e of [...'%askloop'].map((t): InputEvent => ({ type: 'text', text: t })).concat([d.key('Enter'), { type: 'text', text: 'early' }])) d.app.handle(e);
    await d.settle();
    expect(d.text).toContain('ASK A QUESTION');
    expect(d.text).not.toContain('early');
    await d.send(d.f(3));
  });

  it('stops with Escape, and the panel goes away', async () => {
    const d = setup();
    await d.app.openFile('a.txt');
    await d.enter('%askloop');
    expect(d.text).toContain('ASK A QUESTION');
    await d.send(d.key('Escape'));
    expect(d.text).not.toContain('ASK A QUESTION');
    expect(d.text).toContain('MACRO INTERRUPTED');
    expect(d.text).toContain('aaa');
  });

  it('can be used in every window size from 20x4 to 200x60', async () => {
    for (const [rows, cols] of [[4, 20], [5, 24], [8, 40], [24, 80], [30, 132], [60, 200]] as const) {
      const d = setup(rows, cols);
      await d.app.openFile('a.txt');
      await d.enter('%askloop');
      const frame = d.app.render();
      expect(frame.lines).toHaveLength(rows);
      for (const line of frame.lines) expect(line.reduce((n, r) => n + (r.cells?.length ?? r.text.length), 0)).toBe(cols);
      // The cursor is on the name field, which is in view.
      expect(frame.cursor.row).toBeLessThan(rows);
      expect(frame.cursor.col).toBeLessThan(cols);
      await d.send('ann', d.key('Tab'), 'red');
      expect(await d.send(d.key('Enter'))).not.toContain('REQUIRED');
      // The output field COUNT is in view or can be scrolled to: the panel was shown again with 1.
      await d.send(d.f(8), d.f(8), d.f(8), d.f(11), d.f(11));
      await d.send(d.f(3));
      expect(d.text).toMatch(/Hello ANN/);
    }
  }, 60_000);

  it('draws a pop-up window after ADDPOP over the file, and REMPOP ends it', async () => {
    const d = setup(24, 80);
    writeFileSync(join(d.panels, 'SMALL'), ')BODY WINDOW(30,4)\n%Small one\n Value_VAL     +\n\n%Enter or F3\n)END\n');
    writeFileSync(join(d.macros, 'pop.rexx'), "/* REXX */\naddress ISPEXEC\n'ADDPOP ROW(2)'\nzwinttl = 'Pick one'\n'DISPLAY PANEL(SMALL)'\nr1 = rc\n'REMPOP'\nr2 = rc\n'CONTROL ERRORS RETURN'\n'REMPOP'\nsay r1 r2 rc val\n");
    await d.app.openFile('a.txt');
    const text = await d.enter('%pop');
    expect(text).toMatch(/\+-+ Pick one -+\+/);
    expect(text).toContain('TOP OF DATA');
    expect(text).toMatch(/\| Small one +\|/);
    const out = await d.send('x1', d.key('Enter'));
    expect(out).toContain('0 0 16 X1');
  });

  it('lets ISREDIT EDIT wait until the user leaves the file, with 0 after a save and 4 without', async () => {
    const d = setup();
    d.file('b.txt', 'bbb\n');
    writeFileSync(join(d.macros, 'other.rexx'), "/* REXX */\naddress ISREDIT\n'MACRO'\n'EDIT b.txt'\nsay 'EDIT rc' rc\n'(L) = LINE 1'\nsay 'still in' L\n");
    await d.app.openFile('a.txt');
    expect(await d.enter('other')).toMatch(/EDIT .*b\.txt/);
    await d.cmd('c bbb b2');
    await d.send(d.f(3));
    let text = await d.enter('s');
    expect(text).toContain('EDIT rc 0');
    expect(text).toContain('still in aaa');
    await d.send(d.f(3));
    await d.enter('other');
    text = await d.send(d.f(3));
    expect(text).toContain('EDIT rc 4');
    expect(d.read('b.txt')).toBe('b2\n');
  });

  it('stops a jump at the file whose macro waits, and the macro goes on', async () => {
    const d = setup();
    d.file('b.txt', 'bbb\n');
    writeFileSync(join(d.macros, 'other.rexx'), "/* REXX */\naddress ISREDIT\n'MACRO'\n'EDIT b.txt'\nsay 'EDIT rc' rc\n");
    await d.app.openFile('a.txt');
    await d.enter('other');
    const text = await d.cmd('=x');
    expect(text).toContain('EDIT rc 4');
    expect(d.exited).toBe(false);
    // The output of the macro covers the message; behind it the outer file is still open.
    await d.send(d.f(3));
    expect(d.text).toMatch(/EDIT .*a\.txt/);
    expect(d.app.openFiles).toHaveLength(1);
  });

  it('gives 14 for a file in use, and the macro can go on with CONTROL ERRORS RETURN', async () => {
    const d = setup();
    writeFileSync(join(d.macros, 'self.rexx'), "/* REXX */\naddress ISREDIT\n'MACRO'\naddress ISPEXEC 'CONTROL ERRORS RETURN'\n'EDIT a.txt'\nsay 'rc' rc\n");
    await d.app.openFile('a.txt');
    expect(await d.enter('self')).toContain('rc 14');
  });
});
