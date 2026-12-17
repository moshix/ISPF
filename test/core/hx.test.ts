import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EditSession } from '@ispf/core';
import { cmd, lc, open, screen, texts } from './helpers.ts';

// z/OS ISPF Edit and Edit Macros, "HX—Show data in hexadecimal format" (line commands) and
// "HEX—Display Hexadecimal Characters" (primary commands): HX, HXn and HXX..HXX show records as
// HEX ON does, act as a toggle, and HEX OFF cancels them. The digits can be typed over.

/** Text of the data area, from the first text column, of screen rows `from` to `to`. */
const rows = (s: EditSession, from: number, to: number): string[] => screen(s).slice(from, to).map((r) => r.slice(8).trimEnd());
const key = async (s: EditSession, k: 'Up' | 'Down' | 'Left' | 'Right' | 'Home' | 'End' | 'Backspace' | 'Delete' | 'Tab'): Promise<void> => s.handle({ type: 'key', key: k });
const click = async (s: EditSession, row: number, col: number): Promise<void> => s.handle({ type: 'mouse', action: 'down', at: { row, col } });

describe('HX: hexadecimal display of single lines', () => {
  it('shows one line as four rows, like HEX ON, and the next HX ends it (manual figures 76 and 77)', async () => {
    const s = open(['AB', 'cd', 'ef']);
    lc(s, 2, 'HX');
    await s.enter();
    expect(rows(s, 3, 9)).toEqual(['AB', 'cd', '66', '34', '-'.repeat(72), 'ef']);
    expect(screen(s)[5]!.slice(0, 8).trim()).toBe('');
    lc(s, 2, 'HX');
    await s.enter();
    expect(rows(s, 3, 6)).toEqual(['AB', 'cd', 'ef']);
  });

  it('HXn shows n lines, HXX a block, and each line toggles by itself', async () => {
    const s = open(['a', 'b', 'c', 'd', 'e']);
    lc(s, 1, 'HX3');
    await s.enter();
    expect(s.visibleIds().length).toBe(22);
    expect(rows(s, 3, 16).filter((r) => r.startsWith('-')).length).toBe(3);
    lc(s, 3, 'HXX'); lc(s, 5, 'HXX');
    await s.enter();
    // Line 3 was shown in hexadecimal and is not any more; 4 and 5 are now.
    expect(s.hexLines.size).toBe(4);
    expect(rows(s, 3, 20)).toEqual(['a', '6', '1', '-'.repeat(72), 'b', '6', '2', '-'.repeat(72), 'c', 'd', '6', '4', '-'.repeat(72), 'e', '6', '5', '-'.repeat(72)]);
  });

  it('HEX OFF cancels HX; HEX ON shows all lines', async () => {
    const s = open(['a', 'b']);
    lc(s, 1, 'HX');
    await s.enter();
    await cmd(s, 'hex on');
    expect(rows(s, 3, 11)).toEqual(['a', '6', '1', '-'.repeat(72), 'b', '6', '2', '-'.repeat(72)]);
    await cmd(s, 'hex off');
    expect(s.hexLines.size).toBe(0);
    expect(rows(s, 3, 5)).toEqual(['a', 'b']);
  });

  it('shows the same digits as HEX ON for UTF-8 text: one code in each column', async () => {
    const s = open(['aé漢я😀z']);
    lc(s, 1, 'HX');
    await s.enter();
    expect(rows(s, 3, 6)).toEqual(['aé漢я😀z', '6E62???7', '19F2???A']);
  });

  it('is only for data lines', async () => {
    const s = open(['a', 'b', 'c']);
    lc(s, 2, 'X');
    await s.enter();
    s.lineCommands.set(s.store.at(1)!.id, 'HX'.padEnd(6, '\0'));
    await s.enter();
    expect(s.message?.short).toBe('Invalid line command');
    expect(s.hexLines.size).toBe(0);
  });

  it('works in a window of any size', async () => {
    for (const [r, c] of [[4, 20], [24, 80], [60, 200], [7, 41]] as const) {
      const s = open(['hello', 'world']);
      s.resize(r, c);
      lc(s, 1, 'HX');
      await s.enter();
      const shown = screen(s);
      expect(shown).toHaveLength(r);
      expect(shown.every((row) => [...row].length <= c)).toBe(true);
      if (r >= 6) expect(shown[4]!.slice(8, 13)).toBe('66666');
    }
  });
});

describe('typing in the HEX rows', () => {
  it('changes the character above when a digit is typed over', async () => {
    const s = open(['abc']);
    lc(s, 1, 'HX');
    await s.enter();
    // Row 5 is the second row of digits: the low digit of each character.
    await click(s, 5, 8);
    expect(s.cursor.hex).toBe(2);
    expect(s.render().cursor).toEqual({ row: 5, col: 8 });
    await s.handle({ type: 'text', text: '2' });
    expect(texts(s)).toEqual(['bbc']);
    expect(s.render().cursor).toEqual({ row: 5, col: 9 });
    await click(s, 4, 10);
    await s.handle({ type: 'text', text: '4' });
    expect(texts(s)).toEqual(['bbC']);
  });

  it('changes the four digits of a wide character, two in each of its columns', async () => {
    const s = open(['漢']);
    lc(s, 1, 'HX');
    await s.enter();
    expect(rows(s, 4, 6)).toEqual(['62', 'F2']);
    await click(s, 4, 9);
    expect([s.cursor.col, s.cursor.half]).toEqual([0, 1]);
    // 6F22 becomes 6F57.
    await s.handle({ type: 'text', text: '5' });
    await click(s, 5, 9);
    await s.handle({ type: 'text', text: '7' });
    expect(texts(s)).toEqual(['潗']);
  });

  it('refuses what is no hex digit, a character without room for its code, and a code that is no character', async () => {
    const s = open(['a😀']);
    lc(s, 1, 'HX');
    await s.enter();
    await click(s, 4, 8);
    await s.handle({ type: 'text', text: 'g' });
    expect(s.alarm).toBe(true);
    await click(s, 4, 9);
    await s.handle({ type: 'text', text: '1' });
    expect(s.alarm).toBe(true);
    expect(texts(s)).toEqual(['a😀']);
    const t = open(['漢']);
    lc(t, 1, 'HX');
    await t.enter();
    // The digits of 漢 are 6F22 (6 and F in its first column); DF22 would be half of a surrogate pair.
    await click(t, 4, 8);
    await t.handle({ type: 'text', text: 'D' });
    expect([t.alarm, texts(t)]).toEqual([true, ['漢']]);
  });

  it('refuses control characters, which would split or change the lines of the file when it is saved', async () => {
    // Typing over the high digit: J (4A) becomes 0A, a line feed; E (45) becomes 85, NEL; O (4F) becomes 7F, DEL; ? (3F) becomes 1F.
    for (const [text, digit] of [['J', '0'], ['E', '8'], ['O', '7'], ['?', '1']] as const) {
      const s = open([text]);
      lc(s, 1, 'HX');
      await s.enter();
      await click(s, 4, 8);
      await s.handle({ type: 'text', text: digit });
      expect(s.alarm).toBe(true);
      expect(texts(s)).toEqual([text]);
      expect(screen(s)[0]).toMatch(/NO CONTROL CHARACTER/);
    }
    // A tab is allowed: files may hold tabs, and the editor keeps them.
    const t = open(['I']);
    lc(t, 1, 'HX');
    await t.enter();
    await click(t, 4, 8);
    await t.handle({ type: 'text', text: '0' });
    expect(texts(t)).toEqual(['\t']);
  });

  it('changes a blank after the end of the line', async () => {
    const s = open(['ab']);
    lc(s, 1, 'HX');
    await s.enter();
    await click(s, 4, 11);
    // 20 becomes 40 in the first row of digits, and the cursor goes on to the next column.
    await s.handle({ type: 'text', text: '4' });
    await s.handle({ type: 'text', text: '4' });
    expect(texts(s)).toEqual(['ab @@']);
  });

  it('goes down through the two rows of digits, and left and right by columns', async () => {
    const s = open(['abc', 'def']);
    lc(s, 1, 'HX');
    await s.enter();
    await click(s, 3, 9);
    await key(s, 'Down');
    expect([s.cursor.hex, s.render().cursor]).toEqual([1, { row: 4, col: 9 }]);
    await key(s, 'Down');
    expect([s.cursor.hex, s.render().cursor]).toEqual([2, { row: 5, col: 9 }]);
    await key(s, 'Down');
    expect([s.cursor.hex, s.render().cursor]).toEqual([undefined, { row: 7, col: 9 }]);
    await key(s, 'Up');
    await key(s, 'Right');
    expect(s.render().cursor).toEqual({ row: 5, col: 10 });
    await key(s, 'Delete');
    expect(texts(s)).toEqual(['abc', 'def']);
    await key(s, 'Tab');
    expect(s.cursor.hex).toBeUndefined();
  });

  it('is one step for UNDO, and CAPS does not change a character typed by its code', async () => {
    const s = open(['abc']);
    await cmd(s, 'caps on');
    lc(s, 1, 'HX');
    await s.enter();
    await click(s, 5, 8);
    await s.handle({ type: 'text', text: '222' });
    await s.enter();
    expect(texts(s)).toEqual(['bbb']);
    s.handle({ type: 'edit', action: 'undo' });
    expect(texts(s)).toEqual(['abc']);
  });

  it('works with HEX ON as well', async () => {
    const s = open(['abc']);
    await cmd(s, 'hex on');
    await click(s, 5, 8);
    await s.handle({ type: 'text', text: '0' });
    expect(texts(s)).toEqual(['`bc']);
  });

  it('typing in the rows of digits never splits a character or loses one', async () => {
    const chars = fc.constantFrom('a', 'é', '漢', '😀', ' ', 'Z', 'я');
    await fc.assert(fc.asyncProperty(
      fc.array(chars, { minLength: 1, maxLength: 10 }).map((a) => a.join('')),
      fc.array(fc.tuple(fc.constantFrom(4, 5), fc.nat(30), fc.constantFrom('0', '4', 'A', 'f', 'x')), { maxLength: 12 }),
      async (line, steps) => {
        const s = open([line]);
        lc(s, 1, 'HX');
        await s.enter();
        for (const [row, col, digit] of steps) {
          await click(s, row, 8 + col);
          await s.handle({ type: 'text', text: digit });
          s.render();
        }
        const [text] = texts(s);
        expect(text?.isWellFormed()).toBe(true);
        // Emoji have no digits, so they are never changed.
        expect(text?.match(/😀/gu)?.length ?? 0).toBe(line.match(/😀/gu)?.length ?? 0);
        for (let i = 0; i < 50 && s.undo(true); i++);
        expect(texts(s)).toEqual([line]);
      },
    ), { numRuns: 200 });
  });
});
