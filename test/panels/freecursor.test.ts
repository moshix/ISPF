import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, runCells, type InputEvent, type NamedKey, type Position } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-free-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  readonly app: App;
  private changed = 0;
  constructor(rows = 24, cols = 80) {
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.app = new App({
      state: this.state, cwd: this.dir, helper: '', terminal: 'TEST',
      clipboard: { read: async () => 'pasted', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => undefined,
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  async send(...events: (InputEvent | string)[]): Promise<void> {
    for (const e of events) this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  get lines(): string[] { return frameText(this.app.render()); }
  get cursor(): Position { return this.app.render().cursor; }
  /** Text of the underlined cells of a row. */
  underlined(row: number): string {
    return this.app.render().lines[row]!.flatMap((r) => (r.underline ? runCells(r) : [])).join('');
  }
}
const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
const times = (n: number, name: NamedKey): InputEvent[] => Array.from({ length: n }, () => key(name));
const F2: InputEvent = { type: 'function', number: 2 };
const click = (row: number, col: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col } });

describe('the cursor on the menu', () => {
  it('goes to every row and column, and stops at the edges', async () => {
    const d = new Driver();
    const { row, col } = d.cursor;
    await d.send(...times(12, 'Down'), ...times(5, 'Right'));
    expect(d.cursor).toEqual({ row: row + 12, col: col + 5 });
    await d.send(...times(40, 'Down'), ...times(100, 'Right'));
    expect(d.cursor).toEqual({ row: 23, col: 79 });
    await d.send(...times(40, 'Up'), ...times(100, 'Left'));
    expect(d.cursor).toEqual({ row: 0, col: 0 });
  });

  it('F2 divides the window at its row, whatever the column', async () => {
    for (const moves of [times(11, 'Down'), [...times(11, 'Down'), ...times(30, 'Right')], [click(12, 3)], [click(12, 70)]]) {
      const d = new Driver();
      await d.send(...moves);
      expect(d.cursor.row).toBe(12);
      await d.send(F2);
      expect(d.lines[12]).toMatch(/^\. \. \./);
      expect(d.lines[13]).toContain('PRIMARY OPTION MENU');
    }
  });

  it('a typed SPLIT also takes the row, and F2 in the lower part moves the line', async () => {
    const d = new Driver(40);
    await d.send('split', ...times(9, 'Down'), key('Enter'));
    expect(d.lines[10]).toMatch(/^\. \. \./);
    await d.send(click(25, 40), F2);
    expect(d.lines[25]).toMatch(/^\. \. \./);
  });

  it('stays on the screen when the window becomes smaller', async () => {
    const d = new Driver();
    await d.send(click(22, 78));
    d.app.resize(10, 40);
    expect(d.cursor).toEqual({ row: 9, col: 39 });
    await d.send(key('Up'));
    expect(d.cursor).toEqual({ row: 8, col: 39 });
  });

  it('typing outside of a field changes nothing and beeps', async () => {
    const d = new Driver();
    await d.send('abc', ...times(8, 'Down'));
    const before = d.lines;
    for (const e of ['X', key('Delete'), key('Backspace'), key('EraseEof'), { type: 'paste', text: 'X' }, { type: 'pasteClipboard' }] as const) {
      await d.send(e);
      expect(d.lines).toEqual(before);
      expect(d.app.render().alarm).toBe(true);
    }
    await d.send(key('Tab'), 'X');
    expect(d.lines[1]).toContain('Xbc');
    expect(d.app.render().alarm).toBe(false);
  });

  it('typing after the end of a value in its field goes on there', async () => {
    const d = new Driver();
    const { col } = d.cursor;
    await d.send(...times(6, 'Right'));
    expect(d.cursor).toEqual({ row: 1, col: col + 6 });
    await d.send('T');
    expect(d.cursor).toEqual({ row: 1, col: col + 1 });
    await d.send(...times(3, 'Right'), key('Backspace'));
    expect(d.lines[1]).toContain('===> T');
    expect(d.cursor).toEqual({ row: 1, col: col + 3 });
  });
});

it('a letter below the last item of a list does not mark that item', async () => {
  const d = new Driver();
  writeFileSync(join(d.dir, 'only.txt'), 'x\n');
  await d.send('=3.4', key('Enter'));
  await d.send(key('Enter'));
  const last = d.lines.findIndex((l) => l.includes('**END**'));
  expect(last).toBeGreaterThan(3);
  await d.send(click(last + 2, 1));
  expect(d.cursor).toEqual({ row: last + 2, col: 1 });
  const before = d.lines;
  await d.send('D');
  expect(d.lines).toEqual(before);
  // Back in the column of the marks the letter goes to its item.
  await d.send(...times(3, 'Up'), 'S');
  expect(d.lines[last - 1]).toMatch(/^ S/);
});

it('below the last line of a file the cursor moves, and typing leaves the file alone', async () => {
  const d = new Driver();
  const path = join(d.dir, 'a.txt');
  writeFileSync(path, 'one\ntwo\n');
  await d.app.openFile('a.txt');
  await d.send(click(3, 10), ...times(9, 'Down'));
  expect(d.cursor).toEqual({ row: 12, col: 10 });
  await d.send('X', key('Delete'));
  expect(d.app.hasUnsavedChanges()).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe('one\ntwo\n');
  await d.send(F2);
  expect(d.lines[12]).toMatch(/^\. \. \./);
});

it('input fields are underlined, also empty ones, and the text around them is not', async () => {
  const d = new Driver();
  expect(d.underlined(1).length).toBeGreaterThan(20);
  expect(d.underlined(1).trim()).toBe('');
  expect(d.underlined(4)).toBe('');
  await d.send('=3.14', key('Enter'));
  const row = d.lines.findIndex((l) => l.includes('EXCLUDE TEXT'));
  expect(d.underlined(row).length).toBeGreaterThan(10);
  expect(d.underlined(row)).not.toContain('EXCLUDE');
  writeFileSync(join(d.dir, 'a.txt'), 'one\n');
  await d.app.openFile('a.txt');
  expect(d.underlined(1)).toContain('CSR');
  expect(d.underlined(3)).toBe('');
});

describe('places outside of the fields', () => {
  it('F2 twice in the lower part moves the line and keeps the window divided', async () => {
    const d = new Driver(40);
    await d.send(click(10, 5), F2, click(25, 40), F2);
    expect(d.lines[25]).toMatch(/^\. \. \./);
    expect(d.cursor.row).toBeGreaterThan(25);
    expect(d.cursor.row).toBeLessThan(30);
    await d.send(F2);
    expect(d.lines.filter((l) => /^\. \. \./.test(l))).toHaveLength(1);
  });

  it('the arrows of the tutorial work after the window became smaller', async () => {
    const d = new Driver();
    await d.send('t', key('Enter'), click(22, 70));
    d.app.resize(10, 40);
    expect(d.cursor).toEqual({ row: 9, col: 39 });
    await d.send(key('Up'), key('Left'));
    expect(d.cursor).toEqual({ row: 8, col: 38 });
  });

  it('Tab goes to the next field also when it is out of view', async () => {
    const d = new Driver(7);
    await d.send('=3.14', key('Enter'), click(6, 79));
    expect(d.cursor).toEqual({ row: 6, col: 79 });
    expect(d.lines.join('\n')).not.toContain('CHANGED FROM');
    await d.send(key('Tab'));
    expect(d.lines[d.cursor.row]).toContain('CHANGED FROM');
  });

  it('the cursor passes excluded lines in its column, and scrolls at the edges', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), Array.from({ length: 60 }, (_, i) => `this is line number ${i + 1}`).join('\n'));
    await d.app.openFile('a.txt');
    await d.send(click(4, 1), 'xx', click(6, 1), 'xx', key('Enter'), click(3, 25), key('Down'));
    expect(d.lines[4]).toContain('NOT DISPLAYED');
    expect(d.cursor).toEqual({ row: 4, col: 25 });
    await d.send(key('Down'), 'Z');
    expect(d.cursor.row).toBe(5);
    expect(d.lines[5]).toContain('Z');
    await d.send(...times(90, 'Down'));
    expect(d.lines.join('\n')).toContain('line number 60');
    await d.send(...times(120, 'Up'));
    expect(d.lines[2]).toContain('TOP OF DATA');
    expect(d.cursor.row).toBe(0);
  });
});

describe('F2 at the edges of the window', () => {
  const dividers = (d: Driver): number[] => d.lines.flatMap((l, row) => (/^\. \. \./.test(l) ? [row] : []));

  it('divides at every row but the last, and from the first row at the second', async () => {
    for (const [row, line] of [[0, 1], [1, 1], [2, 2], [3, 3], [12, 12], [18, 18], [19, 19], [20, 20], [21, 21], [22, 22]] as const) {
      const d = new Driver();
      await d.send(click(row, 40));
      expect(d.cursor.row).toBe(row);
      await d.send(F2);
      expect(dividers(d), `row ${row}`).toEqual([line]);
      expect(d.lines).toHaveLength(24);
      expect(d.lines[line + 1]).toContain('PRIMARY OPTION MENU');
      expect(d.cursor.row).toBeGreaterThan(line);
    }
  });

  it('does nothing in the last row', async () => {
    const d = new Driver();
    await d.send(click(23, 40));
    const before = d.lines;
    await d.send(F2);
    expect(d.lines).toEqual(before);
    expect(d.cursor).toEqual({ row: 23, col: 40 });
    await d.send({ type: 'function', number: 9 });
    expect(d.lines.join('\n')).toContain('NO OTHER SCREEN');
  });

  it('a low part shows its first rows, and F9 gives it the whole window', async () => {
    const d = await lowFile();
    expect(dividers(d)).toEqual([1]);
    expect(d.lines[0]).toContain('EDIT');
    await d.send(F9);
    expect(dividers(d)).toEqual([]);
    expect(d.lines[3]).toContain('line 1');
    await d.send(F9);
    expect(dividers(d)).toEqual([1]);
  });

  it('commands can be entered in a low part, and a panel opened there gets room', async () => {
    const d = new Driver();
    await d.send(click(20, 40), F2);
    expect(dividers(d)).toEqual([20]);
    expect(d.cursor.row).toBe(22);
    await d.send('1');
    expect(d.lines[22]).toMatch(/OPTION +===> 1/);
    expect(dividers(d)).toEqual([20]);
    await d.send(key('Enter'));
    expect(dividers(d)).toEqual([]);
    expect(d.lines[0]).toContain('BROWSE');
    // Back at the menu, the window is divided as before.
    await d.send({ type: 'function', number: 3 });
    expect(dividers(d)).toEqual([20]);
  });

  it('a part of one row gets the whole window when the cursor goes on from its title', async () => {
    const d = new Driver();
    await d.send(click(22, 40), F2);
    expect(dividers(d)).toEqual([22]);
    expect(d.cursor.row).toBe(23);
    await d.send(key('Down'));
    expect(dividers(d)).toEqual([]);
    expect(d.cursor.row).toBe(1);
  });

  it('F2 moves the line of a divided window to every row, from both parts', async () => {
    for (const row of [1, 2, 3, 8]) {
      const d = new Driver();
      await d.send(click(12, 40), F2, click(row, 40), F2);
      expect(dividers(d), `up to row ${row}`).toEqual([row]);
    }
    for (const row of [16, 20, 21, 22]) {
      const d = new Driver();
      await d.send(click(12, 40), F2, click(row, 40), F2);
      expect(dividers(d), `down to row ${row}`).toEqual([row]);
    }
  });

  it('F2 also moves the line in a window where both parts are low', async () => {
    const d = new Driver();
    d.app.resize(6, 80);
    await d.send(click(3, 40), F2);
    expect(dividers(d)).toEqual([3]);
    await d.send(click(2, 40), F2);
    expect(dividers(d)).toEqual([2]);
  });

  it('a window that makes the active part low shows the cursor', async () => {
    const d = new Driver();
    await d.send(click(20, 40), F2, click(10, 40));
    d.app.resize(6, 80);
    expect(dividers(d)).toEqual([]);
  });

  it('Up and Down go over the line into the other part, where commands work', async () => {
    const d = new Driver();
    await d.send(click(3, 20), F2);
    const { row, col } = d.cursor;
    expect(row).toBe(5);
    await d.send(key('Up'));
    expect(d.cursor).toEqual({ row: 4, col });
    await d.send(key('Up'));
    expect(d.cursor).toEqual({ row: 2, col });
    await d.send(key('Up'), 'xyz');
    expect(d.cursor.row).toBe(1);
    expect(d.lines[1]).toContain('===> xyz');
    expect(d.lines[5]).not.toContain('xyz');
    expect(dividers(d)).toEqual([3]);
    // To row 2, over the line to row 4, and to the command line in row 5.
    await d.send(...times(3, 'Down'), 'abc');
    expect(d.lines[5]).toContain('abc');
    expect(d.lines[1]).toContain('xyz');
  });

  it('Down leaves a long file for the lower part, and does not scroll it', async () => {
    const d = await lowFile();
    await d.send(F9, click(10, 10), F2);
    expect(dividers(d)).toEqual([10]);
    // The file has the upper part; go there and down again.
    await d.send(click(9, 10));
    const before = d.lines.slice(0, 10);
    await d.send(key('Down'));
    expect(d.cursor.row).toBe(11);
    expect(d.lines.slice(0, 10).map((l) => l.slice(8))).toEqual(before.map((l) => l.slice(8)));
    await d.send(key('Up'));
    expect(d.cursor.row).toBe(9);
  });

  /** A file of 60 lines in a low upper part, with the menu below it. */
  async function lowFile(): Promise<Driver> {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n'));
    await d.app.openFile('a.txt');
    await d.send(F2);
    return d;
  }
  const F9: InputEvent = { type: 'function', number: 9 };

  it('a low part does not scroll the panel in it', async () => {
    const d = await lowFile();
    await d.send(F9, click(15, 10));
    const before = d.lines;
    await d.send(F9);
    expect(dividers(d)).toEqual([1]);
    await d.send(F9);
    expect(d.lines).toEqual(before);
    expect(d.cursor).toEqual({ row: 15, col: 10 });
  });

  it('a click in a low part stays there', async () => {
    const d = await lowFile();
    await d.send(click(0, 10), { type: 'mouse', action: 'drag', at: { row: 0, col: 20 } });
    expect(dividers(d)).toEqual([1]);
    expect(d.cursor.row).toBe(0);
    expect(d.app.selectedText()).toBe('');
  });

  it('a window that became too low for two parts shows the active one', async () => {
    const d = new Driver();
    await d.send(click(10, 5), F2);
    d.app.resize(6, 80);
    expect(dividers(d)).toEqual([]);
    d.app.resize(24, 80);
    expect(dividers(d)).toEqual([10]);
  });

  it('SPLIT NEW from the last row opens a screen in the whole window', async () => {
    const d = new Driver();
    await d.send('split new', click(23, 40), key('Enter'));
    expect(dividers(d)).toEqual([]);
    await d.send('swap list', key('Enter'));
    expect(d.lines.join('\n')).toMatch(/\n\s+2 /);
  });

  it('keeps the column from the line numbers over the command line into the upper part', async () => {
    const d = await lowFile();
    await d.send(F9, click(5, 3), F2);
    expect(dividers(d)).toEqual([5]);
    // The file is above; its line numbers are in the first columns.
    await d.send(click(4, 3));
    const rows = [d.cursor.row];
    while (d.cursor.row > 0 && rows.length < 12) {
      await d.send(key('Up'));
      expect(d.cursor.col).toBe(3);
      rows.push(d.cursor.row);
    }
    // Every row once; at the first line of data the file first scrolls to its top.
    expect([...new Set(rows)]).toEqual([4, 3, 2, 1, 0]);
    expect(d.lines[2]).toContain('TOP OF DATA');
    await d.send(key('Down'), key('Down'), key('Down'));
    expect(d.cursor).toEqual({ row: 3, col: 3 });
  });

  it('a click on a row without text puts the cursor there', async () => {
    const d = await lowFile();
    await d.send(F9, click(2, 40));
    expect(d.lines[2]).toContain('TOP OF DATA');
    expect(d.cursor).toEqual({ row: 2, col: 40 });
    await d.send(key('Down'));
    expect(d.cursor.row).toBe(3);
    // Its line command area still takes a command.
    await d.send(click(2, 1), 'i', key('Enter'));
    expect(d.lines[3]).toMatch(/^ ?''''''|^ ?\d*''/);
  });

  it('Down over a short line comes back to the column, also in browse', async () => {
    for (const browse of [true, false]) {
      const d = new Driver();
      writeFileSync(join(d.dir, 'a.txt'), ['x'.repeat(60), 'short', 'y'.repeat(60)].join('\n'));
      await d.app.openFile('a.txt', { browse });
      await d.send(click(3, 40));
      const { col } = d.cursor;
      await d.send(key('Down'), key('Down'));
      expect(d.cursor, `browse ${browse}`).toEqual({ row: 5, col });
    }
  });

  it('a paste on TOP and BOTTOM OF DATA adds lines in every column', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo');
    await d.app.openFile('a.txt');
    await d.send(click(5, 40));
    expect(d.lines[5]).toContain('BOTTOM OF DATA');
    await d.send({ type: 'paste', text: 'three\nfour' });
    await d.send(click(2, 40), { type: 'paste', text: 'zero\n' });
    const data = d.lines.map((l) => l.slice(8).trim());
    const at = data.indexOf('zero');
    expect(data.slice(at, at + 5)).toEqual(['zero', 'one', 'two', 'three', 'four']);
  });

  it('a click in the first column of a row without text takes a line command', async () => {
    const d = await lowFile();
    await d.send(F9, click(2, 0), 'i');
    expect(d.lines[2]!.slice(0, 7).toLowerCase()).toContain('i');
  });

  describe('function keys apply to the screen with the cursor', () => {
    const f = (number: number): InputEvent => ({ type: 'function', number });
    const file = (d: Driver, name: string): string => {
      writeFileSync(join(d.dir, name), Array.from({ length: 90 }, (_, i) => `${name} ${i + 1}`).join('\n'));
      return name;
    };
    /** Two files, one above the other, with the cursor in the lower one. */
    async function twoFiles(): Promise<Driver> {
      const d = new Driver();
      await d.app.openFile(file(d, 'up'));
      await d.send(click(11, 40), F2);
      await d.app.openFile(file(d, 'low'));
      await d.send();
      return d;
    }
    const part = (d: Driver, which: 'up' | 'low'): string => (which === 'up' ? d.lines.slice(0, 11) : d.lines.slice(12)).join('\n');

    it('F8, F7 and F3 after going over the line with Up and with Down', async () => {
      const d = await twoFiles();
      expect(dividers(d)).toEqual([11]);
      // Home is the command line in the second row of the lower part, so the second Up crosses.
      await d.send(key('Home'), key('Up'), key('Up'));
      expect(d.cursor.row).toBe(10);
      const low = part(d, 'low');
      const up = part(d, 'up');
      await d.send(f(8));
      expect(part(d, 'up')).not.toBe(up);
      expect(part(d, 'up')).not.toMatch(/up 1$/m);
      expect(part(d, 'low')).toBe(low);
      await d.send(f(7));
      expect(part(d, 'up')).toMatch(/up 1$/m);
      expect(part(d, 'low')).toBe(low);

      await d.send(click(10, 20), key('Down'));
      expect(d.cursor.row).toBe(12);
      const above = part(d, 'up');
      await d.send(f(8));
      expect(part(d, 'up')).toBe(above);
      expect(part(d, 'low')).not.toMatch(/low 1$/m);
      // END leaves only the file with the cursor.
      await d.send(f(3));
      expect(part(d, 'up')).toBe(above);
      expect(part(d, 'low')).not.toContain('low ');
    });

    it('F1 and F3 in a part of two rows, as on the command line of a menu', async () => {
      const at = async (): Promise<Driver> => {
        const d = new Driver();
        await d.send(click(2, 20), F2, key('Up'), key('Up'));
        expect(dividers(d)).toEqual([2]);
        expect(d.cursor.row).toBe(1);
        return d;
      };
      const help = await at();
      await help.send(f(1));
      expect(help.lines.join('\n')).toContain('TUTORIAL');
      // The help belongs to the upper screen: F9 shows the lower menu, which is untouched.
      await help.send(f(9));
      expect(help.lines.slice(3).join('\n')).toContain('PRIMARY OPTION MENU');
      expect(help.lines[0]).toContain('TUTORIAL');

      const end = await at();
      await end.send('=2', key('Enter'));
      expect(end.lines[0]).toContain('EDIT');
      await end.send(f(3));
      // Only the panel of the upper screen was left, and the window is divided as before.
      expect(dividers(end)).toEqual([2]);
      expect(end.lines[0]).toContain('PRIMARY OPTION MENU');
      expect(end.lines[3]).toContain('PRIMARY OPTION MENU');
    });
  });
});

describe('Tab above the text of the editor', () => {
  it.each([[1, 0], [1, 4], [1, 12], [0, 0], [0, 60]])('goes from row %i, column %i to the command line', async (row, col) => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo\n');
    await d.app.openFile('a.txt');
    // With the arrows from the text, as a click would go to the nearest field of the row.
    await d.send(click(4, 9), ...times(4 - row, 'Up'), ...times(Math.abs(col - 9), col < 9 ? 'Left' : 'Right'));
    expect(d.cursor).toEqual({ row, col });
    await d.send(key('Tab'), 'c one uno', key('Enter'));
    expect(d.lines.join('\n')).toContain('uno');
  });
  it('goes there after the arrows, on to SCROLL, and back to the end of the file', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo\n');
    await d.app.openFile('a.txt');
    await d.send(click(1, 14), key('Left'), key('Left'), key('Left'));
    const label = d.cursor;
    await d.send(key('Tab'));
    const command = d.cursor;
    expect(command.row).toBe(1);
    expect(command.col).toBeGreaterThan(label.col);
    await d.send(key('Tab'));
    expect(d.cursor.row).toBe(1);
    expect(d.cursor.col).toBeGreaterThan(command.col + 30);
    await d.send(click(1, 2), key('BackTab'));
    expect(d.cursor.row).toBeGreaterThan(1);
  });
});
