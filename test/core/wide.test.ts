import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { clusterStart, columnMap, columnShift, dataShift, frameText, runCells, splitAtBounds, type EditSession, type NamedKey, type Style } from '@ispf/core';
import { cmd, lc, open, screen, texts } from './helpers.ts';

const FAMILY = '👨‍👩‍👧';
const key = (s: EditSession, k: NamedKey, shift = false): Promise<void> => s.handle({ type: 'key', key: k, shift });
const at = (s: EditSession, n: number, col: number): void => { s.cursor = { zone: 'text', id: s.store.at(s.store.dataAt(n))!.id, col }; };
/** Columns of a screen row for which the style fits, counted from the start of the text. */
const columns = (s: EditSession, row: number, fits: (style: Style) => boolean): number[] =>
  s.render().lines[row]!.flatMap((run) => runCells(run).map(() => fits(run))).flatMap((ok, i) => (ok ? [i - 8] : []));

describe('cursor', () => {
  it('steps over whole characters', async () => {
    const line = `a日${FAMILY}é🇩🇪한z`;
    const s = open([line]);
    at(s, 1, 0);
    const seen: [number, number][] = [];
    while (s.cursor.col < line.length) {
      seen.push([s.cursor.col, s.render().cursor.col - 8]);
      await key(s, 'Right');
    }
    const n = FAMILY.length;
    expect(seen).toEqual([[0, 0], [1, 1], [2, 3], [2 + n, 5], [4 + n, 6], [8 + n, 8], [9 + n, 10]]);
    for (const [col] of seen.reverse()) {
      await key(s, 'Left');
      expect(s.cursor.col).toBe(col);
    }
  });

  it('keeps its screen column in Up and Down', async () => {
    const s = open(['abcdefgh', '日本語日本', 'ab', 'abcdefgh']);
    at(s, 1, 5);
    s.render();
    const seen: number[] = [];
    for (const k of ['Down', 'Down', 'Down', 'Up', 'Up', 'Up'] as const) {
      await key(s, k);
      seen.push(s.cursor.col, s.render().cursor.col - 8);
    }
    expect(seen).toEqual([2, 4, 5, 5, 5, 5, 5, 5, 2, 4, 5, 5]);
  });

  it('goes to the character under the mouse', async () => {
    const s = open([`日本${FAMILY}x`]);
    s.render();
    for (const [column, col] of [[0, 0], [1, 0], [2, 1], [3, 1], [4, 2], [5, 2], [6, 2 + FAMILY.length]] as const) {
      await s.handle({ type: 'mouse', action: 'down', at: { row: 3, col: 8 + column } });
      expect([s.cursor.zone, s.cursor.col]).toEqual(['text', col]);
    }
  });

  it('scrolls sideways by columns and shows no half character', async () => {
    const s = open(['日本語'.repeat(40)]);
    s.left = 1;
    expect(screen(s)[3]!.slice(7)).toMatch(/^  本/);
    const cells = s.render().lines[3]!.flatMap(runCells);
    expect([cells.length, cells[8], cells[79]]).toEqual([80, ' ', ' ']);
    at(s, 1, 0);
    for (let i = 0; i < 100; i++) {
      await key(s, 'Right');
      const { cursor, lines } = s.render();
      expect(cursor.col).toBeGreaterThanOrEqual(8);
      // The character at the cursor is visible with both halves.
      expect(lines[3]!.flatMap(runCells)[cursor.col]).toBe('日本語'.charAt((i + 1) % 3));
    }
  });
});

describe('editing', () => {
  it('inserts and erases whole characters', async () => {
    const s = open([`a${FAMILY}b`]);
    at(s, 1, 1 + FAMILY.length);
    await key(s, 'Backspace');
    expect([texts(s)[0], s.cursor.col]).toEqual(['ab', 1]);
    for (const text of ['🇩🇪', 'が', '한']) await s.handle({ type: 'text', text });
    expect(texts(s)[0]).toBe('a🇩🇪が한b');
    at(s, 1, 1);
    for (const left of ['aが한b', 'a한b', 'ab', 'a']) {
      await key(s, 'Delete');
      expect(texts(s)[0]).toBe(left);
    }
  });

  it('keeps the columns when typing over', async () => {
    const s = open(['日本語|', 'abcdef|']);
    s.insertMode = false;
    at(s, 1, 1);
    await s.handle({ type: 'text', text: 'x' });
    expect(texts(s)[0]).toBe('日x 語|');
    await s.handle({ type: 'text', text: 'y' });
    expect(texts(s)[0]).toBe('日xy語|');
    at(s, 2, 1);
    await s.handle({ type: 'text', text: '日本' });
    expect(texts(s)[1]).toBe('a日本f|');
  });

  it.each([true, false])('joins a cluster that arrives in pieces (insert %s)', async (insert) => {
    const s = open(['a👦bcdefg']);
    s.insertMode = insert;
    at(s, 1, 1);
    for (const text of ['👨', '‍', '👩', '‍', '👧', 'e', '́']) await s.handle({ type: 'text', text });
    expect(texts(s)[0]).toBe(insert ? `a${FAMILY}é👦bcdefg` : `a${FAMILY}écdefg`);
  });

  it('selects, cuts and pastes whole characters', async () => {
    const s = open([`日${FAMILY}本`, 'éz']);
    at(s, 1, 1);
    await key(s, 'Right', true);
    expect(s.selectedText()).toBe(FAMILY);
    expect(columns(s, 3, (x) => !!x.reverse)).toEqual([2, 3]);
    await s.handle({ type: 'edit', action: 'cut' });
    expect(texts(s)[0]).toBe('日本');
    at(s, 2, 2);
    await s.handle({ type: 'paste', text: `한\n${FAMILY}` });
    expect(texts(s)).toEqual(['日本', 'é한', `${FAMILY}z`]);
  });

  it('works on the command line', async () => {
    const s = open(['日本', '한국']);
    for (const text of ['f ', '한', '국', '국']) await s.handle({ type: 'text', text });
    await key(s, 'Backspace');
    expect(s.render().cursor.col).toBe(14 + 6);
    await key(s, 'Enter');
    expect([s.cursor.col, texts(s)[1]]).toEqual([0, '한국']);
    expect(columns(s, 4, (x) => !!x.reverse)).toEqual([0, 1, 2, 3]);
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    await s.handle({ type: 'text', text: '日'.repeat(60) });
    const frame = s.render();
    expect(frame.lines[1]!.flatMap(runCells)).toHaveLength(80);
    expect(frame.cursor.col).toBe(14 + 47);
  });

  it('refuses them in the line numbers', async () => {
    const s = open(['x']);
    lc(s, 1, '');
    s.cursor = { zone: 'lc', id: s.store.at(0)!.id, col: 0 };
    await s.handle({ type: 'text', text: '日😀D' });
    expect([s.alarm, s.lineCommands.get(s.store.at(0)!.id)?.replaceAll('\0', '')]).toEqual([true, 'D']);
  });

  it('never splits a character, whatever is pressed', async () => {
    const step = fc.oneof(
      fc.constantFrom<NamedKey>('Left', 'Right', 'Up', 'Down', 'Backspace', 'Delete', 'Insert', 'End', 'Home', 'EraseEof').map((k) => ({ type: 'key' as const, key: k })),
      fc.constantFrom('a', '日', '😀', 'é', FAMILY, '🇩🇪').map((text) => ({ type: 'text' as const, text })),
      fc.record({ row: fc.integer({ min: 3, max: 6 }), col: fc.integer({ min: 8, max: 39 }) }).map((where) => ({ type: 'mouse' as const, action: 'down' as const, at: where })),
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 25 }), fc.nat(12), async (steps, left) => {
      const s = open([`a${FAMILY}日本🇫🇷`, '한국어 abc 日本語の長い行です。まだまだ続く', 'é😀']);
      s.resize(10, 40);
      s.left = left;
      at(s, 1, 0);
      for (const event of steps) {
        await s.handle(event);
        for (const line of s.render().lines) expect(line.flatMap(runCells)).toHaveLength(40);
        for (const line of texts(s)) expect(line.isWellFormed()).toBe(true);
        if (s.cursor.zone === 'text') {
          const line = s.store.at(s.cursorIndex())!.text;
          expect(clusterStart(line, s.cursor.col)).toBe(s.cursor.col);
        }
      }
    }), { numRuns: 150 });
  });
});

describe('colors, FIND and HEX', () => {
  it('marks the columns of a found string', async () => {
    const s = open(['日本 abc 日本']);
    await cmd(s, 'f abc');
    // FIND counts characters; the marks are where the text is on the screen.
    expect(s.cursor.col).toBe(3);
    expect(columns(s, 3, (x) => !!x.reverse)).toEqual([5, 6, 7]);
    await cmd(s, 'f 日 last');
    expect([s.cursor.col, s.render().cursor.col - 8]).toEqual([7, 9]);
    await cmd(s, 'c 本 ほん all');
    expect(texts(s)).toEqual(['日ほん abc 日ほん']);
  });

  it('finds emoji with pictures and expressions, never half of one', async () => {
    const s = open(['x😀😀y']);
    await cmd(s, "f p'=' first");
    const seen = [s.cursor.col];
    for (let i = 0; i < 3; i++) { await cmd(s, 'rfind'); seen.push(s.cursor.col); }
    expect(seen).toEqual([0, 1, 3, 5]);
    await cmd(s, "c r'x.' 'z' first");
    expect(texts(s)).toEqual(['z😀y']);
  });

  it('colors strings after wide characters', async () => {
    const s = open(['/* 日本 */ return "한";'], undefined, 'JS');
    expect(columns(s, 3, (x) => x.fg === 'red')).toEqual([11, 12, 13, 14, 15, 16]);
    expect(columns(s, 3, (x) => x.fg === 'white')).toEqual([18, 19, 20, 21]);
  });

  it('shows hexadecimal digits under each character', async () => {
    const s = open(['aé漢я😀z']);
    await cmd(s, 'hex on');
    expect(screen(s).slice(3, 6).map((r) => r.slice(8))).toEqual(['aé漢я😀z', '6E62???7', '19F2???A']);
    s.left = 3;
    expect(screen(s).slice(3, 6).map((r) => r.slice(8))).toEqual([' я😀z', '2???7', '2???A']);
  });
});

describe('commands that count characters', () => {
  it('do not split one', async () => {
    const s = open([`ab${FAMILY}cd`, `${FAMILY}x`]);
    lc(s, 1, '(3');
    await key(s, 'Enter');
    expect(texts(s)[0]).toBe('cd');
    await cmd(s, 'bounds 1 2');
    lc(s, 2, ')1');
    await key(s, 'Enter');
    for (const line of texts(s)) expect(line.isWellFormed()).toBe(true);
    expect(texts(s)[1]).toContain(FAMILY);
    const t = open(['😀😀']);
    lc(t, 1, 'ts');
    at(t, 1, 3);
    await key(t, 'Enter');
    expect(texts(t)).toEqual(['😀', '😀']);
  });

  it('OVERLAY copies whole characters into blanks', async () => {
    const s = open(['日😀x', '      |', 'a  b']);
    lc(s, 1, 'c');
    lc(s, 2, 'oo');
    lc(s, 3, 'oo');
    await key(s, 'Enter');
    expect(texts(s).slice(1)).toEqual(['日😀x  |', 'a😀b']);
  });
});

it('shows long file names with their end', () => {
  const s = open(['x']);
  Object.assign(s, { name: `/${'日本語'.repeat(30)}.txt` });
  const row = s.render().lines[0]!.flatMap(runCells);
  expect(row).toHaveLength(80);
  expect(frameText(s.render())[0]).toMatch(/EDIT ---- \.\.\..*語\.txt /);
  expect(columnMap(s.name).toColumn(1)).toBe(1);
});

describe('bounds through a wide character', () => {
  it('SORT keeps every character whole', async () => {
    const s = open(['2 bbbb|rest one', '1 b😀|rest two']);
    await cmd(s, 'bounds 1 4;sort');
    expect(texts(s)).toEqual(['1 b bb|rest one', '2 bb😀|rest two']);
    expect(texts(s).join('').isWellFormed()).toBe(true);
  });

  it('shifts leave the text after the right bound in place', async () => {
    const s = open(['abc😀d   |COMMENT', 'ab cd😀|COMMENT']);
    await cmd(s, 'bounds 1 6');
    lc(s, 1, ')2');
    await cmd(s, '');
    expect(texts(s)[0]).toBe('  abc    |COMMENT');
    await cmd(s, 'undo');
    lc(s, 2, '>3');
    await cmd(s, '');
    expect(texts(s)[1]).toBe('ab cd😀|COMMENT');
  });

  it('never moves or damages what is after the bound', () => {
    const line = fc.array(fc.constantFrom('a', 'b', ' ', ' ', '日', '😀', FAMILY), { maxLength: 14 }).map((a) => a.join(''));
    fc.assert(fc.property(line, fc.nat(6), fc.integer({ min: 1, max: 8 }), fc.integer({ min: -5, max: 5 }), (text, left, width, amount) => {
      const b = { left, right: left + width };
      const [, , after] = splitAtBounds(text, b);
      for (const out of [columnShift(text, amount, b), dataShift(text, amount, b).text]) {
        expect(out.isWellFormed()).toBe(true);
        if (after.trim()) expect([out.length, out.endsWith(after)]).toEqual([text.length, true]);
      }
    }), { numRuns: 2000 });
  });
});

it('shows a message with wide characters completely', () => {
  const s = open(['a']);
  s.setMessage('日本語日本語');
  expect(screen(s)[0]).toMatch(/日本語日本語\s*$/);
  s.setMessage(`${'x'.repeat(31)}😀`);
  expect(screen(s).join('').isWellFormed()).toBe(true);
  expect(s.render().lines[0]!.flatMap(runCells)).toHaveLength(80);
});
