import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TOP_ID, entryLines, entryRows, indexAt, placeOf, reach, type EditSession, type NamedKey } from '@ispf/core';
import { cmd, lc, open, screen, texts } from './helpers.ts';

// z/OS ISPF Edit and Edit Macros: "TE—Text Entry" (line commands) and "Entering text (power
// typing)" (Managing data). TE opens one continuous area below the line; Enter flows the text
// into lines between the bounds, keeps embedded blanks, and a skipped row starts a paragraph.

const key = async (s: EditSession, k: NamedKey): Promise<void> => s.handle({ type: 'key', key: k });
const typeText = async (s: EditSession, text: string): Promise<void> => s.handle({ type: 'text', text });
async function entering(lines: readonly string[], line = 1, command = 'TE', size: readonly [number, number] = [24, 80]): Promise<EditSession> {
  const s = open(lines);
  s.resize(size[0], size[1]);
  lc(s, line, command);
  await s.enter();
  return s;
}

describe('the text of the area', () => {
  it('wraps at the width, and a wide character that does not fit goes to the next row', () => {
    expect(entryRows('abcdefg', 3).map((r) => [r.start, r.end, r.columns, r.last])).toEqual([[0, 3, 3, false], [3, 6, 3, false], [6, 7, 1, true]]);
    expect(entryRows('ab漢c', 3).map((r) => [r.start, r.end, r.columns])).toEqual([[0, 2, 2], [2, 4, 3]]);
    expect(entryRows('ab\n\ncd', 5).map((r) => [r.start, r.end, r.last])).toEqual([[0, 2, true], [3, 3, true], [4, 6, true]]);
  });

  it('maps between string index and row and column, and reaches places after the end', () => {
    const text = 'ab漢cde';
    const rows = entryRows(text, 5);
    // The end of a full row that goes on is the start of the next one.
    expect(placeOf(text, rows, 4)).toEqual({ row: 1, col: 0 });
    expect(placeOf(text, rows, 6)).toEqual({ row: 1, col: 2 });
    // The second column of a wide character is that character.
    expect(indexAt(text, rows, { row: 0, col: 3 })).toBe(2);
    expect(indexAt(text, rows, { row: 1, col: 1 })).toBe(5);
    expect(indexAt(text, rows, { row: 1, col: 2 })).toBe(6);
    expect(indexAt(text, rows, { row: 1, col: 3 })).toBeUndefined();
    expect(reach(text, rows, { row: 1, col: 3 })).toEqual({ text: 'ab漢cde ', index: 7 });
    expect(reach(text, rows, { row: 3, col: 2 })).toEqual({ text: 'ab漢cde\n\n  ', index: 10 });
  });

  it('flows each piece between the bounds and keeps blank rows between pieces as blank lines', () => {
    const b = { left: 0, right: Infinity };
    expect(entryLines('the quick brown fox jumps', b, 10)).toEqual(['the quick', 'brown fox', 'jumps']);
    expect(entryLines('\n\none\n\ntwo  words\n\n', b, 72)).toEqual(['one', '', 'two  words']);
    expect(entryLines('a b c d e f', { left: 4, right: 9 }, 9)).toEqual(['    a b c', '    d e f']);
    // A word longer than the room is kept whole.
    expect(entryLines('abcdefghijkl x', b, 5)).toEqual(['abcdefghijkl', 'x']);
    // Only mask characters outside of the bounds are added (manual, TE).
    expect(entryLines('a b', { left: 2, right: 6 }, 6, '/*MASK*/')).toEqual(['/*a b */']);
  });
});

describe('TE in the editor', () => {
  it('opens a free area to the bottom of the window, without line numbers (manual figure 98)', async () => {
    const s = await entering(['first', 'second']);
    const rows = screen(s);
    expect(rows[3]).toContain('000001 first');
    expect(rows.slice(4).every((r) => !r.trim())).toBe(true);
    expect(s.render().cursor).toEqual({ row: 4, col: 1 });
    expect(s.inTextEntry).toBe(true);
    await typeText(s, 'Power typing');
    expect(screen(s)[4]?.trimEnd()).toBe(' Power typing');
  });

  it('flows the text between the bounds with Enter (manual figures 99 and 100)', async () => {
    const s = await entering(['first', 'last']);
    await cmd(s, 'bounds 1 30');
    lc(s, 1, 'TE');
    await s.enter();
    await typeText(s, 'When you enter text, some of the words are split between lines, with part of the word at the right end of a line.');
    await key(s, 'Enter');
    expect(s.inTextEntry).toBe(false);
    expect(texts(s)).toEqual(['first', 'When you enter text, some of', 'the words are split between', 'lines, with part of the word', 'at the right end of a line.', 'last']);
    expect(texts(s).every((t) => t.length <= 30)).toBe(true);
  });

  it('starts a new paragraph after a skipped row, and keeps a new row apart', async () => {
    const s = await entering(['x']);
    await typeText(s, 'one two');
    await key(s, 'Tab');
    await typeText(s, 'three');
    await key(s, 'Tab');
    await key(s, 'Tab');
    await typeText(s, 'four   five');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['x', 'one two', 'three', '', 'four   five']);
  });

  it('embeds the blanks of cursor movement, as ISPF does', async () => {
    const s = await entering(['x']);
    await typeText(s, 'a');
    for (let i = 0; i < 3; i++) await key(s, 'Right');
    await typeText(s, 'b');
    await key(s, 'Down');
    await typeText(s, 'c');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['x', 'a   b', '     c']);
  });

  it('TEn gives n rows, with the rest of the file below them', async () => {
    const s = await entering(['a', 'b', 'c'], 1, 'TE3');
    const rows = screen(s);
    expect(rows.slice(4, 7).every((r) => !r.trim())).toBe(true);
    expect(rows[7]).toContain('000002 b');
    // Down from the last row goes to the line below.
    for (let i = 0; i < 3; i++) await key(s, 'Down');
    expect(s.cursor.zone).not.toBe('te');
    await key(s, 'Up');
    expect(s.cursor.zone).toBe('te');
  });

  it('works on the top of the data, and after a hidden block', async () => {
    const s = open(['a', 'b']);
    s.lineCommands.set(TOP_ID, 'TE'.padEnd(6, '\0'));
    await s.enter();
    await typeText(s, 'top');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['top', 'a', 'b']);
    const t = open(['a', 'b', 'c']);
    lc(t, 1, 'XX'); lc(t, 2, 'XX');
    await t.enter();
    t.lineCommands.set(t.store.at(0)!.id, 'TE'.padEnd(6, '\0'));
    await t.enter();
    await typeText(t, 'after');
    await key(t, 'Enter');
    expect(texts(t)).toEqual(['a', 'b', 'after', 'c']);
  });

  it('types over in replace mode, but never over a line break', async () => {
    const s = await entering(['x']);
    await typeText(s, 'abc');
    await key(s, 'Tab');
    await typeText(s, 'def');
    await key(s, 'Insert');
    await key(s, 'Up');
    await typeText(s, 'XYZW');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['x', 'abcXYZW', 'def']);
  });

  it('Backspace and Delete remove characters; at a row start Backspace joins the rows', async () => {
    const s = await entering(['x']);
    await typeText(s, 'ab');
    await key(s, 'Tab');
    await typeText(s, 'cd');
    await key(s, 'Left');
    await key(s, 'Left');
    await key(s, 'Backspace');
    await key(s, 'Delete');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['x', 'abd']);
  });

  it('takes wide characters and emoji, also at the end of a row', async () => {
    const s = await entering(['x'], 1, 'TE', [6, 21]);
    const text = '漢字テキスト😀a漢字テキスト';
    await typeText(s, text);
    const shown = screen(s).slice(3, 6);
    for (const row of shown) expect([...row].length).toBeLessThanOrEqual(21);
    await key(s, 'Enter');
    expect(texts(s).slice(1).join('')).toBe(text);
  });

  it('keeps the text when the window changes its size, and wraps it again', async () => {
    const s = await entering(['x'], 1, 'TE', [24, 80]);
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    await typeText(s, words);
    s.resize(4, 20);
    expect(s.render().cursor.row).toBeGreaterThanOrEqual(2);
    s.resize(60, 200);
    s.resize(10, 33);
    await key(s, 'Enter');
    expect(texts(s).slice(1).join(' ').split(/\s+/)).toEqual(words.split(' '));
  });

  it('scrolls the area so that the cursor can be seen, and F7 and F8 scroll without ending it', async () => {
    const s = await entering(['x'], 1, 'TE', [6, 30]);
    const long = 'abcdefghij'.repeat(20);
    await typeText(s, long);
    const at = s.render().cursor;
    expect(at.row).toBeGreaterThanOrEqual(2);
    expect(screen(s)[at.row]).toContain('abcdefghij'.slice(0, 5));
    await s.runKey('UP');
    expect(s.inTextEntry).toBe(true);
    await s.runKey('DOWN');
    await typeText(s, 'Z');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['x', `${long}Z`]);
  });

  it('is one step for UNDO, and the undo key takes back typing while in the area', async () => {
    const s = await entering(['a', 'b']);
    await typeText(s, 'one ');
    await key(s, 'Left');
    await typeText(s, 'two');
    s.handle({ type: 'edit', action: 'undo' });
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', 'one', 'b']);
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['a', 'b']);
  });

  it('END, CANCEL and RESET first put the text into the file', async () => {
    const s = await entering(['a']);
    await typeText(s, 'kept');
    await cmd(s, 'reset');
    expect(texts(s)).toEqual(['a', 'kept']);
    const t = await entering(['a']);
    t.host.confirmLeave = (): boolean => true;
    t.profile.autosave = false;
    await typeText(t, 'asked');
    await t.runKey('END');
    // The application asks about the changes; whoever goes back to editing finds the text.
    expect(t.asked).toBe(true);
    expect(texts(t)).toEqual(['a', 'asked']);
    const u = await entering(['a']);
    u.host.confirmLeave = (): boolean => true;
    await typeText(u, 'here');
    expect(u.isDirty()).toBe(true);
    await cmd(u, 'cancel');
    expect(texts(u)).toEqual(['a', 'here']);
    expect([u.asked, u.closed]).toEqual([false, 'cancelled']);
  });

  it('Enter without text adds nothing and leaves no change', async () => {
    const s = await entering(['a', 'b']);
    await key(s, 'Down');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', 'b']);
    expect(s.isDirty()).toBe(false);
  });

  it('new lines inside of picked lines are picked too', async () => {
    const s = open(['a', 'b', 'c']);
    lc(s, 1, 'PP'); lc(s, 3, 'PP');
    await s.enter();
    lc(s, 2, 'TE');
    await s.enter();
    await typeText(s, 'new');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', 'b', 'new', 'c']);
    expect(s.dataLines().every((l) => s.picked.has(l.id))).toBe(true);
  });

  it('with SHOWBLOCKS the area keeps the whole row, without block lines', async () => {
    const s = open(['if (a) {', '  b();', '}'], undefined, 'js');
    await cmd(s, 'showblocks on');
    lc(s, 1, 'TE');
    await s.enter();
    await typeText(s, 'x'.repeat(79));
    expect(screen(s)[4]).toBe(` ${'x'.repeat(79)}`);
    await key(s, 'Enter');
    expect(texts(s)[1]).toMatch(/^x+$/);
  });

  it('CAPS ON changes the text to upper case, as the manual warns', async () => {
    const s = open(['a']);
    await cmd(s, 'caps on');
    lc(s, 1, 'TE');
    await s.enter();
    await typeText(s, 'Hello');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', 'HELLO']);
  });

  it('is refused in browse, and a second TE in one Enter is a conflict', async () => {
    const s = open(['a', 'b']);
    Object.defineProperty(s, 'readOnly', { value: true });
    lc(s, 1, 'TE');
    await s.enter();
    expect(s.message?.short).toBe('Read only');
    const t = open(['a', 'b']);
    lc(t, 1, 'TE'); lc(t, 2, 'TE');
    await t.enter();
    expect(t.message?.short).toBe('Line command conflict');
    expect(t.inTextEntry).toBe(false);
  });

  it('a mouse click puts the cursor in the area, also in the columns of the line numbers', async () => {
    const s = await entering(['a']);
    await s.handle({ type: 'mouse', action: 'down', at: { row: 6, col: 3 } });
    expect(s.cursor.zone).toBe('te');
    await typeText(s, 'q');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', '  q']);
  });

  it('paste keeps the lines of the clipboard apart', async () => {
    const s = await entering(['a']);
    await s.handle({ type: 'paste', text: 'one\r\ntwo\tthree' });
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['a', 'one', 'two three']);
  });
});

describe('TE and recovery', () => {
  it('gives the lines that Enter would make, at their place, without ending text entry', async () => {
    const s = await entering(['a', 'b', 'c']);
    await cmd(s, 'reset');
    await cmd(s, 'bounds 1 10');
    lc(s, 2, 'TE');
    await s.enter();
    const before = s.textVersion;
    await typeText(s, 'one two three four');
    expect(s.textVersion).toBeGreaterThan(before);
    expect(s.recoveryTexts()).toEqual(['a', 'b', 'one two', 'three four', 'c']);
    expect([s.inTextEntry, texts(s)]).toEqual([true, ['a', 'b', 'c']]);
    const typed = s.textVersion;
    await key(s, 'Backspace');
    expect(s.textVersion).toBeGreaterThan(typed);
    await typeText(s, 'r');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(s.recoveryTexts());
    expect(texts(s)).toEqual(['a', 'b', 'one two', 'three four', 'c']);
  });

  it('puts text for the top of the data first, and nothing for an empty area', async () => {
    const s = open(['a']);
    s.lineCommands.set(TOP_ID, 'TE'.padEnd(6, '\0'));
    await s.enter();
    expect(s.recoveryTexts()).toEqual(['a']);
    await typeText(s, 'top');
    expect(s.recoveryTexts()).toEqual(['top', 'a']);
  });
});

describe('TE never loses typed text', () => {
  const pieces = fc.constantFrom('a', 'word', 'é', '漢字', '😀', 'x y', '  ', 'Ω', 'z');
  const action = fc.oneof(
    pieces.map((t) => ({ kind: 'type' as const, t })),
    fc.constantFrom<NamedKey>('Up', 'Down', 'Left', 'Right', 'Tab', 'BackTab', 'End').map((k) => ({ kind: 'key' as const, k })),
    fc.tuple(fc.integer({ min: 4, max: 60 }), fc.integer({ min: 20, max: 200 })).map(([r, c]) => ({ kind: 'resize' as const, r, c })),
    fc.constantFrom('UP', 'DOWN').map((v) => ({ kind: 'scroll' as const, v })),
    // A command ends text entry; TE then starts again on the first line.
    fc.constantFrom('hide x', 'reset hide', 'number on', 'number off', 'reset').map((c) => ({ kind: 'command' as const, c })),
  );
  /** Code points that are not blanks, counted. Typed pieces have no digits, so sequence numbers are left out too. */
  const count = (text: string): Map<string, number> => {
    const out = new Map<string, number>();
    for (const ch of text.replace(/[\s\d]/g, '')) out.set(ch, (out.get(ch) ?? 0) + 1);
    return out;
  };
  /** A line without the sequence numbers of NUMBER ON. */
  const bare = (text: string | undefined): string => (text ?? '').replace(/\d/g, '').trimEnd();

  it('an empty text event changes no line (found by the property below: seed 714633652)', async () => {
    const s = await entering(['before', 'after'], 1, 'TE', [4, 20]);
    await key(s, 'Tab');
    await s.runKey('UP');
    await key(s, 'Left');
    // Up from the first row of the area goes to the line above it, after the end of its text.
    await key(s, 'Up');
    expect(s.cursor.zone).toBe('text');
    await typeText(s, '');
    await key(s, 'Enter');
    expect(texts(s)).toEqual(['before', 'after']);
  });

  const steps = Number(process.env.TE_RUNS ?? 300);
  it('every character typed in insert mode ends up in the file, in any window from 20x4 to 200x60, also with HIDE X and NUMBER ON', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 4, max: 60 }), fc.integer({ min: 20, max: 200 }), fc.option(fc.integer({ min: 1, max: 30 }), { nil: undefined }),
      fc.boolean(), fc.boolean(), fc.array(action, { maxLength: 40 }),
      async (rows, cols, n, hide, number, actions) => {
        const lines = ['before', 'mid one', 'mid two', 'after'];
        const s = open(lines);
        s.resize(rows, cols);
        // The lines between are hidden, as one block whose row HIDE X takes away.
        if (hide) { lc(s, 2, 'XX'); lc(s, 3, 'XX'); await s.enter(); await cmd(s, 'hide x'); }
        if (number) await cmd(s, 'number on');
        const originals = new Set(s.dataLines().map((l) => l.id));
        const command = n === undefined ? 'TE' : `TE${n}`;
        const start = async (): Promise<void> => { lc(s, 1, command); await s.enter(); };
        await start();
        let typed = '';
        let numbered = number;
        for (const a of actions) {
          if (a.kind === 'type') {
            // Typing goes to the area only while the cursor is there; elsewhere it would change other lines.
            if (s.cursor.zone !== 'te') continue;
            typed += a.t;
            await typeText(s, a.t);
          } else if (a.kind === 'key') await key(s, a.k);
          else if (a.kind === 'resize') s.resize(a.r, a.c);
          else if (a.kind === 'scroll') await s.runKey(a.v);
          else {
            numbered ||= a.c === 'number on';
            await cmd(s, a.c);
            if (!s.inTextEntry) await start();
          }
          const frame = s.render();
          expect(frame.lines).toHaveLength(Math.max(4, s.rows));
        }
        await key(s, 'Enter');
        const data = s.dataLines();
        expect(data.filter((l) => originals.has(l.id)).map((l) => bare(l.text))).toEqual(lines);
        expect(count(data.filter((l) => !originals.has(l.id)).map((l) => l.text).join(''))).toEqual(count(typed));
        // UNDO gives back the file as it was. NUMBER ON may number it again, which changes only digits.
        for (let i = 0; i < 100 && s.undo(true); i++);
        const now = texts(s);
        if (numbered) expect(now.map(bare)).toEqual(lines);
        else expect(now).toEqual(lines);
      },
    ), { numRuns: steps });
  });
});
