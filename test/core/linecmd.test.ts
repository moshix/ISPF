import { describe, expect, it } from 'vitest';
import { cmd, lc, open, screen, texts } from './helpers.ts';
import { BOTTOM_ID, TOP_ID, dataShift, overlay } from '@ispf/core';

const ABC = ['a', 'b', 'c', 'd', 'e'];
async function run(commands: Record<number, string>, lines = ABC): Promise<string> {
  const s = open(lines);
  for (const [n, c] of Object.entries(commands)) lc(s, Number(n), c);
  await s.enter();
  return texts(s).join('');
}

describe('line commands', () => {
  it.each<[string, Record<number, string>, string]>([
    ['D', { 2: 'D' }, 'acde'], ['Dn', { 2: 'D3' }, 'ae'], ['DD', { 2: 'DD', 4: 'DD' }, 'ae'],
    ['D past the end', { 4: 'D99' }, 'abc'],
    ['R', { 2: 'R' }, 'abbcde'], ['Rn', { 2: 'R3' }, 'abbbbcde'], ['RRn', { 1: 'RR2', 2: 'RR' }, 'abababcde'],
    ['C A', { 1: 'C', 3: 'A' }, 'abcade'], ['C2 B', { 4: 'C2', 1: 'B' }, 'deabcde'],
    ['CC An', { 1: 'CC', 2: 'CC', 5: 'A2' }, 'abcdeabab'],
    ['M A', { 1: 'M', 3: 'A' }, 'bcade'], ['MM B', { 4: 'MM', 5: 'MM', 1: 'B' }, 'deabc'],
    ['two separate commands', { 1: 'D', 5: 'R' }, 'bcdee'],
  ])('%s', async (_name, commands, expected) => expect(await run(commands)).toBe(expected));

  it('keeps commands and data when they conflict', async () => {
    const s = open(ABC);
    lc(s, 1, 'DD'); lc(s, 2, 'R'); lc(s, 3, 'DD');
    await s.enter();
    expect(texts(s)).toEqual(ABC);
    expect(s.message?.short).toBe('Line command conflict');
    expect(s.lineCommands.size).toBe(3);
  });

  it('refuses to move lines into themselves', async () => {
    const s = open(ABC);
    lc(s, 1, 'M3'); lc(s, 2, 'A');
    await s.enter();
    expect(texts(s)).toEqual(ABC);
  });

  it('keeps a copy pending until the destination arrives', async () => {
    const s = open(ABC);
    lc(s, 1, 'C');
    await s.enter();
    expect(s.message?.short).toBe('MOVE/COPY pending');
    await cmd(s, 'find d');
    lc(s, 5, 'A');
    await s.enter();
    expect(texts(s).join('')).toBe('abcdea');
    expect(s.lineCommands.size).toBe(0);
  });

  it('accepts A on the top marker and B on the bottom marker', async () => {
    const s = open(ABC);
    lc(s, 5, 'M');
    s.lineCommands.set(TOP_ID, 'A');
    await s.enter();
    lc(s, 1, 'M');
    s.lineCommands.set(BOTTOM_ID, 'B');
    await s.enter();
    expect(texts(s).join('')).toBe('abcde');
  });

  it('inserts lines and drops the ones that were not typed on', async () => {
    const s = open(['  a', 'b']);
    lc(s, 1, 'I3');
    await s.enter();
    expect(screen(s)[4]).toContain("''''''");
    expect(s.cursor).toMatchObject({ zone: 'text', col: 2 });
    await s.handle({ type: 'text', text: 'new' });
    await s.enter();
    expect(texts(s)).toEqual(['  a', '  new', 'b']);
    // Entry continues on another inserted line; Enter without typing ends it.
    expect(s.store.lines.filter((l) => l.kind === 'insert')).toHaveLength(1);
    await s.enter();
    expect(s.store.lines.filter((l) => l.kind === 'insert')).toHaveLength(0);
  });

  it('excludes, shows and deletes hidden blocks', async () => {
    const s = open(['x', '  y', '    z', '  w', 'v']);
    lc(s, 1, 'X4');
    await s.enter();
    expect(screen(s)[3]).toContain('4 LINE(S) NOT DISPLAYED');
    lc(s, 1, 'F');
    await s.enter();
    expect(s.dataLines().map((l) => !!l.excluded)).toEqual([false, true, true, true, false]);
    lc(s, 2, 'S2');
    await s.enter();
    // Only one line would stay hidden, so all are shown.
    expect(s.dataLines().every((l) => !l.excluded)).toBe(true);
    lc(s, 2, 'X3');
    await s.enter();
    lc(s, 2, 'D');
    await s.enter();
    expect(texts(s)).toEqual(['x', 'v']);
  });

  it('shifts, changes case and overlays', async () => {
    expect(await run({ 1: ')', 2: ')4' }, ['ab', 'cd'])).toBe('  ab    cd');
    expect(await run({ 1: '(' }, ['abcd'])).toBe('cd');
    expect(await run({ 1: 'UCC', 2: 'UCC' }, ['ab', 'cd'])).toBe('ABCD');
    expect(await run({ 1: 'M', 2: 'O' }, ['    x', 'ab  '])).toBe('ab  x');
    expect(overlay('a c', 'xbx', { left: 0, right: Infinity })).toBe('abc');
  });

  it('data shift protects labels, comments and quoted blanks', () => {
    const b = { left: 0, right: Infinity };
    expect(dataShift('LABEL: DO I=1   /* note */', 2, b).text).toBe('LABEL:   DO I=1 /* note */');
    expect(dataShift("    A='x  y'   /* n */", -2, b)).toEqual({ text: "  A='x  y'     /* n */", complete: true });
    expect(dataShift(' a', -4, b)).toEqual({ text: 'a', complete: false });
  });

  it('flows and splits text', async () => {
    const s = open(['one two three', 'four five', '', 'next']);
    lc(s, 1, 'TF14');
    await s.enter();
    expect(texts(s)).toEqual(['one two three', 'four five', '', 'next']);
    lc(s, 1, 'TF9');
    await s.enter();
    expect(texts(s)).toEqual(['one two', 'three', 'four five', '', 'next']);
    lc(s, 3, 'TS');
    s.cursor = { zone: 'text', id: s.store.at(2)!.id, col: 5 };
    await s.enter();
    expect(texts(s)).toEqual(['one two', 'three', 'four', 'five', '', 'next']);
  });

  it('labels can be set, used and removed', async () => {
    const s = open(ABC);
    lc(s, 2, '.A'); lc(s, 4, '.B');
    await cmd(s, 'DELETE .B .A ALL');
    expect(texts(s).join('')).toBe('ae');
    lc(s, 1, '.Q');
    await s.enter();
    expect(screen(s)[3]).toContain('.Q');
    s.lineCommands.set(s.store.at(0)!.id, '      ');
    await s.enter();
    expect(s.store.at(0)?.labels).toBeUndefined();
  });

  it('BOUNDS line changes the bounds', async () => {
    const s = open(['abcdef']);
    lc(s, 1, 'BNDS');
    await s.enter();
    const i = s.store.lines.findIndex((l) => l.kind === 'bnds');
    s.cursor = { zone: 'text', id: s.store.at(i)!.id, col: 0 };
    await s.handle({ type: 'text', text: ' <  >' });
    await s.enter();
    expect([s.profile.left, s.profile.right]).toEqual([2, 5]);
    lc(s, 1, '(');
    await s.enter();
    expect(texts(s)).toEqual(['ade  f']);
  });
});
