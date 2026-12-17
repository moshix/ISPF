import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diffLines, type EditSession } from '@ispf/core';
import { cmd, lc, open, screen, texts } from './helpers.ts';

/** The line command field and text of each line, as COMPARE marks them. */
const marked = (s: EditSession): string[] => s.store.lines.map((l) => {
  if (l.kind === 'info') return `==${l.compared ?? '===='}> ${l.text}`;
  const label = l.labels?.find((x) => x.level === 0)?.name;
  return `${(label ?? '').padEnd(6)} ${l.text}`;
});

/** Applies the hunks to `a`, which must give `b`; and checks that equal lines are never in a hunk at both ends. */
function applies(a: readonly string[], b: readonly string[]): boolean {
  const hunks = diffLines(a, b);
  const out: string[] = [];
  let ia = 0;
  for (const h of hunks) {
    if (h.bStart - out.length !== h.aStart - ia) return false;
    while (ia < h.aStart) out.push(a[ia++]!);
    out.push(...b.slice(h.bStart, h.bEnd));
    ia = h.aEnd;
  }
  while (ia < a.length) out.push(a[ia++]!);
  return out.length === b.length && out.every((t, i) => t === b[i]);
}

describe('line difference', () => {
  it('finds the smallest difference of small files', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual([{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }]);
    expect(diffLines(['a', 'b', 'c'], ['a', 'c'])).toEqual([{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 1 }]);
    expect(diffLines(['a', 'c'], ['a', 'b', 'c'])).toEqual([{ aStart: 1, aEnd: 1, bStart: 1, bEnd: 2 }]);
    expect(diffLines([], ['x'])).toEqual([{ aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 }]);
    expect(diffLines(['same'], ['same'])).toEqual([]);
  });

  it('turns one file into the other for any lines (property)', () => {
    const line = fc.constantFrom('a', 'b', 'c', 'd', '', 'Grüße', '漢字', '👍🏽');
    fc.assert(fc.property(fc.array(line, { maxLength: 40 }), fc.array(line, { maxLength: 40 }), (a, b) => applies(a, b)), { numRuns: 400 });
  });

  it('is the smallest difference for short files (property)', () => {
    // The number of differing lines equals that of a longest common subsequence.
    const lcs = (a: readonly string[], b: readonly string[]): number => {
      const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
      return t[0]![0]!;
    };
    const line = fc.constantFrom('a', 'b', 'c', 'd');
    fc.assert(fc.property(fc.array(line, { maxLength: 25 }), fc.array(line, { maxLength: 25 }), (a, b) => {
      const changed = diffLines(a, b).reduce((n, h) => n + h.aEnd - h.aStart + h.bEnd - h.bStart, 0);
      return changed === a.length + b.length - 2 * lcs(a, b);
    }), { numRuns: 300 });
  });

  it('compares 100,000 lines quickly, also when they are all different', () => {
    const a = Array.from({ length: 100_000 }, (_, i) => `line ${i} – ünïcödé 漢字 ${i % 7}`);
    const b = a.map((t, i) => (i % 97 === 0 ? `${t} changed` : t));
    b.splice(50_000, 0, 'new line in the middle');
    b.splice(10, 30);
    let started = performance.now();
    const hunks = diffLines(a, b);
    const scattered = performance.now() - started;
    expect(applies(a, b)).toBe(true);
    expect(hunks.length).toBeGreaterThan(1000);
    const other = Array.from({ length: 100_000 }, (_, i) => `other ${i % 50}`);
    started = performance.now();
    expect(applies(a, other)).toBe(true);
    const different = performance.now() - started;
    expect(scattered).toBeLessThan(3000);
    expect(different).toBeLessThan(5000);
  });
});

describe('COMPARE', () => {
  const setup = (lines: string[], other: string[]): EditSession & { host: ReturnType<typeof open>['host'] } => {
    const s = open(lines);
    s.host.files.set('OLD', other);
    return s;
  };

  it('labels lines only here and shows lines only in the other file as information lines', async () => {
    const s = setup(['one', 'two changed', 'three', 'new'], ['one', 'two', 'three', 'gone']);
    await cmd(s, 'COMPARE OLD');
    expect(marked(s)).toEqual([
      '       one',
      '==CHG> two',
      '.OAAAA two changed',
      '       three',
      '==CHG> gone',
      '.OAAAB new',
    ]);
    expect(s.message?.short).toBe('4 line(s) differ');
    const shown = screen(s).join('\n');
    expect(shown).toContain('==CHG> two');
    expect(shown).toContain('.OAAAA two changed');
  });

  it('flags lines that are gone with ==MDL>', async () => {
    const s = setup(['a', 'c'], ['a', 'b', 'c', 'd']);
    await cmd(s, 'COMPARE OLD');
    expect(marked(s)).toEqual(['       a', '==MDL> b', '       c', '==MDL> d']);
  });

  it('accepts a member name in parentheses, and says when the files are the same', async () => {
    const s = setup(['x'], ['x']);
    await cmd(s, 'COMPARE (OLD');
    expect(s.message?.short).toBe('No differences');
    await cmd(s, 'COMPARE (OLD)');
    expect(s.message?.short).toBe('No differences');
  });

  it('compares with the saved version for * and SESSION', async () => {
    const s = setup(['a', 'b'], []);
    await cmd(s, 'C b B');
    await cmd(s, 'COMPARE *');
    expect(marked(s)).toEqual(['       a', '==CHG> b', '.OAAAA B']);
    await cmd(s, 'SAVE');
    await cmd(s, 'COMPARE SESSION');
    expect(marked(s)).toEqual(['       a', '       B']);
  });

  it('never saves information lines, and RESET or UNDO removes them', async () => {
    const s = setup(['a', 'b'], ['x', 'a', 'y']);
    await cmd(s, 'COMPARE OLD');
    await cmd(s, 'SAVE');
    expect(s.host.files.get('TEST')).toEqual(['a', 'b']);
    expect(s.isDirty()).toBe(false);
    await cmd(s, 'RESET');
    expect(s.store.lines.some((l) => l.kind === 'info')).toBe(false);
    // Labels stay after RESET without operands, as in ISPF; RESET LABEL takes them away.
    expect(marked(s)).toEqual(['       a', '.OAAAA b']);
    await cmd(s, 'RESET LABEL');
    expect(marked(s)).toEqual(['       a', '       b']);
    await cmd(s, 'COMPARE OLD');
    const before = s.store.lines.length;
    await cmd(s, 'UNDO');
    expect(s.store.lines.length).toBe(before - 2);
    expect(marked(s)).toEqual(['       a', '       b']);
  });

  it('makes an information line data with MD', async () => {
    const s = setup(['a'], ['a', 'b']);
    await cmd(s, 'COMPARE OLD');
    const info = s.store.lines.find((l) => l.kind === 'info')!;
    s.lineCommands.set(info.id, 'MD\0\0\0\0');
    await s.enter();
    expect(texts(s)).toEqual(['a', 'b']);
  });

  it('replaces the marks of an earlier COMPARE', async () => {
    const s = setup(['a', 'b'], ['a']);
    s.host.files.set('B', ['b']);
    await cmd(s, 'COMPARE OLD');
    await cmd(s, 'COMPARE B');
    expect(marked(s)).toEqual(['.OAAAA a', '       b']);
  });

  it('keeps a label of the user', async () => {
    const s = setup(['a', 'b'], ['a']);
    lc(s, 2, '.MINE');
    await s.enter();
    await cmd(s, 'COMPARE OLD');
    expect(marked(s)).toEqual(['       a', '.MINE  b']);
  });

  it('excludes the lines away from differences with EXCLUDE, and alone uses the labels', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const other = lines.map((t, i) => (i === 14 ? 'old 15' : t));
    const s = setup(lines, other);
    await cmd(s, 'COMPARE OLD X 2');
    const visible = s.dataLines().filter((l) => !l.excluded).map((l) => l.text);
    expect(visible).toEqual(['line 13', 'line 14', 'line 15', 'line 16', 'line 17']);
    expect(screen(s).join('\n')).toContain('12 LINE(S) NOT DISPLAYED');
    await cmd(s, 'RESET');
    await cmd(s, 'COMPARE X 0');
    expect(s.dataLines().filter((l) => !l.excluded).map((l) => l.text)).toEqual(['line 15']);
    await cmd(s, 'RESET SPECIAL');
    await cmd(s, 'COMPARE EXCLUDE');
    expect(s.dataLines().filter((l) => !l.excluded).map((l) => l.text)).toEqual(['line 15']);
  });

  it('refuses what it cannot do, in ISPF style', async () => {
    const s = setup(['a'], []);
    for (const [command, short] of [
      ['COMPARE', 'Enter a file name'], ['COMPARE NEXT', 'NEXT not available'], ['COMPARE OLD SAVE', 'Operand not supported'],
      ['COMPARE OLD * ', 'Conflicting operands'], ['COMPARE A B', 'Too many operands'], ['COMPARE OLD X 13', 'Invalid number'],
    ] as const) {
      await cmd(s, command);
      expect(s.message?.short).toBe(short);
    }
    await cmd(s, 'COMPARE MISSING');
    expect(s.message?.severity).toBe('error');
  });

  it('works in a window of 20 by 4', async () => {
    const s = setup(['one', 'two'], ['one']);
    s.resize(4, 20);
    await cmd(s, 'COMPARE OLD');
    const rows = screen(s);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.length <= 20)).toBe(true);
  });

  it('never saves information lines and UNDO restores exactly (property)', async () => {
    const line = fc.constantFrom('a', 'b', 'c', 'Grüße', '漢字', '');
    await fc.assert(fc.asyncProperty(fc.array(line, { maxLength: 15 }), fc.array(line, { maxLength: 15 }), fc.boolean(), async (mine, other, exclude) => {
      const s = setup(mine, other);
      const before = s.store.lines;
      await cmd(s, `COMPARE OLD${exclude ? ' X 1' : ''}`);
      await cmd(s, 'SAVE');
      const saved = s.host.files.get('TEST') ?? [];
      const infos = s.store.lines.filter((l) => l.kind === 'info').length;
      const changed = diffLines(other, mine).reduce((n, h) => n + h.aEnd - h.aStart, 0);
      await cmd(s, 'UNDO');
      await cmd(s, 'UNDO');
      return saved.join('\n') === mine.filter(() => true).join('\n') && saved.length === texts(s).length && infos === changed
        && s.store.lines.length === before.length && s.store.lines.every((l, i) => l.text === before[i]!.text && l.kind === before[i]!.kind && !l.labels && !l.excluded);
    }), { numRuns: 100 });
  });

  it('marks 100,000 lines quickly', async () => {
    const lines = Array.from({ length: 100_000 }, (_, i) => `${i} ẞ 漢字`);
    const other = lines.filter((_, i) => i % 1000 !== 0);
    const s = setup(lines, other);
    const started = performance.now();
    await cmd(s, 'COMPARE OLD X');
    expect(performance.now() - started).toBeLessThan(4000);
    expect(s.store.lines.filter((l) => l.labels).length).toBe(100);
  });
});
