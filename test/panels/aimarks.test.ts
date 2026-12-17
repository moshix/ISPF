import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { markChanges, markLine, type Piece } from '../../packages/panels/src/aimarks.ts';

/** The marks in brackets, so that a test sees the difference from real text. */
const shown = (pieces: readonly Piece[]): string => pieces.map((p) => (p.mark ? `[${p.text}]` : p.text)).join('');
const line = (text: string): string => shown(markLine(text));
const pair = (a: string, b: string): [string, string, readonly string[]] => {
  const { changes, hidden } = markChanges([{ start: 0, removed: [a], added: [b] }]);
  return [shown(changes[0]?.removed[0] ?? []), shown(changes[0]?.added[0] ?? []), hidden];
};

describe('marks for what cannot be seen', () => {
  it('show every character without a form as its code', () => {
    for (const code of ['00A0', '202F', '2009', '1680', '200B', '200C', '200D', '2060', 'FEFF', '00AD', '2800', '3164', '115F', 'FFA0', '034F', 'FE0F', 'E0100', 'E0041', '180B', '2028', '000C', '3000']) {
      const ch = String.fromCodePoint(parseInt(code, 16));
      expect(line(`a${ch}b`)).toBe(`a[<U+${code}>]b`);
      expect(pair('ab', `a${ch}b`)[2]).toEqual([`U+${code}`]);
      // It was there before, so it is shown but is no news.
      expect(pair(`a${ch}b`, `a${ch}c`)).toEqual([`a[<U+${code}>]b`, `a[<U+${code}>]c`, []]);
      expect(pair(`a${ch}b`, 'a b')[2]).toEqual([]);
    }
  });

  it('a tab and blanks at the end differ from the same characters in the text', () => {
    expect(line('a\tb  ')).toBe('a[\u00bb]b[\u00b7\u00b7]');
    expect(line('a\u00bbb\u00b7')).toBe('a\u00bbb\u00b7');
    expect(line('   ')).toBe('[\u00b7\u00b7\u00b7]');
    expect(line('')).toBe('');
    expect(line('<U+00A0>')).toBe('<U+00A0>');
  });

  it('leave normal text in any language alone', () => {
    for (const text of [
      'caf\u00e9 na\u00efve \u2014 \u201cquoted\u201d', '\u{1f469}\u200d\u{1f4bb} ok', '\u2764\ufe0f \u2714\ufe0e', '\u{1f3f3}\ufe0f\u200d\u{1f308}', '\u{1f9d1}\u{1f3fd}\u200d\u{1f91d}\u200d\u{1f9d1}\u{1f3fb}',
      '1\ufe0f\u20e3', '\u{1f1e8}\u{1f1ed}', '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}',
      '\u3000\u65e5\u672c\u8a9e\u3000\u6587\u5b57', '\u6771\u4eac\u3000Tokyo', 'A\u3000\u6f22', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u0915\u094d\u200d\u0937', 'e\u0301',
    ]) {
      expect(line(text)).toBe(text);
      expect(pair('x', text)[2]).toEqual([]);
    }
  });

  it('leave the spelling of other languages alone', () => {
    for (const text of [
      '\u845b\u{e0100}\u57ce \u8fbb\u{e0101}', '\u2460\u3000\u25cf\u3000x', '\u{20bb7}\u3000ABC', '\u25a0\u3000Windows\u3000\u7248', '\u0d05\u0d35\u0d28\u0d4d\u200d \u0d35', '\u0915\u094d\u200d \u0905', '\u0647\u200d a',
      '\u0e20\u0e32\u200b\u0e44\u0e17', '\u1797\u17b6\u200b\u1781', '\u1019\u102c\u200b\u1005', '\u182f\u180b \u182a\u180e\u1820', '\u182a\u202f\u1820',
      '\u03bcs k\u03a9 \u0394x \u03b1Test', '\u043f\u0440\u0438\u0432\u0435\u0442 USB-\u043f\u043e\u0440\u0442', 'well\u2010known \u2212 5\u2032',
    ]) {
      expect(line(text)).toBe(text);
      expect(pair('y', text)[2]).toEqual([]);
    }
    // The same characters at a place where they mean nothing.
    for (const text of ['\u{e0100}a', 'a\u{e0100}', 'ab\u200b\u0e17', '\u0915\u200d\u200d\u0915', 'a\u180b']) expect(pair('y', text)[2]).not.toEqual([]);
  });

  it('mark French no-break blanks, but warn only in code', () => {
    expect(pair('y', 'Oui\u202f? 10\u00a0000\u00a0\u20ac')).toEqual(['y', 'Oui[<U+202F>]? 10[<U+00A0>]000[<U+00A0>]\u20ac', []]);
    expect(pair('y', 'x = a\u202f? b : c;')[2]).toEqual(['U+202F']);
    expect(pair('y', 'a\u00a0b')[2]).toEqual(['U+00A0']);
  });

  it('mark what looks like another character', () => {
    expect(pair('y', 'if (\u0430dmin) return')).toEqual(['y', 'if ([<U+0430>]dmin) return', ['U+0430']]);
    expect(pair('y', '\u043f\u0440\u0438\u0432e\u0442')[2]).toEqual(['U+0065']);
    expect(pair('y', 'x = a \u2010 b \u2215 c;')[2]).toEqual(['U+2010', 'U+2215']);
    // A whole word of such letters, and a sign outside of code, when only they have changed.
    expect(pair('copy it', '\u0441\u043e\u0440\u0443 it')[2]).toContain('U+0441');
    expect(pair('a-b', 'a\u2010b')).toEqual(['a-b', 'a[<U+2010>]b', ['U+2010']]);
  });

  it('warn when an invisible character moves to another line', () => {
    const news = (removed: string[], added: string[]): readonly string[] => markChanges([{ start: 0, removed, added }]).hidden;
    expect(news(['a\u200bb', 'cd'], ['ab', 'c\u200bd'])).toEqual(['U+200B']);
    expect(news(['a\u200bb', 'cd'], ['new', 'a\u200bb x'])).toEqual([]);
    expect(news(['a\u200bb'], ['a\u200bb x', 'a\u200bb'])).toEqual(['U+200B']);
  });

  it('are not fooled by what only resembles normal use', () => {
    expect(line('adm\u200din')).toBe('adm[<U+200D>]in');
    expect(line('\u{1f469}\u200d')).toBe('\u{1f469}[<U+200D>]');
    expect(line('\u2764\ufe0f\ufe0f')).toBe('\u2764\ufe0f[<U+FE0F>]');
    expect(line('if\u3000(a)')).toBe('if[<U+3000>](a)');
    expect(line('\u6f22\u3000')).toBe('\u6f22[<U+3000>]');
    expect(line('\u{1f3f4}\u{e0061}\u{e0062}')).toBe('\u{1f3f4}[<U+E0061>][<U+E0062>]');
  });

  it('show where two lines that look the same differ', () => {
    expect(pair('caf\u00e9 \u{1f469}', 'cafe\u0301 \u{1f469}')).toEqual(['caf[<U+00E9>] \u{1f469}', 'cafe[<U+0301>] \u{1f469}', ['U+0301']]);
    expect(pair('\u6f22  \u5b57', '\u6f22\u3000\u5b57')).toEqual(['\u6f22  \u5b57', '\u6f22[<U+3000>]\u5b57', ['U+3000']]);
    expect(pair('\u{1f469} x', '\u{1f469}\ufe0f x')).toEqual(['\u{1f469} x', '\u{1f469}[<U+FE0F>] x', ['U+FE0F']]);
    expect(pair('\u0645\u06cc\u062e', '\u0645\u06cc\u200c\u062e')[1]).toContain('[<U+200C>]');
    expect(pair('.a', '\u0301a')).toEqual(['.a', '[<U+0301>]a', ['U+0301']]);
    // Not next to each other in the change.
    const { changes } = markChanges([{ start: 0, removed: ['x', 'caf\u00e9'], added: ['cafe\u0301', 'y'] }]);
    expect(shown(changes[0]?.added[0] ?? [])).toBe('cafe[<U+0301>]');
  });

  it('show marks that no letter carries, and those that are too many for one', () => {
    const one = (text: string): string => shown(markLine(text));
    expect(one('\u0301\u0302mine')).toBe('[<U+0301>][<U+0302>]mine');
    expect(one('a \u0301b')).toBe('a [<U+0301>]b');
    expect(one('e\u0301')).toBe('e\u0301');
    for (const ch of ['\u{1f3fb}', '\uff9e', '\u0e33', '\u093e']) {
      const code = `[<U+${ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}>]`;
      expect([one(`${ch}a`), one(`a ${ch}b`)]).toEqual([`${code}a`, `a ${code}b`]);
    }
    for (const usual of ['\u{1f44d}\u{1f3fb}', '\uff76\uff9e', '\u0e19\u0e33', '\u0915\u093e', 'a \u{1f44d}\u{1f3fb}']) expect(one(usual)).toBe(usual);
    // The letter and 15 marks are drawn.
    expect(one(`e${'\u0301'.repeat(40)}x`).match(/U\+0301/g)).toHaveLength(25);
    expect(one(`\u1100${'\u1161'.repeat(40)}`).match(/U\+1161/g)?.length).toBeGreaterThan(20);
  });

  it('two different lines never look the same', () => {
    const part = fc.constantFrom('a', 'e', '.', ' ', '\t', '\u00bb', '\u00b7', '\u00a0', '\u200c', '\u200d', '\u3000', '\u6f22', '\u0301', '\u00e9', '\ufe0f', '\u{1f469}', '\u{1f4bb}', '\u0645', '\u2800', '\ue000', '\ue001');
    const text = fc.array(part, { maxLength: 6 }).map((a) => a.join(''));
    fc.assert(fc.property(text, text, (a, b) => {
      fc.pre(a !== b);
      const [x, y] = pair(a, b);
      expect(x).not.toBe(y);
    }), { numRuns: 5000 });
  });

  it('take no time on long runs', () => {
    const t = performance.now();
    for (const text of [`${' '.repeat(200_000)}x`, `${'\u3000'.repeat(50_000)}x`, 'x'.repeat(200_000) + '\u00e9', '\u{1f469}\u200d'.repeat(50_000), `e${'\u0301'.repeat(50_000)}`, 'a\u00a0'.repeat(50_000)]) expect(markLine(text).length).toBeGreaterThan(0);
    markChanges([{ start: 0, removed: ['a\u00a0'.repeat(50_000)], added: ['b\u00a0'.repeat(50_000)] }]);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
