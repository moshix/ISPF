import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOUBLE_KEY_MS, type EditSession, type NamedKey } from '@ispf/core';
import { cmd, lc, open, screen } from './helpers.ts';

// The editor's moves with Ctrl: by words, to the ends of the line, to the top and the
// bottom (Ctrl+G, twice quickly), and F10/F11 that shift the view by half its width.

const key = async (s: EditSession, k: NamedKey, shift = false): Promise<void> => s.handle(shift ? { type: 'key', key: k, shift } : { type: 'key', key: k });
const at = (s: EditSession, n: number, col: number): void => {
  s.cursor = { zone: 'text', id: s.store.at(s.store.dataAt(n))!.id, col };
};
/** The cursor's index in the line after each key. */
const steps = async (s: EditSession, k: NamedKey, count: number): Promise<number[]> => {
  const cols: number[] = [];
  for (let i = 0; i < count; i++) {
    await key(s, k);
    cols.push(s.cursor.col);
  }
  return cols;
};
const lineOf = (s: EditSession, n: number): number => s.store.at(s.store.dataAt(n))!.id;
const click = async (s: EditSession, row: number, col: number): Promise<void> => s.handle({ type: 'mouse', action: 'down', at: { row, col } });
const keys = (n: number): string => (n === 10 ? 'LEFT' : n === 11 ? 'RIGHT' : '');

afterEach(() => vi.restoreAllMocks());

describe('Ctrl+Left and Ctrl+Right in the text', () => {
  it('goes from word to word, with punctuation as words of their own', async () => {
    const s = open(['  foo.bar(x)  baz  ']);
    at(s, 1, 0);
    expect(await steps(s, 'WordRight', 7)).toEqual([2, 5, 6, 9, 10, 11, 14]);
    // After the last word the cursor goes to the end of the text, then stays.
    expect(await steps(s, 'WordRight', 2)).toEqual([17, 17]);
    expect(await steps(s, 'WordLeft', 8)).toEqual([14, 11, 10, 9, 6, 5, 2, 0]);
    expect(await steps(s, 'WordLeft', 1)).toEqual([0]);
  });

  it('goes to the start of the word the cursor is in', async () => {
    const s = open(['alpha beta']);
    at(s, 1, 8);
    await key(s, 'WordLeft');
    expect(s.cursor.col).toBe(6);
    at(s, 1, 2);
    await key(s, 'WordRight');
    expect(s.cursor.col).toBe(6);
  });

  it('goes back from beyond the end of the line', async () => {
    const s = open(['ab cd']);
    at(s, 1, 30);
    await key(s, 'WordLeft');
    expect(s.cursor.col).toBe(3);
  });

  it('stays on the line', async () => {
    const s = open(['ab', 'cd']);
    at(s, 1, 0);
    expect(await steps(s, 'WordRight', 2)).toEqual([2, 2]);
    expect(s.cursor.id).toBe(lineOf(s, 1));
    at(s, 2, 0);
    await key(s, 'WordLeft');
    expect([s.cursor.id, s.cursor.col]).toEqual([lineOf(s, 2), 0]);
  });

  it('counts wide characters, accents, emoji and tabs right on the screen', async () => {
    const s = open(['漢字 e\u0301te\u0301 👨‍👩‍👧x\tend']);
    at(s, 1, 0);
    // 漢字 is one word, é with a combining accent stays in its word, the family emoji is
    // one character that is not a letter, so x after it is a new word.
    const cols = await steps(s, 'WordRight', 4);
    expect(cols).toEqual([3, 9, 17, 19]);
    const text = s.store.at(s.store.dataAt(1))!.text;
    expect(cols.map((c) => text.slice(c, c + 1))).toEqual(['e', '👨'.charAt(0), 'x', 'e']);
    // On the screen: 漢字 takes four columns, the emoji two, the tab goes to column 8 after x.
    await key(s, 'WordLeft');
    await key(s, 'WordLeft');
    expect(s.render().cursor).toEqual({ row: 3, col: 8 + 4 + 1 + 3 + 1 }); // 漢字, blank, étè, blank
    await key(s, 'WordLeft');
    expect(s.render().cursor).toEqual({ row: 3, col: 8 + 5 });
  });

  it('never puts the cursor inside a cluster', async () => {
    const s = open(['a\u0301\u0302 b']);
    at(s, 1, 1);
    await key(s, 'WordLeft');
    expect(s.cursor.col).toBe(0);
    await key(s, 'WordRight');
    expect(s.cursor.col).toBe(4);
  });

  it('scrolls sideways to a word that is out of view', async () => {
    const s = open([`${'a'.repeat(100)} b`]);
    at(s, 1, 0);
    await key(s, 'WordRight');
    expect(s.cursor.col).toBe(101);
    expect(s.left).toBeGreaterThan(101 - s.textWidth);
    expect(s.left).toBeLessThanOrEqual(101);
    await key(s, 'WordLeft');
    expect([s.cursor.col, s.left]).toEqual([0, 0]);
  });

  it('selects with Shift and moves without', async () => {
    const s = open(['one two three']);
    at(s, 1, 0);
    await key(s, 'WordRight', true);
    await key(s, 'WordRight', true);
    expect(s.cursor.col).toBe(8);
    // Without Shift the selection ends: Delete takes one character, not the words.
    await key(s, 'WordLeft');
    await key(s, 'Delete');
    expect(s.store.at(s.store.dataAt(1))!.text).toBe('one wo three');
  });
});

describe('Ctrl+0 and Ctrl+$', () => {
  it('go to the first and the last character that is not blank', async () => {
    const s = open(['  indented text   ']);
    at(s, 1, 5);
    await key(s, 'LineEnd');
    expect(s.cursor.col).toBe(14);
    expect(s.render().cursor).toEqual({ row: 3, col: 8 + 14 });
    await key(s, 'LineStart');
    expect(s.cursor.col).toBe(0);
    expect(s.render().cursor).toEqual({ row: 3, col: 8 });
  });

  it('put the cursor on a wide or combined last character, not after it', async () => {
    const wide = open(['ab漢']);
    at(wide, 1, 0);
    await key(wide, 'LineEnd');
    expect(wide.cursor.col).toBe(2);
    expect(wide.render().cursor).toEqual({ row: 3, col: 10 });
    const accent = open(['xe\u0301']);
    at(accent, 1, 0);
    await key(accent, 'LineEnd');
    expect(accent.cursor.col).toBe(1);
    const emoji = open(['hi 👨‍👩‍👧  ']);
    at(emoji, 1, 0);
    await key(emoji, 'LineEnd');
    expect(emoji.cursor.col).toBe(3);
    expect(emoji.render().cursor).toEqual({ row: 3, col: 11 });
  });

  it('stay at the start of an empty or blank line', async () => {
    const s = open(['', '    ']);
    at(s, 1, 4);
    await key(s, 'LineEnd');
    expect(s.cursor.col).toBe(0);
    at(s, 2, 2);
    await key(s, 'LineEnd');
    expect(s.cursor.col).toBe(0);
  });

  it('scroll sideways to keep the cursor in view', async () => {
    const s = open([`${'x'.repeat(200)}END`]);
    at(s, 1, 0);
    await key(s, 'LineEnd');
    expect(s.cursor.col).toBe(202);
    expect(s.left).toBeLessThanOrEqual(202);
    expect(s.left + s.textWidth).toBeGreaterThan(202);
    await key(s, 'LineStart');
    expect(s.left).toBe(0);
  });
});

describe('the word and line keys on the command line', () => {
  it('move in the command', async () => {
    const s = open(['data']);
    s.command = 'c abc  xyz all';
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    expect(await steps(s, 'WordRight', 4)).toEqual([2, 7, 11, 14]);
    expect(await steps(s, 'WordLeft', 2)).toEqual([11, 7]);
    await key(s, 'LineEnd');
    expect(s.cursor).toMatchObject({ zone: 'cmd', col: 13 });
    await key(s, 'LineStart');
    expect(s.cursor).toMatchObject({ zone: 'cmd', col: 0 });
  });

  it('count wide characters in the command', async () => {
    const s = open(['data']);
    s.command = 'f 漢字 x';
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    const base = s.render().cursor!.col;
    await key(s, 'WordRight');
    await key(s, 'WordRight');
    expect(s.cursor.col).toBe(5);
    expect(s.render().cursor!.col).toBe(base + 7);
    await key(s, 'LineEnd');
    expect(s.cursor.col).toBe(5);
    await key(s, 'WordLeft');
    expect(s.cursor.col).toBe(2);
    expect(s.render().cursor!.col).toBe(base + 2);
  });
});

describe('the word and line keys in the line command area', () => {
  it('Ctrl+Right goes into the text at the first word', async () => {
    const s = open(['   first second']);
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 2 };
    await key(s, 'WordRight');
    expect(s.cursor).toMatchObject({ zone: 'text', id: lineOf(s, 1), col: 3 });
  });

  it('Ctrl+Right takes the first word that can be seen, the one at the edge included', async () => {
    const s = open([`${'a'.repeat(100)} bbbb cccc`]);
    s.left = 101;
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 0 };
    await key(s, 'WordRight');
    expect(s.cursor).toMatchObject({ zone: 'text', col: 101 });
    expect(s.left).toBe(101);
    s.left = 102;
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 0 };
    await key(s, 'WordRight');
    expect(s.cursor).toMatchObject({ zone: 'text', col: 106 });
    expect(s.left).toBe(102);
  });

  it('Ctrl+Right on a line without a word that can be seen stays in view', async () => {
    const s = open([`${'a'.repeat(100)}`]);
    s.left = 50;
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 0 };
    await key(s, 'WordRight');
    expect(s.cursor).toMatchObject({ zone: 'text', col: 50 });
    expect(s.left).toBe(50);
  });

  it('Ctrl+0 and Ctrl+$ go into the text and show the column', async () => {
    const s = open([`  ${'y'.repeat(150)}  `]);
    s.left = 30;
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 0 };
    await key(s, 'LineStart');
    expect(s.cursor).toMatchObject({ zone: 'text', col: 0 });
    expect(s.left).toBe(0);
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 0 };
    await key(s, 'LineEnd');
    expect(s.cursor).toMatchObject({ zone: 'text', col: 151 });
    expect(s.left).toBeLessThanOrEqual(151);
    expect(s.left + s.textWidth).toBeGreaterThan(151);
  });

  it('Ctrl+Left stays in the line command area', async () => {
    const s = open(['abc']);
    s.cursor = { zone: 'lc', id: lineOf(s, 1), col: 3 };
    await key(s, 'WordLeft');
    expect(s.cursor.zone).toBe('lc');
  });
});

describe('the line keys on HEX rows', () => {
  it('go to the first and the last column of the line', async () => {
    const s = open(['abc  ', 'x']);
    lc(s, 1, 'HX');
    await s.enter();
    await click(s, 4, 9);
    expect(s.cursor.hex).toBe(1);
    await key(s, 'LineEnd');
    expect([s.cursor.hex, s.render().cursor]).toEqual([1, { row: 4, col: 10 }]);
    await key(s, 'LineStart');
    expect([s.cursor.hex, s.render().cursor]).toEqual([1, { row: 4, col: 8 }]);
    await key(s, 'Down');
    await key(s, 'LineEnd');
    expect([s.cursor.hex, s.render().cursor]).toEqual([2, { row: 5, col: 10 }]);
  });
});

describe('Ctrl+G', () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  const clock = (): { set: (ms: number) => void } => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    return { set: (ms: number) => { now += ms; } };
  };

  it('goes to the first line, and pressed twice quickly to the last', async () => {
    const time = clock();
    const s = open(many);
    await cmd(s, 'locate 50');
    at(s, 50, 3);
    await key(s, 'Top');
    expect([s.cursor.zone, s.cursor.id, s.cursor.col]).toEqual(['text', lineOf(s, 1), 0]);
    expect(screen(s)[2]).toContain('TOP OF DATA');
    time.set(DOUBLE_KEY_MS);
    await key(s, 'Top');
    expect([s.cursor.zone, s.cursor.id, s.cursor.col]).toEqual(['text', lineOf(s, 100), 0]);
    expect(screen(s)[23]).toContain('BOTTOM OF DATA');
    // The next press starts again at the top, even if it comes quickly.
    time.set(100);
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 1));
  });

  it('is two single presses when the second comes late', async () => {
    const time = clock();
    const s = open(many);
    await key(s, 'Top');
    time.set(DOUBLE_KEY_MS + 1);
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 1));
    time.set(10);
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 100));
  });

  it('starts again after any other event in between, but not after a resize', async () => {
    const time = clock();
    const s = open(many);
    for (const other of [{ type: 'key', key: 'Down' }, { type: 'text', text: 'q' }, { type: 'function', number: 99 }, { type: 'mouse', action: 'down', at: { row: 5, col: 9 } }] as const) {
      await key(s, 'Top');
      time.set(10);
      await s.handle(other);
      time.set(10);
      await key(s, 'Top');
      expect(s.cursor.id).toBe(lineOf(s, 1));
      time.set(DOUBLE_KEY_MS * 2);
    }
    await key(s, 'Top');
    time.set(10);
    await s.handle({ type: 'resize', rows: 30, cols: 90 });
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 100));
  });

  it('works from the command line and from the line command area', async () => {
    const time = clock();
    const s = open(many);
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    await key(s, 'Top');
    expect(s.cursor).toMatchObject({ zone: 'text', id: lineOf(s, 1) });
    time.set(DOUBLE_KEY_MS * 2);
    s.cursor = { zone: 'lc', id: lineOf(s, 3), col: 1 };
    await key(s, 'Top');
    time.set(1);
    await key(s, 'Top');
    expect(s.cursor).toMatchObject({ zone: 'text', id: lineOf(s, 100), col: 0 });
  });

  it('skips excluded lines', async () => {
    const time = clock();
    const s = open(['a', 'b', 'c', 'd']);
    lc(s, 1, 'X');
    lc(s, 4, 'X');
    await s.enter();
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 2));
    time.set(1);
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 3));
  });

  it('does not fail without data', async () => {
    clock();
    const s = open([]);
    await key(s, 'Top');
    await key(s, 'Top');
    expect(screen(s)[2]).toContain('TOP OF DATA');
  });

  it('uses the real clock by default', async () => {
    const s = open(many);
    await key(s, 'Top');
    await key(s, 'Top');
    expect(s.cursor.id).toBe(lineOf(s, 100));
  });
});

describe('F10 and F11', () => {
  const wide = [`${'w'.repeat(300)}`];

  it('shift the view by half its width whatever the scroll field says', async () => {
    for (const amount of ['PAGE', 'CSR', 'DATA', 'MAX', '7']) {
      const s = open(wide);
      s.scrollAmount = amount;
      s.cursor = { zone: 'cmd', id: 0, col: 0 };
      await s.handle({ type: 'function', number: 11 }, keys);
      expect(s.left).toBe(36);
      await s.handle({ type: 'function', number: 11 }, keys);
      expect(s.left).toBe(72);
      await s.handle({ type: 'function', number: 10 }, keys);
      expect(s.left).toBe(36);
      expect(screen(s)[0]).toMatch(/COLUMNS 037 108$/);
    }
  });

  it('take half of any width', async () => {
    for (const cols of [40, 41, 180]) {
      const s = open(wide);
      s.resize(24, cols);
      s.cursor = { zone: 'cmd', id: 0, col: 0 };
      await s.handle({ type: 'function', number: 11 }, keys);
      expect(s.left).toBe(Math.floor(s.textWidth / 2));
    }
  });

  it('take an amount typed on the command line first', async () => {
    const s = open(wide);
    s.command = '5';
    await s.handle({ type: 'function', number: 11 }, keys);
    expect([s.left, s.command]).toEqual([5, '']);
    s.command = 'm';
    await s.handle({ type: 'function', number: 11 }, keys);
    expect(s.left).toBe(300 - s.textWidth);
    s.command = 'max';
    await s.handle({ type: 'function', number: 10 }, keys);
    expect(s.left).toBe(0);
  });

  it('keep the amount of a key that has its own', async () => {
    const s = open(wide);
    s.scrollAmount = 'PAGE';
    await s.handle({ type: 'function', number: 11 }, (n) => (n === 11 ? 'RIGHT 3' : ''));
    expect(s.left).toBe(3);
  });

  it('leave the LEFT and RIGHT commands to the scroll field', async () => {
    const s = open(wide);
    s.scrollAmount = 'PAGE';
    await cmd(s, 'right');
    expect(s.left).toBe(72);
  });

  it('keep the cursor on the text in view', async () => {
    const s = open(wide);
    at(s, 1, 2);
    await s.handle({ type: 'function', number: 11 }, keys);
    expect(s.left).toBe(36);
    expect(s.cursor).toMatchObject({ zone: 'text', col: 36 });
  });
});

describe('Ctrl+Z', () => {
  it('undoes the last change after word moves', async () => {
    const s = open(['one two']);
    at(s, 1, 0);
    await key(s, 'WordRight');
    await s.handle({ type: 'text', text: 'X' });
    expect(s.store.at(s.store.dataAt(1))!.text).toBe('one Xtwo');
    await s.handle({ type: 'edit', action: 'undo' });
    expect(s.store.at(s.store.dataAt(1))!.text).toBe('one two');
  });
});
