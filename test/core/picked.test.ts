import { describe, expect, it } from 'vitest';
import { EditSession, LineStore, PICK, PickedLines, THEMES, type EditHost, type EditLine, type PickState, type ScreenFrame } from '@ispf/core';
import { sgr } from '@ispf/tui';
import { cmd, fakeHost, lc, open, screen, texts, type } from './helpers.ts';

const { line: P, block: PP, operand: PICKED } = PICK;
const abc = (n: number): string[] => Array.from({ length: n }, (_, i) => `line ${String.fromCharCode(97 + i)}`);
const picked = (s: EditSession): string => s.picked.lines().map((l) => l.text.replace('line ', '')).join('');
const enter = (s: EditSession): Promise<void> => cmd(s, '');
async function block(s: EditSession, from: number, to: number): Promise<void> {
  lc(s, from, PP);
  lc(s, to, PP);
  await enter(s);
}
/** True when the line number on a row of the screen is marked. */
const marked = (f: ScreenFrame, row: number): boolean => {
  let col = 0;
  for (const r of f.lines[row] ?? []) {
    if (col <= 1 && col + r.text.length > 1) return !!r.reverse;
    col += r.text.length;
  }
  return false;
};
const markedRows = (s: EditSession): number[] => { const f = s.render(); return f.lines.flatMap((_, i) => (marked(f, i) ? [i] : [])); };

describe('picking lines', () => {
  it('picks one line, several, and a block, and replaces the old selection', async () => {
    const s = open(abc(9));
    expect(s.picked.any).toBe(false);
    expect(s.picked.lines()).toEqual([]);
    lc(s, 2, P);
    await enter(s);
    expect(s.message?.short).toBe('1 line picked');
    expect(s.picked.lines()).toEqual([{ id: s.store.at(1)?.id, number: 2, text: 'line b', hidden: false }]);
    lc(s, 4, `${P}3`);
    await enter(s);
    expect(s.message?.short).toBe('3 lines picked');
    expect(picked(s)).toBe('def');
    await block(s, 6, 9);
    expect(picked(s)).toBe('fghi');
    expect(s.lineCommands.size).toBe(0);
    lc(s, 8, `${P}99`);
    await enter(s);
    expect(picked(s)).toBe('hi');
  });

  it('picks everything entered with one Enter together, with gaps', async () => {
    const s = open(abc(9));
    lc(s, 1, P); lc(s, 3, `${P}2`); lc(s, 7, PP); lc(s, 8, PP);
    await enter(s);
    expect(s.message?.short).toBe('5 lines picked');
    expect(picked(s)).toBe('acdgh');
    expect(s.picked.hasGaps).toBe(true);
    expect(s.picked.lines().map((l) => l.number)).toEqual([1, 3, 4, 7, 8]);
    await block(s, 2, 3);
    expect(picked(s)).toBe('bc');
    expect(s.picked.hasGaps).toBe(false);
  });

  it('changes no data: no undo step, not dirty, and REDO stays possible', async () => {
    const s = open(abc(3));
    await type(s, 1, 0, 'X');
    await enter(s);
    await cmd(s, 'undo');
    await block(s, 1, 2);
    expect(s.isDirty()).toBe(false);
    await cmd(s, `reset ${PICKED}`);
    await block(s, 1, 2);
    expect(await s.execute('redo')).toBe(0);
    expect(texts(s)[0]).toBe('Xline a');
    expect(picked(s)).toBe('Xab');
    await cmd(s, 'undo');
    await cmd(s, 'undo');
    expect(s.message?.short).toBe('No more to undo');
  });

  it('keeps a block pending until the other half comes, and the old selection with it', async () => {
    const s = open(abc(5));
    lc(s, 5, P);
    await enter(s);
    lc(s, 1, PP);
    await enter(s);
    expect(s.message?.short).toBe('Block command incomplete');
    expect(picked(s)).toBe('e');
    lc(s, 3, PP);
    await enter(s);
    expect(picked(s)).toBe('abc');
  });

  it('refuses conflicts and places without data, and then picks nothing', async () => {
    const s = open(abc(5));
    lc(s, 1, PP); lc(s, 2, 'D'); lc(s, 3, PP);
    await enter(s);
    expect(s.message?.short).toBe('Line command conflict');
    expect(s.picked.any).toBe(false);
    s.clearLineCommands();
    lc(s, 1, PP); lc(s, 3, 'DD');
    await enter(s);
    expect(s.message?.short).toBe('Block command conflict');
    s.clearLineCommands();
    s.store.splice(0, 0, [s.store.make('note', 'note')]);
    s.lineCommands.set(s.store.at(0)!.id, P);
    lc(s, 1, 'D');
    await enter(s);
    expect(s.message?.short).toBe('Invalid line command');
    expect(texts(s)).toHaveLength(5);
  });

  it('works in browse', async () => {
    const s = new EditSession('T', 'TXT', abc(4).map((text) => ({ text })), fakeHost(), undefined, true);
    await block(s, 2, 3);
    expect(picked(s)).toBe('bc');
    await cmd(s, 'cut');
    expect(s.message?.short).toBe('2 picked line(s) cut');
  });

  it('shows S for excluded lines as before', async () => {
    const s = open(abc(5));
    lc(s, 2, 'X3');
    await enter(s);
    lc(s, 2, 'S');
    await enter(s);
    expect(s.store.lines.filter((l) => l.excluded)).toHaveLength(2);
    expect(s.picked.any).toBe(false);
  });
});

describe('RESET and picked lines', () => {
  const some = async (): Promise<EditSession> => {
    const s = open(abc(6));
    lc(s, 1, P); lc(s, 4, PP); lc(s, 5, PP);
    await enter(s);
    expect(picked(s)).toBe('ade');
    return s;
  };
  it('without operands ends all picks, also a pending block', async () => {
    const s = await some();
    lc(s, 2, PP);
    await cmd(s, 'reset');
    expect(s.picked.any).toBe(false);
    expect(s.lineCommands.size).toBe(0);
    expect(s.marks.pending).toBeUndefined();
    expect(markedRows(s)).toEqual([]);
    const all = await some();
    await cmd(all, 'res all');
    expect(all.picked.any).toBe(false);
  });
  it('with the operand ends only the picks', async () => {
    const s = await some();
    lc(s, 2, 'X');
    await enter(s);
    await cmd(s, `reset ${PICKED}`);
    expect(s.picked.any).toBe(false);
    expect(s.store.at(1)?.excluded).toBe(true);
  });
  it('with another operand leaves them alone', async () => {
    const s = await some();
    for (const o of ['label', 'x', 'find', 'command', 'change']) await cmd(s, `reset ${o}`);
    expect(picked(s)).toBe('ade');
  });
  it('stays in force after UNDO', async () => {
    const s = await some();
    lc(s, 2, 'D');
    await enter(s);
    await cmd(s, 'reset');
    await cmd(s, 'undo');
    await cmd(s, 'undo');
    expect(texts(s)).toHaveLength(6);
    expect(s.picked.any).toBe(false);
  });
});

describe('picked lines follow their text', () => {
  const start = async (): Promise<EditSession> => { const s = open(abc(8)); await block(s, 3, 5); return s; };
  const run = async (s: EditSession, ...commands: [number, string][]): Promise<void> => { for (const [n, c] of commands) lc(s, n, c); await enter(s); };

  it('when lines around them are inserted and deleted', async () => {
    const s = await start();
    await run(s, [1, 'D'], [7, 'R2']);
    expect(picked(s)).toBe('cde');
    expect(s.picked.lines()[0]?.number).toBe(2);
  });
  it('and take in lines inserted between them, but not next to them', async () => {
    const s = await start();
    await run(s, [4, 'R']);
    expect(picked(s)).toBe('cdde');
    await run(s, [2, 'R'], [6, 'R']);
    expect(picked(s)).toBe('cdde');
    await cmd(s, 'undo');
    await cmd(s, 'undo');
    expect(picked(s)).toBe('cde');
    await cmd(s, 'redo');
    expect(picked(s)).toBe('cdde');
  });
  it('and take in typed lines', async () => {
    const s = await start();
    await run(s, [3, 'I']);
    expect(s.picked.count).toBe(3);
    await s.handle({ type: 'text', text: 'new' });
    expect(s.picked.lines().map((l) => l.text.trim())).toEqual(['line c', 'new', 'line d', 'line e']);
  });
  it('do not fill a gap with lines inserted into it', async () => {
    const s = open(abc(5));
    await run(s, [1, P], [4, P]);
    await run(s, [1, 'R'], [2, 'R']);
    expect(picked(s)).toBe('ad');
  });
  it('when the block moves, and when lines move into it', async () => {
    const s = await start();
    await run(s, [3, 'MM'], [5, 'MM'], [8, 'A']);
    expect(texts(s).map((t) => t.slice(5)).join('')).toBe('abfghcde');
    expect(picked(s)).toBe('cde');
    await run(s, [1, 'M'], [6, 'A']);
    expect(picked(s)).toBe('cade');
    await cmd(s, 'undo');
    expect(picked(s)).toBe('cde');
    await run(s, [8, 'M'], [1, 'B']);
    expect(picked(s)).toBe('ecd');
    expect(s.picked.hasGaps).toBe(true);
  });
  it('and end when all of them are deleted; UNDO brings them back', async () => {
    const s = await start();
    await run(s, [3, 'D3']);
    expect(s.picked.any).toBe(false);
    await cmd(s, `find zz ${PICKED}`);
    expect(s.message?.short).toBe('No lines picked');
    await cmd(s, 'undo');
    expect(picked(s)).toBe('cde');
    await cmd(s, 'redo');
    expect(s.picked.any).toBe(false);
  });
  it('and a selection made after a change survives its UNDO', async () => {
    const s = open(abc(6));
    await run(s, [3, 'D']);
    await block(s, 2, 3);
    expect(picked(s)).toBe('bd');
    await cmd(s, 'undo');
    // The user did not pick the line that comes back.
    expect(picked(s)).toBe('bd');
    expect(s.picked.hasGaps).toBe(true);
    await cmd(s, 'redo');
    expect(picked(s)).toBe('bd');
  });
  it('through SORT of the whole file', async () => {
    const s = await start();
    await cmd(s, 'sort d .zf .zl');
    expect(picked(s)).toBe('edc');
    expect(s.picked.hasGaps).toBe(false);
  });
  it('and keep the parts of a split or reflowed last line', async () => {
    const s = open(['one two three', 'x']);
    await run(s, [1, P]);
    s.cursor = { zone: 'text', id: s.store.at(0)!.id, col: 4 };
    await run(s, [1, 'TS']);
    expect(s.picked.lines().map((l) => l.text)).toEqual(['one', 'two three']);
    const t = open(['one two three', '', 'x']);
    await run(t, [1, P]);
    await run(t, [1, 'TF7']);
    expect(t.picked.lines().map((l) => l.text)).toEqual(['one two', 'three']);
  });
  it('through changes that others make with applyChanges', async () => {
    const s = await start();
    s.applyChanges([{ start: 0, removed: [], added: ['top'] }, { start: 4, removed: ['line e'], added: ['line E', 'line F'] }]);
    expect(picked(s)).toBe('cdEF');
    s.undo(true);
    expect(picked(s)).toBe('cde');
  });
});

describe('commands on picked lines', () => {
  it('CUT, CREATE and REPLACE take them, also with gaps', async () => {
    const s = open(abc(6));
    lc(s, 1, P); lc(s, 3, P);
    await enter(s);
    await cmd(s, 'cut');
    expect(s.host.clips.get('DEFAULT')).toEqual(['line a', 'line c']);
    expect(s.message?.short).toBe('2 picked line(s) cut');
    expect(texts(s)).toHaveLength(6);
    await cmd(s, 'create new');
    expect(s.host.files.get('new')).toEqual(['line a', 'line c']);
    expect(s.message?.long).toBe('2 picked lines were written to new');
    await block(s, 2, 3);
    await cmd(s, `replace new ${PICKED}`);
    expect(s.host.files.get('new')).toEqual(['line b', 'line c']);
  });
  it('labels and marks win', async () => {
    const s = open(abc(6));
    await block(s, 1, 2);
    await cmd(s, 'cut .zl .zl');
    expect(s.host.clips.get('DEFAULT')).toEqual(['line f']);
    lc(s, 4, 'C');
    await cmd(s, 'cut');
    expect(s.host.clips.get('DEFAULT')).toEqual(['line d']);
    expect(s.message?.short).toBe('1 line(s) cut');
    await cmd(s, `cut ${PICKED} .zf .zl`);
    expect(s.message?.short).toBe('Conflicting operands');
    await cmd(s, 'reset');
    await cmd(s, 'create x');
    expect(s.message?.short).toBe('Enter line commands');
    await cmd(s, 'cut');
    expect(s.host.clips.get('DEFAULT')).toHaveLength(6);
  });
  it('SORT sorts only them, hidden ones too, and keeps to the bounds', async () => {
    const s = open(['z', 'c', 'b', 'a', 'y']);
    lc(s, 3, 'X');
    await enter(s);
    await block(s, 2, 4);
    expect(s.message?.short).toBe('3 lines picked, 1 hidden');
    await cmd(s, 'sort');
    expect(texts(s)).toEqual(['z', 'a', 'b', 'c', 'y']);
    expect(s.message).toMatchObject({ short: '3 picked lines sorted', long: '3 picked lines were sorted, 1 of them hidden' });
    const t = open(['1 z', '2 b', '3 a']);
    await block(t, 2, 3);
    await cmd(t, 'bounds 3 4');
    await cmd(t, 'sort');
    expect(texts(t)).toEqual(['1 z', '2 a', '3 b']);
  });
  it('SORT refuses a selection with gaps and changes nothing', async () => {
    const s = open(['c', 'x', 'b', 'a']);
    lc(s, 1, P); lc(s, 3, `${P}2`);
    await enter(s);
    for (const c of ['sort', `sort d ${PICKED}`]) {
      await cmd(s, c);
      expect(s.message).toMatchObject({ short: 'Picked lines have gaps', severity: 'error' });
      expect(texts(s)).toEqual(['c', 'x', 'b', 'a']);
      expect(s.isDirty()).toBe(false);
    }
    await cmd(s, 'sort .zf .zl');
    expect(texts(s)).toEqual(['a', 'b', 'c', 'x']);
  });
  it('FIND, CHANGE and EXCLUDE are limited only with the operand', async () => {
    const s = open(['ab', 'ab ab', 'ab', 'ab']);
    lc(s, 2, P); lc(s, 4, P);
    await enter(s);
    await cmd(s, 'find ab all');
    expect(s.findCounts).toEqual([5, 4]);
    await cmd(s, `find ab all ${PICKED.toLowerCase()}`);
    expect(s.findCounts).toEqual([3, 2]);
    expect(s.message?.long).toContain('on 2 picked lines');
    await cmd(s, `change ab Q all ${PICKED}`);
    expect(texts(s)).toEqual(['ab', 'Q Q', 'ab', 'Q']);
    await cmd(s, `exclude all ${PICKED}`);
    expect(s.store.lines.map((l) => !!l.excluded)).toEqual([false, true, false, true]);
    expect(s.message?.short).toBe('2 picked line(s) excluded');
    await cmd(s, `flip ${PICKED}`);
    expect(s.store.lines.some((l) => l.excluded)).toBe(false);
    await cmd(s, `exclude q all ${PICKED}`);
    expect(s.excludeCounts).toEqual([3, 2]);
    await cmd(s, `delete all x ${PICKED}`);
    expect(texts(s)).toEqual(['ab', 'ab']);
    expect(s.message).toMatchObject({ short: '2 picked line(s) deleted', long: '2 line(s) deleted, 2 of them hidden' });
    await cmd(s, 'undo');
    await cmd(s, `delete ${PICKED}`);
    expect(texts(s)).toEqual(['ab', 'ab']);
  });
  it('RFIND and RCHANGE keep the limit', async () => {
    const s = open(['ab', 'ab', 'ab', 'ab', 'ab']);
    await block(s, 2, 3);
    await cmd(s, `find ab first ${PICKED}`);
    const at = (): number => s.store.numberAt(s.cursorIndex());
    expect(at()).toBe(2);
    await cmd(s, 'rfind');
    expect(at()).toBe(3);
    await s.execute('rfind');
    expect(s.message?.short).toBe('* Bottom of picked lines *');
    await s.execute('rfind');
    expect(at()).toBe(2);
    await cmd(s, `change ab Q first ${PICKED}`);
    await cmd(s, 'rchange');
    await cmd(s, 'rchange');
    await cmd(s, 'rchange');
    expect(texts(s)).toEqual(['ab', 'Q', 'Q', 'ab', 'ab']);
    await cmd(s, `reset ${PICKED}`);
    expect(await s.execute('rfind')).toBe(12);
    expect(s.message?.short).toBe('No lines picked');
  });
  it('FIND with quotes looks for the word', async () => {
    const s = open(['a', `the ${PICKED} one`]);
    await cmd(s, `find '${PICKED}'`);
    expect(s.store.numberAt(s.cursorIndex())).toBe(2);
    await cmd(s, `find ${PICKED}`);
    expect(s.message?.short).toBe('Enter a string');
    expect(s.message?.long).toContain('quotes');
  });
  it('says clearly when nothing is picked, and then changes nothing', async () => {
    for (const c of ['find a', 'change a b all', 'exclude a', 'exclude all', 'delete', 'delete all x', 'flip', 'sort', 'cut', 'create f', 'replace f']) {
      const s = open(['b', 'a']);
      await cmd(s, `${c} ${PICKED}`);
      expect(s.message?.short, c).toBe('No lines picked');
      expect(s.isDirty()).toBe(false);
      await block(s, 1, 2);
      await cmd(s, `${c} ${PICKED} .zf .zl`);
      expect(s.message?.short, c).toBe('Conflicting operands');
      expect(s.store.lines.some((l) => l.excluded)).toBe(false);
    }
  });
  it('a macro gets the picked lines only with the operand', async () => {
    const s = open(['c', 'b', 'a']);
    await block(s, 1, 2);
    s.macroLevel = 1;
    await s.execute(`sort ${PICKED}`);
    expect(texts(s)).toEqual(['b', 'c', 'a']);
    await s.execute('sort');
    expect(texts(s)).toEqual(['a', 'b', 'c']);
  });
});

describe('picked lines on the screen', () => {
  it('are marked in the line numbers and leave the text as it is', async () => {
    const s = open(['int a;', 'int b;', 'int c;'], undefined, 'C');
    await cmd(s, 'find int all');
    const before = s.render();
    s.picked.set([s.store.at(1)!.id]);
    const after = s.render();
    const text = (f: ScreenFrame, row: number): string => {
      const cells = f.lines[row]!.flatMap((r) => [...r.text].map((ch) => [ch, r.fg, !!r.reverse, !!r.input].join('/')));
      return cells.slice(8).join(' ');
    };
    expect(markedRows(s)).toEqual([4]);
    for (let r = 0; r < 24; r++) expect(text(after, r)).toBe(text(before, r));
    await cmd(s, `find int all ${PICKED}`);
    const hits = s.render().lines.map((runs) => runs.some((r) => r.reverse && r.text.includes('int')));
    expect(hits.flatMap((h, i) => (h ? [i] : []))).toEqual([4]);
  });
  it('differ from others in all themes and color levels', () => {
    for (const t of THEMES) for (const level of ['truecolor', '256', '16', 'none'] as const) {
      const of = (fg: 'green' | 'yellow' | 'red', reverse: boolean): string => sgr(t, { fg, input: true, reverse }, level);
      expect(of('yellow', true)).not.toBe(of('green', false));
      expect(of('red', true)).not.toBe(of('red', false));
    }
  });
  it('include hidden ones, whose row is marked', async () => {
    const s = open(abc(6));
    lc(s, 3, 'X2');
    await enter(s);
    await block(s, 2, 5);
    expect(s.message?.short).toBe('4 lines picked, 2 hidden');
    expect(markedRows(s)).toEqual([4, 5, 6]);
    expect(s.picked.lines().map((l) => l.hidden)).toEqual([false, true, true, false]);
    lc(s, 3, P);
    await enter(s);
    expect(s.message?.short).toBe('2 lines picked, 2 hidden');
    expect(markedRows(s)).toEqual([5]);
  });
  it('fit on a narrow screen', async () => {
    const s = open(abc(6));
    s.resize(6, 40);
    await block(s, 1, 3);
    expect(screen(s)[0]).toContain('3 LINES PICKED');
    expect(markedRows(s).length).toBeGreaterThan(1);
    for (const l of s.render().lines) expect(l.map((r) => r.text).join('')).toHaveLength(40);
  });
  it('stay fast with 100,000 of them', async () => {
    const host: EditHost = fakeHost();
    const s = new EditSession('BIG', 'TXT', Array.from({ length: 100_002 }, (_, i) => ({ text: `line ${i}` })), host);
    await cmd(s, 'exclude all');
    await cmd(s, 'find 5 all');
    await cmd(s, 'locate 1');
    s.picked.set(s.store.lines.slice(1, -1).map((l) => l.id));
    expect(s.picked.summary()).toMatch(/^100000 picked, \d{5} hidden$/);
    const times = { type: 0, insert: 0 };
    await cmd(s, 'reset x');
    const timed = async (what: () => Promise<void>): Promise<number> => {
      const runs: number[] = [];
      for (let i = 0; i < 15; i++) { const t = performance.now(); await what(); s.render(); runs.push(performance.now() - t); }
      return runs.sort((a, b) => a - b)[7]!;
    };
    times.type = await timed(() => type(s, 50_000, 0, 'x'));
    times.insert = await timed(async () => { lc(s, 50_000, 'R'); await enter(s); });
    expect(s.picked.count).toBe(100_015);
    expect(times.type).toBeLessThan(50);
    expect(times.insert).toBeLessThan(400);
  });
});

describe('picked lines: findings of the review', () => {
  it('never grow by a line that the user did not pick', async () => {
    // (a) A deleted line comes back between lines that were picked later.
    const s = open(['b', 'secret', 'c', 'x']);
    lc(s, 2, 'D');
    await enter(s);
    await block(s, 1, 2);
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['b', 'secret', 'c', 'x']);
    expect(s.picked.lines().map((l) => l.text)).toEqual(['b', 'c']);
    await cmd(s, 'redo');
    await cmd(s, 'undo');
    expect(s.picked.lines().map((l) => l.text)).toEqual(['b', 'c']);
    // (b) Lines picked separately, with or without one between them, are no block.
    for (const n of [3, 4]) for (const how of ['C', 'M', 'R', 'I', 'paste', 'read'] as const) {
      const t = open(['1', '2', '3', '4', 'secret']);
      t.host.clips.set('DEFAULT', ['new']);
      t.host.files.set('f', ['new']);
      lc(t, 2, P); lc(t, n, P);
      await enter(t);
      if (n === 4) { lc(t, 3, 'D'); await enter(t); }
      const total = t.store.dataCount;
      if (how === 'C' || how === 'M') { lc(t, total, how); lc(t, 2, 'A'); await enter(t); }
      else if (how === 'R') { lc(t, 2, 'R'); await enter(t); }
      else if (how === 'I') { lc(t, 2, 'I'); await enter(t); await t.handle({ type: 'text', text: 'new' }); await enter(t); }
      else { lc(t, 2, 'A'); await cmd(t, how === 'paste' ? 'paste' : 'copy f'); }
      expect(t.store.dataCount, how).toBe(how === 'M' ? total : total + 1);
      expect(t.picked.lines().map((l) => l.text), how).toEqual(['2', String(n)]);
    }
  });

  it('what lands inside a block joins it, also where a line of it was deleted', async () => {
    const s = open(abc(6));
    s.host.clips.set('DEFAULT', ['line N']);
    lc(s, 1, P); lc(s, 3, PP); lc(s, 5, PP);
    await enter(s);
    lc(s, 4, 'D');
    await enter(s);
    lc(s, 3, 'A');
    await cmd(s, 'paste');
    expect(picked(s)).toBe('acNe');
    // Lines added by name at the edge of a block are a part of it.
    s.picked.add([s.store.at(1)!.id]);
    lc(s, 2, 'R'); lc(s, 1, 'R');
    await enter(s);
    expect(texts(s).map((x) => x.slice(5)).join('')).toBe('aabbcNef');
    expect(picked(s)).toBe('aabcNe');
  });

  it('the long message names the commands', async () => {
    const s = open(abc(9));
    await block(s, 1, 5);
    expect(s.message?.long).toBe('5 lines picked. Used by AI, CUT, CREATE, REPLACE and SORT. RESET ends it.');
    lc(s, 2, 'X3');
    await enter(s);
    await block(s, 1, 8);
    expect(s.message?.long).toBe('8 lines picked, 3 hidden. Used by AI, CUT, CREATE, REPLACE and SORT. RESET ends it.');
  });

  const NONE = 'No lines to take';
  it('writes nothing when no line is left, for picks, marks and labels', async () => {
    for (const how of ['pick', 'mark', 'move', 'labels', 'file'] as const) for (const x of ['x', 'nx']) {
      const s = open(abc(4));
      s.host.files.set('old', ['precious']);
      s.host.clips.set('DEFAULT', ['clip']);
      if (x === 'nx') { lc(s, 1, 'X'); await enter(s); }
      if (how === 'pick') { lc(s, 1, P); await enter(s); }
      for (const c of ['replace old', 'create new', 'cut', 'replace old;delete all nx']) {
        if (how === 'mark' || how === 'move') lc(s, 1, how === 'mark' ? 'C' : 'M');
        // For the whole file only CUT works without lines named, and here one kind is missing.
        if (how === 'file' && (c !== 'cut' || x === 'nx')) continue;
        const [first = '', ...then] = c.split(';');
        await cmd(s, [`${first} ${x}${how === 'labels' ? ' .zf .zf' : ''}`, ...then].join(';'));
        expect(s.message, `${how} ${c} ${x}`).toMatchObject({ short: NONE, severity: 'error' });
        if (how === 'mark' || how === 'move') expect(s.marks.source).toBeDefined();
        s.clearLineCommands();
        expect([...s.host.files]).toEqual([['old', ['precious']]]);
        expect([...s.host.clips]).toEqual([['DEFAULT', ['clip']]]);
        expect(texts(s)).toHaveLength(4);
      }
    }
  });

  it('a macro gets return code 8 for that and can go on', async () => {
    const s = open(abc(2));
    s.macroLevel = 1;
    expect(await s.execute('cut x')).toBe(8);
  });

  it('500 splits inside 100,000 picked lines copy nothing', () => {
    const run = (pick: boolean): { ms: number; s: EditSession } => {
      const s = open(Array.from({ length: 100_000 }, (_, i) => `line ${i} abc`));
      if (pick) s.picked.set(s.store.lines.map((l) => l.id));
      expect(s.picked.count).toBe(pick ? 100_000 : 0);
      const log = s.picked.save()?.log;
      const t = performance.now();
      for (let i = 0; i < 500; i++) { s.checkpoint(''); s.textSplit(i * 2, 3, 0); expect(s.picked.count).toBe(pick ? 100_001 + i : 0); }
      const ms = performance.now() - t;
      // All undo steps share one log, and each has a single span.
      if (pick) { expect(s.picked.save()?.log).toBe(log); expect(s.picked.save()?.spans).toHaveLength(1); }
      return { ms, s };
    };
    const plain = run(false).ms;
    const { ms, s } = run(true);
    // Copying the selection for each split took about 20 times as long as no selection, and more.
    expect(ms).toBeLessThan(plain * 5 + 500);
    for (let i = 0; i < 100; i++) s.undo(false);
    expect(s.picked.count).toBe(100_400);
  });

  it('every saved state stays right, whatever happens after it', () => {
    let seed = 1;
    const random = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
    for (let round = 0; round < 60; round++) {
      const store = new LineStore();
      const p = new PickedLines(store);
      store.replaceAll(Array.from({ length: 8 }, (_, i) => store.make(`${i}`)));
      p.set(store.lines.filter(() => random(2)).map((l) => l.id));
      const now = (): string => store.lines.map((l) => `${l.id}${p.has(l.id) ? '*' : ''}`).join(' ');
      const saved: { lines: readonly EditLine[]; state: PickState | undefined; was: string }[] = [];
      for (let step = 0; step < 60; step++) {
        const at = random(store.length + 1);
        const line = store.at(at);
        switch (random(6)) {
          case 0: store.splice(at, 0, [store.make('n'), store.make('n', 'insert')]); break;
          case 1: if (line) store.splice(at, 1); break;
          case 2: if (line) p.add([line.id]); break;
          case 3: if (line) { store.splice(at, 1); store.splice(random(store.length + 1), 0, [line]); } break;
          case 4: if (line) store.update(at, { kind: line.kind === 'data' ? 'insert' : 'data' }); break;
          case 5: { const s = saved[random(saved.length || 1)]; if (s) { store.restore(s.lines); p.restore(s.state); expect(now()).toBe(s.was); } break; }
        }
        saved.push({ lines: store.snapshot(), state: p.save(), was: now() });
        const data = store.lines.filter((l) => l.kind === 'data').map((l) => p.has(l.id));
        expect(p.count).toBe(data.filter(Boolean).length);
        expect(p.hasGaps).toBe(data.slice(data.indexOf(true), data.lastIndexOf(true) + 1).includes(false) && p.any);
      }
    }
  });

  it('UNDO does not pick a line that was deleted in the same Enter', async () => {
    const s = open(abc(4));
    lc(s, 1, P); lc(s, 2, 'D'); lc(s, 3, P);
    await enter(s);
    await cmd(s, 'undo');
    expect(texts(s)).toHaveLength(4);
    expect(picked(s)).toBe('ac');
    await cmd(s, 'redo');
    expect(picked(s)).toBe('ac');
  });

  it('short messages say that only picked lines count', async () => {
    const s = open(['ab', 'ab', 'ab']);
    await block(s, 1, 2);
    const short = async (c: string): Promise<string> => { await cmd(s, c); expect(screen(s)[0]).toContain('PICKED'); return s.message?.short ?? ''; };
    expect(await short(`find ab first ${PICKED}`)).toBe("Picked: CHARS 'ab' found");
    expect(await short('rfind')).toBe("Picked: CHARS 'ab' found");
    expect(await short(`find zz ${PICKED}`)).toBe("Picked: No CHARS 'zz' found");
    expect(await short(`change ab ac first ${PICKED}`)).toBe("Picked: CHARS 'ab' changed");
    expect(await short('rchange')).toBe("Picked: CHARS 'ab' changed");
    expect(await short(`change ac a all ${PICKED}`)).toBe("Picked: 2 CHARS 'ac'");
    expect(await short('sort')).toBe('Picked lines already sorted');
    expect(await short(`flip ${PICKED}`)).toBe('2 picked line(s) flipped');
    expect(s.message?.long).toBe('2 of the picked lines are hidden now, and 0 are shown');
    await cmd(s, 'find ab all');
    expect(s.message?.short).toBe("1 CHARS 'ab'");
  });

  it('CREATE and REPLACE take one name, and quotes make an operand a name', async () => {
    const s = open(abc(4));
    s.host.files.set(PICKED, ['member']);
    await block(s, 1, 2);
    await cmd(s, `create ${PICKED} bar`);
    expect(s.host.files.get('bar')).toEqual(['line a', 'line b']);
    await cmd(s, 'replace bar foo');
    expect(s.message?.short).toBe('Too many operands');
    await cmd(s, `replace ${PICKED}`);
    expect(s.message?.short).toBe('Enter a file name');
    expect(s.message?.long).toContain('quotes');
    expect([...s.host.files.keys()]).toEqual([PICKED, 'bar']);
    expect(s.host.files.get(PICKED)).toEqual(['member']);
    await cmd(s, `replace '${PICKED}' ${PICKED}`);
    expect(s.host.files.get(PICKED)).toEqual(['line a', 'line b']);
    await cmd(s, 'create x');
    expect(s.host.files.get('x')).toEqual(['line a', 'line b']);
  });

  it('CUT and PASTE use a clipboard whose name is an operand in quotes', async () => {
    const s = open(abc(3));
    await block(s, 1, 1 + 1);
    await cmd(s, `cut '${PICKED}'`);
    expect([...s.host.clips.keys()]).toEqual([PICKED]);
    await cmd(s, `paste '${PICKED}' after .zl`);
    expect(texts(s)).toEqual(['line a', 'line b', 'line c', 'line a', 'line b']);
    await cmd(s, 'cut one two');
    expect(s.message?.short).toBe('Too many operands');
  });

  it('a refused Enter keeps the old selection and runs nothing', async () => {
    for (const c of ['F', 'L', 'S']) {
      const s = open(abc(5));
      lc(s, 1, P);
      await enter(s);
      lc(s, 2, P); lc(s, 3, 'D'); lc(s, 5, c);
      await enter(s);
      expect(s.message?.short).toBe('Invalid line command');
      expect(picked(s)).toBe('a');
      expect(texts(s)).toHaveLength(5);
      expect(s.lineCommands.size).toBe(3);
    }
  });

  it('a plain RESET in a macro keeps the selection of the user', async () => {
    for (const [c, left] of [['reset', 'a'], [`reset ${PICKED}`, ''], ['reset all', '']] as const) {
      const s = open(abc(2));
      lc(s, 1, P);
      await enter(s);
      s.macroLevel = 1;
      await s.execute(c);
      expect(picked(s), c).toBe(left);
    }
  });

  it('the result does not depend on when the selection was read', async () => {
    for (const read of [false, true]) {
      const s = open(abc(3));
      lc(s, 1, P); lc(s, 3, P);
      await enter(s);
      s.store.splice(2, 0, [s.store.make('line N')]);
      if (read) expect(s.picked.count).toBe(2);
      await s.execute('delete 2 2');
      expect(texts(s)).toEqual(['line a', 'line N', 'line c']);
      expect(picked(s)).toBe('ac');
    }
  });

  it('RESET with the operand and labels is refused', async () => {
    const s = open(abc(3));
    await block(s, 1, 2);
    await cmd(s, `reset .zf .zf ${PICKED}`);
    expect(s.message?.short).toBe('Conflicting operands');
    expect(picked(s)).toBe('ab');
  });

  it('picked text stays picked when it joins another line', async () => {
    const s = open(['a', 'b', 'c']);
    lc(s, 2, P);
    await enter(s);
    s.cursor = { zone: 'text', id: s.store.at(1)!.id, col: 0 };
    await s.handle({ type: 'key', key: 'Backspace' });
    expect(s.picked.lines().map((l) => l.text)).toEqual(['ab']);
    s.undo(false);
    expect(s.picked.lines().map((l) => l.text)).toEqual(['b']);
    // Deleting a selection of text that ends in the picked line.
    s.anchor = { id: s.store.at(0)!.id, col: 1 };
    s.cursor = { zone: 'text', id: s.store.at(1)!.id, col: 0 };
    await s.handle({ type: 'key', key: 'Delete' });
    expect(s.picked.lines().map((l) => l.text)).toEqual(['ab']);
    // A reflow picks the lines that have picked text now, and no others.
    for (const [n, now] of [[1, ['aa bb', 'cc dd']], [2, ['cc dd', 'ee ff']]] as const) {
      const t = open(['aa bb cc', 'dd ee ff', '', 'x']);
      lc(t, n, P);
      await enter(t);
      lc(t, 1, 'TF5');
      await enter(t);
      expect(t.picked.lines().map((l) => l.text)).toEqual(now);
    }
  });

  it('REDO works when blank insert lines were open', async () => {
    const s = open(['one two', 'b']);
    s.cursor = { zone: 'text', id: s.store.at(0)!.id, col: 4 };
    lc(s, 1, 'TS');
    await enter(s);
    expect(s.store.lines.some((l) => l.kind === 'insert')).toBe(true);
    lc(s, 3, 'D');
    await enter(s);
    expect(texts(s)).toEqual(['one', 'two']);
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['one', 'two', 'b']);
    await enter(s);
    await cmd(s, 'redo');
    expect(texts(s)).toEqual(['one', 'two']);
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['one', 'two', 'b']);
    // A change of the user still ends it.
    await type(s, 3, 0, 'X');
    expect(await s.execute('redo')).toBe(4);
  });
});

describe('picked lines hold only text that the user picked', () => {
  const sees = (s: EditSession): string[] => s.picked.lines().map((l) => l.text);
  const pick = async (s: EditSession, ...lines: number[]): Promise<void> => { for (const n of lines) lc(s, n, P); await enter(s); };
  const cursor = (s: EditSession, n: number, col: number): void => { s.cursor = { zone: 'text', id: s.store.at(s.store.dataAt(n))?.id ?? 0, col }; };

  it('after TF, also when a picked line has only text of others then', async () => {
    const s = open(['a b', 'PICK', 'other one', 'other two']);
    await pick(s, 2);
    lc(s, 1, 'TF12');
    await enter(s);
    expect(texts(s)).toEqual(['a b PICK', 'other one', 'other two']);
    // This line has text of both. The panel shows it before it is sent.
    expect(sees(s)).toEqual(['a b PICK']);
    await cmd(s, 'undo');
    expect(sees(s)).toEqual(['PICK']);
    await cmd(s, 'redo');
    expect(sees(s)).toEqual(['a b PICK']);
  });

  it('after SORT with BOUNDS, which refuses to mix them', async () => {
    const s = open(['c 1', 'b 2', 'a 3']);
    await pick(s, 2);
    await cmd(s, 'bounds 1 2');
    await cmd(s, 'sort .zf .zl');
    expect(s.message?.short).toBe('Only a part is picked');
    expect(texts(s)).toEqual(['c 1', 'b 2', 'a 3']);
    // With all of them picked, nothing is mixed.
    await pick(s, 1, 2, 3);
    await cmd(s, 'sort .zf .zl');
    expect(texts(s)).toEqual(['a 1', 'b 2', 'c 3']);
    expect(sees(s)).toHaveLength(3);
  });

  it('after Backspace, Enter, a paste and TS at the edge of a picked line', async () => {
    const backspace = open(['secret', '']);
    await pick(backspace, 2);
    cursor(backspace, 2, 0);
    await backspace.handle({ type: 'key', key: 'Backspace' });
    expect([texts(backspace), sees(backspace)]).toEqual([['secret'], []]);

    for (const [col, expected] of [[3, ['twonew 1']], [0, ['new 2two']], [1, ['tnew 1', 'new 2wo']]] as const) {
      const paste = open(['one', 'two', 'three']);
      await pick(paste, 2);
      cursor(paste, 2, col);
      await paste.handle({ type: 'paste', text: 'new 1\nnew 2' });
      // At the start the first line is only new text. The last one has the picked text behind it.
      expect(sees(paste), String(col)).toEqual(expected);
    }

    const line = open(['one', 'two', 'three'], { enterMode: 'newline', pad: ' ', delimiter: ';' });
    await pick(line, 2);
    cursor(line, 2, 3);
    await enter(line);
    await line.handle({ type: 'text', text: 'new' });
    expect([texts(line), sees(line)]).toEqual([['one', 'two', 'new', 'three'], ['two']]);

    const split = open(['one', 'two', 'three']);
    await pick(split, 2);
    split.textSplit(split.store.dataAt(2), 3, 1);
    expect(sees(split)).toEqual(['two']);
    // Both halves of a split line are picked, and so is what is typed between them.
    split.textSplit(split.store.dataAt(2), 1, 1);
    expect(sees(split)).toEqual(['t', 'wo']);
  });

  it('after an overlay of a blank picked line', async () => {
    const s = open(['secret', '', 'x']);
    await pick(s, 2);
    lc(s, 1, 'C'); lc(s, 2, 'O');
    await enter(s);
    expect([texts(s), sees(s)]).toEqual([['secret', 'secret', 'x'], []]);
  });
});
