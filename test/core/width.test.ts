import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Grid, codePointWidth, columnMap, displayChar, eachCluster, eachGlyph, glyph, isPlain, expandTabs, keepEnd, padColumns, runCells, sliceColumns, textColumns, typeInto, type ScreenFrame } from '@ispf/core';

const clusters = (text: string): string[] => {
  const out: string[] = [];
  eachCluster(text, (c) => out.push(c));
  return out;
};
const FAMILY = '👨‍👩‍👧‍👦';
const SCOTLAND = '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}';
const SAMPLES = ['a', ' ', '\t', 'é', 'é', '日', 'ｱ', '한', '한', '😀', FAMILY, '🇩🇪', '🇫', '👍🏽', '❤️', '❤', '1️⃣', SCOTLAND, 'क्षि', 'กำ', 'ש', 'م', '́', '​', '‮', '\ud83d', '\ude00', '\0', '\x1b', '؀', '\r\n', '\u{1F3FB}', '\uFF9E', '\u200d', '\u200c', '\uFE0F'];
/** Any mixture of single units, whole characters and clusters. */
const anyText = fc.array(fc.oneof(fc.constantFrom(...SAMPLES), fc.string({ unit: 'binary', maxLength: 3 }), fc.string({ unit: 'grapheme', maxLength: 3 })), { maxLength: 12 }).map((a) => a.join(''));

/** Every row has exactly `cols` columns, and a second half only after a wide character. */
export function checkFrame(frame: ScreenFrame): void {
  for (const line of frame.lines) {
    const cells = line.flatMap(runCells);
    expect(cells).toHaveLength(frame.cols);
    expect(line.map((r) => r.text).join('')).toBe(cells.join(''));
    cells.forEach((cell, i) => {
      if (cell === '') expect(i > 0 && glyph(cells[i - 1]!).width).toBe(2);
      else expect(glyph(cell)).toMatchObject({ text: cell, width: cells[i + 1] === '' ? 2 : 1 });
    });
  }
}

describe('width of characters', () => {
  it.each([
    ['ASCII', 'a', 1], ['accent in one character', 'é', 1], ['accent as a mark', 'é', 1], ['Japanese', '漢', 2], ['kana', 'か', 2],
    ['kana with a mark', 'が', 2], ['full-width', 'Ａ', 2], ['half-width', 'ｱ', 1], ['ideographic space', '　', 2], ['Korean', '한', 2],
    ['Korean in parts', '한', 2], ['rare ideograph', '𠮷', 2], ['emoji', '😀', 2], ['old emoji', '⌚', 2], ['skin tone', '👍🏽', 2],
    ['family', FAMILY, 2], ['flag', '🇩🇪', 2], ['half a flag', '🇩', 1], ['Scotland', SCOTLAND, 2], ['heart as text', '❤', 1], ['heart as picture', '❤️', 2],
    ['keycap', '1️⃣', 2], ['ambiguous', '±', 1], ['Cyrillic', 'я', 1], ['Hebrew', 'ש', 1], ['Hindi', 'क्षि', 2], ['line drawing', '│', 1],
  ])('%s', (_, text, width) => {
    expect(clusters(text)).toEqual([text]);
    expect(glyph(text)).toMatchObject({ text, width });
    expect(textColumns(text)).toBe(width);
  });

  it('splits only between characters', () => {
    expect(clusters(`a${FAMILY}🇩🇪🇫🇷é日本`)).toEqual(['a', FAMILY, '🇩🇪', '🇫🇷', 'é', '日', '本']);
    expect(clusters('\r\n؀١')).toEqual(['\r', '\n', '؀', '١']);
  });

  it('shows placeholders for everything that could control a terminal', () => {
    for (const [ch, shown] of [['\t', ' '], ['\x1b', '.'], ['\x9b', '.'], ['‮', '.'], ['⁦', '.'], ['​', '.'], ['́', '.'], ['\ud83d', '▯'], ['\ude00', '▯'], ['', '▯'], [' ', ' ']] as const) {
      expect(displayChar(ch), ch.charCodeAt(0).toString(16)).toBe(shown);
    }
    // Invisible characters inside a cluster go, and a million marks on one letter become a few.
    expect(glyph('a\u{e0041}').text).toBe('a');
    expect(glyph(`a${'́'.repeat(100_000)}`).text.length).toBeLessThan(20);
  });

  it('never shows control characters', () => {
    fc.assert(fc.property(anyText, (text) => {
      eachGlyph(text, (g) => {
        expect(g.text).not.toMatch(/[\p{Cc}\p{Cs}\p{Co}\p{Zl}\p{Zp}​‎‏‪-‮⁦-⁩]/u);
        expect(glyph(g.text)).toMatchObject({ text: g.text, width: g.width });
      });
    }));
  });

  it('the fast path agrees with the segmenter', () => {
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    for (let c = 0; c < 0x10000; c++) {
      const ch = String.fromCharCode(c);
      if (!isPlain(ch) && codePointWidth(c) !== 2) continue;
      if (isPlain(ch)) expect(glyph(ch).width, c.toString(16)).toBe(1);
      // CR LF is one cluster for Unicode, but two places in a file.
      if (c === 13 || clusters(ch + ch).length !== 2) continue;
      expect([...segmenter.segment(`a${ch}${ch}日a`)], c.toString(16)).toHaveLength(5);
    }
  });
});

describe('index and column', () => {
  it('goes back and forth', () => {
    fc.assert(fc.property(anyText, (text) => {
      const map = columnMap(text);
      let index = 0;
      let column = 0;
      eachCluster(text, (cluster, width) => {
        for (let i = 0; i < cluster.length; i++) {
          expect(map.toColumn(index + i)).toBe(column);
          if (cluster.length > 1) expect(map.cluster(index + i)).toEqual([index, index + cluster.length]);
        }
        for (let c = 0; c < width; c++) expect(map.toIndex(column + c)).toBe(index);
        index += cluster.length;
        column += width;
      });
      expect(index).toBe(text.length);
      expect(textColumns(text)).toBe(column);
      expect(map.toIndex(column + 3)).toBe(text.length + 3);
      expect(map.toColumn(text.length + 3)).toBe(column + 3);
    }));
  });

  it('cuts text in columns', () => {
    expect(sliceColumns('日本語', 1, 4)).toBe(' 本 ');
    expect(sliceColumns('日本', 0, 6, '_')).toBe('日本__');
    expect(sliceColumns('日本', 1, 1)).toBe(' ');
    expect(sliceColumns('日本', 9, 2)).toBe('  ');
    expect(padColumns('日', 4, '-')).toBe('日--');
    expect(keepEnd('/home/日本語.txt', 9)).toBe('...語.txt');
    expect(keepEnd('/home/ab.txt', 9)).toBe('...ab.txt');
    fc.assert(fc.property(anyText, fc.nat(12), fc.nat(12), (text, from, width) => {
      expect(textColumns(sliceColumns(text, from, width))).toBe(width);
    }));
  });

  it('keeps the columns of a tab and what follows it', () => {
    // Since 0.8.0 a tab reaches to the next tab stop. What is left of a cut tab must fit
    // into the width, and a cluster after the blanks of a tab must not join them.
    const pinned = ['\t', '\t\u0301', '\t\t\u0301', '\t\u{1F3FB}', '\t\u{1F3FB}\u{1F3FB}', '\t\uFF9E\uFF9F', '\t\u200d\u0301', '\t\u200c\u0301\u0301',
      '\t\u200d\u{1F3FB}\u0301', '\t\uFE0F\u20E3', 'あ\t\u0301x', '\tab'];
    for (const text of pinned) {
      expect(textColumns(expandTabs(text)), JSON.stringify(text)).toBe(textColumns(text));
      for (let from = 0; from <= textColumns(text) + 2; from++) {
        for (let width = 0; width <= textColumns(text) + 2; width++) {
          expect(textColumns(sliceColumns(text, from, width)), JSON.stringify([text, from, width])).toBe(width);
        }
      }
    }
    expect(sliceColumns('\t', 1, 1)).toBe(' ');
    expect(sliceColumns('\t', 1, 2)).toBe('  ');
    expect(sliceColumns('\tab', 2, 3)).toBe('  a');
    expect(expandTabs('\t\u0301')).toBe('    .');
    expect(expandTabs('\tab')).toBe('    ab');
    expect(expandTabs('あ\t\u0301x')).toBe('あ  .x');
    fc.assert(fc.property(anyText, (text) => {
      expect(textColumns(expandTabs(text))).toBe(textColumns(text));
    }));
  });

  it('replaces columns when overtyping', () => {
    expect(typeInto('abcd', 0, '日', false)).toEqual({ text: '日cd', at: 1 });
    expect(typeInto('日本', 0, 'x', false)).toEqual({ text: 'x 本', at: 1 });
    expect(typeInto('日本', 2, 'x', false)).toEqual({ text: '日本x', at: 3 });
    expect(typeInto('a日b', 0, '本', false)).toEqual({ text: '本 b', at: 1 });
    expect(typeInto('ab', 4, 'é', true)).toEqual({ text: 'ab  é', at: 5 });
  });
});

describe('frames', () => {
  it('every row has exactly the columns of the screen', () => {
    const put = fc.record({ row: fc.nat(3), col: fc.integer({ min: -4, max: 14 }), text: anyText, red: fc.boolean(), restyle: fc.boolean() });
    fc.assert(fc.property(fc.array(put, { maxLength: 10 }), (puts) => {
      const g = new Grid(4, 12);
      for (const { row, col, text, red, restyle } of puts) {
        if (restyle) g.restyle(row, col, text.length, (s) => ({ ...s, reverse: true }));
        else g.put(row, col, text, { fg: red ? 'red' : 'green' });
      }
      checkFrame(g.frame({ row: 0, col: 0 }, 'T'));
    }));
  });

  it('blanks the half that is left of a wide character', () => {
    const g = new Grid(1, 6);
    g.put(0, 0, '日本語', { fg: 'green' });
    g.put(0, 1, 'x', { fg: 'red' });
    expect(g.text(0)).toBe(' x本語');
    g.put(0, 5, '日', { fg: 'red' });
    g.put(0, -1, '日', { fg: 'red' });
    expect(g.text(0)).toBe(' x本  ');
  });

  it('adds cells only to runs that need them', () => {
    const g = new Grid(1, 8);
    g.put(0, 0, 'aé', { fg: 'green' });
    g.put(0, 2, '日é', { fg: 'red' });
    expect(g.frame({ row: 0, col: 0 }, 'T').lines[0]).toEqual([
      { text: 'aé', fg: 'green', input: false, reverse: false },
      { text: '日é', fg: 'red', input: false, reverse: false, cells: ['日', '', 'é'] },
      { text: '   ', fg: 'blue', input: false, reverse: false },
    ]);
  });
});

describe('column maps', () => {
  it('agree with counting, also in long runs of equal clusters', () => {
    const runs = fc.array(fc.tuple(fc.constantFrom(...SAMPLES), fc.integer({ min: 1, max: 5 })), { maxLength: 8 }).map((a) => a.map(([c, n]) => c.repeat(n)).join(''));
    fc.assert(fc.property(runs, (text) => {
      const map = columnMap(text);
      let [index, column] = [0, 0];
      // The widths of eachCluster: a tab reaches to the next tab stop, so its width depends on its column.
      const widths: [string, number][] = [];
      eachCluster(text, (c, w) => widths.push([c, w]));
      for (const [c, width] of widths) {
        for (let i = 0; i < c.length; i++) {
          expect([map.toColumn(index + i), map.cluster(index + i)]).toEqual([column, [index, index + c.length]]);
        }
        for (let i = 0; i < width; i++) expect(map.toIndex(column + i)).toBe(index);
        index += c.length;
        column += width;
      }
      expect([map.toColumn(index + 2), map.toIndex(column + 2)]).toEqual([column + 2, index + 2]);
    }), { numRuns: 1000 });
  });

  it('do not fill the memory while a very long line is edited', () => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    const used = (): number => { gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
    const line = '日本語'.repeat(66_000);
    const before = used();
    for (let i = 0; i < 80; i++) columnMap(`${line}${i}`);
    expect((used() - before) / 1e6).toBeLessThan(100);
  }, 60_000);
});
