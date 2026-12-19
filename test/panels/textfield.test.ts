import { describe, expect, it } from 'vitest';
import { TextField } from '@ispf/panels';

/** The cursor after each key. */
const run = (field: TextField, keys: readonly string[]): number[] => keys.map((k) => {
  expect(field.key(k)).toBe(true);
  return field.cursor;
});

describe('word and line keys in a field', () => {
  it('move by words and to the ends of the value', () => {
    const f = new TextField('ispf.dev  test(x)   ', 0);
    expect(run(f, ['WordRight', 'WordRight', 'WordRight', 'WordRight', 'WordRight', 'WordRight', 'WordRight', 'WordRight'])).toEqual([4, 5, 10, 14, 15, 16, 17, 17]);
    expect(run(f, ['WordLeft', 'WordLeft', 'WordLeft'])).toEqual([16, 15, 14]);
    expect(run(f, ['LineEnd'])).toEqual([16]);
    expect(run(f, ['LineStart'])).toEqual([0]);
    // At the start Ctrl+Left still belongs to the field, unlike Left.
    expect(f.key('WordLeft')).toBe(true);
    expect(f.cursor).toBe(0);
    expect(f.key('Left')).toBe(false);
  });

  it('count wide characters and clusters', () => {
    const f = new TextField('日本 e\u0301 😀', 0);
    expect(run(f, ['WordRight', 'WordRight'])).toEqual([3, 6]);
    expect(f.column).toBe(7);
    expect(run(f, ['LineEnd'])).toEqual([6]);
    expect(run(f, ['WordLeft'])).toEqual([3]);
    expect(f.column).toBe(5);
    const accent = new TextField('abe\u0301', 0);
    expect(run(accent, ['LineEnd'])).toEqual([2]);
  });

  it('stay at 0 in an empty or blank field', () => {
    for (const value of ['', '   ']) {
      const f = new TextField(value, value.length);
      expect(run(f, ['LineEnd'])).toEqual([0]);
      expect(run(f, ['WordLeft', 'LineStart'])).toEqual([0, 0]);
    }
    const blank = new TextField('   ', 1);
    expect(run(blank, ['WordRight'])).toEqual([1]);
  });

  it('leave the value as it is', () => {
    const f = new TextField('a b c', 2);
    run(f, ['WordRight', 'WordLeft', 'LineEnd', 'LineStart']);
    expect(f.value).toBe('a b c');
    expect(f.key('Top')).toBe(false);
  });
});
