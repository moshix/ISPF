import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App, TOPICS, VERSION } from '@ispf/panels';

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

/** Recovery data of an editor that no longer runs. */
function crashed(d: Driver, path: string, lines: string[], saved = new Date(Date.now() + 1000)): void {
  d.state.writeRecovery(path, lines);
  const folder = join(d.dir, 'state/recovery');
  const own = readdirSync(folder).find((n) => n.endsWith(`.${process.pid}.json`))!;
  const data = JSON.parse(readFileSync(join(folder, own), 'utf8')) as Record<string, unknown>;
  rmSync(join(folder, own));
  writeFileSync(join(folder, own.replace(/\.\d+\.json$/, `.${99_990_000 + readdirSync(folder).length}.json`)), JSON.stringify({ ...data, pid: 99_999_999, saved: saved.toISOString() }));
}

describe('application', () => {
  it('shows the primary menu and every row fits the grid', () => {
    const d = new Driver();
    expect(d.text).toContain('ISPF/PDF PRIMARY OPTION MENU');
    expect(d.text).toMatch(/OPTION {2}===>/);
    for (const row of d.app.render().lines) expect(row.map((r) => r.text).join('')).toHaveLength(80);
  });

  it('creates a member through the entry panel and returns to it', async () => {
    const d = new Driver();
    await d.enter('2');
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    await d.send('P53', d.key('Tab'), 'WORK', d.key('Tab'), d.key('Tab'), d.key('Tab'), d.key('Tab'), 'JCL', d.key('Tab'), 'TEST', d.key('Enter'));
    expect(d.text).toMatch(/EDIT ---- P53\.WORK\.JCL\(TEST\)/);
    expect(d.text).toContain("''''''");
    await d.send(d.key('Tab'), d.key('Tab'), d.key('Down'), d.key('Right'), d.key('Right'), d.key('Right'), d.key('Right'), d.key('Right'), d.key('Right'), '//A JOB');
    await d.send(d.f(3));
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    expect(d.text).toContain('TEST SAVED');
    expect(readFileSync(join(d.dir, 'lib/P53/WORK/JCL/TEST'), 'utf8')).toBe('//A JOB\n');
  });

  it('lists members, browses, renames and deletes with confirmation', async () => {
    const d = new Driver();
    const folder = join(d.dir, 'lib/A/B/C');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'ONE'), 'text one\n');
    writeFileSync(join(folder, 'TWO'), 'text two\n');
    Object.assign(d.state.settings.fields, { project: 'A', group1: 'B', type: 'C' });
    await d.enter('2');
    await d.enter();
    expect(d.text).toContain('ONE');
    await d.send(d.key('Down'), 'B', d.key('Enter'));
    expect(d.text).toContain('BROWSE ---- A.B.C(ONE)');
    await d.send(d.f(3));
    await d.send(d.key('Home'), d.key('Down'), 'D', d.key('Enter'));
    expect(d.text).toContain('CONFIRM DELETE');
    await d.enter('NO');
    expect(existsSync(join(folder, 'ONE'))).toBe(true);
    await d.send(d.key('EraseEof'), 'YES', d.key('Enter'));
    expect(existsSync(join(folder, 'ONE'))).toBe(false);
    expect(d.text).not.toContain('text');
    expect(d.text).toContain('TWO');
  });

  it('jumps with =, saves on the way, and exits with =X', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    await d.app.openFile('f.txt');
    await d.enter('c abc xyz');
    await d.send(d.key('Home'), d.key('Home'));
    await d.enter('=3.4');
    expect(d.text).toContain('DATA SET LIST UTILITY');
    expect(readFileSync(join(d.dir, 'f.txt'), 'utf8')).toBe('xyz\n');
    await d.enter('=x');
    // =X typed into the folder field is data, so use the command field.
    await d.send(d.key('BackTab'), d.key('EraseEof'));
    await d.enter('=x');
    expect(d.exited).toBe(true);
  });

  it('refuses options that are not there yet and keeps the menu', async () => {
    const d = new Driver();
    expect(await d.enter('S')).toContain('OPTION NOT AVAILABLE');
  });

  it('changes settings, themes and fixed sizes', async () => {
    const d = new Driver();
    await d.enter('0');
    expect(d.text).toContain('ISPF PARAMETER OPTIONS');
    await d.enter('4');
    await d.send(d.key('EraseEof'), 'amber', d.key('Enter'), d.f(3));
    await d.enter('1');
    expect(d.text).toContain('TERMINAL CHARACTERISTICS');
    await d.send(d.key('EraseEof'), '32X80', d.key('Enter'));
    expect(d.text).toContain('SETTINGS SAVED');
    expect(d.app.render().rows).toBe(32);
    expect(d.app.theme.id).toBe('AMBER');
    expect(new StateStore(join(d.dir, 'state')).settings.screen).toBe('32X80');
    await d.send(d.key('EraseEof'), '10X10', d.key('Enter'));
    expect(d.text).toContain('INVALID SCREEN SIZE');
  });

  it('runs system commands and finds text in files', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'x.txt'), 'one\nNEEDLE here\n');
    await d.enter('6');
    await d.enter('echo hello');
    expect(d.text).toContain('hello');
    expect(d.text).toContain('Return code 0');
    await d.enter('=3.14');
    await d.send('needle', d.key('Tab'), d.key('EraseEof'), d.dir, d.key('Enter'));
    expect(d.text).toContain('x.txt:2');
  });

  it('offers recovery data after a crash', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'old\n');
    crashed(d, f, ['new', 'lines']);
    await d.app.openFile(f);
    expect(d.text).toContain('RECOVERY DATA FOUND');
    await d.enter('recover');
    expect(d.text).toContain('new');
    expect(readFileSync(f, 'utf8')).toBe('old\n');
    await d.enter('save');
    expect(readFileSync(f, 'utf8')).toBe('new\nlines\n');
  });

  it.skipIf(!existsSync(helper))('runs a macro with SAY and PULL, and Escape stops a loop', async () => {
    const d = new Driver();
    const macros = d.state.settings.macroFolders[0]!;
    mkdirSync(macros, { recursive: true });
    writeFileSync(join(macros, 'ask.rexx'), "/* REXX */\n'ISREDIT MACRO'\nsay 'Name?'\nparse pull n\nsay 'Hi' n\n");
    writeFileSync(join(macros, 'loop.rexx'), "/* REXX */\n'ISREDIT MACRO'\ndo forever; end\n");
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    await d.app.openFile('f.txt');
    await d.enter('ask');
    await d.settle();
    expect(d.text).toContain('REXX INPUT');
    await d.enter('Moshe');
    await d.settle();
    expect(d.text).toContain('Hi Moshe');
    await d.send(d.f(3));
    await d.enter('loop');
    await d.send(d.key('Escape'));
    await new Promise((r) => setTimeout(r, 500));
    expect(d.text).toContain('MACRO INTERRUPTED');
  });

  it('follows the window size by default, and can be fixed', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'x\n'.repeat(200));
    expect(d.state.settings.screen).toBe('ADAPT');
    await d.app.openFile('f.txt');
    for (const [rows, cols] of [[24, 80], [50, 160], [30, 100]] as const) {
      d.app.resize(rows, cols);
      const lines = d.app.render().lines.map((r) => r.map((x) => x.text).join(''));
      expect([lines.length, lines[0]!.length]).toEqual([rows, cols]);
      // Data reaches the last row, and the title the last columns.
      expect(lines.at(-1)).toContain(String(rows - 3).padStart(6, '0'));
      expect(lines[0]).toContain(`COLUMNS 001 ${String(cols - 8).padStart(3, '0')}`);
      expect(lines[1]).toMatch(/SCROLL ===> \w+\s*$/);
    }
    d.state.settings.screen = '24X80';
    d.app.resize(50, 160);
    expect(d.app.render().rows).toBe(24);
  });

  it('looks like ISPF', async () => {
    const d = new Driver();
    const fgOf = (row: number, text: string): string | undefined => d.app.render().lines[row]?.find((r) => r.text.includes(text))?.fg;
    expect(d.text).toContain(`VERSION  - ${VERSION}`);
    expect((JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version.startsWith(`${VERSION}.`)).toBe(true);
    await d.enter('2');
    expect([fgOf(3, 'ISPF LIBRARY'), fgOf(4, '===>')]).toEqual(['blue', 'white']);
    writeFileSync(join(d.dir, 'f.txt'), 'a\nb\nc\n');
    await d.enter('=x');
    const e = new Driver();
    writeFileSync(join(e.dir, 'f.txt'), 'a\nb\nc\n');
    await e.app.openFile('f.txt');
    const line = (n: number): { fg: string; text: string }[] => e.app.render().lines[n]!.map((r) => ({ fg: r.fg, text: r.text.trim() })).filter((r) => r.text);
    expect(line(3)[0]?.fg).toBe('green');
    await e.enter('find b');
    expect(e.text).toMatch(/ CHARS 'b' FOUND$/m);
    expect(line(4)[0]).toEqual({ fg: 'red', text: '000002' });
    await e.send(e.key('Home'), e.key('Home'));
    await e.enter('x all');
    expect(e.text).toMatch(/^ - - - {2}-(?: {2}-)+ +3 LINE\(S\) NOT DISPLAYED$/m);
  });

  it('every tutorial page fits 72 columns', () => {
    for (const [topic, lines] of Object.entries(TOPICS)) for (const l of lines) expect(l.length, `${topic}: ${l}`).toBeLessThanOrEqual(72);
  });

  // ------------------------------------- defects found in the senior review
  it('can be left although the settings folder cannot be written', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    await d.app.openFile('f.txt');
    mkdirSync(join(d.dir, 'state'), { recursive: true });
    chmodSync(join(d.dir, 'state'), 0o500);
    await d.enter('c abc xyz');
    await d.send(d.f(3));
    chmodSync(join(d.dir, 'state'), 0o700);
    expect(d.text).toContain('F.TXT SAVED');
    expect(readFileSync(join(d.dir, 'f.txt'), 'utf8')).toBe('xyz\n');
  });

  it('writes recovery data while the user keeps typing', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    await d.app.openFile('f.txt');
    await d.send(d.key('Tab'), d.key('Tab'), d.key('Down'), d.key('Tab'));
    for (let i = 0; i < 10; i++) { await d.send('x'); await new Promise((r) => setTimeout(r, 200)); }
    expect(d.state.findRecovery(join(d.dir, 'f.txt'))).toHaveLength(1);
  });

  it('opens exact paths and tells front ends what is open', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f '), 'a\nb\n');
    await d.app.openFile(join(d.dir, 'f '), { exact: true });
    expect(d.app.currentFile).toEqual({ path: join(d.dir, 'f '), browse: false });
    d.app.goTo(2);
    d.app.handle({ type: 'text', text: 'X' });
    expect(d.app.busy).toBe(true);
    await d.settle();
    expect([d.app.busy, d.app.hasUnsavedChanges(), d.text.includes('Xb')]).toEqual([false, true, true]);
  });

  it('keeps the keys typed before Escape', async () => {
    const d = new Driver();
    await d.send('A', 'B', 'C', d.key('Escape'), 'D');
    expect(d.text).toContain('OPTION  ===> ABCD');
  });

  it('keeps earlier recovery data until the text is safe', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'old\n');
    crashed(d, f, ['BIG']);
    crashed(d, f, ['small'], new Date(Date.now() + 5000));
    await d.app.openFile(f);
    await d.enter('recover');
    expect(d.text).toContain('small');
    const texts = (): string[] => d.state.findRecovery(f).map((r) => r.lines.join());
    expect(texts().sort()).toEqual(['BIG', 'small']);
    await d.enter('recover');
    expect(d.text).toContain('BIG');
  });

  it('knows an open file under other names', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    symlinkSync(join(d.dir, 'f.txt'), join(d.dir, 'link'));
    await d.app.openFile('f.txt');
    await d.enter(`replace ${join(d.dir, 'link')} .zf .zl`);
    expect(d.text).toContain('FILE IS BEING EDITED');
  });

  it('runs several list commands from the top, one panel at a time', async () => {
    const d = new Driver();
    for (const n of ['a', 'b']) writeFileSync(join(d.dir, n), n);
    await d.enter('=3.4');
    await d.enter();
    await d.send(d.key('Down'), d.key('Down'), 'D', d.key('Down'), 'D', d.key('Enter'));
    expect(d.text).toMatch(/FILE: {4}a/);
    await d.enter('yes');
    expect(d.text).toMatch(/FILE: {4}b/);
    await d.send(d.f(3));
    expect([existsSync(join(d.dir, 'a')), existsSync(join(d.dir, 'b'))]).toEqual([false, true]);
    await d.send(d.key('Home'), d.key('Down'), 'R', d.key('Enter'));
    expect(d.text).toContain('INVALID SELECTION');
  });

  it('shows the whole name of a file before it is deleted', async () => {
    const d = new Driver();
    const folder = join(d.dir, 'a-very-long-folder-name-'.repeat(4), '[[x]]');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '«name»'), '');
    await d.app.openFile(folder);
    await d.send(d.key('Down'), d.key('Down'), 'D', d.key('Enter'));
    expect(d.text).toMatch(/FILE: {4}«name»/);
    expect(d.text).toMatch(/FOLDER: {2}\.\.\..*\/\[\[x\]\]/);
  });

  it('stops a system command that ignores the first signal', async () => {
    const d = new Driver();
    await d.enter('6');
    d.app.handle({ type: 'text', text: "trap '' TERM; while :; do sleep 0.1; done" });
    d.app.handle(d.key('Enter'));
    await new Promise((r) => setTimeout(r, 300));
    d.app.handle(d.key('Escape'));
    await new Promise((r) => setTimeout(r, 1800));
    expect(d.text).toContain('Stopped (SIGKILL)');
  });

  it('search does not follow links to folders', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'x.txt'), 'NEEDLE\n');
    symlinkSync(d.dir, join(d.dir, 'loop'));
    await d.enter('=3.14');
    await d.send('needle', d.key('Tab'), d.key('EraseEof'), d.dir, d.key('Enter'));
    expect(d.text).toContain(' 1 LINE(S) FOUND');
  });

  it('PASTE with DELETE empties the default clipboard', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'f.txt'), 'one\ntwo\n');
    await d.app.openFile('f.txt');
    await d.enter('cut .zf .zf');
    await d.enter('paste after .zl delete');
    expect(d.text).toContain('000003 one');
    await d.send(d.key('Home'), d.key('Home'));
    await d.enter('paste after .zl');
    expect(d.text).toContain('CLIPBOARD EMPTY');
  });

  it.skipIf(!existsSync(helper))('handles type-ahead, blanks, SAY floods and loops in initial macros', async () => {
    const d = new Driver();
    const macros = d.state.settings.macroFolders[0]!;
    mkdirSync(macros, { recursive: true });
    writeFileSync(join(macros, 'ask.rexx'), "/* REXX */\n'ISREDIT MACRO'\nparse pull n\nsay '['n']'\n");
    writeFileSync(join(macros, 'flood.rexx'), "/* REXX */\n'ISREDIT MACRO'\ndo i = 1 to 200000; say i; end\n");
    writeFileSync(join(macros, 'loop.rexx'), "/* REXX */\n'ISREDIT MACRO'\ndo forever; nop; end\n");
    writeFileSync(join(d.dir, 'f.txt'), 'abc\n');
    await d.app.openFile('f.txt');
    await d.send('ask', d.key('Enter'), '  x', d.key('Enter'));
    await new Promise((r) => setTimeout(r, 300));
    expect(d.text).toContain('[  x]');
    await d.send(d.f(3));
    await d.enter('flood');
    await new Promise((r) => setTimeout(r, 1500));
    await d.enter('bottom');
    await d.enter('locate 999999');
    expect(d.text).toContain('REXX OUTPUT');
    const e = new Driver();
    e.state.settings.macroFolders = [macros];
    e.state.saveProfile({ ...e.state.loadProfile('TXT'), imacro: 'LOOP' });
    writeFileSync(join(e.dir, 'f.txt'), 'abc\n');
    const opening = e.app.openFile('f.txt');
    await new Promise((r) => setTimeout(r, 400));
    e.app.handle(e.key('Escape'));
    await opening;
    expect(e.text).toContain('MACRO INTERRUPTED');
  });
});
