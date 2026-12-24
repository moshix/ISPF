import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey, type Position } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { findRegina } from '@ispf/macro';
import { App } from '@ispf/panels';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const rexx = existsSync(helper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');

const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
const f = (number: number): InputEvent => ({ type: 'function', number });
const click = (row: number, col: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col } });

/** Eighteen rows of text, so that a part that is too low cannot show all of them. */
const TALL = [
  ')BODY',
  '%------------------------- TALL PANEL ----------------------------------------',
  '%COMMAND ===>_ZCMD                                                             +',
  ...Array.from({ length: 14 }, (_, i) => `+Text row ${i + 1}.`),
  '+Your name  %===>_NAME                    +',
  '+Last row of the panel',
  ')INIT',
  '  .CURSOR = NAME',
  ')END',
].join('\n');

const MACROS: Record<string, readonly string[]> = {
  talk: ["do i = 1 to 40; say 'said' i'.'; end"],
  asks: ["say 'What is your name?'", 'pull name', "say 'Hello' name"],
  shows: ['address ISPEXEC', "'DISPLAY PANEL(TALL)'", 'r = rc', "say 'panel rc' r name"],
  other: ['address ISREDIT', "'MACRO'", "'EDIT b.txt'", "say 'EDIT rc' rc"],
  // An initial macro, which waits with a panel before its file is on the screen.
  start: ['address ISREDIT', "'MACRO'", "address ISPEXEC 'DISPLAY PANEL(TALL)'"],
};

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-low-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  readonly app: App;
  private changed = 0;
  constructor(rows = 24, cols = 80) {
    const macros = join(this.dir, 'macros');
    const panels = join(this.dir, 'panels');
    for (const folder of [macros, panels]) mkdirSync(folder, { recursive: true });
    for (const [name, lines] of Object.entries(MACROS)) writeFileSync(join(macros, `${name}.rexx`), ['/* REXX */', ...lines, ''].join('\n'));
    writeFileSync(join(panels, 'TALL'), TALL);
    for (const name of ['a', 'b', 'c']) writeFileSync(this.path(`${name}.txt`), Array.from({ length: 30 }, (_, i) => `${name} line ${i + 1}.\n`).join(''));
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.state.settings.macroFolders = [macros];
    this.state.settings.panelFolders = [panels];
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => undefined,
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  path(name: string): string { return join(this.dir, name); }
  /** Waits until nothing has changed for a while. A macro that waits for the user keeps the program busy. */
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async send(...events: (InputEvent | string)[]): Promise<string> {
    for (const e of events) {
      this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
      // As in the terminal: what the event does comes first, then the window is drawn. A panel
      // that was opened takes keys only after that.
      await new Promise((r) => setImmediate(r));
      this.app.render();
    }
    await this.settle();
    return this.text;
  }
  get lines(): string[] { return frameText(this.app.render()); }
  get text(): string { return this.lines.join('\n'); }
  get cursor(): Position { return this.app.render().cursor; }
  get dividers(): number[] { return this.lines.flatMap((l, row) => (/^\. \. \./.test(l) ? [row] : [])); }
}

/** The four low parts: two or three rows, above or below the line, in a window of 24 rows. */
const PARTS = [
  { name: 'an upper part of 2 rows', line: 2, top: 0 },
  { name: 'an upper part of 3 rows', line: 3, top: 0 },
  { name: 'a lower part of 2 rows', line: 21, top: 22 },
  { name: 'a lower part of 3 rows', line: 20, top: 21 },
] as const;
type Part = (typeof PARTS)[number];

/** Opens a.txt in the low part, with the primary option menu in the other one and the cursor on the command line of the file. */
async function lowEditor({ line, top }: Part): Promise<Driver> {
  const d = new Driver();
  if (top) await d.send(click(line, 40), f(2));
  await d.app.openFile('a.txt');
  if (!top) await d.send(click(line, 40), f(2));
  // The file opened in the whole window, so for the lower part SWAP divides it first.
  else await d.send(f(9));
  expect(d.dividers).toEqual([line]);
  await d.send(click(top + 1, 15));
  expect(d.dividers).toEqual([line]);
  expect(d.lines[top]).toMatch(/EDIT .*a\.txt/);
  expect(d.cursor.row).toBe(top + 1);
  return d;
}

/** The window is divided again: the file in the low part and the untouched menu in the other one. */
function expectDivided(d: Driver, { line, top }: Part): void {
  expect(d.dividers).toEqual([line]);
  expect(d.lines[top]).toMatch(/EDIT .*a\.txt/);
  expect(d.lines[top ? 0 : line + 1]).toContain('PRIMARY OPTION MENU');
  expect(d.cursor.row).toBeGreaterThanOrEqual(top);
  expect(d.cursor.row).toBeLessThan(top ? 24 : line);
}

describe.skipIf(!rexx).each(PARTS)('a macro started in $name', (part) => {
  it('shows all of its SAY output, which can be scrolled', async () => {
    const d = await lowEditor(part);
    await d.send('%talk', key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.lines[0]).toContain('REXX OUTPUT');
    for (let i = 1; i <= 15; i++) expect(d.text).toContain(`said ${i}.`);
    // Down goes to the panel and not over a line that cannot be seen. F8 scrolls to the cursor, and then by a page.
    await d.send(key('Down'), key('Down'));
    expect(d.cursor.row).toBe(3);
    await d.send(f(8));
    expect(d.lines[2]).toContain('said 1.');
    await d.send(f(8));
    expect(d.text).toContain('said 40.');
    expect(d.text).not.toContain('said 1.');
    await d.send(f(3));
    expectDivided(d, part);
  });

  it('asks with PULL, and takes the answer', async () => {
    const d = await lowEditor(part);
    await d.send('%asks', key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.text).toContain('REXX INPUT');
    expect(d.text).toContain('What is your name?');
    await d.send('ann');
    expect(d.lines[d.cursor.row]).toContain('ann');
    await d.send(key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.text).toContain('Hello ANN');
    await d.send(f(3));
    expectDivided(d, part);
  });

  it('shows a panel with ISPEXEC DISPLAY PANEL, and gives it the keys', async () => {
    const d = await lowEditor(part);
    await d.send('%shows', key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.lines[0]).toContain('TALL PANEL');
    for (let i = 1; i <= 14; i++) expect(d.text).toContain(`Text row ${i}.`);
    expect(d.text).toContain('Last row of the panel');
    await d.send('bob');
    expect(d.lines[d.cursor.row]).toMatch(/Your name.*bob/);
    await d.send(key('Enter'));
    expect(d.text).toMatch(/panel rc 0 BOB/i);
    await d.send(f(3));
    expectDivided(d, part);
    // END of the panel, too, belongs to the panel and not to the file below it.
    await d.send(click(part.top + 1, 15), '%shows', key('Enter'));
    expect(d.lines[0]).toContain('TALL PANEL');
    await d.send(f(3));
    expect(d.text).toContain('panel rc 8');
    await d.send(f(3));
    expectDivided(d, part);
  });

  it('edits another file with ISREDIT EDIT, and saves it', async () => {
    const d = await lowEditor(part);
    await d.send('other', key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.lines[0]).toMatch(/EDIT .*b\.txt/);
    expect(d.text).toContain('b line 1.');
    expect(d.text).toContain('b line 20.');
    await d.send(f(8));
    expect(d.text).not.toContain('b line 1.');
    await d.send(f(7), key('Home'), 'autosave off', key('Enter'), 'c "b line 1." changed', key('Enter'));
    expect(d.text).toContain('changed');
    expect(await d.send(f(3))).toContain('CONFIRM LEAVE');
    expect(d.dividers).toEqual([]);
    await d.send('s', key('Enter'));
    expect(d.text).toContain('EDIT rc 0');
    expect(d.dividers).toEqual([]);
    await d.send(f(3));
    expectDivided(d, part);
    expect(readFileSync(d.path('b.txt'), 'utf8')).toMatch(/^changed\nb line 2\./);
    expect(readFileSync(d.path('a.txt'), 'utf8')).toMatch(/^a line 1\./);
  });
});

describe.skipIf(!rexx)('an initial macro that waits with a panel', () => {
  /**
   * a.txt above and the entry panel of option 2 below, which opens c.txt with the initial macro.
   * With `upper` the entry panel is in the upper part instead, and the file in the lower one.
   */
  async function waiting(upper: boolean): Promise<Driver> {
    const d = new Driver();
    await d.send(click(11, 40), f(2));
    if (upper) await d.send(click(1, 14));
    await d.send('=2', key('Enter'));
    await d.send(f(9));
    await d.app.openFile('a.txt');
    await d.send(f(9));
    // DATA SET NAME is seven fields after PROJECT, and INITIAL MACRO two more.
    await d.send(click((upper ? 0 : 12) + 1, 14), ...Array.from({ length: 8 }, () => key('Tab')), d.path('c.txt'), key('Tab'), key('Tab'), 'start', key('Enter'));
    expect(d.dividers).toEqual([11]);
    // The panel is scrolled to its cursor, which is in one of its last rows.
    expect(other(d, !upper).join('\n')).toMatch(/Your name/);
    return d;
  }
  const other = (d: Driver, upper: boolean): string[] => (upper ? d.lines.slice(12) : d.lines.slice(0, 11));

  it.each([{ upper: true }, { upper: false }])('keeps the cursor in its part, and opens the file there (upper: $upper)', async ({ upper }) => {
    const d = await waiting(upper);
    const first = upper ? 0 : 12;
    const last = upper ? 10 : 23;
    const before = other(d, upper);
    for (const e of [...Array.from({ length: 30 }, () => key('Up')), ...Array.from({ length: 60 }, () => key('Down')), ...Array.from({ length: 60 }, () => key('Up'))]) {
      d.app.handle(e);
      d.app.render();
    }
    await d.settle();
    expect(d.cursor.row).toBeGreaterThanOrEqual(first);
    expect(d.cursor.row).toBeLessThanOrEqual(last);
    // One key on each edge of the part, from a place that is known.
    await d.send(click(first, 20), key('Up'));
    expect(d.cursor.row).toBeGreaterThanOrEqual(first);
    await d.send(click(last, 20), key('Down'));
    expect(d.cursor.row).toBeLessThanOrEqual(last);
    const { cursor } = d;
    await d.send(click(upper ? 15 : 4, 20));
    expect(d.cursor).toEqual(cursor);
    // F8 would scroll the other file if the click had made it active.
    await d.send(f(8), f(7));
    expect(other(d, upper)).toEqual(before);
    await d.send(key('Enter'));
    expect(d.dividers).toEqual([11]);
    expect(d.lines[first]).toMatch(/EDIT .*c\.txt/);
    expect(other(d, upper)).toEqual(before);
    // Now that the file is open, the line can be crossed again.
    await d.send(click(upper ? 10 : 12, 20), key(upper ? 'Down' : 'Up'));
    expect(d.cursor.row).toBe(upper ? 12 : 10);
  });

  it.each(PARTS)('opens the file in $name, where it was requested', async (part) => {
    const d = new Driver();
    d.state.saveProfile({ ...d.state.loadProfile('TXT'), imacro: 'START' });
    await d.send(click(part.line, 40), f(2), click(part.top + 1, 14));
    expect(d.dividers).toEqual([part.line]);
    await d.send('=2', key('Enter'));
    // The entry panel has the whole window, and so has the panel of the macro.
    expect(d.dividers).toEqual([]);
    // The cursor is on PROJECT, seven fields before DATA SET NAME.
    await d.send(...Array.from({ length: 7 }, () => key('Tab')), d.path('c.txt'), key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.lines[0]).toContain('TALL PANEL');
    await d.send(key('Up'), key('Down'), click(part.line, 40), click(part.top ? 5 : 20, 40));
    expect(d.lines[0]).toContain('TALL PANEL');
    await d.send(key('Enter'));
    expect(d.lines[0]).toMatch(/EDIT .*c\.txt/);
    // The other screen still has its menu, and next to it the file is in the part of the request.
    await d.send(f(9));
    expect(d.dividers).toEqual([part.line]);
    expect(d.lines[part.top]).toMatch(/EDIT .*c\.txt/);
    expect(d.lines[part.top ? 0 : part.line + 1]).toContain('PRIMARY OPTION MENU');
  });
});

describe('the tutorial in one part', () => {
  it('can be left over the line and entered again, and gets the keys only while the cursor is there', async () => {
    const d = new Driver();
    await d.app.openFile('a.txt');
    await d.send(click(11, 40), f(2), 't', key('Enter'));
    expect(d.dividers).toEqual([11]);
    expect(d.lines[12]).toContain('TUTORIAL');
    // From the command line in the second row the second Up goes over the line.
    await d.send(key('Up'), key('Up'));
    expect(d.cursor).toEqual({ row: 10, col: 14 });
    const tutorial = d.lines.slice(12);
    await d.send(f(8));
    expect(d.lines.slice(0, 11).join('\n')).not.toContain('a line 1.');
    expect(d.lines.slice(12)).toEqual(tutorial);
    await d.send(click(10, 20), key('Down'));
    expect(d.cursor.row).toBeGreaterThanOrEqual(12);
    expect(d.lines.slice(12)).toEqual(tutorial);
    const file = d.lines.slice(0, 11);
    await d.send(f(8));
    expect(d.lines.slice(12)).not.toEqual(tutorial);
    expect(d.lines.slice(0, 11)).toEqual(file);
    // END leaves the tutorial and not the file.
    await d.send(f(3));
    expect(d.lines[12]).toContain('PRIMARY OPTION MENU');
    expect(d.lines[0]).toMatch(/EDIT .*a\.txt/);
  });

  it('is entered from above in its first row, and the cursor keeps its column', async () => {
    const d = new Driver();
    await d.app.openFile('a.txt');
    await d.send(click(11, 40), f(2), 't', key('Enter'), click(10, 20), key('Down'));
    expect(d.lines[12]).toContain('TUTORIAL');
    expect(d.cursor).toEqual({ row: 12, col: 20 });
  });

  it('crosses from the tutorial above into the file below, and back', async () => {
    const d = new Driver();
    await d.send(click(11, 40), f(2));
    await d.app.openFile('a.txt');
    await d.send(click(1, 14), 't', key('Enter'));
    expect(d.lines[0]).toContain('TUTORIAL');
    await d.send(click(10, 30), key('Down'));
    expect(d.cursor).toEqual({ row: 12, col: 30 });
    await d.send(key('Up'));
    expect(d.cursor).toEqual({ row: 10, col: 30 });
    expect(d.lines[0]).toContain('TUTORIAL');
  });

  it('gets the whole window in a low part, and gives it back', async () => {
    const d = new Driver();
    await d.send(click(20, 40), f(2), 't', key('Enter'));
    expect(d.dividers).toEqual([]);
    expect(d.lines[0]).toContain('TUTORIAL');
    await d.send(f(3));
    expect(d.dividers).toEqual([20]);
  });
});
