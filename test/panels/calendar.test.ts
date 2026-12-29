import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Grid, frameText } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';
import { Calendar, dayOfYear, monthWeeks } from '../../packages/panels/src/calendar.ts';

const draw = (c: Calendar, rows = 12, cols = 40, text?: string): Grid => {
  const g = new Grid(rows, cols);
  if (text) g.put(3, 0, text, { fg: 'blue' });
  c.draw(g, 2);
  return g;
};
const shown = (g: Grid): string[] => frameText(g.frame({ row: 0, col: 0 }, '')).map((l) => l.slice(18));

describe('the calendar', () => {
  const today = new Date(2026, 11, 24, 10, 20);

  it('shows the month, the weekdays, the days and the day of the year', () => {
    const c = new Calendar(() => true, { now: () => today });
    const g = draw(c);
    expect(shown(g).slice(3, 11)).toEqual([
      '   December   2026', 'Su Mo Tu We Th Fr Sa', '       1  2  3  4  5', ' 6  7  8  9 10 11 12',
      '13 14 15 16 17 18 19', '20 21 22 23 24 25 26', '27 28 29 30 31', '   Day of year 358',
    ]);
    const red = g.frame({ row: 0, col: 0 }, '').lines.flatMap((runs) => runs.filter((r) => r.fg === 'red').map((r) => r.text));
    expect(red).toEqual(['24']);
  });

  it('goes back and forward by months, also from a day that the other month does not have', () => {
    const c = new Calendar(() => true, { now: () => new Date(2027, 0, 31) });
    draw(c);
    expect(c.command('RIGHT')).toBe(true);
    const g = draw(c);
    expect(shown(g)[3]).toContain('February   2027');
    // Today is not in this month, but its day of the year stays.
    expect(g.frame({ row: 0, col: 0 }, '').lines.flat().some((r) => r.fg === 'red')).toBe(false);
    expect(shown(g).join('\n')).toContain('Day of year 31');
    c.command('LEFT');
    c.command('LEFT');
    expect(shown(draw(c))[3]).toContain('December   2026');
  });

  it('leaves the keys alone when it is off or has no room, and never covers text', () => {
    const off = new Calendar(() => false, { now: () => today });
    expect(shown(draw(off)).join('').trim()).toBe('');
    expect(off.command('LEFT')).toBe(false);
    const c = new Calendar(() => true, { now: () => today });
    draw(c, 11);
    expect(c.command('LEFT')).toBe(false);
    // One column less than the calendar and its margin need.
    draw(c, 12, 21);
    expect(c.command('RIGHT')).toBe(false);
    expect(shown(draw(c, 20, 40, 'x'.repeat(40)))[5]).toContain('December');
  });

  it('reverses today when its color is not enough', () => {
    const g = draw(new Calendar(() => true, { now: () => today, reverse: () => true }));
    expect(g.frame({ row: 0, col: 0 }, '').lines.flat().filter((r) => r.reverse).map((r) => r.text)).toEqual(['24']);
  });

  it('a frame that is only measured does not change what the keys do', () => {
    const c = new Calendar(() => true, { now: () => today });
    c.draw(new Grid(12, 40), 2, true);
    expect(c.command('LEFT')).toBe(false);
    draw(c);
    c.draw(new Grid(5, 40), 2, true);
    expect(c.command('LEFT')).toBe(true);
  });

  it('knows leap years and months of four to six weeks', () => {
    expect([dayOfYear(new Date(2028, 11, 31)), dayOfYear(new Date(2026, 11, 31)), dayOfYear(new Date(2026, 0, 1))]).toEqual([366, 365, 1]);
    expect([monthWeeks(2026, 1).length, monthWeeks(2026, 4).length, monthWeeks(2028, 1).flat().at(-1)]).toEqual([4, 6, 0]);
    expect(Math.max(...monthWeeks(2028, 1).flat())).toBe(29);
  });
});

it('is turned on in option 0.4, and F10 and F11 change the month on both menus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ispf-cal-'));
  const state = new StateStore(join(dir, 'state'));
  let changed = 0;
  const app = new App({ state, cwd: dir, helper: '', terminal: 'TEST', clipboard: { read: async () => '', write: async () => undefined }, onChange: () => void changed++, onExit: () => undefined });
  const send = async (...events: Parameters<App['handle']>[0][]): Promise<string> => {
    for (const e of events) app.handle(e);
    for (let last = -1; last !== changed || app.busy; ) { last = changed; await new Promise((r) => setTimeout(r, 25)); }
    return frameText(app.render()).join('\n');
  };
  const go = (text: string): Promise<string> => send({ type: 'text', text }, { type: 'key', key: 'Enter' });
  app.resize(30, 100);
  app.start();
  expect(await send()).not.toContain('Day of year');
  await go('=0.4');
  await send({ type: 'key', key: 'Tab' }, { type: 'key', key: 'EraseEof' });
  expect(await go('YES')).toContain('SETTINGS SAVED');
  expect(new StateStore(join(dir, 'state')).settings.calendar).toBe(true);
  for (const path of ['=0', '=']) {
    if (path === '=0') { await send({ type: 'mouse', action: 'down', at: { row: 1, col: 14 } }); await go(path); }
    else await send({ type: 'function', number: 3 });
    const now = await send();
    expect(now).toContain('Day of year');
    const before = await send({ type: 'function', number: 10 });
    expect(before).not.toBe(now);
    expect(await send({ type: 'function', number: 11 })).toBe(now);
    expect(now).not.toMatch(/F10|F11/);
  }
  // No room: the menu is complete and the calendar is left out.
  app.resize(16, 80);
  expect(await send()).not.toContain('Day of year');
  expect(await send()).toContain('EXIT');
});
