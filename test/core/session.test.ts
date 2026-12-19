import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { frameText, runCells } from '@ispf/core';
import { cmd, lc, open, screen, texts, type } from './helpers.ts';

describe('screen', () => {
  it('matches the ISPF layout of an empty member', () => {
    const s = open([]);
    s.resize(24, 80);
    const t = screen(s);
    expect(t[0]).toMatch(/^ EDIT ---- TEST -+ COLUMNS 001 072$/);
    expect(t[0]).toHaveLength(79);
    expect(t[1]).toMatch(/^ COMMAND ===> {50}SCROLL ===> CSR$/);
    expect(t[2]).toBe(` ****** ${'*'.repeat(29)} TOP OF DATA ${'*'.repeat(30)}`);
    expect(t.slice(3, 23).every((l) => l === " ''''''")).toBe(true);
    expect(t[23]).toContain('BOTTOM OF DATA');
  });
  it('keeps the grid intact with tabs, wide characters and emoji', () => {
    const s = open(['a\tb 漢 😀 é']);
    const row = s.render().lines[3]!;
    expect(row.flatMap(runCells)).toHaveLength(80);
    expect(row.map((r) => r.text).join('')).toContain(' a   b 漢 😀 é ');
    expect(texts(s)).toEqual(['a\tb 漢 😀 é']);
  });
});

describe('typing and undo', () => {
  it('types, erases, joins and pads', async () => {
    const s = open(['ab']);
    await type(s, 1, 4, 'x');
    expect(texts(s)).toEqual(['ab  x']);
    await s.handle({ type: 'key', key: 'Backspace' });
    expect(texts(s)).toEqual(['ab  ']);
    const j = open(['ab', 'cd']);
    j.cursor = { zone: 'text', id: j.store.at(1)!.id, col: 0 };
    await j.handle({ type: 'key', key: 'Backspace' });
    expect(texts(j)).toEqual(['abcd']);
  });
  it('UNDO reverses one Enter; the native key one step', async () => {
    const s = open(['a', 'b']);
    await type(s, 1, 1, '1');
    await type(s, 2, 1, '2');
    await s.handle({ type: 'edit', action: 'undo' });
    expect(texts(s)).toEqual(['a1', 'b']);
    await s.handle({ type: 'edit', action: 'redo' });
    lc(s, 2, 'R');
    await s.enter();
    expect(texts(s)).toEqual(['a1', 'b2', 'b2']);
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['a', 'b']);
    expect(s.isDirty()).toBe(false);
  });
  it('breaks lines in the optional Enter mode', async () => {
    const s = open(['  ab'], { enterMode: 'newline', pad: ' ', delimiter: ';' });
    s.cursor = { zone: 'text', id: s.store.at(0)!.id, col: 3 };
    await s.enter();
    expect(texts(s)).toEqual(['  a', '  b']);
  });
  it('applies CAPS when Enter is pressed', async () => {
    const s = open(['ab']);
    await cmd(s, 'caps on');
    await type(s, 1, 2, 'c');
    await s.enter();
    expect(texts(s)).toEqual(['ABC']);
  });
  it('selects, copies, cuts and pastes text', async () => {
    const s = open(['hello', 'world']);
    s.render();
    await s.handle({ type: 'mouse', action: 'down', at: { row: 3, col: 10 } });
    await s.handle({ type: 'mouse', action: 'drag', at: { row: 4, col: 11 } });
    await s.handle({ type: 'edit', action: 'cut' });
    expect(s.host.clips.get('DEFAULT')).toEqual(['llo', 'wor']);
    expect(texts(s)).toEqual(['held']);
    await s.handle({ type: 'paste', text: 'X\nY' });
    expect(texts(s)).toEqual(['heX', 'Yld']);
  });
  it('pastes into the text, never into the line numbers', async () => {
    const at = async (row: number, text: string, lines = ['one', 'two']): Promise<string[]> => {
      const s = open(lines);
      s.render();
      await s.handle({ type: 'mouse', action: 'down', at: { row, col: 3 } });
      await s.handle({ type: 'paste', text });
      expect(frameText(s.render()).slice(2, 4).join()).not.toMatch(/^ 0*[A-Z]/m);
      return texts(s);
    };
    expect(await at(4, 'A\nB\n')).toEqual(['one', 'A', 'B', 'two']);
    expect(await at(4, 'A\nB')).toEqual(['one', 'A', 'B', 'two']);
    expect(await at(4, 'A')).toEqual(['one', 'Atwo']);
    expect(await at(2, 'A\nB')).toEqual(['A', 'B', 'one', 'two']);
    expect(await at(2, 'A')).toEqual(['A', 'one', 'two']);
    expect(await at(5, 'A')).toEqual(['one', 'two', 'A']);
    expect(await at(3, 'A\nB', [])).toEqual(['A', 'B']);
  });
  it('pastes after the last line when only the end of the file is visible', async () => {
    const s = open(['one', 'two']);
    s.top = s.store.length;
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    await s.handle({ type: 'paste', text: 'A\nB\n' });
    expect(texts(s)).toEqual(['one', 'two', 'A', 'B']);
  });
  it('a line pasted in the line numbers moves the text also while typing replaces it', async () => {
    const s = open(['one']);
    s.insertMode = false;
    s.cursor = { zone: 'lc', id: s.store.at(0)!.id, col: 0 };
    await s.handle({ type: 'paste', text: 'ab' });
    expect(texts(s)).toEqual(['abone']);
  });
  it('pastes several lines into the file from the command line, and one line as a command', async () => {
    const s = open(['one']);
    await s.handle({ type: 'paste', text: 'find x' });
    expect([s.command, texts(s)]).toEqual(['find x', ['one']]);
    await s.handle({ type: 'paste', text: 'A\nB\n' });
    expect([s.command, texts(s)]).toEqual(['find x', ['A', 'B', 'one']]);
    await s.handle({ type: 'edit', action: 'undo' });
    expect(texts(s)).toEqual(['one']);
  });
  it('a selection that starts in the line numbers takes only text', async () => {
    const s = open(['hello', 'world']);
    s.render();
    await s.handle({ type: 'mouse', action: 'down', at: { row: 3, col: 2 } });
    await s.handle({ type: 'mouse', action: 'drag', at: { row: 3, col: 4 } });
    expect(s.selectedText()).toBe('');
    await s.handle({ type: 'mouse', action: 'drag', at: { row: 4, col: 11 } });
    expect(s.selectedText()).toBe('hello\nwor');
    await s.handle({ type: 'edit', action: 'copy' });
    expect(s.host.clips.get('DEFAULT')).toEqual(['hello', 'wor']);
    expect(texts(s)).toEqual(['hello', 'world']);
    // Upwards, ending in the numbers.
    await s.handle({ type: 'mouse', action: 'down', at: { row: 4, col: 11 } });
    await s.handle({ type: 'mouse', action: 'drag', at: { row: 3, col: 1 } });
    expect(s.selectedText()).toBe('hello\nwor');
  });
  it('restores the exact buffer for any run of commands', async () => {
    const step = fc.constantFrom('D', 'R2', 'I', 'X', 'UC', ')3', '<', 'TS', 'TF10', 'C/sort', 'C/c a bb all', 'C/x a', 'C/flip', 'C/reset', 'C/f a all');
    await fc.assert(fc.asyncProperty(
      fc.array(fc.string({ maxLength: 12 }), { minLength: 1, maxLength: 8 }),
      fc.array(fc.tuple(step, fc.nat(7)), { minLength: 1, maxLength: 12 }),
      async (lines, steps) => {
        const s = open(lines);
        for (const [c, n] of steps) {
          if (c.startsWith('C/')) await cmd(s, c.slice(2));
          else if (s.store.dataCount) { lc(s, (n % s.store.dataCount) + 1, c); await s.enter(); }
          s.lineCommands.clear();
          s.render();
        }
        for (let i = 0; i < 60 && s.undo(true); i++);
        expect(texts(s)).toEqual(lines);
      },
    ), { numRuns: 150 });
  });
});

describe('scrolling and size', () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  it('scrolls by page, data, number and MAX', async () => {
    const s = open(many);
    s.scrollAmount = 'PAGE';
    await s.runKey('DOWN');
    expect(screen(s)[2]).toContain('line 22');
    await cmd(s, 'down max');
    expect(screen(s)[23]).toContain('BOTTOM OF DATA');
    s.command = 'm';
    await s.runKey('UP');
    expect(screen(s)[2]).toContain('TOP OF DATA');
    await cmd(s, 'locate 50');
    expect(screen(s)[2]).toContain('line 50');
  });
  it('CSR scrolling moves the cursor line to the top', async () => {
    const s = open(many);
    s.cursor = { zone: 'text', id: s.store.at(9)!.id, col: 0 };
    await s.runKey('DOWN');
    expect(screen(s)[2]).toContain('line 10');
  });
  it('stays fast with 100,000 lines', async () => {
    const s = open(Array.from({ length: 100_000 }, (_, i) => `line ${i} abc`));
    const start = performance.now();
    await cmd(s, 'c abc xyz all');
    await cmd(s, 'down max');
    await type(s, 99_990, 0, 'q');
    s.render();
    await cmd(s, 'undo');
    expect(s.changeCounts[0]).toBe(100_000);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
