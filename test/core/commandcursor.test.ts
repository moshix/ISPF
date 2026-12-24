import { describe, expect, it } from 'vitest';
import type { EditSession } from '@ispf/core';
import { lc, open, texts } from './helpers.ts';

// As in ISPF, after an entered command a cursor on the command line goes back to its first
// column, also when text stays there; it never stays where the typing ended.

/** Types `text` on the command line character by character, as the keyboard does. */
async function typeCommand(s: EditSession, text: string): Promise<void> {
  s.cursor = { zone: 'cmd', id: 0, col: 0 };
  for (const ch of text) await s.handle({ type: 'text', text: ch });
}
async function enterCommand(s: EditSession, text: string): Promise<void> {
  await typeCommand(s, text);
  await s.handle({ type: 'key', key: 'Enter' });
}
const keys = (n: number): string => (n === 7 ? 'UP' : n === 8 ? 'DOWN' : n === 10 ? 'LEFT' : n === 11 ? 'RIGHT' : '');
const long = (n: number): string[] => Array.from({ length: n }, (_, i) => `line ${i + 1} ${'x'.repeat(100)}`);

describe('the cursor on the command line after a command', () => {
  it('goes back to the start after RIGHT 10', async () => {
    const s = open(long(3));
    await typeCommand(s, 'right 10');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 8 });
    await s.handle({ type: 'key', key: 'Enter' });
    expect(s.left).toBe(10);
    expect(s.command).toBe('');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start after RESET and UP 1', async () => {
    const s = open(long(60));
    await enterCommand(s, 'reset');
    expect([s.command, s.cursor]).toEqual(['', { zone: 'cmd', id: 0, col: 0 }]);
    await enterCommand(s, 'down 5');
    await enterCommand(s, 'up 1');
    expect(s.command).toBe('');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start when the command fails and its text is kept', async () => {
    const s = open(['a']);
    await enterCommand(s, 'nosuchcmd');
    expect(s.message?.severity).toBe('error');
    expect(s.command).toBe('nosuchcmd');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start after a command with & that is kept', async () => {
    const s = open(long(3));
    await enterCommand(s, '&right 4');
    expect(s.left).toBe(4);
    expect(s.command).toBe('&right 4');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start when stacked commands leave text', async () => {
    const s = open(['a']);
    await enterCommand(s, 'reset;badcmd');
    expect(s.command).toBe('badcmd');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start when a function key scrolls by the typed amount', async () => {
    const s = open(long(3));
    await typeCommand(s, '12');
    await s.handle({ type: 'function', number: 11 }, keys);
    expect(s.left).toBe(12);
    expect(s.command).toBe('');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
    await typeCommand(s, '5');
    await s.handle({ type: 'function', number: 10 }, keys);
    expect(s.left).toBe(7);
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('goes back to the start when END on a changed file asks and editing goes on', async () => {
    const s = open(['a']);
    s.host.confirmLeave = (): boolean => true;
    s.profile.autosave = false;
    s.store.update(s.store.dataAt(1), { text: 'changed' });
    expect(s.isDirty()).toBe(true);
    await enterCommand(s, 'end');
    expect(s.asked).toBe(true);
    expect(s.closed).toBeFalsy();
    expect(s.command).toBe('');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
    expect(texts(s)).toEqual(['changed']);
  });

  it('goes back to the start in text entry when F8 scrolls by the typed amount', async () => {
    const s = open(['x']);
    s.resize(8, 30);
    lc(s, 1, 'TE');
    await s.enter();
    expect(s.inTextEntry).toBe(true);
    await typeCommand(s, '2');
    await s.handle({ type: 'function', number: 8 }, keys);
    expect(s.inTextEntry).toBe(true);
    expect(s.command).toBe('');
    expect(s.cursor).toEqual({ zone: 'cmd', id: 0, col: 0 });
  });

  it('is not moved to the command line when FIND puts it into the text', async () => {
    const s = open(['alpha', 'beta gamma']);
    await enterCommand(s, 'find gamma');
    expect(s.cursor).toEqual({ zone: 'text', id: s.store.at(s.store.dataAt(2))!.id, col: 5 });
  });

  it('is shown at the start of the command field', async () => {
    const s = open(long(3));
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    const start = s.render().cursor;
    await enterCommand(s, 'right 10');
    expect(s.render().cursor).toEqual(start);
  });
});
