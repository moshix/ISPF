import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { frameText, textColumns, type InputEvent, type NamedKey, type ScreenFrame } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';
import { layoutForm } from '../../packages/panels/src/formlayout.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-sizes-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  private changed = 0;
  readonly app: App;
  constructor() {
    folders.push(this.dir);
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      ai: { folder: join(this.dir, 'ai'), environmentKey: '', baseUrl: 'http://127.0.0.1:1/v1' },
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => undefined,
    });
    this.app.resize(24, 80);
    this.app.start();
  }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  async send(...events: (InputEvent | string)[]): Promise<void> {
    for (const e of events) this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
    await this.settle();
  }
  key(key: NamedKey): InputEvent { return { type: 'key', key }; }
  f(number: number): InputEvent { return { type: 'function', number }; }
  async enter(text = ''): Promise<void> { await this.send(...(text ? [text] : []), this.key('Enter')); }
  /** A command on the command line, wherever the cursor is. */
  async go(command: string): Promise<void> {
    await this.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, this.key('EraseEof'));
    await this.enter(command);
  }
  at(rows: number, cols: number): ScreenFrame {
    this.app.resize(rows, cols);
    return this.app.render();
  }
  text(rows: number, cols: number): string { return frameText(this.at(rows, cols)).join('\n'); }
  async fill(folder = 'data'): Promise<string> {
    const path = join(this.dir, folder);
    mkdirSync(join(path, 'folder'), { recursive: true });
    for (const name of ['a.ts', 'customer-report-generator.ts', '漢字のとても長いファイルの名前です.txt']) writeFileSync(join(path, name), 'function one() {\n  return 2;\n}\n'.repeat(30));
    return path;
  }
}

/** Every panel of the application, and how to reach it from the main menu. */
const PANELS: Readonly<Record<string, (d: Driver) => Promise<void>>> = {
  menu: async () => undefined,
  ...Object.fromEntries(['0', '0.1', '0.3', '0.4', '0.7', '0.8', '1', '2', '3', '3.1', '3.3', '3.4', '3.14', '6', 'T'].map((option) => [option, (d: Driver) => d.go(`=${option}`)])),
  message: async (d) => { await d.go('=2'); await d.enter(); await d.send(d.f(1)); },
  'tutorial topic': async (d) => { await d.go('=T'); await d.enter('3'); },
  dslist: async (d) => d.app.openFile(await d.fill()),
  'dslist with a long message': async (d) => { await d.app.openFile(await d.fill()); await d.go('nonsense'); },
  members: async (d) => {
    await d.fill('lib/P/G/T');
    await d.go('=2');
    for (const [id, value] of [['project', 'P'], ['group1', 'G'], ['type', 'T']] as const) d.state.settings.fields[id] = value;
    await d.go('=2');
    await d.enter();
  },
  'found lines': async (d) => { await d.fill(); await d.go('=3.14'); await d.enter('return'); },
  'found files': async (d) => { await d.fill(); await d.go('=3.14'); await d.send(d.key('Tab'), d.key('Tab')); await d.enter('*.ts'); },
  'swap list': async (d) => { await d.go('=2'); await d.send(d.f(2)); await d.go('swap list'); },
  editor: async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('showblocks on'); await d.go('cols'); },
  'editor with hidden lines': async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('x all'); },
  'editor with a message': async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('sort nonsense'); await d.send(d.f(1)); },
  'editor with wide characters': async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('hex on'); await d.go("c return '漢字👨‍👩‍👧' all"); },
  browse: async (d) => d.app.openFile(join(await d.fill(), 'a.ts'), { browse: true }),
  'confirm leave': async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('autosave off'); await d.go('c return yy all'); await d.send(d.f(3)); },
  'confirm delete': async (d) => { await d.app.openFile(await d.fill()); await d.send(d.key('Down'), d.key('Down')); await d.enter('D'); },
  rename: async (d) => { await d.app.openFile(await d.fill()); await d.send(d.key('Down'), d.key('Down')); await d.enter('R'); },
  ai: async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('ai'); },
  'ai with an error': async (d) => { await d.app.openFile(join(await d.fill(), 'a.ts')); await d.go('ai'); await d.enter('what is this?'); },
  split: async (d) => { await d.go('=3.14'); await d.send({ type: 'mouse', action: 'down', at: { row: 10, col: 20 } }, d.f(2)); await d.enter('=0.1'); },
  ...(existsSync(helper) ? { 'command output': async (d: Driver) => { await d.go('=6'); await d.enter('seq 1 60'); await expect.poll(() => d.text(24, 80)).toContain('RETURN CODE 0'); } } : {}),
};
/** What each of them must show, so that a test never looks at another panel by mistake. */
const SHOWN: Readonly<Record<string, RegExp>> = {
  menu: /PRIMARY OPTION MENU/, 0: /ISPF PARAMETER/, 0.1: /TERMINAL CHAR/, 0.3: /PF KEY DEF/, 0.4: /DISPLAY CHAR/, 0.7: /ENVIRON SETTINGS/, 0.8: /AI SETTINGS/,
  1: /BROWSE - ENTRY/, 2: /EDIT - ENTRY/, 3: /UTILITY SEL/, 3.1: /LIBRARY UTIL/, 3.3: /MOVE\/COPY UTIL/, 3.4: /DATA SET LIST/, 3.14: /SEARCH-FOR UTIL/, 6: /COMMAND ENTRY/, T: /TUTORIAL/,
  message: /Fill in PROJECT/, 'tutorial topic': /TUTORIAL - /, dslist: /DSLIST ---[^]*FOLDER/, 'dslist with a long message': /INVALID COMMAND[^]*not a command of this list/,
  members: /EDIT --- P\.G\.T[^]*a\.ts/, 'found lines': /SEARCH-FOR --- return/, 'found files': /SEARCH-FOR --- [^]*SIZE/, 'swap list': /TASK LIST/,
  editor: /=COLS>/, 'editor with hidden lines': /90 LINE\(S\) NOT DISPLAYED/, 'editor with a message': /EDIT - *-* .*\n.*\n \S.*[a-z]/, 'editor with wide characters': /漢字/, browse: /^ BROWSE/,
  'confirm leave': /CONFIRM LEAVE/, 'confirm delete': /CONFIRM DELETE/, rename: /RENAME/, ai: /ASK AI/, 'ai with an error': /ASK AI[^]*NO API KEY|ASK AI[^]*\*\*\*/, split: /SEARCH-FOR UTIL[^]*TERMINAL CHAR/, 'command output': /COMMAND ENTRY[^]*60/,
};
const FORMS = ['0.1', '0.3', '0.4', '0.7', '0.8', '1', '2', '3.1', '3.3', '3.4', '3.14', 'confirm delete', 'rename'];

const WIDTHS = [...Array.from({ length: 61 }, (_, i) => 20 + i), 81, 90, 99, 100, 120, 132, 133, 160, 180, 200, 250];
const HEIGHTS = [4, 5, 6, 7, 8, 9, 10, 12, 15, 16, 24, 43, 100];

const columnsOf = (row: ScreenFrame['lines'][number]): number => row.reduce((n, run) => n + (run.cells?.length ?? run.text.length), 0);
/** Input fields below the command line. */
const fieldsOf = (frame: ScreenFrame): number[] => frame.lines.slice(2).flatMap((row) => row.filter((run) => run.input).map((run) => textColumns(run.text)));
/** All text below the command line in one piece, so that a word that had to be broken is found too. */
const wholeText = (frame: ScreenFrame): string => frame.lines.slice(2).map((row) => row.filter((run) => !run.input).map((run) => run.text).join(' ').trim()).join('').replace(/\s+/g, '');

describe('every panel in every size', () => {
  it.each(Object.keys(PANELS))('%s', async (name) => {
    const d = new Driver();
    await PANELS[name]!(d);
    expect(d.text(24, 80)).toMatch(SHOWN[name]!);
    for (const cols of WIDTHS) {
      for (const rows of HEIGHTS) {
        const frame = d.at(rows, cols);
        const size = `${rows}x${cols}`;
        expect([frame.rows, frame.cols, frame.lines.length], size).toEqual([rows, cols, rows]);
        expect(frame.lines.every((row) => columnsOf(row) === cols), size).toBe(true);
        const { row, col } = frame.cursor;
        expect(row >= 0 && row < rows && col >= 0 && col < cols, size).toBe(true);
        // The arrow of the command line shows where commands go, also in the narrowest window.
        // A low AI panel tells in its place what is sent.
        if (!name.includes('command') && !(name.startsWith('ai') && rows < 10)) expect(frameText(frame)[1], size).toMatch(/===>/);
      }
    }
    // Whatever the sizes between, the panel is the same again.
    const before = d.text(24, 80);
    d.at(4, 20);
    d.at(100, 250);
    expect(d.text(24, 80)).toBe(before);
  }, 60_000);

  it('the smallest windows get a part of the smallest layout, and nothing is lost', async () => {
    const d = new Driver();
    await d.go('=3.14');
    await d.send('needle');
    for (const [rows, cols] of [[1, 1], [0, 0], [3, 200], [100, 5]] as const) {
      const frame = d.at(rows, cols);
      expect([frame.rows, frame.cols]).toEqual([Math.max(4, rows), Math.max(20, cols)]);
      await d.send('x', d.key('Backspace'), d.key('Tab'), d.key('BackTab'), d.key('End'));
    }
    expect(d.text(24, 80)).toMatch(/SEARCH STRING ===> needle$/m);
  });
});

describe('fill-in panels', () => {
  it.each(FORMS)('%s keeps its fields and texts', async (name) => {
    const d = new Driver();
    await PANELS[name]!(d);
    const usual = d.at(100, 80);
    const fields = fieldsOf(usual);
    const words = frameText({ ...usual, lines: usual.lines.slice(2).map((row) => row.filter((run) => !run.input)) }).join(' ').split(/\s+/).filter((w) => w && w !== '===>');
    for (const cols of WIDTHS) {
      const frame = d.at(100, cols);
      const now = fieldsOf(frame);
      expect(now.length, `${cols}`).toBe(fields.length);
      now.forEach((width, i) => {
        const before = fields[i]!;
        // Short fields keep their width. Long ones use the window, with all that is left next to their arrow.
        if (before < 30) expect(width, `${cols}`).toBeGreaterThanOrEqual(Math.min(before, cols - 11));
        else if (cols <= 80) expect(width, `${cols}`).toBeGreaterThanOrEqual(Math.min(28, cols - 7));
        else expect(width, `${cols}`).toBe(before + cols - 80);
      });
      const text = wholeText(frame);
      for (const word of words) expect(text.includes(word), `${cols}: ${word}`).toBe(true);
    }
  });

  it('every field can be reached in a low window, with its label', async () => {
    const d = new Driver();
    await d.go('=3.14');
    for (const [rows, cols] of [[4, 80], [4, 20], [6, 40]] as const) {
      const labels = new Set<string>();
      for (let i = 0; i < 12; i++) {
        const frame = d.at(rows, cols);
        const { row, col } = frame.cursor;
        let from = 0;
        expect(frame.lines[row]!.find((run) => (from += run.text.length) > col)?.input).toBe(true);
        for (const label of ['SEARCH STRING', 'FOLDER', 'FILE NAMES', 'EXCLUDE FILES', 'EXCLUDE TEXT', 'CHANGED', 'SIZE', 'EXACT CASE']) if (frameText(frame).slice(Math.max(2, row - 1), row + 1).join(' ').includes(label)) labels.add(label);
        await d.send(d.key('Tab'));
      }
      expect(labels.size, `${rows}x${cols}`).toBe(8);
    }
  });

  it('scrolls to the texts below the fields', async () => {
    const d = new Driver();
    await d.go('=3.14');
    expect(d.text(8, 80)).toContain('MORE:  +');
    expect(d.text(8, 80)).not.toContain('F1 has more help');
    for (let i = 0; i < 4; i++) await d.send(d.f(8));
    expect(d.text(8, 80)).toMatch(/MORE: - *\n COMMAND[^]*F1 has more help/);
    // The cursor goes along, to the field that is still in view.
    expect(d.at(8, 80).cursor).toEqual({ row: 2, col: 20 });
    for (let i = 0; i < 4; i++) await d.send(d.key('PageUp'));
    expect(d.text(8, 80)).toContain('SEARCH STRING');
    expect(d.text(24, 80)).not.toContain('MORE:');
  });

  it('the question before leaving fits a part with four rows', async () => {
    const d = new Driver();
    await PANELS['confirm leave']!(d);
    expect(d.text(4, 40)).toMatch(/CONFIRM LEAVE[^]*a\.ts[^]*S=Save D=Discard F3=Back ===>/);
    expect(d.text(4, 80)).toMatch(/a\.ts[^]*S saves, D discards, F3 goes back ===>/);
  });

  it('typing goes on while the size changes', async () => {
    const d = new Driver();
    await d.go('=0.7');
    await d.send(d.key('EraseEof'), '/one');
    d.at(6, 24);
    await d.send('/two');
    d.at(50, 200);
    await d.send('/three');
    const frame = d.at(24, 80);
    expect(frameText(frame)[3]).toContain('===> /one/two/three');
    expect(frame.cursor).toEqual({ row: 3, col: 24 + '/one/two/three'.length });
  });

  it('a click finds the character in a field that shows the end of its value', async () => {
    const d = new Driver();
    await d.go('=0.7');
    await d.send(d.key('EraseEof'), 'abcdefghijklmnopqrstuvwxyz');
    const { cursor } = d.at(24, 20);
    await d.send({ type: 'mouse', action: 'down', at: { row: cursor.row, col: cursor.col - 2 } }, 'X');
    expect(d.text(24, 80)).toContain('abcdefghijklmnopqrstuvwxXz'.slice(0, 24));
  });

  it('a menu shows every option, and shortens texts only when the window is low', () => {
    const menu = [{ option: '1', name: 'BROWSE', text: 'Display source data or output listings', aside: 'TIME     - 12:00' }, { option: '2', name: 'EDIT', text: 'Create or change source data' }];
    const text = (rows: number, cols: number): string => layoutForm(['', ...menu], rows, cols).texts.map((t) => t.text).join(' ');
    expect(text(24, 40)).toContain('Display source data or output listings');
    expect(text(4, 40)).toMatch(/Display source data or\.\.\. .*Create or change/);
    expect(text(24, 40)).toContain('TIME');
    const asideCol = (cols: number): number | undefined => layoutForm(menu, 24, cols).texts.find((t) => t.text.startsWith('TIME'))?.col;
    expect([asideCol(80), asideCol(180)]).toEqual([62, 160]);
  });
});

describe('lists', () => {
  const row = (text: string, name: string): string => text.split('\n').find((l) => l.includes(name)) ?? '';

  it('drop the time, then shorten the date, then drop the size', async () => {
    const d = new Driver();
    const path = await d.fill();
    rmSync(join(path, '漢字のとても長いファイルの名前です.txt'));
    await d.app.openFile(path);
    const line = (cols: number): string => row(d.text(24, cols), 'customer');
    expect(line(80)).toMatch(/customer-report-generator\.ts +\d\d\/[A-Z][a-z]+\/\d{4} +\d\d:\d\d +\d+$/);
    expect(line(69)).toMatch(/customer-report-generator\.ts \d\d\/[A-Z][a-z]+\/\d{4} +\d+$/);
    expect(line(63)).toMatch(/customer-report-generator\.ts \d\d\/[A-Z][a-z]{2}\/\d{4} +\d+$/);
    expect(line(60)).toMatch(/customer-report-generator\.ts +\d\d\/[A-Z][a-z]{2}\/\d{4} +\d+$/);
    expect(line(45)).toMatch(/customer-report-generator\.ts +\d\d\/[A-Z][a-z]{2}\/\d{4}$/);
    expect(line(40)).toMatch(/customer-report-generator\.ts$/);
    expect(line(20)).toMatch(/customer-\+/);
    for (const cols of WIDTHS) {
      const text = d.text(24, cols);
      expect(row(text, ' folder'), `${cols}`).toMatch(/folder +FOLDER$/);
      expect(row(text, ' a.ts'), `${cols}`).not.toBe('');
    }
  });

  it('one extremely long name does not cost the details of the others', async () => {
    const d = new Driver();
    const path = await d.fill();
    rmSync(join(path, '漢字のとても長いファイルの名前です.txt'));
    writeFileSync(join(path, `${'n'.repeat(90)}.txt`), '');
    await d.app.openFile(path);
    expect(row(d.text(24, 60), ' a.ts')).toMatch(/\d\d\/[A-Z][a-z]{2}\/\d{4} +\d+$/);
    expect(row(d.text(24, 80), ' a.ts')).toMatch(/\d\d:\d\d +\d+$/);
    expect(row(d.text(24, 80), 'nnn')).toMatch(/n{20,}\+/);
    expect(row(d.text(24, 180), 'nnn')).toContain(`${'n'.repeat(90)}.txt`);
  });

  it('keep the columns next to the names in a wide window', async () => {
    const d = new Driver();
    await PANELS['dslist']!(d);
    for (const cols of [120, 180, 250]) expect(row(d.text(24, cols), 'CHANGED').indexOf('CHANGED')).toBeLessThan(50);
  });

  it('show names and as much text as fits for found lines', async () => {
    const d = new Driver();
    await PANELS['found lines']!(d);
    expect(d.text(24, 80)).toMatch(/data\/a\.ts:2 +return 2/);
    expect(d.text(24, 40)).toMatch(/data\/a\.ts:2 +return 2/);
    expect(d.text(24, 20)).toMatch(/data\/a\.ts:2$/m);
  });

  it('keep the row of the cursor when the window gets lower', async () => {
    const d = new Driver();
    const path = await d.fill();
    for (let i = 0; i < 30; i++) writeFileSync(join(path, `z${String(i).padStart(2, '0')}`), '');
    await d.app.openFile(path);
    await d.send(...Array.from({ length: 12 }, () => d.key('Down')), 'E');
    const marked = (rows: number, cols: number): string => { const f = d.at(rows, cols); return frameText(f)[f.cursor.row]!.slice(1, 6); };
    const before = marked(24, 80);
    expect(before).toContain('E z');
    for (const [rows, cols] of [[5, 40], [4, 20], [60, 200]] as const) expect(marked(rows, cols)).toBe(before);
  });

  it('F1 shows a message that does not fit', async () => {
    const d = new Driver();
    await PANELS['dslist with a long message']!(d);
    d.at(24, 30);
    await d.send(d.f(1));
    expect(wholeText(d.at(24, 30))).toContain('isnotacommandofthislist');
  });
});

describe('messages', () => {
  it('have priority over the title', async () => {
    const d = new Driver();
    await d.go('=0.1');
    await d.enter('nonsense');
    expect(d.text(24, 40).split('\n')[0]).toMatch(/^ - TERMINAL CHARA.* INVALID SCREEN SIZE$/);
    expect(d.text(24, 20).split('\n')[0]).toContain('INVALID SCREEN SIZE'.slice(0, 18));
  });

  it('can be read in full in parts when the window is low', async () => {
    const d = new Driver();
    await d.go('=2');
    await d.enter();
    let seen = '';
    d.at(4, 20);
    for (let i = 0; i < 4; i++) { await d.send(d.f(1)); seen += wholeText(d.at(4, 20)).replace('+', ''); }
    expect(seen).toContain('FillinPROJECT,GROUPandTYPE,orthepathofafile');
  });

  it('do not hide what is typed', async () => {
    const d = new Driver();
    await d.go('=2');
    await d.enter();
    await d.send(d.f(1));
    expect(d.text(8, 30)).toContain('Fill in PROJECT');
    await d.send('P53');
    d.at(24, 30);
    await d.send(d.key('End'), 'X');
    expect(d.text(24, 30)).toContain('P53');
  });
});

describe('the editor', () => {
  it('keeps the cursor, the typed command and the top line in all sizes', async () => {
    const d = new Driver();
    await PANELS['editor']!(d);
    await d.send({ type: 'mouse', action: 'down', at: { row: 18, col: 22 } }, 'QQ');
    const here = (): string => { const { row: r, col } = d.app.render().cursor; return frameText(d.app.render())[r]!.slice(col - 2, col); };
    expect(here()).toBe('QQ');
    for (const [rows, cols] of [[4, 20], [24, 80], [8, 40], [60, 200], [5, 250], [100, 21]] as const) { d.at(rows, cols); expect(here(), `${rows}x${cols}`).toBe('QQ'); }
    await d.go('find something long to type'.slice(0, 15));
    await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, d.key('EraseEof'), 'change abcdefghijklmnop');
    d.at(10, 20);
    await d.send('Z');
    expect(d.text(24, 80)).toContain('COMMAND ===> change abcdefghijklmnopZ');
  });

  it('shortens the labels and keeps the name', async () => {
    const d = new Driver();
    await PANELS['browse']!(d);
    const top = (cols: number): string[] => d.text(24, cols).split('\n').slice(0, 2);
    expect(top(80)[0]).toMatch(/^ BROWSE ---- .*a\.ts -*-? ?COLUMNS 001 072$/);
    expect(top(80)[1]).toMatch(/^ COMMAND ===> .* SCROLL ===> CSR$/);
    expect(top(50)[1]).toMatch(/^ COMMAND ===> .* SCR> CSR$/);
    expect(top(40)[0]).toMatch(/^ BROWSE - \.\.\..*a\.ts +COL 001 032$/);
    expect(top(40)[1]).toMatch(/^ ===> .* SCR> CSR$/);
    expect(top(20)[0]).toMatch(/a\.ts/);
    expect(top(20)[1]).toMatch(/^ ===>$/);
  });

  it('goes to the commands when the field for SCROLL has no room', async () => {
    const d = new Driver();
    await PANELS['browse']!(d);
    await d.send(d.key('Home'), d.key('Home'), d.key('Tab'));
    expect(d.at(24, 80).cursor).toEqual({ row: 1, col: 75 });
    expect(d.at(24, 20).cursor).toEqual({ row: 1, col: 6 });
    await d.send(d.key('Tab'));
    expect(d.at(24, 20).cursor.row).toBeGreaterThan(1);
  });
});

it('a fixed size does not follow the window', async () => {
  const d = new Driver();
  d.state.settings.screen = '24X80';
  for (const [rows, cols] of [[24, 80], [60, 200]] as const) expect([d.at(rows, cols).rows, d.at(rows, cols).cols]).toEqual([24, 80]);
});

it('a fixed size that is larger than the window leaves nothing out of reach', async () => {
  const d = new Driver();
  d.state.settings.screen = '43X80';
  await d.go('=T');
  await d.enter('FIND');
  const frame = d.at(24, 60);
  expect([frame.rows, frame.cols]).toEqual([24, 60]);
  // All that is in the topic comes into the window with F8, as it does without a fixed size.
  const read = async (): Promise<string> => {
    let text = '';
    for (let i = 0; i < 12; i++) { text += d.text(24, 60); await d.send(d.f(8)); }
    return text;
  };
  const fixed = await read();
  d.state.settings.screen = 'ADAPT';
  await d.go('FIND');
  expect(fixed).toBe(await read());
  d.state.settings.screen = '43X80';
  expect([d.at(60, 200).rows, d.at(60, 200).cols]).toEqual([43, 80]);
  expect(d.app.fixedSize).toEqual({ rows: 43, cols: 80 });
});

it('the tutorial has the short label in narrow windows, and the cursor is in its field', async () => {
  const d = new Driver();
  await d.go('=T');
  await d.send('abc');
  for (const [cols, label, col] of [[80, ' COMMAND ===> abc', 17], [35, ' COMMAND ===> abc', 17], [34, ' ===> abc', 9], [20, ' ===> abc', 9]] as const) {
    expect(d.text(24, cols).split('\n')[1]).toBe(label);
    expect(d.at(24, cols).cursor).toEqual({ row: 1, col });
  }
  await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 7 } }, 'X');
  expect(d.text(24, 20)).toContain('===> aXc');
});

it.skipIf(!existsSync(helper))('option 6 has room for output in small windows', async () => {
  const d = new Driver();
  await PANELS['command output']!(d);
  for (const [rows, cols] of [[24, 80], [12, 40], [7, 40], [5, 30], [30, 180]] as const) {
    const text = d.text(rows, cols);
    expect(text, `${rows}x${cols}`).toMatch(/^60$/m);
    expect(text, `${rows}x${cols}`).toMatch(/===>[^]*===>/);
  }
});
