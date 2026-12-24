import { describe, expect, it } from 'vitest';
import { ClistError, locate, rawFrom, readClist, type LogicalLine } from '../../packages/macro/src/clist/reader.ts';

const read = (...lines: string[]): readonly LogicalLine[] => readClist(lines.join('\n')).logical;
const texts = (...lines: string[]): string[] => read(...lines).map((l) => l.text);
function one(...lines: string[]): LogicalLine {
  const [first, ...rest] = read(...lines);
  if (!first || rest.length) throw new Error('expected one logical line');
  return first;
}
/** What WRITE shows, before the one blank after the name is dropped. */
const afterWrite = (l: LogicalLine): string => rawFrom(l, l.text.indexOf('WRITE') + 5);

describe('lines', () => {
  it('accepts LF, CR LF and CR, with or without a last line end', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      expect(readClist(['A', 'B'].join(end)).lines).toEqual(['A', 'B']);
      expect(readClist(['A', 'B', ''].join(end)).lines).toEqual(['A', 'B']);
    }
  });
  it('reads an empty source', () => {
    expect(readClist('')).toEqual({ lines: [], logical: [] });
  });
  it('drops a byte order mark and keeps other Unicode text', () => {
    expect(readClist('\uFEFFWRITE 你好 😀 \u2028x\u3000').logical.map((l) => l.text)).toEqual(['WRITE 你好 😀 \u2028x\u3000']);
  });
  it('gives the kind and the line numbers', () => {
    const got = read('/* A */', '', 'SET X = +', '  1', 'L1:', '  \t');
    expect(got.map((l) => [l.kind, l.line, l.lastLine])).toEqual([
      ['comment', 1, 1], ['blank', 2, 2], ['statement', 3, 4], ['label', 5, 5], ['blank', 6, 6],
    ]);
  });
  it('does not remove line numbers', () => {
    expect(one('00000010SET X = 1').text).toBe('00000010SET X = 1');
  });
});

describe('continuation', () => {
  it('drops the next leading blanks after + and keeps them after -', () => {
    expect(texts('SET X = ABC+', '    DEF', 'SET Y = ABC-', '  DEF')).toEqual(['SET X = ABCDEF', 'SET Y = ABC  DEF']);
  });
  it('keeps the blanks before the sign and ignores those after it', () => {
    expect(one('shr +  \t', '\t reuse').text).toBe('shr reuse');
  });
  it('removes only one sign', () => {
    expect(one('A --', 'B').text).toBe('A -B');
  });
  it('ends at a blank line, unless that is continued', () => {
    expect(texts('A +', '', 'B')).toEqual(['A ', 'B']);
    expect(texts('A +', '  +', 'B')).toEqual(['A B']);
  });
  it('needs the sign after a closed comment', () => {
    expect(one('IF &A = 1 THEN /* why */ +', '  WRITE X').text).toBe('IF &A = 1 THEN  WRITE X');
    expect(texts('SET X = 1 + /* why */', 'B')).toEqual(['SET X = 1 + ', 'B']);
    expect(texts('SET X = 1 /* why +', 'B')).toEqual(['SET X = 1 ', 'B']);
  });
  it('takes a sign in &STR as data', () => {
    expect(texts('SET X = &STR(-)', 'B')).toEqual(['SET X = &STR(-)', 'B']);
  });
  it('rejects a continued last line', () => {
    const error = (() => { try { readClist('A\nB +\n'); } catch (e) { return e; } return undefined; })();
    expect(error).toBeInstanceOf(ClistError);
    expect(error).toMatchObject({ code: undefined, line: 2 });
    expect(() => readClist('A +\n\n')).not.toThrow();
  });
});

describe('comments', () => {
  it('removes them before, inside and after a statement', () => {
    expect(one('/* C1 */ SET X = 1 /* C2 */ + /* C3 */ 2 /* TAIL').text).toBe(' SET X = 1  +  2 ');
  });
  it('keeps two words apart', () => {
    expect(one('DO/* a *//* b */WHILE').text).toBe('DO WHILE');
    expect(one('shr/* a */+', 'reuse').text).toBe('shrreuse');
    expect(one('A+', '/* a */B').text).toBe('AB');
  });
  it('does not close /*/ with itself', () => {
    expect(one('A /*/ B */ C').text).toBe('A  C');
  });
  it('does not start one in &STR or &NRSTR', () => {
    for (const s of ['SET S = &STR(/*)', 'SET S = &nrstr((a) /* b */)', 'SET S = &STR((/*']) expect(one(s).text).toBe(s);
    expect(one('SET S = &STR(/*) /* c */').text).toBe('SET S = &STR(/*) ');
    expect(one('SET S = &STR(A +', ' /* B */) /* c */').text).toBe('SET S = &STR(A /* B */) ');
  });
  it('does not carry an open &STR to the next statement', () => {
    expect(texts('SET S = &STR((', 'A /* c */')).toEqual(['SET S = &STR((', 'A ']);
  });
  it('starts one in quotes, in other functions and after &&STR(', () => {
    expect(one("FIND '/*XXX'").text).toBe("FIND '");
    expect(one('X &LENGTH(A/* c */)').text).toBe('X &LENGTH(A )');
    expect(one('X &&STR(/* c */ A)').text).toBe('X &&STR( A)');
    expect(one('X &&&STR(/* c */ A)').text).toBe('X &&&STR(/* c */ A)');
  });
});

describe('labels', () => {
  it('finds a label and the text after it', () => {
    const l = one('  b_2#: WRITE HERE');
    expect(l.label).toEqual({ name: 'B_2#', position: { line: 1, column: 3 }, tooLong: false });
    expect(l.text.slice(l.body)).toBe('WRITE HERE');
  });
  it('finds a label that is continued or follows a comment', () => {
    const l = one('/* c */ L1: +', '   SET X = 1');
    expect(l.label).toMatchObject({ name: 'L1', position: { line: 1, column: 9 } });
    expect(l.text.slice(l.body)).toBe('SET X = 1');
  });
  it('leaves a label alone on its line to the parser', () => {
    expect(read('L1: /* c */', 'SET X = 1').map((l) => [l.kind, l.label?.name])).toEqual([['label', 'L1'], ['statement', undefined]]);
  });
  it('does not take other text for a label', () => {
    for (const s of ['L1 : A', '1A: B', '&L: A', 'SET X = A:B', ': A']) expect(one(s)).toMatchObject({ label: undefined, body: 0 });
  });
  it('marks a name of more than 31 characters', () => {
    expect(one(`${'A'.repeat(31)}: X`).label?.tooLong).toBe(false);
    expect(one(`${'A'.repeat(32)}: X`).label?.tooLong).toBe(true);
  });
});

describe('positions and raw text', () => {
  it('locates text behind comments and continuations', () => {
    const l = one('SET /* c */ X = +', '    &Y');
    expect(locate(l, l.text.indexOf('X'))).toEqual({ line: 1, column: 13 });
    expect(locate(l, l.text.indexOf('&Y'))).toEqual({ line: 2, column: 5 });
    expect(locate(l, l.text.length)).toEqual({ line: 2, column: 7 });
  });
  it('locates a line without text', () => {
    expect(locate(one('/* c */'), 0)).toEqual({ line: 1, column: 1 });
  });
  it('gives WRITE its comments', () => {
    expect(afterWrite(one('WRITE A /* b */ C'))).toBe(' A /* b */ C');
    expect(afterWrite(one('IF /* x */ &A THEN WRITE A /* b'))).toBe(' A /* b');
    for (const rest of ['/* b */', '/* b */C', '/* b */ C', '']) expect(afterWrite(one(`WRITE${rest}`))).toBe(rest);
    expect(afterWrite(one('/* x */ L: /* y */ WRITE A /* b */ +', '  C /* d */'))).toBe(' A /* b */ C /* d */');
  });
  it('continues after a comment that a blank stands for', () => {
    const l = one('A/* b */C');
    expect([rawFrom(l, 0), rawFrom(l, 1), rawFrom(l, 2)]).toEqual(['A/* b */C', '/* b */C', 'C']);
  });
});
