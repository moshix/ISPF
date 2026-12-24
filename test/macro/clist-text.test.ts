import { describe, expect, it } from 'vitest';
import { ClistError } from '../../packages/macro/src/clist/errors.ts';
import { ClistError as ReaderError } from '../../packages/macro/src/clist/reader.ts';
import {
  FlaggedText, MAX_TEXT, isBuiltinFunction, isVariableName, substituteSymbols, type FunctionCall, type SubstitutionHost,
} from '../../packages/macro/src/clist/text.ts';

/** Enough of the functions to test the scan; the real ones are in their own module. */
function call({ name, argument, scanner }: FunctionCall): FlaggedText | string {
  switch (name) {
    case 'STR': return scanner.substitute(argument);
    case 'NRSTR': return scanner.nrstr(argument);
    case 'LENGTH': return String(scanner.substitute(argument).trim().length);
    case 'SYSNSUB': {
      const comma = argument.indexOf(',');
      return scanner.levels(argument.slice(comma + 1), Number(scanner.substitute(argument.slice(0, comma)).toString()));
    }
    case 'SUBSTR': {
      const all = scanner.substitute(argument);
      const comma = all.indexOf(',');
      const [from, to] = all.slice(0, comma).toString().split(':');
      return all.slice(comma + 1).slice(Number(from) - 1, Number(to ?? from));
    }
    default: return `<${name}>`;
  }
}

const host = (values: Record<string, string>): SubstitutionHost => ({ variable: (name) => values[name], call });
const flagged = (text: string, values: Record<string, string> = {}, sysscan?: number): FlaggedText =>
  substituteSymbols(text, host(values), sysscan === undefined ? {} : { sysscan });
const sub = (text: string, values: Record<string, string> = {}, sysscan?: number): string => flagged(text, values, sysscan).toString();
function code(run: () => unknown): number | undefined {
  try { run(); } catch (error) { if (error instanceof ClistError) return error.code; throw error; }
  return 0;
}

describe('CLIST variables', () => {
  it('joins values and text, with a period as the end of a name', () => {
    const v = { D: 'JUNE', P: '1', I: '2' };
    expect(sub('&D.A A&D &D..A &P&I', v)).toBe('JUNEA AJUNE JUNE.A 12');
    expect(sub('&d', v)).toBe('JUNE');
    expect(sub('[&NONE]', v)).toBe('[]');
  });
  it('needs one more period for each level of nesting', () => {
    const v = { P: '&D', D: 'JUNE', DA: 'X' };
    expect(sub('&P.A', v)).toBe('X');
    expect(sub('&P..A', v)).toBe('JUNEA');
  });
  it('scans again until all variables have values', () => {
    expect(sub('(&D+&B)/&D', { A: '50', B: '&C', C: '100', D: '&A' })).toBe('(50+100)/50');
  });
  it('takes one ampersand from && before a name and leaves the name', () => {
    expect(sub('&&LINE&N', { N: '1', LINE1: '430' })).toBe('&LINE1');
    expect(sub('&V', { V: '&LINE1', LINE1: '430' })).toBe('430');
  });
  it('keeps && that is the AND operator', () => {
    expect(sub('&A=1 && &B=2', { A: '1', B: '2' })).toBe('1=1 && 2=2');
    expect(sub('&A&&&B', { A: '1', B: '2' })).toBe('1&&2');
  });
  it('accepts a lone ampersand in data but not in the CLIST', () => {
    expect(code(() => sub('Jack & Jill'))).toBe(900);
    expect(code(() => sub('A&'))).toBe(900);
    expect(code(() => sub('&STR(A & B)'))).toBe(900);
    expect(sub('&V!', { V: 'Jack & Jill &' })).toBe('Jack & Jill &!');
    expect(sub('&STR(&V)', { V: 'Jack & Jill &' })).toBe('Jack & Jill &');
  });
  it('refuses a name that is too long, in the CLIST only', () => {
    const name = 'A'.repeat(253);
    expect(code(() => sub(`&${name}`))).toBe(940);
    expect(sub('&V', { V: `&${name}` })).toBe(`&${name}`);
    expect(sub(`&${'A'.repeat(252)}`, { ['A'.repeat(252)]: 'x' })).toBe('x');
  });
  it('knows valid names', () => {
    expect(isVariableName('_a#$@9')).toBe(true);
    for (const bad of ['', '9A', 'A-B', 'eq', 'é', 'A\n', 'A'.repeat(253)]) expect(isVariableName(bad)).toBe(false);
    expect(isBuiltinFunction('SYSNSUB')).toBe(true);
    expect(isBuiltinFunction('SYSDATE')).toBe(false);
  });
});

describe('CLIST scan limit', () => {
  it('substitutes nothing with SYSSCAN 0', () => {
    expect(sub('Jack & Jill &STR(A)', {}, 0)).toBe('Jack & Jill &STR(A)');
  });
  it('leaves the rest when the scans are used up', () => {
    const v = { A: '&B', B: '&C', C: 'X' };
    expect(sub('&A', v, 1)).toBe('&B');
    expect(sub('&A', v, 2)).toBe('&C');
    expect(sub('&A', v, 3)).toBe('X');
  });
  it('ends with variables that refer to themselves', () => {
    expect(sub('&A', { A: '&A' })).toBe('&A');
    expect(sub('&A', { A: '&A' }, 2147483647)).toBe('&A');
    expect(sub('&A', { A: '&B', B: '&A' })).toBe('&A');
    expect(sub('&A', { A: 'x&A' })).toBe(`${'x'.repeat(16)}&A`);
    // The last scan that is left brings in the value, which then stays as it is.
    expect(sub('&A', { A: '&STR(&A)' })).toBe('&STR(&A)');
    expect(sub('&A', { A: '&SYSNSUB(9,&A)' })).toBe('&SYSNSUB(9,&A)');
  });
  it('counts scans inside an argument against the limit', () => {
    const v = { A: '&B', B: '&C', C: 'X' };
    expect(sub('&STR(&A)', v, 1)).toBe('&B');
    expect(sub('&STR(&A)', v, 2)).toBe('&C');
    expect(sub('&STR(&A)', v, 3)).toBe('X');
    // The first scan is spent on &V, so its argument has one less.
    expect(sub('&V', { ...v, V: '&STR(&A)' }, 3)).toBe('&C');
  });
  it('gives 980 when the text or the work grows without end', () => {
    expect(code(() => sub('&A', { A: '&A&A' }, 25))).toBe(980);
    expect(code(() => sub('&A', { A: `&STR(${'&A'.repeat(100)})` }))).toBe(980);
    expect(code(() => sub('&A', { A: '&STR(&A)' }, 1000))).toBe(980);
    expect(code(() => sub('&STR('.repeat(6000)))).toBe(980);
    // Very many scans of a few characters each.
    expect(code(() => sub('&A', { A: '&STR(&A&A&A)' }, 100))).toBe(980);
  });
  it('limits text in characters, not code units', () => {
    const emoji = '😀'.repeat(MAX_TEXT);
    expect(sub('&V', { V: emoji }) === emoji).toBe(true);
    expect(code(() => sub('&V.x', { V: emoji }))).toBe(980);
    expect(code(() => sub('x'.repeat(MAX_TEXT + 1)))).toBe(980);
    expect(code(() => sub('&V', { V: 'x'.repeat(5 * MAX_TEXT) }))).toBe(980);
  });
  it('works with records longer than the 32756 characters of IBM', () => {
    const v = { IN: 'abcdefghij'.repeat(4000) };
    expect(sub('&IN', v) === v.IN).toBe(true);
    expect(sub('&STR(&IN)', v) === v.IN).toBe(true);
    expect(sub('&SUBSTR(1:80,&IN)', v)).toBe('abcdefghij'.repeat(8));
    expect(sub('&LENGTH(&IN)', v)).toBe('40000');
  });
  it('is fast with many ampersands and calls', () => {
    const start = performance.now();
    expect(sub('&A'.repeat(16000), { A: 'x' }).length).toBe(16000);
    expect(sub('&STR(a)'.repeat(4600)).length).toBe(4600);
    expect(sub('&V', { V: '& '.repeat(16000) }).length).toBe(32000);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('CLIST built-in function calls', () => {
  it('resolves &&NAME in &STR to &NAME and stops', () => {
    expect(sub('&STR(&&SYSOUTLINE&I)', { I: '3', SYSOUTLINE3: 'bad' })).toBe('&SYSOUTLINE3');
  });
  it('makes one scan for &NRSTR', () => {
    expect(sub('&NRSTR(&&TEMP)', { TEMP: 'bad' })).toBe('&&TEMP');
    expect(sub('&NRSTR(&A)', { A: '&B', B: 'bad' })).toBe('&B');
  });
  it('makes the asked number of scans for &SYSNSUB', () => {
    const v = { Y: '30', X: '&Y', Z: '&X', A: '10', F: '&&DATA', L: '2' };
    expect(sub('&SYSNSUB(2,&Z) &SYSNSUB(0,&Z) &SYSNSUB(3,&Z)', v)).toBe('&Y &Z 30');
    expect(sub('&SYSNSUB(1,&&A) &SYSNSUB(&L,&&A)', v)).toBe('&A 10');
    expect(sub('&SYSNSUB(1,&F)', v)).toBe('&&DATA');
    expect(sub('&SYSNSUB(1,&V)', { V: 'a & b &c &STR &&d' })).toBe('a & b &c &STR &&d');
  });
  it('finds the closing parenthesis, or takes the rest', () => {
    expect(sub('&STR((80,60))x')).toBe('(80,60)x');
    expect(sub('&STR((')).toBe('(');
    expect(sub('&STR())')).toBe(')');
    expect(sub('&LENGTH(&STR(a)&STR(bc)) &LENGTH(&NONE)')).toBe('3 0');
    expect(sub('&STR(&V)x', { V: 'a)b' })).toBe('a)bx');
  });
  it('splits an argument after substitution and does not split protected text', () => {
    expect(sub('&SUBSTR(&PART#&STRING)', { 'PART#': '2:8,', STRING: 'ABCDEFGHIJ' })).toBe('BCDEFGH');
    const list = flagged('&STR(a,b),c&STR( ) ');
    expect(list.indexOf(',')).toBe(3);
    expect(list.trim().toString()).toBe('a,b,c ');
  });
  it('protects results but not values', () => {
    const text = flagged('&A&STR(*)', { A: '+' });
    expect([text.isProtected(0), text.isProtected(1)]).toEqual([false, true]);
  });
  it('needs an argument', () => {
    expect(code(() => sub('&LENGTH X'))).toBe(936);
    expect(code(() => sub('&LENGTH (X)'))).toBe(936);
    expect(sub('&length(abc)')).toBe('3');
  });
  it('keeps a function name without an argument when it comes from data', () => {
    const v = { V: 'see &LENGTH for details', F: '&LENGTH' };
    expect(sub('&V', v)).toBe('see &LENGTH for details');
    expect(sub('&STR(&V)', v)).toBe('see &LENGTH for details');
    expect(sub('&F(abc)', v)).toBe('3');
    // &STR(() has no closing parenthesis, so it gives (). Those are protected and start no argument.
    expect(sub('&F&STR(()', v)).toBe('&LENGTH()');
  });
  it('does not end a name with a protected period', () => {
    const v = { P: '&D', D: 'JUNE' };
    expect(sub('&P&STR(.)A', v)).toBe('JUNE.A');
    expect(sub('&P..A', v)).toBe('JUNEA');
  });
  it('lets an exception of the host through', () => {
    const failure = new Error('host');
    const failing: SubstitutionHost = { variable: () => { throw failure; }, call };
    let caught: unknown;
    try { substituteSymbols('&STR(&A)', failing); } catch (error) { caught = error; }
    expect(caught).toBe(failure);
  });
});

describe('CLIST errors', () => {
  it('get a line once', () => {
    expect(ReaderError).toBe(ClistError);
    const error = new ClistError(900, 0, 'Bad');
    expect([error.at(7).code, error.at(7).line, error.at(7).message]).toEqual([900, 7, 'Line 7: Bad']);
    const placed = error.at(7);
    expect(placed.at(9)).toBe(placed);
  });
});

describe('CLIST text', () => {
  it('strips blanks and tabs that are not protected', () => {
    expect(FlaggedText.source('\t a\tb \t').trim().toString()).toBe('a\tb');
    expect(flagged('\t&STR(\ta )\t').trim().toString()).toBe('\ta ');
  });
  it('changes to upper case and keeps the flags', () => {
    const text = flagged('aß&STR(ß+)é😀').toUpperCase();
    expect(text.toString()).toBe('ASSSS+É😀');
    expect(text.length).toBe(8);
    expect(Array.from({ length: 8 }, (_, i) => text.isProtected(i))).toEqual([false, false, false, true, true, true, false, false]);
  });
  it('counts characters outside the BMP as one', () => {
    expect(sub('&LENGTH(&V)', { V: '😀é漢𝒳' })).toBe('4');
    expect(sub('&SUBSTR(2:3,&V)', { V: '😀😁😂' })).toBe('😁😂');
  });
  it('does not touch literal text', () => {
    const text = FlaggedText.literal(' &A && (b) ');
    expect(substituteSymbols(text, host({ A: 'bad' })).trim().toString()).toBe(' &A && (b) ');
  });
});
