import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contains, lineOf, parseClist, resolveGoto, resumeAfter, type ClistProgram, type Statement, type StatementOf } from '../../packages/macro/src/clist/parser.ts';
import { ClistError, locate, readClist, type ClistSource } from '../../packages/macro/src/clist/reader.ts';

const parse = (...lines: string[]): ClistProgram => parseClist(readClist(lines.join('\n')));
const kinds = (...lines: string[]): string[] => parse(...lines).statements.map((s) => s.kind);

function at<K extends Statement['kind']>(program: ClistProgram, index: number, kind: K): StatementOf<K> {
  const found = program.statements[index];
  if (found?.kind !== kind) throw new Error(`expected ${kind} at ${index}, got ${found?.kind ?? 'nothing'}`);
  return found as StatementOf<K>;
}
/** The first statement of a source. */
const one = <K extends Statement['kind']>(kind: K, ...lines: string[]): StatementOf<K> => at(parse(...lines), 0, kind);

function failure(...lines: string[]): ClistError {
  try {
    parse(...lines);
  } catch (e) {
    if (e instanceof ClistError) return e;
    throw e;
  }
  throw new Error('expected an error');
}

/**
 * Runs a program by the rules in the header of the parser, to prove that the indexes are right.
 * A condition is true when it is T, or when it is FIRST in the first pass of the innermost loop.
 * Commands are collected. Loops run twice. It stops at `stop` and at the end of a subprocedure.
 */
function run(program: ClistProgram, from = 0, stop = program.statements.length): string[] {
  const out: string[] = [];
  /** The passes left of the active blocks, the innermost last. */
  const active = new Map<number, number>();
  const holds = (condition: string): boolean => condition === 'T' || (condition === 'FIRST' && [...active.values()].at(-1) === 2);
  let i = from;
  for (let steps = 0; i !== stop; steps++) {
    if (steps > 1000) throw new Error('endless');
    const s = program.statements[i];
    if (!s) throw new Error(`no statement ${i}`);
    i++;
    switch (s.kind) {
      case 'if': if (!holds(s.condition.text)) i = s.otherwise; break;
      case 'else': case 'error': case 'attn': i = s.after; break;
      case 'do': active.set(s.index, s.while || s.until || s.iteration ? 2 : 1); break;
      case 'select': {
        const chosen = s.clauses.find((c) => {
          const clause = program.statements[c];
          return clause?.kind === 'otherwise' || (clause?.kind === 'when' && holds(clause.condition.text));
        });
        i = chosen === undefined ? s.end : chosen + 1;
        break;
      }
      case 'when': case 'otherwise': i = at(program, s.select, 'select').end; break;
      case 'proc': if (!s.main) i = s.end + 1; break;
      case 'end': {
        if (program.statements[s.block]?.kind === 'proc') return out;
        const left = active.get(s.block);
        if (left === undefined) break;
        if (left > 1) {
          active.set(s.block, left - 1);
          i = s.block + 1;
        } else {
          active.delete(s.block);
        }
        break;
      }
      case 'goto':
        i = resolveGoto(program, s, s.label.text);
        for (const block of active.keys()) {
          const holder = program.statements[block];
          if (!holder || !contains(holder, i)) active.delete(block);
        }
        break;
      case 'command': out.push(s.source.text); break;
      default: break;
    }
  }
  return out;
}
const flow = (...lines: string[]): string => run(parse(...lines)).join(' ');

describe('statement recognition', () => {
  it('wants uppercase names and takes everything else as a command', () => {
    expect(kinds('SET X = 1', 'set x = 1', 'ISPEXEC VGET X', '%SUB A', '&STR(NGLOBAL)', 'SETX = 1', 'END', '你好'))
      .toEqual(['set', ...Array<string>(7).fill('command')]);
  });
  it('knows every statement', () => {
    expect(kinds(
      'READ A,B', 'READDVAL A', 'GLOBAL A', 'NGLOBAL A', 'SYSREF A', 'SYSCALL S 1', 'OPENFILE F', 'GETFILE F', 'PUTFILE F', 'CLOSFILE F',
      'GOTO L', 'EXIT', 'RETURN', 'CONTROL', 'LISTDSI X', 'TERMIN A', 'TERMING A', 'WRITE X', 'WRITENR X', 'ATTN OFF', 'ERROR',
    )).toEqual([
      'read', 'readdval', 'global', 'nglobal', 'sysref', 'syscall', 'openfile', 'getfile', 'putfile', 'closfile',
      'goto', 'exit', 'return', 'control', 'listdsi', 'termin', 'terming', 'write', 'writenr', 'attn', 'error',
    ]);
  });
  it('takes WHEN outside SELECT as a command', () => {
    expect(kinds('WHEN SYSRC(> 4) END', 'WHEN (A) B', 'SELECT', 'WHEN (T) WHEN (X) Y', 'END')).toEqual(['command', 'command', 'select', 'when', 'command', 'end']);
  });
  it('takes a name before a parenthesis as a command, except where that would run at the wrong place', () => {
    expect(kinds('SET(X) = 1', 'IF(T) THEN A')).toEqual(['command', 'if', 'command']);
    expect(failure('IF T THEN A', 'ELSE(FOO)').line).toBe(2);
    expect(failure('SELECT', 'OTHERWISE(FOO)', 'END').line).toBe(2);
  });
  it('warns about a label after THEN', () => {
    const p = parse('IF T THEN L: WRITE X');
    expect(at(p, 1, 'command').source.text).toBe('L: WRITE X');
    expect(p.warnings).toHaveLength(1);
    expect(p.labels.size).toBe(0);
  });
  it('gives the place of statements and operands', () => {
    const p = parse('L: IF &A +', '   = 1 THEN +', '   SET B = 你');
    const set = at(p, 1, 'set');
    expect(at(p, 0, 'if').source.text).toBe('IF &A = 1 THEN');
    expect(set.source.text).toBe('SET B = 你');
    expect(lineOf(set)).toBe(3);
    expect(locate(set.logical, set.source.at)).toEqual({ line: 3, column: 4 });
    expect(locate(set.logical, set.value.at)).toEqual({ line: 3, column: 12 });
  });
});

describe('simple statements', () => {
  it('splits SET at the first equals sign or EQ', () => {
    const parts = (line: string): string[] => { const s = one('set', line); return [s.name.text, s.value.text]; };
    expect(parts('SET X=A = B')).toEqual(['X', 'A = B']);
    expect(parts('SET &X EQ  5 ')).toEqual(['&X', '5']);
    expect(parts('SET X =')).toEqual(['X', '']);
    expect(parts('SET EMPLOYEE&COUNTER = 1')).toEqual(['EMPLOYEE&COUNTER', '1']);
    expect(failure('SET X').code).toBeUndefined();
    expect(one('invalid', 'SET = 5').code).toBe(940);
  });
  it('keeps comments and further blanks of WRITE', () => {
    expect(one('write', 'WRITE  A /* B */ C').text).toBe(' A /* B */ C');
    expect(one('write', 'WRITE').text).toBe('');
    expect(at(parse('IF T THEN /* X */ WRITE A /* Y */'), 1, 'write').text).toBe('A /* Y */');
  });
  it('splits names', () => {
    expect(one('read', 'READ &A, B,,C&SUBSTR(1,&D)\tE').names.map((n) => n.text)).toEqual(['&A', 'B', 'C&SUBSTR(1,&D)', 'E']);
    expect(one('read', 'READ').names).toEqual([]);
  });
  it('splits SYSCALL and OPENFILE', () => {
    const call = one('syscall', 'SYSCALL FIX A, &B+1');
    expect([call.name.text, call.parameters.text]).toEqual(['FIX', 'A, &B+1']);
    const open = one('openfile', 'OPENFILE &F');
    expect([open.file.text, open.mode.text]).toEqual(['&F', '']);
    expect(one('syscall', 'SYSCALL').name.text).toBe('');
  });
  it('reads EXIT and RETURN', () => {
    expect(one('exit', 'EXIT')).toMatchObject({ code: undefined, quit: false });
    expect(one('exit', 'EXIT QUIT code (&A+(1))')).toMatchObject({ code: { text: '&A+(1)' }, quit: true });
    expect(one('return', 'RETURN CODE()').code?.text).toBe('');
    expect(one('invalid', 'EXIT NOW').code).toBe(304);
    expect(one('invalid', 'EXIT CODE').code).toBe(308);
    expect(one('invalid', 'EXIT CODE(4').code).toBe(308);
    expect(one('invalid', 'RETURN QUIT').code).toBe(512);
  });
  it('reads CONTROL', () => {
    expect(one('control', 'CONTROL').options).toBeUndefined();
    expect(one('control', 'CONTROL MAIN,ASIS NOMSG list FLUSH').options).toEqual({ main: true, flush: false, caps: false, msg: false, list: true });
    for (const bad of ['LISTS', '&X', 'END', 'END()', 'END(TOOLONG)', 'END(DO)', 'END(&X)', 'MSG(1)']) {
      expect(failure('', `CONTROL ${bad}`)).toMatchObject({ code: undefined, line: 2 });
    }
  });
});

describe('IF', () => {
  it('runs THEN or ELSE', () => {
    expect(flow('IF T THEN A', 'ELSE B', 'C')).toBe('A C');
    expect(flow('IF F THEN A', 'ELSE B', 'C')).toBe('B C');
    expect(flow('IF F THEN A', 'C')).toBe('C');
  });
  it('gives ELSE to the nearest IF', () => {
    const source = (a: string, b: string): string[] => [`IF ${a} THEN IF ${b} THEN X`, 'ELSE Y', '', '/* C */', 'ELSE Z', 'E'];
    expect(flow(...source('T', 'T'))).toBe('X E');
    expect(flow(...source('T', 'F'))).toBe('Y E');
    expect(flow(...source('F', 'T'))).toBe('Z E');
  });
  it('runs a chain of ELSE IF', () => {
    const source = (a: string, b: string): string[] => [`IF ${a} THEN DO`, 'X', 'END', `ELSE IF ${b} THEN Y`, 'ELSE Z', 'E'];
    expect(flow(...source('T', 'T'))).toBe('X E');
    expect(flow(...source('F', 'T'))).toBe('Y E');
    expect(flow(...source('F', 'F'))).toBe('Z E');
  });
  it('warns about a null THEN, but not when ELSE follows', () => {
    const p = parse('IF F THEN', 'A');
    expect(run(p)).toEqual(['A']);
    expect(p.warnings.map((w) => w.line)).toEqual([1]);
    const q = parse('IF T THEN', 'ELSE A', 'B');
    expect(run(q)).toEqual(['B']);
    expect(q.warnings).toEqual([]);
  });
  it('finds THEN outside parentheses and quotes', () => {
    const condition = (line: string): string => one('if', line).condition.text;
    expect(condition("IF &A = 'X THEN Y' then B")).toBe("&A = 'X THEN Y'");
    expect(condition('IF (&A = 1)THEN B')).toBe('(&A = 1)');
    expect(condition('IF &A = &STR(A THEN B) THEN C')).toBe('&A = &STR(A THEN B)');
    expect(condition("IF &A = &STR(') THEN SET D = &STR('&D')")).toBe("&A = &STR(')");
    expect(condition("IF &A = ' THEN SET D = '&D'")).toBe("&A = '");
    expect(condition('IF &A = THEN B')).toBe('&A =');
  });
  it('does not take an apostrophe in a word as a quote', () => {
    const p = parse("IF &N = O'BRIEN THEN IF &M = O'NEIL THEN WRITE A");
    expect(p.statements.map((s) => s.source.text)).toEqual(["IF &N = O'BRIEN THEN", "IF &M = O'NEIL THEN", 'WRITE A']);
    expect(p.warnings).toEqual([]);
  });
  it('warns when quotes hide a THEN', () => {
    expect(parse("IF &A = ' THEN IF &B = ' THEN C").warnings).toHaveLength(1);
    expect(parse("IF &A = 'IT''S THEN Y' THEN C").warnings).toHaveLength(1);
    expect(parse("IF &A = 'X' THEN C").warnings).toEqual([]);
  });
  it('allows an empty ELSE', () => {
    expect(flow('IF F THEN A', 'ELSE', 'B')).toBe('B');
    expect(flow('IF T THEN A', 'ELSE', 'B')).toBe('A B');
  });
  it('takes END after THEN as a command and warns in a block', () => {
    const p = parse('DO', 'IF T THEN END', 'END');
    expect(p.statements.map((s) => s.kind)).toEqual(['do', 'if', 'command', 'end']);
    expect(p.warnings.map((w) => w.line)).toEqual([2]);
    expect(parse('IF T THEN END').warnings).toEqual([]);
  });
  it('rejects a bad IF or ELSE', () => {
    for (const bad of ['IF &A = 1', 'IF THEN A', 'IF', 'ELSE A', 'IF T THEN ELSE A']) expect(failure(bad).code).toBeUndefined();
    expect(failure('IF T THEN A', 'B', 'ELSE C').line).toBe(3);
    expect(failure('IF T THEN A', 'ELSE B', 'ELSE C').line).toBe(3);
  });
});

describe('DO', () => {
  it('splits all forms', () => {
    expect(one('do', 'DO', 'END')).toMatchObject({ end: 1 });
    const all = one('do', 'DO &I = 1 to &N+1 BY -1 WHILE &X = TO UNTIL(&Y = 2)', 'END');
    expect(all.iteration).toMatchObject({ variable: { text: '&I' }, from: { text: '1' }, to: { text: '&N+1' }, by: { text: '-1' } });
    expect(all.while?.text).toBe('&X = TO');
    expect(all.until?.text).toBe('(&Y = 2)');
    const loop = one('do', 'DO WHILE &A = 1', 'END');
    expect(loop.iteration).toBeUndefined();
    expect(loop.while?.text).toBe('&A = 1');
  });
  it('rejects other forms', () => {
    for (const bad of ['DO X', 'DO I = 1', 'DO = 1 TO 2', 'DO TO 5', 'DO WHILE', 'DO UNTIL']) expect(failure(bad, 'END').line).toBe(1);
  });
  it('warns about parts in the wrong order', () => {
    expect(parse('DO UNTIL &A = 1 WHILE &B = 2', 'END').warnings).toHaveLength(1);
    expect(parse('DO I = 1 TO 5 WHILE &A = 1 BY 2', 'END').warnings).toHaveLength(1);
    expect(parse('DO I = 1 TO 5 BY 2 WHILE &A = 1 UNTIL &B = 2', 'END').warnings).toEqual([]);
  });
  it('ignores quotes that are not in pairs', () => {
    const p = parse("DO WHILE &C = ' UNTIL &D = 'X'", 'END');
    expect(at(p, 0, 'do')).toMatchObject({ while: { text: "&C = '" }, until: { text: "&D = 'X'" } });
    expect(p.warnings).toHaveLength(1);
    const q = parse("DO WHILE &C = 'A UNTIL B' UNTIL &D = 1", 'END');
    expect(at(q, 0, 'do').while?.text).toBe("&C = 'A UNTIL B'");
  });
  it('repeats loops only', () => {
    expect(flow('DO', 'A', 'END', 'DO WHILE X', 'B', 'IF T THEN DO', 'C', 'END', 'END', 'D')).toBe('A B C B C D');
  });
  it('reports the innermost block without END', () => {
    expect(failure('DO', 'SELECT', 'WHEN (T) DO', 'END')).toMatchObject({ line: 2, reason: 'SELECT has no END.' });
    expect(failure('DO', 'END X').line).toBe(2);
  });
  it('honours CONTROL END in source order', () => {
    expect(kinds('DO', 'END', 'CONTROL END(ENDO)', 'DO', 'END', 'ENDO', 'CONTROL END(END)', 'DO', 'END'))
      .toEqual(['do', 'end', 'control', 'do', 'command', 'end', 'control', 'do', 'end']);
    expect(failure('CONTROL END(ENDO)', 'DO', 'END').reason).toBe('DO has no ENDO.');
  });
});

describe('SELECT', () => {
  const source = (a: string, b: string): string[] => ['SELECT', `WHEN (${a}) A`, `WHEN (${b}) DO`, 'B1', 'B2', 'END', 'OTHERWISE C', 'END', 'D'];
  it('runs one clause', () => {
    expect(flow(...source('T', 'T'))).toBe('A D');
    expect(flow(...source('F', 'T'))).toBe('B1 B2 D');
    expect(flow(...source('F', 'F'))).toBe('C D');
    expect(flow('SELECT', 'WHEN (T)', 'WHEN (T) A', 'END', 'D')).toBe('D');
  });
  it('allows IF and ELSE in a clause', () => {
    expect(flow('SELECT', 'WHEN (T) IF F THEN A', 'ELSE B', 'OTHERWISE C', 'END', 'D')).toBe('B D');
  });
  it('allows ERROR as an action', () => {
    const p = parse('SELECT', 'WHEN (T) ERROR DO', 'A', 'END', 'OTHERWISE B', 'END', 'C');
    expect(at(p, 2, 'error').after).toBe(6);
    expect(run(p)).toEqual(['C']);
  });
  it('keeps the value and the alternatives', () => {
    const p = parse('SELECT (&M)', 'WHEN (4:6 | (12)) A', 'END');
    expect(at(p, 0, 'select').test?.text).toBe('(&M)');
    expect(at(p, 1, 'when').condition.text).toBe('4:6 | (12)');
  });
  it('rejects anything else directly in it', () => {
    expect(failure('SELECT', 'WHEN (T)', 'A', 'END').line).toBe(3);
    expect(failure('SELECT', 'OTHERWISE A', 'WHEN (T) B', 'END').line).toBe(3);
    expect(failure('SELECT', 'WHEN (T A', 'END').line).toBe(2);
    expect(failure('OTHERWISE A').line).toBe(1);
  });
});

describe('labels and GOTO', () => {
  it('names the next statement or the end', () => {
    const p = parse('a: B', 'C1:', '', 'C2:', 'D', 'Z:');
    expect([...p.labels]).toEqual([['A', 0], ['C1', 1], ['C2', 1], ['Z', 2]]);
  });
  it('goes out of blocks and into them', () => {
    expect(flow('DO WHILE X', 'SELECT', 'WHEN (T) GOTO OUT', 'END', 'END', 'BAD', 'OUT: A')).toBe('A');
    expect(flow('GOTO IN', 'DO WHILE X', 'BAD', 'IF F THEN DO', 'IN: A', 'END', 'ELSE BAD', 'B', 'END', 'C')).toBe('A B C');
    expect(flow('DO', 'GOTO L', 'BAD', 'L: END', 'A')).toBe('A');
  });
  it('starts the next pass at a label on END', () => {
    expect(flow('DO I = 1 TO 2', 'IF FIRST THEN GOTO NEXT', 'A', 'NEXT: END', 'B')).toBe('A B');
  });
  it('ends only the loops that do not contain the target', () => {
    expect(flow('DO WHILE X', 'DO WHILE Y', 'GOTO OUT', 'END', 'OUT: A', 'END', 'B')).toBe('A A B');
    expect(flow('DO WHILE X', 'GOTO L', 'BAD', 'L: A', 'END', 'B')).toBe('A A B');
  });
  it('goes to a label on ELSE or WHEN without running the action', () => {
    expect(flow('GOTO L', 'IF F THEN A', 'L: ELSE B', 'C')).toBe('C');
    expect(flow('GOTO L', 'SELECT', 'WHEN (T) A', 'L: WHEN (T) B', 'END', 'C')).toBe('C');
  });
  it('gives the line of a continued GOTO', () => {
    const p = parse('A', 'IF T THEN +', ' GOTO X');
    expect(() => resolveGoto(p, at(p, 2, 'goto'), 'X')).toThrow(expect.objectContaining({ code: 952, line: 3 }));
  });
  it('explains a label that names a PROC by accident', () => {
    const p = parse('GOTO L', 'L:', 'S: PROC 0', 'END');
    expect(() => resolveGoto(p, at(p, 0, 'goto'), 'L')).toThrow(/names a PROC/);
  });
  it('gives the codes of IBM', () => {
    const p = parse('GOTO X', 'L: A', 'S: PROC 0', 'M: B', 'END');
    const code = (label: string): number | undefined => {
      try { resolveGoto(p, at(p, 0, 'goto'), label); } catch (e) { if (e instanceof ClistError) return e.code; throw e; }
      return 0;
    };
    expect([' l ', '', 'A B', 'X', 'S', 'M'].map(code)).toEqual([0, 956, 948, 952, 952, 952]);
  });
  it('rejects labels that are used twice or too long', () => {
    expect(failure('A: X', 'a:').line).toBe(2);
    expect(failure(`${'A'.repeat(32)}: X`).code).toBeUndefined();
  });
});

describe('ERROR and ATTN', () => {
  it('skips the routine', () => {
    // ERROR and its DO are two statements, so B has index 5.
    const p = parse('ERROR DO', 'A', 'RETURN', 'END', 'B');
    expect(at(p, 0, 'error')).toMatchObject({ setting: 'routine', after: 5 });
    expect(run(p)).toEqual(['B']);
  });
  it('runs a routine up to `after`, with a GOTO inside it', () => {
    const p = parse('ERROR DO', 'A', 'IF T THEN GOTO L', 'BAD', 'L: B', 'END', 'C');
    const routine = at(p, 0, 'error');
    expect(run(p, 1, routine.after)).toEqual(['A', 'B']);
    expect([0, 1, routine.after - 1, routine.after].map((i) => contains(routine, i))).toEqual([false, true, true, false]);
  });
  it('can be the action of THEN before an ELSE', () => {
    expect(flow('IF T THEN ERROR DO', 'A', 'END', 'ELSE B', 'C')).toBe('C');
    expect(flow('IF F THEN ERROR DO', 'A', 'END', 'ELSE B', 'C')).toBe('B C');
  });
  it('goes on after a statement that failed', () => {
    const p = parse('IF X THEN A', 'ELSE B', 'IF X THEN C', 'DO WHILE X', 'D', 'END', 'SELECT', 'WHEN (X) E', 'END', 'ERROR F', 'G');
    const after = p.statements.map((s) => [s.kind, resumeAfter(p, s)]);
    expect(after).toEqual([
      ['if', 4], ['command', 2], ['else', 3], ['command', 4], ['if', 6], ['command', 6], ['do', 9], ['command', 8], ['end', 9],
      ['select', 12], ['when', 12], ['command', 12], ['end', 13], ['error', 15], ['command', 15], ['command', 16],
    ]);
  });
  it('knows the other forms', () => {
    expect(one('error', 'ERROR')).toMatchObject({ setting: 'none', after: 1 });
    expect(one('attn', 'ATTN off')).toMatchObject({ setting: 'off', after: 1 });
    expect(at(parse('ERROR IF T THEN A', 'ELSE B', 'C'), 0, 'error').after).toBe(5);
  });
});

describe('DATA', () => {
  it('takes every line as a command', () => {
    const p = parse('IF F THEN DATA', 'SET X = 1', '', '/* C */', 'L: END', 'ENDDATA', 'ELSE A');
    expect(p.statements.map((s) => s.kind)).toEqual(['if', 'data', 'command', 'command', 'enddata', 'else', 'command']);
    expect(at(p, 3, 'command').source.text).toBe('L: END');
    expect(p.labels.size).toBe(0);
    expect(run(p)).toEqual(['A']);
  });
  it('ends only at ENDDATA alone', () => {
    expect(kinds('DATA', 'ENDDATA X', 'END', 'ENDDATA')).toEqual(['data', 'command', 'command', 'enddata']);
  });
  it('collects the answers of DATA PROMPT', () => {
    const p = parse('CMD', 'DATA PROMPT', ' yes', '', 'ENDDATA', '', 'A');
    expect(at(p, 1, 'dataprompt')).toMatchObject({ answers: [{ text: ' yes' }, { text: '' }], nullLine: true });
    expect(p.statements).toHaveLength(3);
  });
  it('rejects bad blocks', () => {
    expect(failure('A', 'DATA', 'B').line).toBe(2);
    expect(failure('ENDDATA').line).toBe(1);
    expect(failure('DATA X').line).toBe(1);
  });
});

describe('PROC', () => {
  it('reads parameters and defaults', () => {
    const p = parse('/* C */', '', "PROC 2 &name ADDR_1 STATE(NY) ZIP() PRINT T('a ) ''b') U(10,(5))", 'A');
    expect(at(p, 0, 'proc')).toMatchObject({
      main: true, end: 2, positional: ['NAME', 'ADDR_1'],
      keywords: [
        { name: 'STATE', takesValue: true, initial: 'NY' }, { name: 'ZIP', takesValue: true, initial: '' },
        { name: 'PRINT', takesValue: false, initial: '' }, { name: 'T', takesValue: true, initial: "a ) 'b" },
        { name: 'U', takesValue: true, initial: '10,(5)' },
      ],
    });
  });
  it.each([
    ['PROC', 544], ['PROC X', 528], ['PROC 123456', 528], ['PROC 1 A-B', 532], ['PROC 0 A_B', 532], [`PROC 0 ${'A'.repeat(32)}`, 536],
    ['PROC 2 A', 540], ['PROC 1 A(1)', 540], ['PROC 1 A A()', 548], ['PROC 0 A(1', 552], ["PROC 0 A('1' 2)", 552],
    ["PROC 0 A('1''", 556], ['PROC 0 A(1)B', 560], ['PROC 0 (A)', 560], ['PROC 0 A (1)', 560],
  ])('%s gives %i', (source, code) => {
    expect(failure(source)).toMatchObject({ code, line: 1 });
  });
  it('reads subprocedures and skips them', () => {
    const p = parse('SYSCALL S', 'S: PROC 1 P', 'CONTROL END(ENDO)', 'A', 'ENDO', 'B', 'DO', 'END');
    expect(p.statements.map((s) => s.procedure)).toEqual([undefined, undefined, 1, 1, 1, undefined, undefined, undefined]);
    expect(at(p, 1, 'proc')).toMatchObject({ main: false, end: 4 });
    expect(run(p)).toEqual(['B']);
  });
  it('runs the statements of a subprocedure', () => {
    const p = parse('SYSCALL S', 'S: PROC 0', 'DO WHILE X', 'A', 'END', 'END', 'B');
    expect(run(p, at(p, 1, 'proc').index + 1)).toEqual(['A', 'A']);
  });
  it('allows a label on the main PROC', () => {
    const p = parse('M: PROC 0', 'A', 'SYSCALL M');
    expect(at(p, 0, 'proc')).toMatchObject({ main: true, end: 3 });
    expect(p.labels.get('M')).toBe(0);
    expect(p.statements.every((s) => s.procedure === undefined)).toBe(true);
  });
  it('rejects a PROC in the wrong place', () => {
    expect(failure('A', 'PROC 0', 'END').line).toBe(2);
    expect(failure('DO', 'S: PROC 0', 'END', 'END').line).toBe(2);
    expect(failure('A', 'S: PROC 0', 'B')).toMatchObject({ line: 2, reason: 'PROC has no END.' });
  });
});

describe('size', () => {
  it('handles deep nesting', () => {
    const n = 20000;
    expect(parse(...Array<string>(n).fill('IF T THEN DO'), ...Array<string>(n).fill('END')).statements).toHaveLength(3 * n);
    expect(parse(`${'IF T THEN '.repeat(n)}A`).statements).toHaveLength(n + 1);
  });
});

describe('the Rolodex example', () => {
  const rolodex = (): { source: ClistSource; program: ClistProgram } => {
    const source = readClist(readFileSync(new URL('../../examples/rolodex/rolodex.clist', import.meta.url), 'utf8'));
    return { source, program: parseClist(source) };
  };
  it('parses without warnings', () => {
    const p = rolodex().program;
    expect(p.warnings).toEqual([]);
    expect(at(p, 0, 'proc')).toMatchObject({ main: true, positional: [], keywords: [] });
    expect(p.statements.at(-1)).toMatchObject({ kind: 'exit', code: { text: '0' } });
  });
  it('pairs every DO with the END below it', () => {
    const { program, source } = rolodex();
    const indent = (s: Statement): number => (source.lines[s.logical.line - 1] ?? '').search(/\S/);
    const blocks = program.statements.filter((s) => s.kind === 'do');
    expect(blocks.length).toBeGreaterThan(10);
    for (const block of blocks) {
      const end = at(program, block.end, 'end');
      expect(end.block).toBe(block.index);
      expect(indent(end)).toBe(indent(block));
    }
  });
  // The first and last IF of each chain, and the text of the statement that follows the chain.
  it.each([
    ['IF &RC >= 8 THEN', 'IF &VERB = LOCATE THEN', 'DO WHILE &ACT ^= NONE'],
    ['IF &RC = 0 THEN', 'IF &CHANGED = N THEN', 'END'],
  ])('connects the chain from %s', (first, last, next) => {
    const { program } = rolodex();
    const end = program.statements.findIndex((s) => s.source.text === last);
    let i = program.statements.findLastIndex((s, index) => index < end && s.source.text === first);
    expect(i).toBeGreaterThan(0);
    const afters = new Set<number>();
    while (true) {
      const { otherwise } = at(program, i, 'if');
      const last = program.statements[otherwise - 1];
      if (last?.kind !== 'else') {
        afters.add(otherwise);
        break;
      }
      afters.add(last.after);
      if (program.statements[otherwise]?.kind !== 'if') break;
      i = otherwise;
    }
    // Every branch of the chain ends at the same place.
    expect([...afters].map((after) => program.statements[after]?.source.text)).toEqual([next]);
    expect(i).toBe(end);
  });
});
