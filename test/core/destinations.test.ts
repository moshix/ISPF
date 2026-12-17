import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BOTTOM_ID, TOP_ID } from '@ispf/core';
import { cmd, lc, open, texts } from './helpers.ts';

// z/OS ISPF Edit and Edit Macros, chapter "Edit line commands": "A, AK—Specify an After
// destination", "B, BK—Specify a Before destination" and "O, OK—Overlay Lines". AK, BK, OK and
// OOK are further destinations of one copy or move; a final A, B or O after them runs it.
const ABC = ['a', 'b', 'c', 'd', 'e'];
async function run(commands: Record<number, string>, lines = ABC): Promise<string[]> {
  const s = open(lines);
  for (const [n, c] of Object.entries(commands)) lc(s, Number(n), c);
  await s.enter();
  return texts(s);
}

describe('AK, BK and OK: more than one destination', () => {
  it.each<[string, Record<number, string>, string]>([
    ['C, AK and A', { 1: 'C', 3: 'AK', 5: 'A' }, 'abcadea'],
    ['C, BK and B', { 5: 'C', 1: 'BK', 3: 'B' }, 'eabecde'],
    ['M, BK and B', { 1: 'M', 3: 'BK', 5: 'B' }, 'bacdae'],
    ['M, AK and A', { 5: 'M', 1: 'AK', 3: 'A' }, 'aebced'],
    ['AK with a count', { 1: 'C', 2: 'AK2', 4: 'A' }, 'abaacdae'],
    ['A with a count', { 1: 'C', 2: 'AK', 4: 'A3' }, 'abacdaaae'],
    ['several AK and BK', { 1: 'C', 2: 'AK', 3: 'BK', 4: 'AK', 5: 'B' }, 'abaacdaae'],
    ['a block with CC', { 1: 'CC', 2: 'CC', 3: 'AK', 5: 'A' }, 'abcabdeab'],
    ['a block with MM', { 1: 'MM', 2: 'MM', 3: 'AK', 5: 'A' }, 'cabdeab'],
    ['AK on the destination of a counted copy', { 1: 'C2', 3: 'AK', 4: 'B' }, 'abcabab' + 'de'],
  ])('%s', async (_name, commands, expected) => expect((await run(commands)).join('')).toBe(expected));

  it('overlays each OK destination and the final O, also with counts (manual: OK3, O3)', async () => {
    const lines = ['    X', 'a', 'b', 'c', 'd', 'e', 'f'];
    expect(await run({ 1: 'C', 2: 'OK', 5: 'O' }, lines)).toEqual(['    X', 'a   X', 'b', 'c', 'd   X', 'e', 'f']);
    expect(await run({ 1: 'C', 2: 'OK2', 5: 'O3' }, lines)).toEqual(['    X', 'a   X', 'b   X', 'c', 'd   X', 'e   X', 'f   X']);
    // Only blanks are overlaid.
    expect(await run({ 1: 'C', 2: 'OK', 3: 'O' }, ['  12', 'ab', 'abcde'])).toEqual(['  12', 'ab12', 'abcde']);
  });

  it('overlays blocks with OOK and OO, repeating the source lines (manual: OOK)', async () => {
    const lines = ['   1', '   2', 'a', 'b', 'c', 'd', 'e'];
    expect(await run({ 1: 'MM', 2: 'MM', 3: 'OOK', 5: 'OOK', 6: 'OO', 7: 'OO' }, lines)).toEqual(['a  1', 'b  2', 'c  1', 'd  1', 'e  2']);
  });

  it('copies after AK on the top and before BK on the bottom', async () => {
    const s = open(ABC);
    lc(s, 3, 'C');
    s.lineCommands.set(TOP_ID, 'AK'.padEnd(6, '\0'));
    s.lineCommands.set(BOTTOM_ID, 'B'.padEnd(6, '\0'));
    await s.enter();
    expect(texts(s).join('')).toBe('cabcdec');
    const t = open(ABC);
    lc(t, 3, 'C');
    t.lineCommands.set(TOP_ID, 'A'.padEnd(6, '\0'));
    t.lineCommands.set(BOTTOM_ID, 'BK'.padEnd(6, '\0'));
    await t.enter();
    // The final destination must come after the others.
    expect(t.message?.short).toBe('Line command conflict');
    expect(texts(t)).toEqual(ABC);
  });

  it('keeps everything pending until the final destination comes', async () => {
    const s = open(ABC);
    lc(s, 1, 'C');
    lc(s, 2, 'AK');
    await s.enter();
    expect(texts(s)).toEqual(ABC);
    expect(s.message?.short).toBe('MOVE/COPY pending');
    expect(s.message?.long).toMatch(/final A, B or O/);
    expect(s.lineCommands.size).toBe(2);
    await cmd(s, 'find e');
    lc(s, 4, 'BK');
    lc(s, 5, 'A');
    await s.enter();
    expect(texts(s).join('')).toBe('abacadea');
    expect(s.lineCommands.size).toBe(0);
  });

  it('keeps destinations pending until the copy or move comes', async () => {
    const s = open(ABC);
    lc(s, 2, 'AK');
    lc(s, 4, 'A');
    await s.enter();
    expect(s.message?.short).toBe('MOVE/COPY pending');
    expect(s.marks.dest).toBeUndefined();
    lc(s, 5, 'M');
    await s.enter();
    expect(texts(s).join('')).toBe('abecde');
  });

  it('refuses a final destination before a further one, and two final ones, without a change', async () => {
    for (const commands of [{ 1: 'C', 2: 'A', 4: 'AK' }, { 1: 'C', 2: 'O', 3: 'OK' }, { 1: 'C', 2: 'A', 4: 'B' }]) {
      const s = open(ABC);
      for (const [n, c] of Object.entries(commands)) lc(s, Number(n), c);
      await s.enter();
      expect(s.message?.short).toBe('Line command conflict');
      expect(texts(s)).toEqual(ABC);
      expect(s.lineCommands.size).toBe(3);
    }
  });

  it('refuses to move lines into themselves before anything changes', async () => {
    const s = open(ABC);
    lc(s, 1, 'MM'); lc(s, 2, 'AK'); lc(s, 3, 'MM'); lc(s, 5, 'A');
    await s.enter();
    expect(s.message?.short).toBe('Line command conflict');
    s.lineCommands.clear();
    lc(s, 1, 'M3'); lc(s, 2, 'AK'); lc(s, 5, 'A'); lc(s, 4, 'UC');
    await s.enter();
    expect(texts(s)).toEqual(ABC);
  });

  it('RESET removes the pending destinations', async () => {
    const s = open(ABC);
    lc(s, 2, 'AK'); lc(s, 3, 'OK');
    await s.enter();
    expect(s.lineCommands.size).toBe(2);
    await cmd(s, 'reset');
    expect(s.lineCommands.size).toBe(0);
    expect(s.message).toBeUndefined();
    lc(s, 1, 'C'); lc(s, 5, 'A');
    await s.enter();
    expect(texts(s).join('')).toBe('abcdea');
  });

  it('half of an OOK block is incomplete', async () => {
    const s = open(ABC);
    lc(s, 1, 'C'); lc(s, 2, 'OOK'); lc(s, 5, 'O');
    await s.enter();
    expect(s.message?.short).toBe('Block command incomplete');
    expect(texts(s)).toEqual(ABC);
  });

  it('a move takes the lines themselves to the final destination, with their labels', async () => {
    const s = open(ABC);
    s.setLabel(0, '.HERE', 0);
    lc(s, 1, 'M'); lc(s, 3, 'AK'); lc(s, 4, 'A');
    await s.enter();
    expect(texts(s).join('')).toBe('bcadae');
    const labelled = s.dataLines().filter((l) => l.labels?.length);
    expect(labelled.map((l) => s.store.indexOf(l.id))).toEqual([4]);
  });

  it('a move with an overlay as final destination removes the lines once', async () => {
    expect(await run({ 1: 'M', 2: 'AK', 4: 'O' }, ['   X', 'a', 'b', 'c'])).toEqual(['a', '   X', 'b', 'c  X']);
  });

  it('is refused in browse', async () => {
    const s = open(ABC);
    Object.defineProperty(s, 'readOnly', { value: true });
    lc(s, 2, 'AK');
    await s.enter();
    expect(s.message?.short).toBe('Read only');
  });

  it('UNDO restores the exact buffer after any copy or move to several places', async () => {
    const source = fc.constantFrom('C', 'M', 'C2', 'CC', 'MM');
    const middle = fc.constantFrom('AK', 'BK', 'OK', 'AK2', 'BK3', 'OK2', 'OOK');
    const final = fc.constantFrom('A', 'B', 'O', 'A2', 'O2', 'OO');
    await fc.assert(fc.asyncProperty(
      fc.array(fc.string({ maxLength: 8 }), { minLength: 3, maxLength: 12 }),
      fc.tuple(source, fc.nat(11)), fc.array(fc.tuple(middle, fc.nat(11)), { maxLength: 3 }), fc.tuple(final, fc.nat(11)),
      async (lines, [src, at], middles, [fin, to]) => {
        const s = open(lines);
        const n = lines.length;
        // Block forms get their second half on the next line.
        const put = (line: number, command: string): void => {
          const i = line % n;
          lc(s, i + 1, command);
          if (['CC', 'MM', 'OOK', 'OO'].includes(command) && i + 1 < n) lc(s, i + 2, command);
        };
        put(at, src);
        for (const [m, k] of middles) put(k, m);
        put(to, fin);
        await s.enter();
        s.lineCommands.clear();
        for (let i = 0; i < 5 && s.undo(true); i++);
        expect(texts(s)).toEqual(lines);
      },
    ), { numRuns: 300 });
  });
});
