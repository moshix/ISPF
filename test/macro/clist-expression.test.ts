import { describe, expect, it } from 'vitest';
import { ClistError } from '../../packages/macro/src/clist/errors.ts';
import { MAX_NUMBER, evaluateCondition, evaluateNumber, evaluateSet, evaluateTest, matchesWhen } from '../../packages/macro/src/clist/expression.ts';
import { callFunction, type FunctionServices, type SysdsnResult } from '../../packages/macro/src/clist/functions.ts';
import { FlaggedText, substituteSymbols } from '../../packages/macro/src/clist/text.ts';

type Values = Record<string, string>;
interface Options { readonly asis?: boolean; readonly sysscan?: number; readonly sysdsn?: (name: string) => SysdsnResult }

/** Substitutes as the interpreter does, and folds the result under CONTROL CAPS. */
function prepare(text: string, values: Values = {}, options: Options = {}): FlaggedText {
  const services: FunctionServices = { caps: !options.asis, sysdsn: options.sysdsn ?? (() => 'DATASET NOT FOUND') };
  const host = { variable: (name: string) => values[name], call: (call: Parameters<typeof callFunction>[0]) => callFunction(call, services) };
  const result = substituteSymbols(text, host, options.sysscan === undefined ? {} : { sysscan: options.sysscan });
  return options.asis ? result : result.toUpperCase();
}
const set = (text: string, values?: Values, options?: Options): string => evaluateSet(prepare(text, values, options));
const write = (text: string, values?: Values, options?: Options): string => prepare(text, values, options).toString();
const cond = (text: string, values?: Values, options?: Options): boolean => evaluateCondition(prepare(text, values, options));
const num = (text: string, values?: Values): number => evaluateNumber(prepare(text, values), 500);
const when = (test: string, clause: string, values?: Values): boolean => matchesWhen(evaluateTest(prepare(test, values)), prepare(clause, values));
function code(run: () => unknown): number | undefined {
  try { run(); } catch (error) { if (error instanceof ClistError) return error.code; throw error; }
  return 0;
}

/** Runs only SET, WRITE and CONTROL ASIS, enough for the conformance tests of the specification. */
function run(...lines: string[]): string[] {
  const values: Values = {};
  const out: string[] = [];
  let asis = false;
  for (const line of lines) {
    const [, name, value] = /^SET &?(\w+) ?= ?(.*)$/.exec(line) ?? [];
    if (line === 'CONTROL ASIS') asis = true;
    else if (name !== undefined && value !== undefined) values[name] = set(value, values, { asis });
    else if (line.startsWith('WRITE ')) out.push(write(line.slice(6), values, { asis }));
    else throw new Error(`Not supported in this test: ${line}`);
  }
  return out;
}

function reason(run: () => unknown): string {
  try { run(); } catch (error) { if (error instanceof ClistError) return error.reason; throw error; }
  return '';
}

describe('CLIST conformance tests (specification 18.1)', () => {
  it.each<[number, string[], string]>([
    [1, ['SET X = 4+5*8/2', 'WRITE &X'], '24'],
    [2, ['SET X = ((1+4)*2+4)/2', 'WRITE &X'], '7'],
    [3, ['SET X = 10*7//4', 'WRITE &X'], '30'],
    [4, ['SET X = 2**-3', 'WRITE &X'], '1'],
    [5, ['SET X = 7/2', 'SET Y = -7/2', 'SET Z = -7//2', 'WRITE &X &Y &Z'], '3 -3 -1'],
    [6, ['SET NAME=john', 'WRITE Hello &NAME'], 'HELLO JOHN'],
    [7, ['CONTROL ASIS', 'SET NAME=john', 'WRITE Hello &NAME'], 'Hello john'],
    [8, ['CONTROL ASIS', 'WRITE &SYSCAPS(abc) &SYSLC(DEF)'], 'ABC def'],
    [9, ['SET D = JUNE', 'WRITE &D.A A&D &D..A'], 'JUNEA AJUNE JUNE.A'],
    [10, ['SET LINE1=430', 'SET N=1', 'SET V=&&LINE&N', 'SET DATA=&V', 'WRITE &DATA'], '430'],
    [11, ['SET A = 50', 'SET B = &&C', 'SET C = &A+50', 'SET D = &&A', 'SET X = (&D+&B)/&D', 'WRITE &X'], '3'],
    [12, ['SET Y = 30', 'SET X = &&Y', 'SET Z = &&X', 'WRITE &SYSNSUB(2,&Z) &SYSNSUB(0,&Z) &SYSNSUB(3,&Z)'], '&Y &Z 30'],
    [13, ['SET F = &NRSTR(&&DATA)', 'WRITE &SYSNSUB(1,&F)'], '&&DATA'],
    [14, ['SET D=&STR(2*4)', 'SET S=&D', 'SET T=&STR(&D)', 'WRITE &S &T'], '8 2*4'],
    [17, ['SET X=ABC', 'WRITE &LENGTH(1+1+9) &LENGTH(&STR(1+1+9)) &LENGTH(&X) &LENGTH(&NONE)'], '2 5 3 0'],
    [18, ['SET N=0012', 'WRITE &LENGTH(&STR(&N)) &LENGTH(0012) &LENGTH(&STR(0012))'], '2 2 4'],
    [19, ['SET A=DOGSCATSSEALS', 'WRITE &SUBSTR(5:8,&A) &SUBSTR(3,&A)'], 'CATS G'],
    [23, ['SET B=&STR( )', 'SET T=THIS IS A TEST', 'WRITE &SYSINDEX(&B,&T) &SYSINDEX(IS,&T,4) &SYSINDEX(ZZ,&T)'], '5 6 0'],
    [24, ['SET A=&STR(,)', 'SET T=&STR((80,60))', 'WRITE &SYSINDEX(&STR(&A),&STR(&T))'], '4'],
    [25, ['WRITE &DATATYPE(1234) &DATATYPE(3*2/4) &DATATYPE(12.34) &DATATYPE(ABC)'], 'NUM NUM CHAR CHAR'],
    [26, ['SET F=4', 'SET S=3', 'WRITE &F + &S = &EVAL(&F+&S)'], '4 + 3 = 7'],
  ])('%i', (_number, lines, expected) => { expect(run(...lines)).toEqual([expected]); });

  it.each<[number, number, string[]]>([
    [16, 900, ['WRITE Jack & Jill']],
    [20, 932, ['SET A=AB', 'WRITE &SUBSTR(1:3,&A)']],
    [21, 920, ['SET A=AB', 'WRITE &SUBSTR(0:1,&A)']],
    [22, 916, ['SET A=AB', 'WRITE &SUBSTR(X,&A)']],
    [27, 852, ['SET X = ABC+1']],
    [28, 864, ['SET X = 1/0']],
    [29, 832, ['SET X = 2147483647+1']],
    [30, 872, ['SET X = 2147483648+1']],
    [31, 808, ['SET X = 1=1']],
  ])('%i ends with %i', (_number, expected, lines) => { expect(code(() => run(...lines))).toBe(expected); });

  it('15: no substitution with &SYSSCAN 0', () => {
    expect(write('Jack & Jill', {}, { asis: true, sysscan: 0 })).toBe('Jack & Jill');
  });

  it('33 to 36, 40, 41: conditions', () => {
    expect(cond('&A = ', { A: '' })).toBe(true);
    expect(cond('&A = YES', { A: '' })).toBe(false);
    expect(cond('&A GT 3 AND (&A LT 5 OR &A EQ 5)', { A: '5' })).toBe(true);
    expect(cond('10 > 9')).toBe(true);
    expect(cond('010 = 10')).toBe(true);
    expect(cond('&A ¬= 1', { A: '1' })).toBe(false);
    expect(cond('&I<8', { I: '8' })).toBe(false);
    expect(cond('&N>=0', { N: '1' })).toBe(true);
  });

  it('42 to 44: numbers of DO, and SELECT', () => {
    expect(code(() => evaluateNumber(prepare('A'), 502))).toBe(502);
    expect(when('(&M)', '1:3', { M: '5' })).toBe(false);
    expect(when('(&M)', '4:6 | 12', { M: '5' })).toBe(true);
    expect(cond('&R = 1', { R: '1' })).toBe(true);
  });
});

describe('CLIST values', () => {
  it('goes from left to right, with // before *', () => {
    expect(set('2**3**2')).toBe('64');
    expect(set('10*7//4')).toBe('30');
    expect(set('100//7//2')).toBe('0');
    expect(set('-2**2')).toBe('4');
    expect(set('0-2**2')).toBe('-4');
    expect(set('2**-3**2')).toBe('1');
    expect(set('20-5-3')).toBe('12');
    expect(set('(4+5)*8/2')).toBe('36');
  });

  it('takes signs before numbers and parentheses', () => {
    expect(set('5 - -3')).toBe('8');
    expect(set('-(1+2)')).toBe('-3');
    expect(set('+5')).toBe('5');
    expect(set('-0')).toBe('0');
    expect(set('-1*0')).toBe('0');
    expect(set('-0012')).toBe('-12');
    expect(set('&NONE+1')).toBe('1');
  });

  it('takes protected digits and signs as numbers', () => {
    expect(set('&EVAL(2-7)+1')).toBe('-4');
    expect(set('10-&EVAL(2-7)')).toBe('15');
    expect(set('3 * &LENGTH(&S)', { S: 'ABC' })).toBe('9');
    expect(set('&STR(+5)+1')).toBe('6');
  });

  it('keeps data', () => {
    expect(set('  THIS  IS A TEST ')).toBe('THIS  IS A TEST');
    expect(set('SALT AND PEPPER OR NE')).toBe('SALT AND PEPPER OR NE');
    expect(set('A && B | C')).toBe('A && B | C');
    expect(set('&STR( --> )')).toBe(' --> ');
    expect(set('12.34')).toBe('12.34');
    expect(set('')).toBe('');
    expect(set('&NONE')).toBe('');
    expect(set('10:30')).toBe('10:30');
  });

  it('drops leading zeros only when nothing is protected', () => {
    expect(set('0012')).toBe('12');
    expect(set('000')).toBe('0');
    expect(set('&STR(0012)')).toBe('0012');
    expect(set('&STR(0)012')).toBe('0012');
    expect(set('00AB')).toBe('00AB');
  });

  it('evaluates parentheses around one number and keeps all others', () => {
    expect(set('(5)')).toBe('5');
    expect(set('( ( 005 ) )')).toBe('5');
    expect(set('(&LENGTH(ABC))')).toBe('3');
    expect(set('(ABC)')).toBe('(ABC)');
    expect(set('A(B)')).toBe('A(B)');
    expect(set(')')).toBe(')');
    expect(set('()')).toBe('()');
    expect(set('(5')).toBe('(5');
    expect(set('(1 2)')).toBe('(1 2)');
  });

  it('respects the range of numbers', () => {
    expect(set('2147483647')).toBe('2147483647');
    expect(set('-2147483647')).toBe('-2147483647');
    expect(set('-2147483647+2147483647')).toBe('0');
    expect(set('46341*46340')).toBe('2147441940');
    expect(set('2**30')).toBe('1073741824');
    expect(set('(-2)**3')).toBe('-8');
    expect(set('(-1)**2147483647')).toBe('-1');
    expect(set('0**0')).toBe('1');
    expect(set('0**5')).toBe('0');
    for (const text of ['-2147483648', '1+99999999999999999999', '&STR(2147483648)+1', '(9007199254740993)*1', '&EVAL(5551234567)']) expect(code(() => set(text))).toBe(872);
    for (const text of ['-2147483647-1', '46341*46341', '2**31', '2147483647**2147483647', '2147483647+1-1']) expect(code(() => set(text))).toBe(832);
    expect(set('&STR(5551234567)')).toBe('5551234567');
    expect(set(`${'0'.repeat(30)}7`)).toBe('7');
  });

  it('assigns and measures integers of any size', () => {
    const v = { P: '5551234567' };
    expect(set('&P', v)).toBe('5551234567');
    expect(set('2147483648')).toBe('2147483648');
    expect(set('005551234567')).toBe('5551234567');
    expect(set('&STR(005551234567)')).toBe('005551234567');
    expect(set('(9007199254740993)')).toBe('9007199254740993');
    expect(write('&LENGTH(&P)', v)).toBe('10');
    expect(code(() => set('&P+1', v))).toBe(872);
    expect(code(() => set('-&P', v))).toBe(872);
    expect(code(() => num('&P', v))).toBe(872);
    expect(code(() => write('&SUBSTR(&P,ABC)', v))).toBe(916);
  });

  it('gives the code of the operator for character data', () => {
    expect(code(() => set('ABC+1'))).toBe(852);
    expect(code(() => set('DATA-SET'))).toBe(856);
    expect(code(() => set('2*A'))).toBe(860);
    expect(code(() => set('A/2'))).toBe(864);
    expect(code(() => set('5//0'))).toBe(864);
    expect(code(() => set('-ABC'))).toBe(868);
    expect(code(() => set('12.34+1'))).toBe(852);
  });

  it('reports malformed expressions', () => {
    expect(code(() => set('5+'))).toBe(816);
    expect(code(() => set('5(3)+1'))).toBe(800);
    expect(code(() => set('5+*3'))).toBe(804);
    expect(code(() => set('(5+3'))).toBe(820);
    expect(code(() => set('5+3)'))).toBe(820);
    expect(code(() => set('()+3'))).toBe(852);
    expect(code(() => set('3*()'))).toBe(860);
    expect(code(() => set('-()'))).toBe(868);
    expect(code(() => num('()'))).toBe(500);
    expect(code(() => set('A<5'))).toBe(808);
  });

  it('names the operator as written and mentions &STR', () => {
    expect(reason(() => set('SMITH-JONES'))).toBe('"SMITH" is not a number, but the operator - needs one; use &STR() if the operator is data');
    expect(reason(() => set('()+3'))).toBe('A number is missing, but the operator + needs one; use &STR() if the operator is data');
    expect(reason(() => set('-ABC'))).toBe('"ABC" is not a number, but the operator - needs one; use &STR() if the operator is data');
    expect(reason(() => set('5+'))).toBe('The expression ends with the operator +; use &STR() if the operator is data');
    expect(reason(() => set('5+*3'))).toBe('There is no operand before the operator *; use &STR() if the operator is data');
    expect(reason(() => cond('1=1 AND'))).toContain('ends with the operator AND;');
    expect(reason(() => cond('1+ NG 2'))).toContain('before the operator NG;');
    expect(reason(() => cond('1+ ^> 2'))).toContain('before the operator ^>;');
    expect(reason(() => cond('1=1 && 5'))).toBe('Both sides of && must be comparisons');
    expect(reason(() => cond('1=1 or 5', {}, { asis: true }))).toBe('Both sides of or must be comparisons');
    expect(reason(() => num('ABC'))).toBe('"ABC" is not a number');
  });

  it('does not depend on the depth or length of an expression', () => {
    expect(set(`${'('.repeat(100_000)}1+1${')'.repeat(100_000)}`)).toBe('2');
    expect(set(`${'('.repeat(100_000)}1${')'.repeat(100_000)}`)).toBe('1');
    expect(set(`0${'+1'.repeat(100_000)}`)).toBe('100000');
    expect(set(`${'-'.repeat(100_000)}1`)).toBe('1');
  });

  it('gives numbers for TO, BY and CODE', () => {
    expect(num('&A*2', { A: '4' })).toBe(8);
    expect(num('-1')).toBe(-1);
    expect(Object.is(num('-0'), 0)).toBe(true);
    expect(num(String(MAX_NUMBER))).toBe(MAX_NUMBER);
    expect(code(() => num('ABC'))).toBe(500);
    expect(code(() => num(''))).toBe(500);
    expect(code(() => num('A+1'))).toBe(852);
    expect(code(() => num('99999999999'))).toBe(872);
  });
});

describe('CLIST conditions', () => {
  it('knows all spellings of the operators', () => {
    for (const op of ['=', 'EQ', 'eq', '<=', 'LE', '¬>', '^>', 'NG', '>=', 'GE', '¬<', '^<', 'NL']) expect(cond(`5 ${op} 5`), op).toBe(true);
    for (const op of ['¬=', '^=', 'NE', '<', 'LT', '>', 'GT']) expect(cond(`5 ${op} 5`), op).toBe(false);
    for (const op of ['¬=', 'NE', '<', 'LT', '<=', 'LE', '¬>', 'NG']) expect(cond(`4 ${op} 5`), op).toBe(true);
    for (const op of ['¬=', 'NE', '>', 'GT', '>=', 'GE', '¬<', 'NL']) expect(cond(`5 ${op} 4`), op).toBe(true);
  });

  it('does AND before OR', () => {
    expect(cond('1=1 OR 1=1 AND 1=2')).toBe(true);
    expect(cond('(1=1 | 1=1) && 1=2')).toBe(false);
    expect(cond('(1=1)AND(2=2)')).toBe(true);
    expect(cond('1+1=2 AND 7-2 GT 4')).toBe(true);
  });

  it('compares characters when a side is not a number', () => {
    expect(cond('ABC < ABD')).toBe(true);
    expect(cond('AB < ABC')).toBe(true);
    expect(cond('010 = A')).toBe(false);
    expect(cond('10 < 9A')).toBe(true);
    expect(cond('JOHN SMITH = JOHN SMITH')).toBe(true);
    expect(cond('ORANGE = ORANGE')).toBe(true);
    expect(cond('a < B', {}, { asis: true })).toBe(false);
  });

  it('compares in code point order', () => {
    expect(cond('\u{1F600} > \uFF21')).toBe(true);
    expect(cond('\u{1F600} > \u{1F601}')).toBe(false);
  });

  it('compares integers of any size as numbers, protected or not', () => {
    expect(cond('&LENGTH(ABCDEFGHIJ) > 9')).toBe(true);
    expect(cond('&STR(5551234567) = &STR(5551234567)')).toBe(true);
    expect(cond('&STR(5551234567) = &STR(5551234568)')).toBe(false);
    expect(cond('5551234567 = 1')).toBe(false);
    expect(cond('&P = ', { P: '5551234567' })).toBe(false);
    expect(cond('9999999999 < 10000000000')).toBe(true);
    expect(cond('&STR(05551234567) = &STR(5551234567)')).toBe(true);
    expect(cond('9007199254740993 > 9007199254740992')).toBe(true);
    expect(cond('&STR(-10000000000) < &STR(-9999999999)')).toBe(true);
    expect(cond('&STR(-10000000000) < 5')).toBe(true);
    expect(cond('5 > &STR(-10000000000)')).toBe(true);
    expect(cond('&STR(+5551234567) = 5551234567')).toBe(true);
    expect(cond('&STR(-0) = 0')).toBe(true);
    expect(cond('&STR(-000) < 0')).toBe(false);
    expect(code(() => cond('-5551234567 = 1'))).toBe(872);
    const zeros = '0'.repeat(200_000);
    expect(cond('&A = &B', { A: `${zeros}5`, B: `${zeros}${zeros}5` })).toBe(true);
  });

  it('takes operators in &STR as data', () => {
    expect(cond('&STR(&D) = &STR(06/09/01)', { D: '06/09/01' })).toBe(true);
    expect(cond('&STR(A AND B) = &STR(A AND B)')).toBe(true);
    expect(cond('&STR(OR) = &STR(OR)')).toBe(true);
    expect(cond('&STR( ) = ')).toBe(false);
  });

  it('takes a missing operand as null', () => {
    expect(cond('= YES')).toBe(false);
    expect(cond('=')).toBe(true);
    expect(cond('&A ¬= AND &B =', { A: 'X' })).toBe(true);
    expect(cond('(&A = ) OR (= &A)', { A: 'X' })).toBe(false);
    expect(cond('(&A) = YES')).toBe(false);
    expect(cond('(&A) = ')).toBe(true);
    expect(code(() => cond('()'))).toBe(844);
  });

  it('evaluates both sides of AND and OR', () => {
    expect(code(() => cond('1=2 AND 1/0=1'))).toBe(864);
    expect(code(() => cond('1=1 OR 1/0=1'))).toBe(864);
  });

  it('takes a condition from a variable and folds case', () => {
    expect(cond('&C', { C: '&A = 5', A: '5' })).toBe(true);
    expect(cond('&REC = yes', { REC: 'Yes' })).toBe(true);
    expect(cond('&REC = yes', { REC: 'Yes' }, { asis: true })).toBe(false);
  });

  it('reports what is not a condition', () => {
    expect(code(() => cond(''))).toBe(844);
    expect(code(() => cond('5+5'))).toBe(844);
    expect(code(() => cond('1=1 AND 5'))).toBe(844);
    expect(code(() => cond('1=1 AND'))).toBe(816);
    expect(code(() => cond('AND 1=1'))).toBe(804);
    expect(code(() => cond('1=1=1'))).toBe(828);
    expect(code(() => cond('(1=1)+1=2'))).toBe(820);
  });

  it('matches WHEN clauses', () => {
    expect(when('5', '3 | 7 | 4:6')).toBe(true);
    expect(when('5', '3 OR 7 OR 5')).toBe(true);
    expect(when('5', '9 | &A + &Z', { A: '2', Z: '3' })).toBe(true);
    expect(when('2+3', '(1+4)')).toBe(true);
    expect(when('10', '1:9')).toBe(false);
    expect(when('(ABC)', 'ABC')).toBe(true);
    expect(when('B', 'A:C')).toBe(true);
    expect(when('5', '-5:-1 | 5')).toBe(true);
    expect(when('5', '3 |')).toBe(false);
    expect(when('3', '3 |')).toBe(true);
    expect(when('2A', '1:3')).toBe(false);
    expect(when('2A', '1:3 | 2A')).toBe(true);
    expect(when('2', 'A:C')).toBe(false);
    expect(when('(&M)', '1:3')).toBe(false);
    expect(when('(&M)', '&M')).toBe(true);
    expect(when('&P', '5551234560:5551234569', { P: '5551234567' })).toBe(true);
    expect(when('&P', '1:3', { P: '5551234567' })).toBe(false);
    expect(code(() => when('5', '(1|2)'))).toBe(844);
    expect(reason(() => when('5', '(1|2)'))).toContain('cannot stand inside parentheses');
    expect(code(() => when('5', '(1:9)'))).toBe(820);
    expect(reason(() => when('5', '(1:9)'))).toContain('cannot stand inside parentheses');
    expect(code(() => when('5', '1:2:3'))).toBe(820);
    expect(code(() => when('5', '1:'))).toBe(820);
    expect(code(() => when('5', '&A > 3', { A: '5' }))).toBe(808);
  });
});

describe('CLIST built-in functions', () => {
  it('&SUBSTR divides after substitution and keeps later commas', () => {
    expect(write('&SUBSTR(&PART#&STRING)', { 'PART#': '2:8,', STRING: 'ABCDEFGHIJ' })).toBe('BCDEFGH');
    expect(write('&SUBSTR(1:3,A,B)')).toBe('A,B');
    expect(write('&SUBSTR(1:3, ABC)')).toBe(' AB');
    expect(write('&SUBSTR(1:2,&D)', { D: '2*4' })).toBe('2*');
    expect(write('&SUBSTR(1:&LENGTH(&STR(&D)),&D)', { D: '2*4' })).toBe('2*4');
    expect(write('&SYSCSUBSTR(1+1,ABC)')).toBe('B');
    expect(write('&SUBSTR(2,\u{1F600}\u{1F601})')).toBe('\u{1F601}');
  });

  it('&SUBSTR reports positions that are not valid', () => {
    const fails = (text: string): number | undefined => code(() => write(text));
    expect(fails('&SUBSTR(3:2,ABC)')).toBe(912);
    expect(fails('&SUBSTR(2:X,ABC)')).toBe(916);
    expect(fails('&SUBSTR(A+1,ABC)')).toBe(916);
    expect(fails('&SUBSTR(0,ABC)')).toBe(920);
    expect(fails('&SUBSTR(-2:-1,ABC)')).toBe(920);
    expect(fails('&SUBSTR(ABC)')).toBe(924);
    expect(fails('&SUBSTR(,ABC)')).toBe(924);
    expect(fails('&SUBSTR(1:,ABC)')).toBe(924);
    expect(fails('&SUBSTR(4,ABC)')).toBe(932);
    expect(fails('&SUBSTR(1,)')).toBe(932);
  });

  it('&SYSINDEX', () => {
    const v = { X: 'DOG', Y: 'CATDOGSDOG', Z: '2' };
    expect(write('&SYSINDEX(&X,&Y) &SYSINDEX(&X,&Y,&Z) &SYSINDEX(&X,&Y,3+&Z) &SYSINDEX(&X,&Y,9) &SYSINDEX(&X,&Y,0)', v)).toBe('4 4 8 0 4');
    expect(write('&SYSINDEX(is full,the car is full)')).toBe('9');
    expect(write('&SYSINDEX(&STR(&A),&STR(&T))', { A: ')', T: '(80,60)' })).toBe('7');
    expect(write('&SYSINDEX(AAB,AAAAB) &SYSINDEX(ABABC,ABABABC) &SYSINDEX(,ABC) &SYSINDEX(A,)')).toBe('3 3 0 0');
    expect(write('&SYSINDEX(B,\u{1F600}B)')).toBe('2');
    expect(code(() => write('&SYSINDEX(ABC)'))).toBe(708);
    expect(code(() => write('&SYSINDEX(A,B,X)'))).toBe(712);
    expect(code(() => write('&SYSINDEX(A,B,-1)'))).toBe(712);
  });

  it('&SYSINDEX ignores case only under CONTROL CAPS, and gives positions of the string as given', () => {
    expect(write('&SYSINDEX(dog,&R)', { R: 'My Dog' })).toBe('4');
    expect(write('&SYSINDEX(dog,&R)', { R: 'My Dog' }, { asis: true })).toBe('0');
    expect(write('&SYSINDEX(x,&R)', { R: 'ßX' })).toBe('2');
    expect(write('&SYSINDEX(SS,ß)')).toBe('0');
  });

  it('&SYSINDEX stays fast for strings that repeat themselves', () => {
    expect(write('&SYSINDEX(&A,&B)', { A: `${'A'.repeat(50_000)}B`, B: 'A'.repeat(200_000) })).toBe('0');
  });

  it('&LENGTH evaluates and counts characters', () => {
    expect(write('&LENGTH( ABC ) &LENGTH(&STR( ABC )) &SYSCLENGTH(ABC)')).toBe('3 5 3');
    expect(write('&LENGTH(\u{1F600}\uFF21é)')).toBe('3');
    expect(write('&LENGTH(&I)', { I: 'A B' })).toBe('3');
    expect(code(() => write('&LENGTH(SMITH-JONES)'))).toBe(856);
  });

  it('&DATATYPE never fails for an expression', () => {
    expect(write('&DATATYPE() &DATATYPE(A+1) &DATATYPE(1/0) &DATATYPE(A=B) &DATATYPE(99999999999) &DATATYPE(-5)')).toBe('CHAR CHAR CHAR CHAR CHAR NUM');
    expect(code(() => write('&DATATYPE(&SUBSTR(9,A))'))).toBe(932);
  });

  it('&EVAL needs a number', () => {
    expect(write('&EVAL(&STR(2))')).toBe('2');
    expect(code(() => write('&EVAL(ABC)'))).toBe(844);
    expect(code(() => write('&EVAL(1=1)'))).toBe(808);
  });

  it('&SYSCAPS removes leading zeros', () => {
    expect(write('&SYSCAPS(00ab) &SYSCAPS(0012) &SYSCAPS(000) &SYSCAPS(0.5) &SYSCAPS(&STR(007))', {}, { asis: true })).toBe('AB 12 0 0.5 007');
  });

  it('&SYSNSUB', () => {
    expect(write('&SYSNSUB(2,&&A)', { A: '10' })).toBe('10');
    expect(write('&SYSNSUB(0,&A)', { A: '10' })).toBe('&A');
    expect(write('&SYSNSUB(&L,&Z)', { L: '1', Z: '&X', X: '5' })).toBe('&X');
    expect(write('&SYSNSUB(0,&LIBRARY)')).toBe('&LIBRARY');
    const fails = (text: string, options?: Options): number | undefined => code(() => write(text, {}, options));
    expect(fails('&SYSNSUB(100,&A)')).toBe(716);
    expect(fails('&SYSNSUB(-1,&A)')).toBe(716);
    expect(fails('&SYSNSUB(1+1,&A)')).toBe(716);
    expect(fails('&SYSNSUB(&NONE,&A)')).toBe(716);
    expect(fails('&SYSNSUB(17,&A)')).toBe(716);
    expect(fails('&SYSNSUB(17,&A)', { sysscan: 17 })).toBe(0);
    expect(fails('&SYSNSUB(&A)')).toBe(720);
    expect(fails('&SYSNSUB(,&A)')).toBe(720);
    expect(fails('&SYSNSUB(1,)')).toBe(720);
    expect(fails('&SYSNSUB(&LENGTH(A),&A)')).toBe(724);
    expect(fails('&SYSNSUB(&substr(1,23),&A)')).toBe(724);
  });

  it('&SYSDSN asks with the name as written', () => {
    const asked: string[] = [];
    const sysdsn = (name: string): SysdsnResult => { asked.push(name); return 'OK'; };
    expect(write("&SYSDSN('&D/notes(One)') &SYSDSN() &SYSDSN('')", { D: '/home/Me' }, { sysdsn })).toBe('OK MISSING DATA SET NAME MISSING DATA SET NAME');
    expect(asked).toEqual(["'/home/Me/notes(One)'"]);
    expect(cond("&SYSDSN('A.B(C)')=OK", {}, { sysdsn })).toBe(true);
  });

  it('converts full-width characters and knows no system symbols', () => {
    expect(write('&SYSONEBYTE(\uFF21\uFF11\u3000\u4E00)')).toBe('A1 \u4E00');
    expect(write('&SYSTWOBYTE(A1 )')).toBe('\uFF21\uFF11\u3000');
    expect(write('[&SYSSYMDEF(SYSNAME)]')).toBe('[]');
  });
});
