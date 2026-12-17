import { Terminal } from '@xterm/headless';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { Grid, THEMES, codePointWidth, resolveStyle, runCells, themeById, type Color, type ScreenFrame, type Theme } from '@ispf/core';
import { Renderer, cleanText, detectColor, safeChar, sgr } from '@ispf/tui';

const COLORS: Color[] = ['white', 'blue', 'green', 'red', 'yellow', 'pink', 'turquoise'];
const CLASSIC = themeById('CLASSIC');

const terminal = (rows: number, cols: number): Terminal => new Terminal({ rows, cols, allowProposedApi: true });
const write = (t: Terminal, data: string): Promise<void> => new Promise((done) => t.write(data, done));

const CLUSTERS = ['a', ' ', '日', '本', '한', '😀', '👨‍👩‍👧', '👱‍♂️', '🇩🇪', '❤️', '1️⃣', '⌚', '☰', 'e\u0301', 'か\u3099', 'क्षि', 'ש'];

/** A terminal that knows all wide characters, but like many draws each code point of a family by itself. */
async function modern(rows: number, cols: number): Promise<Terminal> {
  const t = terminal(rows, cols);
  t.unicode.register({
    version: 'test', wcwidth: codePointWidth,
    charProperties: (code, before) => (codePointWidth(code) === 0 && before & 6 ? (before & 6) | 1 : codePointWidth(code) << 1),
  });
  t.unicode.activeVersion = 'test';
  // The editor runs without automatic line breaks.
  await write(t, '\x1b[?7l');
  return t;
}

interface Cell { ch: string; fg: number; bg: number }

function cellAt(t: Terminal, row: number, col: number): Cell {
  const cell = t.buffer.active.getLine(t.buffer.active.viewportY + row)?.getCell(col);
  if (!cell) throw new Error(`no cell ${row},${col}`);
  return { ch: cell.getChars() || ' ', fg: cell.getFgColor(), bg: cell.getBgColor() };
}

function cells(t: Terminal): Cell[][] {
  return Array.from({ length: t.rows }, (_, r) => Array.from({ length: t.cols }, (_, c) => cellAt(t, r, c)));
}

/** What a truecolor terminal has to show, with everything outside the frame blank. */
function expected(frame: ScreenFrame, theme: Theme, rows: number, cols: number, top = 0, left = 0): Cell[][] {
  const number = (hex: string): number => Number.parseInt(hex.slice(1), 16);
  const blank = resolveStyle(theme, { fg: 'blue' });
  const lines = frame.lines.map((runs) => runs.flatMap((run) => {
    const { fg, bg } = resolveStyle(theme, run);
    // Like the terminal, the second half of a wide character counts as a blank.
    return runCells(run).map((ch) => ({ ch: ch || ' ', fg: number(fg), bg: number(bg) }));
  }));
  return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) =>
    lines[r + top]?.[c + left] ?? { ch: ' ', fg: number(blank.fg), bg: number(blank.bg) }));
}

/** Leaves out the text of clusters that this terminal draws in its own way; their colors and neighbours must fit. */
function withoutJoined(got: Cell[][], wanted: Cell[][], frame: ScreenFrame): [Cell[][], Cell[][]] {
  const joined = frame.lines.map((runs) => {
    const row = runs.flatMap(runCells);
    // A letter with marks is drawn alike everywhere.
    const odd = row.map((cell) => [...cell].length > 1 && (!/^.\p{Mn}+$/u.test(cell) || cell.includes('\ufe0f')));
    return odd.map((is, i) => is || (row[i] === '' && !!odd[i - 1]));
  });
  const clean = (rows: Cell[][]): Cell[][] => rows.map((row, r) => row.map((c, i) => (joined[r]?.[i] ? { ...c, ch: '?' } : c)));
  return [clean(got), clean(wanted)];
}

function sample(rows: number, cols: number, seed = 0, cursor = { row: 0, col: 0 }): ScreenFrame {
  const g = new Grid(rows, cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c += 5) {
      g.put(r, c, `${String.fromCharCode(65 + ((r * 7 + c + seed) % 26))}é─${(r + seed) % 10} `, {
        fg: COLORS[(r + c + seed) % COLORS.length] ?? 'blue', input: (r + c) % 2 === 0, reverse: (r + c + seed) % 11 === 0,
      });
    }
  }
  return g.frame(cursor, 'TEST');
}

describe('screen contents equal the frame', () => {
  for (const theme of THEMES) {
    test(theme.id, async () => {
      const t = terminal(24, 80);
      const frame = sample(24, 80, 0, { row: 5, col: 7 });
      await write(t, new Renderer({ color: 'truecolor' }).render(frame, theme, 24, 80));
      expect(cells(t)).toEqual(expected(frame, theme, 24, 80));
      expect([t.buffer.active.cursorY, t.buffer.active.cursorX]).toEqual([5, 7]);
    });
  }

  test('after any series of changes', async () => {
    const change = fc.record({
      row: fc.nat(9), col: fc.nat(29),
      text: fc.oneof(fc.string({ unit: 'binary', maxLength: 12 }), fc.string({ unit: 'grapheme', maxLength: 12 }), fc.array(fc.constantFrom(...CLUSTERS), { maxLength: 12 }).map((a) => a.join(''))),
      fg: fc.constantFrom(...COLORS), input: fc.boolean(), reverse: fc.boolean(), theme: fc.constantFrom(...THEMES),
    });
    await fc.assert(fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 8 }), async (changes) => {
      const t = await modern(10, 30);
      const renderer = new Renderer({ color: 'truecolor' });
      const g = new Grid(10, 30);
      for (const { row, col, text, fg, input, reverse, theme } of changes) {
        g.put(row, col, text, { fg, input, reverse });
        const frame = g.frame({ row, col }, 'T');
        await write(t, renderer.render(frame, theme, 10, 30));
        const [got, wanted] = withoutJoined(cells(t), expected(frame, theme, 10, 30), frame);
        expect(got).toEqual(wanted);
        expect([t.buffer.active.cursorY, t.buffer.active.cursorX]).toEqual([row, col]);
      }
    }), { numRuns: 200 });
  });
});

describe('changes only', () => {
  test('an equal frame writes nothing', () => {
    const renderer = new Renderer({ color: 'truecolor' });
    renderer.render(sample(24, 80), CLASSIC, 24, 80);
    expect(renderer.render(sample(24, 80), CLASSIC, 24, 80)).toBe('');
  });
  test('one changed character is a short write', () => {
    const renderer = new Renderer({ color: 'truecolor' });
    const g = new Grid(24, 80);
    renderer.render(g.frame({ row: 0, col: 0 }, 'T'), CLASSIC, 24, 80);
    g.put(3, 4, 'X', { fg: 'green' });
    const out = renderer.render(g.frame({ row: 3, col: 5 }, 'T'), CLASSIC, 24, 80);
    expect(out).toContain('\x1b[4;5H');
    expect(out.length).toBeLessThan(120);
  });
  test('invalidate, resize and theme change redraw everything', () => {
    const renderer = new Renderer({ color: 'truecolor' });
    const frame = sample(24, 80);
    renderer.render(frame, CLASSIC, 24, 80);
    renderer.invalidate();
    expect(renderer.render(frame, CLASSIC, 24, 80)).toContain('\x1b[2J');
    expect(renderer.render(frame, CLASSIC, 25, 80)).toContain('\x1b[2J');
    expect(renderer.render(frame, themeById('LIGHT'), 25, 80)).toContain('\x1b[2J');
  });
});

describe('frame and terminal of different size', () => {
  test('the area outside a smaller frame is blank', async () => {
    const t = terminal(30, 100);
    await write(t, 'X'.repeat(3000));
    const frame = sample(24, 80);
    const renderer = new Renderer({ color: 'truecolor' });
    await write(t, renderer.render(frame, themeById('LIGHT'), 30, 100));
    expect(cells(t)).toEqual(expected(frame, themeById('LIGHT'), 30, 100));
    expect(renderer.framePosition({ row: 24, col: 0 })).toBeUndefined();
    expect(renderer.framePosition({ row: 23, col: 79 })).toEqual({ row: 23, col: 79 });
  });
  test('a larger frame scrolls with the cursor', async () => {
    const t = terminal(10, 40);
    const renderer = new Renderer({ color: 'truecolor' });
    for (const [row, col, top, left] of [[0, 0, 0, 0], [20, 60, 11, 21], [15, 50, 11, 21], [5, 10, 5, 10], [42, 131, 33, 92]] as const) {
      const frame = sample(43, 132, 0, { row, col });
      await write(t, renderer.render(frame, CLASSIC, 10, 40));
      expect(cells(t)).toEqual(expected(frame, CLASSIC, 10, 40, top, left));
      expect([t.buffer.active.cursorY, t.buffer.active.cursorX]).toEqual([row - top, col - left]);
      expect(renderer.framePosition({ row: 1, col: 2 })).toEqual({ row: top + 1, col: left + 2 });
    }
  });
});

test('no control character reaches the terminal', () => {
  for (let c = 0; c <= 0xffff; c++) {
    expect(safeChar(String.fromCharCode(c)), c.toString(16)).toMatch(/^[^\p{C}\p{M}]$/u);
  }
  expect(cleanText('a\x1b[2J\n\x9bb\u202e')).toBe('a?[2J??b?');
  expect(cleanText('a\nb\r', true)).toBe('a\nb?');
  const evil = '\x1b]0;x\x07\x9b2J\r\n‮';
  const frame: ScreenFrame = {
    rows: 1, cols: evil.length, lines: [[{ text: evil, fg: 'green' }]],
    cursor: { row: 0, col: 0 }, insertMode: true, alarm: false, title: evil,
  };
  const out = new Renderer({ color: 'none' }).render(frame, CLASSIC, 1, evil.length);
  expect(out).toContain('.]0;x..2J...');
  expect(out).not.toMatch(/[\x80-\x9f\r\n‮]/);
  expect(out.split('\x07')).toHaveLength(2);
});

describe('wide characters', () => {
  const put = (text: string, left = 0): ScreenFrame => {
    const g = new Grid(1, 12);
    g.put(0, left, text, { fg: 'green' });
    return g.frame({ row: 0, col: 0 }, 'T');
  };

  test('half of one at the edge of the terminal is blank', async () => {
    const t = await modern(1, 5);
    const frame = { ...put('日本語ab'), cursor: { row: 0, col: 5 } };
    await write(t, new Renderer({ color: 'none' }).render(frame, CLASSIC, 1, 5));
    expect(cells(t)[0]?.map((c) => c.ch)).toEqual([' ', '本', ' ', '語', ' ']);
    await write(t, new Renderer({ color: 'none' }).render(put('日本語ab'), CLASSIC, 1, 5));
    expect(cells(t)[0]?.map((c) => c.ch)).toEqual(['日', ' ', '本', ' ', ' ']);
  });

  test('text after a cluster keeps its column in terminals that draw it differently', async () => {
    // The emulator's own table is from Unicode 6: all emoji are one column wide.
    for (const make of [terminal, modern]) {
      const t = await make(1, 12);
      await write(t, '\x1b[?7l');
      const renderer = new Renderer({ color: 'none' });
      await write(t, renderer.render(put('zzzzzzzzzzzz'), CLASSIC, 1, 12));
      for (const text of ['👨‍👩‍👧abc', 'x👨‍👩‍👧bc', '❤️abcdef', '日👍🏽ab', 'xy⌚z']) {
        const frame = put(text);
        await write(t, renderer.render(frame, CLASSIC, 1, 12));
        const shown = cells(t)[0]?.map((c) => c.ch) ?? [];
        frame.lines[0]?.flatMap(runCells).forEach((cell, i) => { if (/^[a-z]$/.test(cell)) expect(shown[i], text).toBe(cell); });
        expect(shown.join('')).not.toContain('zz');
      }
    }
  });

  test('a cell of the wrong width becomes a placeholder', () => {
    const line = (cells: string[]): ScreenFrame => ({ ...put(''), cols: cells.length, lines: [[{ text: cells.join(''), fg: 'green', cells }]] });
    const out = (cells: string[]): string => new Renderer({ color: 'none' }).render(line(cells), CLASSIC, 1, cells.length);
    expect(out(['日', 'a'])).not.toContain('日');
    expect(out(['a\x1b[2Jb', 'c'])).not.toContain('\x1b[2Jb');
    expect(out(['日', ''])).toContain('日');
  });
});

test('cursor shape shows insert and overtype mode', () => {
  const g = new Grid(5, 10);
  const renderer = new Renderer({ color: '16' });
  expect(renderer.render(g.frame({ row: 0, col: 0 }, 'T', { insertMode: true }), CLASSIC, 5, 10)).toContain('\x1b[6 q');
  expect(renderer.render(g.frame({ row: 0, col: 0 }, 'T', { insertMode: false }), CLASSIC, 5, 10)).toContain('\x1b[2 q');
});

describe('colors', () => {
  test('detection', () => {
    expect(detectColor({ COLORTERM: 'truecolor', TERM: 'xterm' }, 'linux')).toBe('truecolor');
    expect(detectColor({ TERM_PROGRAM: 'iTerm.app', TERM: 'xterm-256color' }, 'darwin')).toBe('truecolor');
    expect(detectColor({ TERM_PROGRAM: 'Apple_Terminal', TERM: 'xterm-256color' }, 'darwin')).toBe('256');
    // GNU screen inherits the variables of the terminal outside.
    expect(detectColor({ STY: '1.x', COLORTERM: 'truecolor', TERM_PROGRAM: 'iTerm.app', TERM: 'screen' }, 'darwin')).toBe('16');
    expect(detectColor({ STY: '1.x', COLORTERM: 'truecolor', TERM: 'screen-256color' }, 'linux')).toBe('256');
    expect(detectColor({ TERM: 'linux' }, 'linux')).toBe('16');
    expect(detectColor({ TERM: 'xterm-256color', COLORTERM: 'truecolor', NO_COLOR: '1' }, 'linux')).toBe('none');
  });
  test('classic uses the ISPF color names with 16 colors', () => {
    expect(COLORS.map((fg) => sgr(CLASSIC, { fg }, '16'))).toEqual([97, 94, 92, 91, 93, 95, 96].map((n) => `\x1b[0;${n};40m`));
  });
  test('classic paints no background for input fields', () => {
    for (const level of ['truecolor', '256', '16'] as const) {
      expect(sgr(CLASSIC, { fg: 'green', input: true }, level)).toBe(sgr(CLASSIC, { fg: 'green' }, level));
    }
  });
  test('the seven colors stay different with 256 colors', () => {
    for (const theme of THEMES) expect(new Set(COLORS.map((fg) => sgr(theme, { fg }, '256'))).size, theme.id).toBe(7);
  });
  test('every theme stays readable at every level', () => {
    for (const theme of THEMES) {
      for (const level of ['truecolor', '256', '16'] as const) {
        for (const fg of COLORS) {
          const [, front, back] = /^\x1b\[0;(?:38;)?(.+?);(?:48;)?((?:2;\d+;\d+;|5;)?\d+)m$/.exec(sgr(theme, { fg, input: true }, level)) ?? [];
          expect(front, `${theme.id} ${level} ${fg}`).toBeDefined();
          if (level === '16') expect(Number(front) % 10 + (Number(front) >= 90 ? 8 : 0)).not.toBe(Number(back) % 10 + (Number(back) >= 100 ? 8 : 0));
          else expect(front).not.toBe(back);
        }
      }
    }
  });
});
