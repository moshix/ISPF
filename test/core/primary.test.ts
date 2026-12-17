import { describe, expect, it } from 'vitest';
import { splitCommands, tokenize } from '@ispf/core';
import { cmd, lc, open, screen, texts, type } from './helpers.ts';

async function after(lines: string[], ...commands: string[]): Promise<string[]> {
  const s = open(lines);
  for (const c of commands) await cmd(s, c);
  return texts(s);
}

describe('operands', () => {
  it('reads typed strings before and after the quotes', () => {
    expect(tokenize(`C'a b' "it's"x p'##' .a`).map((t) => [t.text, t.type])).toEqual([['a b', 'C'], ["it's", 'X'], ['##', 'P'], ['.a', 'plain']]);
    expect(() => tokenize("'abc")).toThrow('Unmatched quote');
  });
  it('stacks commands but respects quotes', () => {
    expect(splitCommands("f ';' ; top", ';')).toEqual(["f ';'", 'top']);
  });
});

describe('FIND', () => {
  it('is case-insensitive unless C is used', async () => {
    const s = open(['xx', 'say ABC', 'abc']);
    await cmd(s, 'f abc');
    expect(s.cursorIndex()).toBe(1);
    expect(s.cursor.col).toBe(4);
    await cmd(s, "f c'abc'");
    expect(s.cursorIndex()).toBe(2);
  });
  it('reports the bottom, then wraps on the next repeat', async () => {
    const s = open(['abc', 'x', 'abc']);
    await cmd(s, 'find abc');
    await s.runKey('RFIND');
    expect(s.cursorIndex()).toBe(2);
    await s.runKey('RFIND');
    expect(s.message?.short).toContain('Bottom of data');
    await s.runKey('RFIND');
    expect(s.cursorIndex()).toBe(0);
  });
  it.each<[string, number]>([
    ["f p'##' all", 2], ["f r'a[0-9]+' all", 2], ['f a1 word all', 1], ['f a prefix all', 2], ['f 2 suffix all', 2],
    ["f x'6131' all", 1], ['f a all 1', 2], ['f 1 all 2 2', 1],
  ])('%s', async (c, count) => {
    const s = open(['a1 12', 'b a22']);
    // "a" in column 1 exists once on each tested layout.
    if (c === 'f a all 1') s.store.update(1, { text: 'a22' });
    await cmd(s, c);
    expect(s.findCounts[0]).toBe(count);
  });
  it('shows excluded lines that match, and honors X', async () => {
    const s = open(['a', 'b', 'a']);
    await cmd(s, 'x all; f a all');
    expect(s.dataLines().map((l) => !!l.excluded)).toEqual([false, true, false]);
    await cmd(s, 'f a x all');
    expect(s.message?.short).toContain('No');
  });
  it('searches backward', async () => {
    const s = open(['a a', 'b']);
    await cmd(s, 'f a last');
    expect(s.cursor.col).toBe(2);
    await cmd(s, 'f a prev');
    expect(s.cursor.col).toBe(0);
  });
});

describe('CHANGE', () => {
  it.each<[string, string[], string, string[]]>([
    ['all', ['ab ab', 'ab'], 'c ab xyz all', ['xyz xyz', 'xyz']],
    ['grows into spare blanks', ['ab    next'], 'c ab abcd', ['abcd  next']],
    ['keeps columns when shorter', ['abcd  next'], "c abcd 'x'", ['x     next']],
    ['closes up single blanks', ['abcd next'], "c abcd 'x'", ['x next']],
    ['deletes', ['a-b-c'], "c '-' '' all", ['abc']],
    ['picture case', ['abc'], "c p'<' p'>' all", ['ABC']],
    ['does not rescan its own text', ['aa'], 'c a aa all', ['aaaa']],
    ['column range', ['aaaa'], 'c a b all 2 3', ['abba']],
  ])('%s', async (_n, lines, c, expected) => expect(await after(lines, c)).toEqual(expected));

  it('flags lines where the result does not fit', async () => {
    const s = open(['abcd', 'a']);
    s.profile.lrecl = 5;
    await cmd(s, 'c a xyz all');
    expect(texts(s)).toEqual(['abcd', 'xyz']);
    expect(s.store.at(0)?.flag).toBe('ERR');
    expect(s.changeCounts).toEqual([1, 1]);
  });
  it('RFIND and RCHANGE work through matches one by one', async () => {
    const s = open(['a a a']);
    await cmd(s, 'c a b');
    await s.runKey('RFIND');
    expect(s.cursor.col).toBe(2);
    await s.runKey('RFIND');
    expect(s.cursor.col).toBe(4);
    await s.runKey('RCHANGE');
    expect(texts(s)).toEqual(['b a b']);
  });
});

describe('other primary commands', () => {
  it('sorts by fields, and only inside bounds', async () => {
    expect(await after(['b 1', 'a 2', 'c 0'], 'sort')).toEqual(['a 2', 'b 1', 'c 0']);
    expect(await after(['b 1', 'a 2', 'c 0'], 'sort 3 3 d')).toEqual(['a 2', 'b 1', 'c 0']);
    expect(await after(['b1', 'a2'], 'bounds 1 2; bounds * 0', 'sort')).toEqual(['a2', 'b1']);
    const s = open(['xb1', 'ya2']);
    await cmd(s, 'bounds 2 3');
    await cmd(s, 'sort');
    expect(texts(s)).toEqual(['xa2', 'yb1']);
  });
  it('cuts and pastes with line marks', async () => {
    const s = open(['a', 'b', 'c']);
    lc(s, 1, 'M2');
    await cmd(s, 'cut');
    expect(texts(s)).toEqual(['c']);
    lc(s, 1, 'A');
    await cmd(s, 'paste');
    expect(texts(s)).toEqual(['c', 'a', 'b']);
    expect(s.lineCommands.size).toBe(0);
  });
  it('creates, replaces and copies files', async () => {
    const s = open(['a', 'b']);
    lc(s, 1, 'C');
    await cmd(s, 'create other');
    expect(s.host.files.get('other')).toEqual(['a']);
    await cmd(s, 'create other .zf .zl');
    expect(s.message?.short).toBe('Already exists');
    await cmd(s, 'replace other .zf .zl');
    await cmd(s, 'copy other after .zl');
    expect(texts(s)).toEqual(['a', 'b', 'a', 'b']);
  });
  it('END saves, CANCEL does not, and AUTOSAVE OFF asks', async () => {
    const s = open(['a']);
    await type(s, 1, 1, 'b');
    await cmd(s, 'autosave off');
    await cmd(s, 'end');
    expect(s.closed).toBeUndefined();
    expect(s.message?.short).toContain('SAVE/CANCEL');
    await cmd(s, 'autosave on; end');
    expect(s.closed).toBe('saved');
    expect(s.host.files.get('TEST')).toEqual(['ab']);
  });
  it('refuses DELETE ALL without X or NX', async () => {
    expect(await after(['a', 'b'], 'delete all')).toEqual(['a', 'b']);
    expect(await after(['a', 'b'], 'x a; delete all x')).toEqual(['b']);
  });
  it('keeps a failing command on the command line', async () => {
    const s = open(['a']);
    await cmd(s, 'top; bogus; bottom');
    expect(s.command).toBe('bogus;bottom');
    expect(s.message?.severity).toBe('error');
  });
  it('shows hex, columns and profile lines', async () => {
    const s = open(['AB']);
    await cmd(s, 'hex on');
    expect(screen(s).slice(3, 6).map((l) => l.slice(8, 10))).toEqual(['AB', '44', '12']);
    await cmd(s, 'hex off; cols on; profile');
    expect(screen(s)[2]).toContain('=COLS> ----+----1');
    expect(screen(s).join('\n')).toContain('AUTOSAVE ON');
    await cmd(s, 'reset');
    expect(s.store.length).toBe(1);
  });
});
