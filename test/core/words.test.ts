import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { eachCluster, nextWordStart, previousWordStart, wordStarts } from '@ispf/core';

const FAMILY = '👨‍👩‍👧‍👦';
const SAMPLES = ['a', 'Z', '1', '_', ' ', '\t', '.', '(', '=', 'é', 'e\u0301', '日', 'ｱ', '한', '😀', FAMILY, '🇩🇪', '👍🏽', '❤️', '1️⃣', 'क्षि', 'ש', 'م', '\u0301', '\u200b', '\ud83d', '\0', '\r\n', '\u00a0', '\u3000'];
const anyText = fc.array(fc.oneof(fc.constantFrom(...SAMPLES), fc.string({ unit: 'grapheme', maxLength: 3 })), { maxLength: 14 }).map((a) => a.join(''));

/** Indexes where clusters start, and the end of the text. */
const boundaries = (text: string): Set<number> => {
  const out = new Set([0]);
  let at = 0;
  eachCluster(text, (c) => out.add((at += c.length)));
  return out;
};

describe('word starts', () => {
  it('split at blanks and between letters and other characters', () => {
    expect(wordStarts('')).toEqual([]);
    expect(wordStarts('   ')).toEqual([]);
    expect(wordStarts('foo  bar')).toEqual([0, 5]);
    expect(wordStarts('  foo')).toEqual([2]);
    expect(wordStarts('a.b(c)')).toEqual([0, 1, 2, 3, 4, 5]);
    expect(wordStarts('x == y_1 += 42;')).toEqual([0, 2, 5, 9, 12, 14]);
    expect(wordStarts('a\tb')).toEqual([0, 2]);
    expect(wordStarts('->>')).toEqual([0]);
  });

  it('keep accents, wide characters and emoji whole', () => {
    expect(wordStarts('e\u0301te\u0301 nai\u0308f')).toEqual([0, 6]);
    expect(wordStarts('日本語 テキスト')).toEqual([0, 4]);
    // Letters of any script are one word with Latin letters next to them.
    expect(wordStarts('abc日本')).toEqual([0]);
    expect(wordStarts(`go${FAMILY}go`)).toEqual([0, 2, 2 + FAMILY.length]);
    expect(wordStarts(`${FAMILY}${FAMILY} x`)).toEqual([0, 2 * FAMILY.length + 1]);
    expect(wordStarts('🇩🇪 de')).toEqual([0, 5]);
    expect(wordStarts('क्षि x')).toEqual([0, 5]);
  });

  it('take other blanks as blanks', () => {
    expect(wordStarts('a\u00a0b\u3000c')).toEqual([0, 2, 4]);
  });

  it('always start on a cluster and a character that is not blank', () => {
    fc.assert(fc.property(anyText, (text) => {
      const starts = wordStarts(text);
      const at = boundaries(text);
      for (const s of starts) {
        expect(at.has(s)).toBe(true);
        expect(text.charAt(s)).not.toMatch(/\s/u);
      }
      expect([...starts].sort((a, b) => a - b)).toEqual(starts);
      expect(new Set(starts).size).toBe(starts.length);
    }));
  });
});

describe('next and previous word', () => {
  it('step through a line', () => {
    const text = 'one  two.three  ';
    expect(nextWordStart(text, 0)).toBe(5);
    expect(nextWordStart(text, 5)).toBe(8);
    expect(nextWordStart(text, 8)).toBe(9);
    // After the last word: the end of the text without the blanks after it.
    expect(nextWordStart(text, 9)).toBe(14);
    expect(nextWordStart(text, 14)).toBe(14);
    // Beyond the end the cursor stays where it is.
    expect(nextWordStart(text, 20)).toBe(20);
    expect(previousWordStart(text, 20)).toBe(9);
    expect(previousWordStart(text, 9)).toBe(8);
    expect(previousWordStart(text, 7)).toBe(5);
    expect(previousWordStart(text, 5)).toBe(0);
    expect(previousWordStart(text, 0)).toBe(0);
    expect(previousWordStart('   x', 3)).toBe(0);
    expect(nextWordStart('', 0)).toBe(0);
    expect(previousWordStart('', 0)).toBe(0);
  });

  it('agree with the word starts for any text', () => {
    fc.assert(fc.property(anyText, fc.nat(30), (text, n) => {
      const index = n % (text.length + 2);
      const starts = wordStarts(text);
      const next = nextWordStart(text, index);
      const previous = previousWordStart(text, index);
      expect(next).toBeGreaterThanOrEqual(index);
      expect(next === Math.max(index, text.trimEnd().length) || starts.includes(next)).toBe(true);
      expect(starts.some((s) => s > index && s < next)).toBe(false);
      expect(previous).toBeLessThanOrEqual(Math.max(index, 0));
      expect(previous === 0 || starts.includes(previous)).toBe(true);
      expect(starts.some((s) => s > previous && s < index)).toBe(false);
      // From a word start, the next word and back return to it.
      if (starts.includes(index) && next > index && starts.includes(next)) expect(previousWordStart(text, next)).toBe(index);
    }));
  });
});
