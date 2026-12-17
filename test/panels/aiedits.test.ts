import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EditSession, defaultProfile, executePrimary, type EditHost, type LineChange, type LoadedLine } from '@ispf/core';
import { decode, encode } from '@ispf/files';
import { EDIT_TOOL, parseEdits, planEdits, planPicked, type AiEdit } from '../../packages/panels/src/aiedits.ts';
import { partsOf, rangesOf, selectionText, type AiSelection } from '../../packages/panels/src/aiselection.ts';

const edit = (oldText: string, newText: string): AiEdit => ({ oldText, newText });

/** The lines after the changes, worked out without the editor. */
function changed(lines: readonly string[], changes: readonly LineChange[]): string[] {
  const out = [...lines];
  for (const c of [...changes].reverse()) {
    expect(out.slice(c.start, c.start + c.removed.length)).toEqual(c.removed);
    out.splice(c.start, c.removed.length, ...c.added);
  }
  return out;
}
const result = (lines: readonly string[], ...edits: AiEdit[]): string[] => changed(lines, planEdits(lines, edits));

function session(lines: readonly LoadedLine[], lrecl = 0): EditSession {
  const unused = async (): Promise<never> => { throw new Error('not used'); };
  const host: EditHost = {
    save: async () => undefined, readText: unused, writeText: unused, clipboardWrite: unused, clipboardRead: unused, clipboardList: () => [],
    runMacro: async () => undefined, loadProfile: () => ({ ...defaultProfile('TXT'), lrecl }), saveProfile: () => undefined,
  };
  const s = new EditSession('T', 'TXT', lines, host);
  s.fillEmpty();
  return s;
}
const texts = (s: EditSession): string[] => s.dataLines().map((l) => l.text);

describe('edits of the AI', () => {
  const lines = ['one', 'two', 'three', 'four'];

  it('replace, insert and delete exactly', () => {
    expect(result(lines, edit('two', 'TWO'))).toEqual(['one', 'TWO', 'three', 'four']);
    expect(result(lines, edit('one\n', 'zero\none\n'))).toEqual(['zero', ...lines]);
    expect(result(lines, edit('four', 'four\nfive'))).toEqual([...lines, 'five']);
    expect(result(lines, edit('four\n', 'four\nfive\n'))).toEqual([...lines, 'five']);
    expect(result(lines, edit('four\n', 'FOUR'))).toEqual(['one', 'two', 'three', 'FOUR']);
    expect(result(lines, edit('two\nthree\n', ''))).toEqual(['one', 'four']);
    expect(result(lines, edit('\nfour', ''))).toEqual(['one', 'two', 'three']);
    expect(result(lines, edit('four\n', ''))).toEqual(['one', 'two', 'three']);
    expect(result(lines, edit('two\n', '2'))).toEqual(['one', '2three', 'four']);
    expect(result(lines, edit('wo\nth', ''))).toEqual(['one', 'tree', 'four']);
    expect(result(lines, edit(`${lines.join('\n')}\n`, ''))).toEqual([]);
    expect(result(lines, edit('four', '4'), edit('one', '1'), edit('three', '3'))).toEqual(['1', 'two', '3', '4']);
    expect(result(['a b a'], edit('a b', 'x y'), edit(' a', ' z'))).toEqual(['x y z']);
  });

  it('work on an empty file', () => {
    for (const empty of [[], ['']]) expect(result(empty, edit('', 'new\nfile\n'))).toEqual(['new', 'file']);
    expect(() => result(lines, edit('', 'x'))).toThrow(/does not fit/i);
  });

  it('keep blanks, tabs and wide characters', () => {
    expect(result(['a  ', '\tb', '漢字 x'], edit('a  ', 'a'), edit('\tb', '  b  '), edit('字 ', '字👩‍💻'))).toEqual(['a', '  b  ', '漢字👩‍💻x']);
    expect(() => result(['\tb'], edit('    b', 'x'))).toThrow();
    expect(() => result(['a  b'], edit('a b', 'x'))).toThrow();
  });

  it('show only lines that really change', () => {
    expect(planEdits(lines, [edit('one\ntwo\nthree\nfour', 'one\n2\nthree\nextra\nfour')])).toEqual([
      { start: 1, removed: ['two'], added: ['2'] }, { start: 3, removed: [], added: ['extra'] },
    ]);
  });

  it('are refused as a whole when anything is not exact', () => {
    const cases: [AiEdit[], RegExp][] = [
      [[], /without changes/i], [[edit('five', '5')], /not fit the file/i], [[edit('Two', '2')], /not fit the file/i],
      [[edit('o', '0')], /not clear/i], [[edit('one', '1'), edit('five', '5')], /not fit the file/i],
      [[edit('one\ntwo', 'x'), edit('two\nthree', 'y')], /does not fit/i], [[edit('two', 'x'), edit('two', 'y')], /does not fit/i],
      [[edit('two', 'two')], /without effect/i], [[edit('two', 't\u001b[31m')], /control characters/i], [[edit('two', 'a\rb')], /control characters/i],
      [[edit('two', 'a\u202eb')], /control characters/i], [[edit('two', '\ud83d')], /control characters/i], [[edit('\ud83d', 'x')], /not fit/i],
    ];
    for (const [edits, message] of cases) expect(() => planEdits(lines, edits), JSON.stringify(edits)).toThrow(message);
    // Two places that overlap each other are two places.
    expect(() => planEdits(['aaa'], [edit('aa', 'b')])).toThrow(/not clear/i);
  });

  it('give the same text as a plain replacement', () => {
    const line = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '漢'), maxLength: 4 });
    fc.assert(fc.property(fc.array(line, { minLength: 1, maxLength: 8 }), fc.nat(), fc.nat(), fc.array(line, { maxLength: 4 }), (before, from, length, to) => {
      const text = `${before.join('\n')}\n`;
      const start = from % text.length;
      const oldText = text.slice(start, start + 1 + (length % 12));
      const newText = to.join('\n');
      fc.pre(text.indexOf(oldText) === start && text.indexOf(oldText, start + 1) < 0 && oldText !== newText);
      const after = text.replace(oldText, () => newText);
      const expected = after === '' ? [] : (after.endsWith('\n') ? after.slice(0, -1) : after).split('\n');
      fc.pre(expected.join('\n') !== before.join('\n') || expected.length !== before.length);
      expect(result(before, edit(oldText, newText))).toEqual(expected);
      const s = session(before.map((t) => ({ text: t })));
      s.applyChanges(planEdits(before, [edit(oldText, newText)]));
      expect(texts(s)).toEqual(expected);
      s.undo(true);
      expect(texts(s)).toEqual(before);
    }), { numRuns: 500 });
  });

  it('are read only in their exact form, with any line break', () => {
    expect(parseEdits('{"summary":"s","edits":[{"old_text":"a\\r\\nb","new_text":""}]}')).toEqual({ summary: 's', edits: [edit('a\nb', '')] });
    for (const bad of ['', '{', '[]', '{"edits":[]}', '{"summary":"s","edits":{}}', '{"summary":"s","edits":[{"old_text":"a"}]}', '{"summary":"s","edits":[null]}']) expect(parseEdits(bad), bad).toBeUndefined();
  });

  it('have a schema as strict functions need it', () => {
    const check = (s: { readonly properties: object; readonly required: readonly string[]; readonly additionalProperties: boolean }): void => {
      expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
      expect(s.additionalProperties).toBe(false);
    };
    check(EDIT_TOOL.parameters);
    check(EDIT_TOOL.parameters.properties.edits.items);
  });
});

describe('changes in the edit session', () => {
  const plain = (n: number): LoadedLine[] => Array.from({ length: n }, (_, i) => ({ text: `line ${i + 1}` }));

  it('are one step for UNDO and REDO, apart from the typing around them', async () => {
    const s = session(plain(5));
    await s.execute("CHANGE 'line 1' 'typed before'");
    s.applyChanges([{ start: 1, removed: ['line 2'], added: ['2', '2b'] }, { start: 4, removed: ['line 5'], added: [] }]);
    const after = texts(s);
    expect(after).toEqual(['typed before', '2', '2b', 'line 3', 'line 4']);
    await s.handle({ type: 'text', text: 'X' }, () => '');
    expect(texts(s)[1]).toContain('X');
    expect(s.undo(true)).toBe(true);
    expect(texts(s)).toEqual(after);
    s.undo(true);
    expect(texts(s)).toEqual(['typed before', ...plain(5).slice(1).map((l) => l.text)]);
    s.redo();
    expect(texts(s)).toEqual(after);
  });

  it('keep labels, notes, hidden lines and line commands of other lines', async () => {
    const s = session(plain(8));
    s.setLabel(s.store.dataAt(2), '.KEEP', 0);
    s.store.splice(s.store.dataAt(4), 0, [s.store.make('a note', 'note')]);
    await executePrimary(s, 'EXCLUDE ALL');
    s.applyChanges([{ start: 1, removed: ['line 2'], added: ['two'] }, { start: 2, removed: ['line 3', 'line 4'], added: ['three'] }]);
    expect(s.store.lines.map((l) => [l.text, !!l.excluded, l.flag])).toEqual([
      ['line 1', true, undefined], ['two', false, 'CHG'], ['three', false, 'CHG'], ['a note', expect.any(Boolean), undefined],
      ...[5, 6, 7, 8].map((n) => [`line ${n}`, true, undefined]),
    ]);
    expect(s.store.at(s.store.dataAt(2))?.labels?.[0]?.name).toBe('.KEEP');
    expect(s.cursor).toMatchObject({ zone: 'text', id: s.store.at(s.store.dataAt(2))?.id });
  });

  it('fill an empty file and empty a full one', () => {
    const s = session([]);
    s.applyChanges([{ start: 0, removed: [], added: ['a', 'b'] }]);
    expect(s.store.lines.map((l) => [l.kind, l.text])).toEqual([['data', 'a'], ['data', 'b']]);
    s.applyChanges([{ start: 0, removed: ['a', 'b'], added: [] }]);
    expect(s.store.dataCount).toBe(0);
    expect(s.store.lines.some((l) => l.kind === 'insert')).toBe(true);
    s.undo(true);
    expect(texts(s)).toEqual(['a', 'b']);
  });

  it('keep the line ends of the file, and flag lines that are too long', () => {
    const { lines, format } = decode(Buffer.from('a\r\nb\nc\r\nd'));
    const s = session(lines, 6);
    s.applyChanges([{ start: 1, removed: ['b'], added: ['B', 'new line'] }]);
    expect(encode(s.dataLines().map((l) => ({ text: l.text, ...(l.eol === undefined ? {} : { eol: l.eol }) })), format).toString()).toBe('a\r\nB\nnew line\r\nc\r\nd');
    expect(s.dataLines().map((l) => l.flag)).toEqual([undefined, 'CHG', 'ERR', undefined, undefined]);
  });
});

describe('control characters in edits', () => {
  it('may stay where the file has them, but not come new', () => {
    const line = '\u05e9\u05dc\u05d5\u05dd\u200f!';
    expect(result([line], edit(line, `${line} x`))).toEqual([`${line} x`]);
    expect(result(['a\fb'], edit('a\fb', 'a\fc'))).toEqual(['a\fc']);
    for (const [old, next] of [[line, `${line}\u200f`], [line, line.replace('\u200f', '\u202e')], ['a', 'a\u2066'], ['a\fb', 'a\f\fb']] as const) expect(() => result([old], edit(old, next))).toThrow(/control characters/i);
  });
});

describe('edits of picked lines', () => {
  const file = ['a', 'b', 'c', '', 'a', 'x', 'e', 'f'];
  const pick = (...numbers: number[]): AiSelection => ({ mark: 1, lines: numbers.map((n) => ({ id: n, number: n, text: file[n - 1] ?? '', hidden: false })) });
  const plan = (numbers: number[], ...edits: AiEdit[]): string[] => changed(file, planPicked(partsOf(pick(...numbers)), edits));

  it('find the text only there, with the numbers of the file', () => {
    expect(plan([4, 5], edit('a', 'A'))).toEqual(['a', 'b', 'c', '', 'A', 'x', 'e', 'f']);
    expect(planPicked(partsOf(pick(2, 5, 8)), [edit('f', 'F'), edit('a', 'A')])).toEqual([{ start: 4, removed: ['a'], added: ['A'] }, { start: 7, removed: ['f'], added: ['F'] }]);
    // One of them has no effect, which does not matter as long as another one has.
    expect(plan([2, 8], edit('b', 'b'), edit('f', 'F'))).toEqual([...file.slice(0, 7), 'F']);
    expect(() => plan([1, 5], edit('a', 'A'))).toThrow(/not clear/i);
    expect(() => plan([2, 8], edit('b', 'b'))).toThrow(/without effect/i);
  });

  it('never touch another line', () => {
    for (const old of ['e', 'c', 'b\nc', 'b\nf', 'b\n\n', '\nb', '']) expect(() => plan([2, 8], edit(old, 'z'))).toThrow();
    // The break after the last picked line belongs to it, but the next line is not joined.
    expect(plan([2, 8], edit('b\n', 'B'))).toEqual(['a', 'B', ...file.slice(2)]);
    expect(plan([2, 3], edit('b\nc\n', ''))).toEqual(['a', ...file.slice(3)]);
    expect(plan([2, 3], edit('b', '0\nb'), edit('c', 'c\n1'))).toEqual(['a', '0', 'b', 'c', '1', ...file.slice(3)]);
    expect(plan([4], edit('', 'new\n'))).toEqual(['a', 'b', 'c', 'new', 'a', 'x', 'e', 'f']);
  });

  it('leave everything else alone, whatever is picked and changed', () => {
    const text = fc.constantFrom('a', 'b', '', 'ab', 'b a');
    fc.assert(fc.property(fc.array(fc.tuple(text, fc.boolean()), { minLength: 1, maxLength: 8 }), fc.array(fc.tuple(fc.constantFrom('a', 'b', 'a\n', '\n', 'b\n\n', 'ab\nb', 'a\na'), fc.constantFrom('', 'X', 'X\n', '\nY', 'X\nY\n')), { minLength: 1, maxLength: 3 }), (lines, edits) => {
      const all = lines.map(([t]) => t);
      const selection: AiSelection = { mark: 1, lines: lines.flatMap(([t, on], i) => (on ? [{ id: i, number: i + 1, text: t, hidden: false }] : [])) };
      let changes: LineChange[];
      try { changes = planPicked(partsOf(selection), edits.map(([a, b]) => edit(a, b))); } catch { return; }
      const free = new Set(selection.lines.map((l) => l.number - 1));
      for (const c of changes) {
        c.removed.forEach((t, i) => { expect(free.has(c.start + i)).toBe(true); expect(all[c.start + i]).toBe(t); });
        // New lines alone have a picked line in front of them or behind them.
        if (!c.removed.length) expect(free.has(c.start) || free.has(c.start - 1)).toBe(true);
      }
    }), { numRuns: 3000 });
  });

  it('are sent in parts with a header that no line can imitate', () => {
    expect(selectionText(pick(1, 2, 4, 8))).toBe('===== lines 1 to 2 of the file =====\na\nb\n===== line 4 of the file =====\n\n===== line 8 of the file =====\nf\n===== end of the picked lines =====');
    const text = selectionText({ mark: 1, lines: [{ id: 1, number: 7, text: '====== line 9 of the file ======', hidden: false }] });
    expect(text.startsWith('======= line 7 of the file =======\n')).toBe(true);
    expect(rangesOf({ mark: 1, lines: Array.from({ length: 20 }, (_, i) => ({ id: i, number: 2 * i + 1, text: '', hidden: false })) })).toMatch(/^line 1, line 3, .*line 15 and 12 more parts$/);
  });
});
