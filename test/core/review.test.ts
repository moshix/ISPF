import { describe, expect, it } from 'vitest';
import { decodeBytes, flow, frameText } from '@ispf/core';
import { cmd, lc, open, texts, type } from './helpers.ts';

/** One test for each defect found in the senior review. */
describe('review findings', () => {
  it('a command inside a paragraph that TF uses is a conflict', async () => {
    const lines = ['aa', 'bb', 'cc', '', 'x1', 'LAST'];
    const s = open(lines);
    lc(s, 1, 'TF'); lc(s, 3, 'D');
    await s.enter();
    expect(texts(s)).toEqual(lines);
    expect(s.message?.short).toBe('Line command conflict');
  });
  it('TF keeps text outside the bounds', async () => {
    const s = open(['aa        KEEP1', 'bb        KEEP2', 'cc        KEEP3']);
    await cmd(s, 'bounds 1 10');
    lc(s, 1, 'TF');
    await s.enter();
    expect(texts(s).map((t) => t.slice(10))).toEqual(['KEEP1', 'KEEP2', 'KEEP3']);
    expect(texts(s)[0]?.slice(0, 10).trim()).toBe('aa bb cc');
  });
  it('TF keeps embedded blanks and adds two after a period', () => {
    expect(flow(['a    b.', 'c'], 40, { left: 0, right: Infinity })).toEqual(['a    b.  c']);
  });
  it('TS leaves text outside the bounds', async () => {
    const s = open(['aa bb     KEEP']);
    await cmd(s, 'bounds 1 10');
    lc(s, 1, 'TS');
    s.cursor = { zone: 'text', id: s.store.at(0)!.id, col: 3 };
    await s.enter();
    expect(texts(s)).toEqual(['aa        KEEP', 'bb']);
  });
  it('RESET and CANCEL work although a line command is wrong', async () => {
    const s = open(['a', 'b']);
    lc(s, 1, 'ZZ9');
    await s.enter();
    expect(s.message?.short).toBe('Invalid line command');
    await cmd(s, 'reset');
    expect(s.lineCommands.size).toBe(0);
    lc(s, 1, 'C'); lc(s, 2, 'M');
    await cmd(s, 'cancel');
    expect(s.closed).toBe('cancelled');
  });
  it('an inverted BNDS line is an error message', async () => {
    const s = open(['a']);
    lc(s, 1, 'BNDS');
    await s.enter();
    s.cursor = { zone: 'text', id: s.store.at(1)!.id, col: 0 };
    await s.handle({ type: 'text', text: '>  <' });
    await s.enter();
    expect(s.message?.short).toBe('Invalid bounds');
  });
  it('scrolling keeps undo and redo', async () => {
    const s = open(Array.from({ length: 50 }, (_, i) => `l${i}`));
    await type(s, 1, 0, 'x');
    await s.enter();
    for (let i = 0; i < 600; i++) await s.runKey(i % 2 ? 'UP' : 'DOWN');
    await s.handle({ type: 'edit', action: 'undo' });
    expect(texts(s)[0]).toBe('l0');
    await s.runKey('DOWN');
    await cmd(s, 'redo');
    expect(texts(s)[0]).toBe('xl0');
  });
  it('copies and repeats very large blocks', async () => {
    const s = open(Array.from({ length: 150_000 }, () => 'a'));
    lc(s, 1, 'CC'); lc(s, 149_999, 'CC'); lc(s, 150_000, 'A');
    await s.enter();
    expect(s.store.dataCount).toBe(299_999);
    lc(s, 1, 'RR'); lc(s, 200_000, 'RR');
    await s.enter();
    expect(s.store.dataCount).toBe(499_999);
  });
  it('a move with overlay keeps sources that were not used', async () => {
    const s = open(['a', 'b', 'c', '']);
    lc(s, 1, 'M3'); lc(s, 4, 'O');
    await s.enter();
    expect(texts(s)).toEqual(['b', 'c', 'a']);
  });
  it('RFIND after EXCLUDE goes on to the next line', async () => {
    const s = open(['a a a', 'b', 'a']);
    await cmd(s, 'x a');
    await s.runKey('RFIND');
    expect(s.dataLines().map((l) => !!l.excluded)).toEqual([true, false, true]);
  });
  it('edits an emoji as one character', async () => {
    const s = open(['a😀b', '😀']);
    const id = s.store.at(0)!.id;
    s.cursor = { zone: 'text', id, col: 3 };
    await s.handle({ type: 'key', key: 'Backspace' });
    expect(texts(s)[0]).toBe('ab');
    await s.handle({ type: 'text', text: '😀' });
    await s.handle({ type: 'key', key: 'Left' });
    expect(s.cursor.col).toBe(1);
    s.insertMode = false;
    await s.handle({ type: 'text', text: 'x' });
    // The emoji had two columns, so the text after it stays in its column.
    expect(texts(s)[0]).toBe('ax b');
    s.cursor = { zone: 'text', id: s.store.at(1)!.id, col: 0 };
    await s.handle({ type: 'key', key: 'Delete' });
    expect(texts(s)[1]).toBe('');
  });
  it('keeps a real U+FFFD character', () => {
    expect(decodeBytes(Buffer.from('a�é'))).toBe('a�é');
  });
});

describe('PROFILE', () => {
  it.each(['INSERT', 'INSERT YES', 'INSERT ON OFF', 'insert 3'])('%s is no profile name', async (operand) => {
    const s = open(['x']);
    const { name } = s.profile;
    await cmd(s, `PROFILE ${operand}`);
    expect([s.message?.severity, s.profile.name]).toEqual(['error', name]);
    expect(s.message?.long).toContain('INSERT ON');
  });
  it('INSERT OFF makes typing replace text, and is kept for the file type', async () => {
    const s = open(['abc']);
    const saved: (boolean | undefined)[] = [];
    s.host.saveProfile = (p) => void saved.push(p.insert);
    await cmd(s, 'profile insert off');
    expect(s.message?.short).toBe('Insert OFF');
    await type(s, 1, 0, 'x');
    expect(texts(s)).toEqual(['xbc']);
    await cmd(s, 'profile insert on');
    await type(s, 1, 0, 'y');
    expect(texts(s)).toEqual(['yxbc']);
    expect(saved).toEqual([false, true]);
  });
  it('shows INSERT, and a second PROFILE replaces the first', async () => {
    const s = open(['abc']);
    await cmd(s, 'profile');
    await cmd(s, 'profile');
    expect(s.store.lines.map((l) => l.kind)).toEqual(['prof', 'prof', 'prof', 'prof', 'prof', 'data']);
    expect(s.store.at(4)?.text).toContain('HILITE AUTO....INSERT ON');
  });
});

describe('Tab', () => {
  const press = async (s: ReturnType<typeof open>, key: 'Tab' | 'BackTab' | 'Right'): Promise<string> => {
    await s.handle({ type: 'key', key }, () => '');
    return `${s.cursor.zone} ${s.cursor.id === s.store.at(0)?.id ? 'first' : s.cursor.id}`;
  };
  it('goes from the command line to SCROLL and then to the first line, not to TOP OF DATA', async () => {
    const s = open(['a', 'b']);
    expect([await press(s, 'Tab'), await press(s, 'Tab'), await press(s, 'Tab')]).toEqual(['scroll 0', 'lc first', 'text first']);
    expect([await press(s, 'BackTab'), await press(s, 'BackTab')]).toEqual(['lc first', 'cmd 0']);
  });
  it('line commands always replace the number, and the cursor shows that', async () => {
    const s = open(['a']);
    expect(s.render().insertMode).toBe(true);
    for (const key of ['Tab', 'Tab', 'Right', 'Right', 'Right'] as const) await press(s, key);
    expect(s.render().insertMode).toBe(false);
    await s.handle({ type: 'text', text: 'I5' }, () => '');
    expect(frameText(s.render())[3]).toContain('000I51 a');
    await press(s, 'Tab');
    expect(s.render().insertMode).toBe(true);
  });
});
