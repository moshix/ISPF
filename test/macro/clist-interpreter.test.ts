import { describe, expect, it, vi } from 'vitest';
import { ClistError } from '../../packages/macro/src/clist/errors.ts';
import {
  ClistRun, MAX_CALLS, MAX_LEVEL,
  type ClistCommand, type ClistCommandResult, type ClistFiles, type ClistHost, type ClistOutcome, type ClistRequest,
} from '../../packages/macro/src/clist/interpreter.ts';
import { bindParameters, splitInput, splitValues } from '../../packages/macro/src/clist/parameters.ts';
import { parseClist } from '../../packages/macro/src/clist/parser.ts';
import { readClist } from '../../packages/macro/src/clist/reader.ts';
import { FlaggedText } from '../../packages/macro/src/clist/text.ts';
import { GlobalVariables, MAX_GLOBALS, type SystemInformation } from '../../packages/macro/src/clist/variables.ts';

const SYSTEM: SystemInformation = {
  user: 'moshe', application: 'ispf', operatingSystem: 'TestOS 1', computer: 'testbox', foreground: true, ispf: true,
  screen: () => ({ lines: 43, columns: 132 }),
  now: () => new Date(2026, 0, 5, 7, 8, 9),
  cpuSeconds: () => 1.5,
};

/** Files in memory, with only the errors that the tests need. */
class FakeFiles implements ClistFiles {
  readonly opened = new Map<string, { mode: string; next: number }>();
  closed = 0;
  constructor(readonly content: Map<string, string[]>) {}
  async open(file: string, mode: string): Promise<void> {
    if (!this.content.has(file)) throw new ClistError(348, 0, `The file ${file} is not allocated`);
    if (mode === 'OUTPUT') this.content.set(file, []);
    this.opened.set(file, { mode, next: 0 });
  }
  async get(file: string): Promise<string> {
    const open = this.opened.get(file);
    if (!open) throw new ClistError(352, 0, `The file ${file} is not open`);
    const record = this.content.get(file)?.[open.next++];
    if (record === undefined) throw new ClistError(400, 0, 'End of file');
    return record;
  }
  async put(file: string, record: string): Promise<void> {
    if (!this.opened.has(file)) throw new ClistError(360, 0, `The file ${file} is not open`);
    this.content.get(file)?.push(record);
  }
  async close(file: string): Promise<void> {
    if (!this.opened.delete(file)) throw new ClistError(368, 0, `The file ${file} is not open`);
  }
  async closeAll(): Promise<void> { this.closed++; this.opened.clear(); }
}

type Execute = (command: ClistCommand) => Promise<ClistCommandResult> | ClistCommandResult;
interface Setup {
  /** Undefined in the list is a cancelled READ. */
  readonly input?: readonly (string | undefined)[];
  readonly files?: Record<string, string[]>;
  /** Return codes of commands by their first word; others are unknown unless `execute` or `library` has them. */
  readonly codes?: Record<string, number>;
  readonly execute?: Execute;
  /** CLISTs for %NAME. */
  readonly library?: Record<string, readonly string[]>;
  readonly request?: Partial<ClistRequest>;
  readonly system?: Partial<SystemInformation>;
  readonly host?: Partial<ClistHost>;
  readonly signal?: AbortSignal;
  /** Called with every run before it starts, for the attention key. The name is TEST, or %NAME for a nested one. */
  readonly prepare?: (run: ClistRun, name: string) => void;
}
interface Result {
  readonly outcome: ClistOutcome;
  readonly out: string[];
  readonly trace: string[];
  readonly commands: string[];
  readonly files: FakeFiles;
}

/** Joins the parts of a line, as the host has to do for WRITENR. */
function lines(add: (line: string) => void): { write: (text: string, end: boolean) => void; flush: () => void } {
  let open = '';
  return {
    write: (text, end) => { open += text; if (end) { add(open); open = ''; } },
    flush: () => { if (open) add(open); open = ''; },
  };
}

async function run(source: readonly string[], setup: Setup = {}): Promise<Result> {
  const out: string[] = [];
  const trace: string[] = [];
  const commands: string[] = [];
  const files = new FakeFiles(new Map(Object.entries(setup.files ?? {})));
  const input = [...(setup.input ?? [])];
  const signal = setup.signal ?? new AbortController().signal;

  const start = async (code: readonly string[], request: Partial<ClistRequest>, add: (line: string) => void): Promise<ClistOutcome> => {
    const { write, flush } = lines(add);
    const host: ClistHost = {
      system: { ...SYSTEM, ...setup.system },
      files, write,
      trace: (text) => trace.push(text),
      read: async () => {
        if (!input.length) throw new Error('the test has no more input');
        return input.shift();
      },
      execute: async (command) => {
        commands.push(command.text);
        const nested = setup.library?.[command.name.replace(/^%/, '')];
        if (nested && command.name.startsWith('%')) {
          const outcome = await start(nested, {
            name: command.name, args: command.text.slice(command.name.length), implicitName: command.name.slice(1),
            level: command.level, globals: command.globals,
          }, command.output ?? add);
          if (outcome.kind === 'completed') return { rc: outcome.rc, quit: outcome.quit };
          return outcome.kind === 'failed' ? { rc: outcome.code } : { rc: 12, interrupted: outcome.kind === 'interrupted' };
        }
        const rc = setup.codes?.[command.name];
        if (rc !== undefined) return { rc };
        return setup.execute ? setup.execute(command) : { rc: 0, unknown: true };
      },
      sysdsn: () => 'DATASET NOT FOUND',
      listdsi: async () => ({ rc: 0 }),
      ...setup.host,
    };
    const one = new ClistRun({ name: 'TEST', args: '', program: parseClist(readClist(code.join('\n'))), ...request }, host, signal);
    setup.prepare?.(one, request.name ?? 'TEST');
    const outcome = await one.run();
    flush();
    return outcome;
  };
  const outcome = await start(source, setup.request ?? {}, (line) => out.push(line));
  return { outcome, out, trace, commands, files };
}

/** The return code, or the code of the error that ended it. */
function codeOf(outcome: ClistOutcome): number | string {
  return outcome.kind === 'completed' ? outcome.rc : outcome.kind === 'failed' ? outcome.code : outcome.kind;
}
async function output(...source: string[]): Promise<string[]> {
  return (await run(source)).out;
}
async function code(source: string[], setup?: Setup): Promise<number | string> {
  return codeOf((await run(source, setup)).outcome);
}

describe('conformance tests of section 18.1', () => {
  type Row = readonly [number: number, source: string, out: readonly string[], rc: number, setup?: Setup];
  const rows: readonly Row[] = [
    [1, 'SET X = 4+5*8/2\nWRITE &X', ['24'], 0],
    [2, 'SET X = ((1+4)*2+4)/2\nWRITE &X', ['7'], 0],
    [3, 'SET X = 10*7//4\nWRITE &X', ['30'], 0],
    [4, 'SET X = 2**-3\nWRITE &X', ['1'], 0],
    [5, 'SET X = 7/2\nSET Y = -7/2\nSET Z = -7//2\nWRITE &X &Y &Z', ['3 -3 -1'], 0],
    [6, 'SET NAME=john\nWRITE Hello &NAME', ['HELLO JOHN'], 0],
    [7, 'CONTROL ASIS\nSET NAME=john\nWRITE Hello &NAME', ['Hello john'], 0],
    [8, 'CONTROL ASIS\nWRITE &SYSCAPS(abc) &SYSLC(DEF)', ['ABC def'], 0],
    [9, 'SET D = JUNE\nWRITE &D.A A&D &D..A', ['JUNEA AJUNE JUNE.A'], 0],
    [10, 'SET LINE1=430\nSET N=1\nSET V=&&LINE&N\nSET DATA=&V\nWRITE &DATA', ['430'], 0],
    [11, 'SET A = 50\nSET B = &&C\nSET C = &A+50\nSET D = &&A\nSET X = (&D+&B)/&D\nWRITE &X', ['3'], 0],
    [12, 'SET Y = 30\nSET X = &&Y\nSET Z = &&X\nWRITE &SYSNSUB(2,&Z) &SYSNSUB(0,&Z) &SYSNSUB(3,&Z)', ['&Y &Z 30'], 0],
    [13, 'SET F = &NRSTR(&&DATA)\nWRITE &SYSNSUB(1,&F)', ['&&DATA'], 0],
    [14, 'SET D=&STR(2*4)\nSET S=&D\nSET T=&STR(&D)\nWRITE &S &T', ['8 2*4'], 0],
    [15, 'CONTROL ASIS\nSET &SYSSCAN=0\nWRITE Jack & Jill\nSET &SYSSCAN=16', ['Jack & Jill'], 0],
    [16, 'WRITE Jack & Jill', [], 900],
    [17, 'SET X=ABC\nWRITE &LENGTH(1+1+9) &LENGTH(&STR(1+1+9)) &LENGTH(&X) &LENGTH(&NONE)', ['2 5 3 0'], 0],
    [18, 'SET N=0012\nWRITE &LENGTH(&STR(&N)) &LENGTH(0012) &LENGTH(&STR(0012))', ['2 2 4'], 0],
    [19, 'SET A=DOGSCATSSEALS\nWRITE &SUBSTR(5:8,&A) &SUBSTR(3,&A)', ['CATS G'], 0],
    [20, 'SET A=AB\nWRITE &SUBSTR(1:3,&A)', [], 932],
    [21, 'SET A=AB\nWRITE &SUBSTR(0:1,&A)', [], 920],
    [22, 'SET A=AB\nWRITE &SUBSTR(X,&A)', [], 916],
    [23, 'SET B=&STR( )\nSET T=THIS IS A TEST\nWRITE &SYSINDEX(&B,&T) &SYSINDEX(IS,&T,4) &SYSINDEX(ZZ,&T)', ['5 6 0'], 0],
    [24, 'SET A=&STR(,)\nSET T=&STR((80,60))\nWRITE &SYSINDEX(&STR(&A),&STR(&T))', ['4'], 0],
    [25, 'WRITE &DATATYPE(1234) &DATATYPE(3*2/4) &DATATYPE(12.34) &DATATYPE(ABC)', ['NUM NUM CHAR CHAR'], 0],
    [26, 'SET F=4\nSET S=3\nWRITE &F + &S = &EVAL(&F+&S)', ['4 + 3 = 7'], 0],
    [27, 'SET X = ABC+1', [], 852],
    [28, 'SET X = 1/0', [], 864],
    [29, 'SET X = 2147483647+1', [], 832],
    [30, 'SET X = 2147483648+1', [], 872],
    [31, 'SET X = 1=1', [], 808],
    [32, 'SET &SYSDATE = X', [], 300],
    [33, 'SET A=\nIF &A = THEN WRITE NULL\nIF &A = YES THEN WRITE BAD\nELSE WRITE OK', ['NULL', 'OK'], 0],
    [34, 'SET A=5\nIF &A GT 3 AND (&A LT 5 OR &A EQ 5) THEN +\n  WRITE YES', ['YES'], 0],
    [35, 'IF 10 > 9 THEN WRITE NUM\nIF 010 = 10 THEN WRITE EQ', ['NUM', 'EQ'], 0],
    [36, 'SET A=1\nIF &A ¬= 1 THEN\nELSE WRITE NULLTHEN\nWRITE END', ['NULLTHEN', 'END'], 0],
    [37, 'DO &I = 1 TO 10 BY 2\n  WRITENR &I.;\nEND\nWRITE\nWRITE &I', ['1;3;5;7;9;', '11'], 0],
    [38, 'DO &I = 3 TO 1 BY -1\n  WRITENR &I\nEND\nWRITE  &I', ['321 0'], 0],
    [39, 'DO I = 5 TO 1\n WRITE BAD\nEND\nWRITE &I', ['5'], 0],
    [40, 'SET Q=NO\nDO I = 1 TO 9 WHILE &I<8 UNTIL &I=4\nEND\nWRITE &I', ['4'], 0],
    [41, 'SET N=0\nDO UNTIL &N>=0\n SET N=&N+1\nEND\nWRITE &N', ['1'], 0],
    [42, 'DO I = A TO 3\nEND', [], 502],
    [43, 'SET M=5\nSELECT (&M)\nWHEN (1:3) WRITE Q1\nWHEN (4:6 | 12) WRITE Q2\nOTHERWISE WRITE NONE\nEND', ['Q2'], 0],
    [44, 'SET R=1\nSELECT\nWHEN (&R = 0) WRITE ZERO\nWHEN (&R = 1) +\nDO\nWRITE ONE\nEND\nWHEN (&R > 0) WRITE BAD\nOTHERWISE WRITE NONE\nEND', ['ONE'], 0],
    [45, 'SET T=B2\nGOTO &T\nWRITE BAD\nB2: WRITE HERE', ['HERE'], 0],
    [46, 'GOTO NOWHERE', [], 952],
    [47, 'PROC 2 NAME ADDRESS STATE(NY) ZIP() PRINT\nWRITE &NAME &ADDRESS &STATE &ZIP &PRINT', ['JOE MAIN NJ 10101 PRINT'], 0,
      { request: { args: 'joe main state(nj) zip(10101) print' } }],
    [48, 'PROC 1 NAME S(NY) Z() P\nWRITE &NAME &S./&Z./&P.', ['ENTER POSITIONAL PARAMETER NAME -', 'JOE NY//'], 0, { input: ['joe'] }],
    [49, 'READ A,B,C,D\nWRITE &A./&B./&C./&D', ['15/24//73'], 0, { input: ['15,24,,73,99'] }],
    [50, 'READ\nWRITE &SYSDVAL\nREADDVAL A B C D\nWRITE &A./&C./&D./', ['SMITH JONES KELLY', 'SMITH/KELLY//'], 0, { input: ['smith jones kelly'] }],
    [51, 'SET A = OLD\nSYSCALL SUB A 5\nWRITE &A &LASTCC\nEXIT CODE(3)\nSUB: PROC 2 P N\nSYSREF P\nSET A = LOCAL\nSET P = NEW&N\nRETURN CODE(4)\nEND', ['NEW5 4'], 3],
    [52, 'SYSCALL A1\nWRITE [&V]\nA1: PROC 0\nSET V = LOCAL\nEND', ['[]'], 0],
    [53, 'SYSCALL NOSUCH', [], 508],
    [54, 'ERROR DO\nSET RC=&LASTCC\nWRITE ERR &RC\nRETURN\nEND\nSET X=ABC+1\nWRITE GOING ON', ['ERR 852', 'GOING ON'], 0],
    [55, 'FAILCMD\nSET RC=&LASTCC\nWRITE &RC &MAXCC', ['8 8'], 0, { codes: { FAILCMD: 8 } }],
    [56, 'ERROR DO\nWRITE CC=&LASTCC\nRETURN\nEND\nFAILCMD\nERROR OFF\nFAILCMD\nWRITE DONE', ['CC=8', 'DONE'], 0, { codes: { FAILCMD: 8 } }],
    [57, 'CONTROL NOFLUSH\nERROR DO\nIF &LASTCC = 400 THEN SET EOF=YES\nRETURN\nEND\nOPENFILE IN\nDO UNTIL &EOF = YES\nGETFILE IN\nIF &EOF ¬= YES THEN WRITE &IN\nEND\nCLOSFILE IN', ['ONE', 'TWO'], 0,
      { files: { IN: ['one', 'two'] } }],
    [58, 'OPENFILE NOFILE', [], 348],
    [59, 'CONTROL END(ENDO)\nDO I=1 TO 2\nWRITE &I\nENDO\nEND\nWRITE NOT REACHED', ['1', '2'], 0],
    [60, 'SET X = ABC+\n    DEF\nSET Y = ABC-\n  DEF\nWRITE &X &Y', ['ABCDEF ABC  DEF'], 0],
    [61, '/* C1 */ SET X = 1 /* C2 */ + /* C3 */ 2 /* TAIL\nWRITE &X', ['3'], 0],
    [62, 'SET S=&STR(/*)\nWRITE &STR(&S)', ['/*'], 0],
  ];
  it.each(rows.map((row) => ({ number: row[0], row })))('$number', async ({ row: [, source, out, rc, setup] }) => {
    const result = await run(source.split('\n'), setup);
    expect(result.out).toEqual(out);
    expect(codeOf(result.outcome)).toBe(rc);
  });

  it.each([
    [63, 'CONTROL ASIS\nSET A = CHANGE\nISREDIT &A ALL \'x\' \'y\'', ["ISREDIT CHANGE ALL 'x' 'y'"]],
    [64, "ISREDIT FIND 'abc' ALL", ["ISREDIT FIND 'ABC' ALL"]],
    [65, 'SET X=ABC\nISREDIT LINE 1 = &X\nISREDIT LINE 2 = (X)\nISREDIT LINE 3 = "&&X"', ['ISREDIT LINE 1 = ABC', 'ISREDIT LINE 2 = (X)', 'ISREDIT LINE 3 = "&X"']],
  ])('%i', async (_number, source, commands) => {
    expect((await run(source.split('\n'), { codes: { ISREDIT: 0 } })).commands).toEqual(commands);
  });
});

describe('conformance tests of section 18.2 that need no editor', () => {
  it('78: nested CLISTs share GLOBAL variables by position', async () => {
    const { out } = await run(['GLOBAL A B', '%SUB', 'WRITE &B'], { library: { SUB: ['GLOBAL X Y', 'SET Y = 7'] } });
    expect(out).toEqual(['7']);
  });
  it('79: the code of EXIT goes to &LASTCC of the caller', async () => {
    const { out } = await run(['%sub', 'WRITE &LASTCC'], { library: { SUB: ['EXIT CODE(5)'] } });
    expect(out).toEqual(['5']);
  });
  it('80: TERMIN ends the CLIST', async () => {
    const { outcome, out, trace } = await run(['ERROR WRITE NEVER', 'TERMIN YES,NO', 'WRITE NEVER']);
    expect(outcome.kind).toBe('failed');
    expect(out).toEqual([]);
    expect(trace[0]).toContain('TERMIN is not available under ISPF; the CLIST has ended. Use READ or a panel.');
  });
  it('83: an unknown command is rejected with code 12, and the CLIST goes on', async () => {
    const { out, trace } = await run(['rm -rf x', 'WRITE &LASTCC']);
    expect(out).toEqual(['12']);
    expect(trace).toEqual(['COMMAND RM IS NOT AVAILABLE OUTSIDE TSO/E.']);
  });
  it('84: &SYSOUTTRAP keeps the output of a nested CLIST', async () => {
    const source = ['SET SYSOUTTRAP = 2', '%SUB', 'WRITE &SYSOUTLINE', 'SET I = 2', 'SET L = &STR(&&SYSOUTLINE&I)', 'WRITE &STR(&L) &SYSOUTLINE3.'];
    const { out } = await run(source, { library: { SUB: ['WRITE A', 'WRITENR B', 'WRITE C', 'WRITE D'] } });
    // Three lines were produced, but only two were to be saved.
    expect(out).toEqual(['3', 'BC ']);
  });
});

describe('assignment', () => {
  it.each([
    ['SET 1A = X', 940], ['SET A-B = X', 940], ['SET EQ = X', 940], ['SET LENGTH = X', 940], ['SET &STR = X', 940],
    ['SET SYSUID = X', 300], ['READ SYSTIME', 300], ['READDVAL SYSNEST', 300], ['DO SYSDATE = 1 TO 2\nEND', 300],
    ['SET L1 = X\nL1: WRITE', 944], ['SET P1 = X\nEXIT\nP1: PROC 0\nEND', 516], ['READDVAL L1\nL1: WRITE', 944],
    ['GLOBAL STR', 940], ['NGLOBAL SYSDATE', 300], ['OPENFILE EQ', 940],
    ['SET SYSSCAN = -1', 960], ['SET SYSSCAN = ABC', 960],
  ])('%s gives %i', async (source, expected) => {
    expect(await code(source.split('\n'), { files: { EQ: [] } })).toBe(expected);
  });
  it('checks the names that a command sets', async () => {
    expect(await code(['ISPEXEC VGET X'], { execute: () => ({ rc: 0, set: new Map([['SYSDATE', 'X']]) }) })).toBe(300);
  });
  it('substitutes compound names and names in variables', async () => {
    expect(await output('SET I = 3', 'SET &EMP&I = JO', 'SET F = IN', 'SET &&F = REC', 'WRITE &EMP3 &IN')).toEqual(['JO REC']);
  });
  it('limits the size of a value', async () => {
    expect(await code(['SET A = &STR(AAAAAAAAAA)', 'L: SET A = &STR(&A&A)', 'GOTO L'])).toBe(980);
  });
});

describe('case', () => {
  it('folds after the substitution, so &SYSDSN gets the name as written', async () => {
    const names: string[] = [];
    const { out } = await run(['CONTROL ASIS', "SET F = &STR('My/File')", 'CONTROL CAPS', 'WRITE &SYSDSN(&F) &SYSDSN(low.txt)'], {
      host: { sysdsn: (name) => { names.push(name); return 'OK'; } },
    });
    expect(names).toEqual(["'My/File'", 'low.txt']);
    expect(out).toEqual(['OK OK']);
  });
  it('uses the CONTROL setting of the moment in functions', async () => {
    expect(await output('WRITE &SYSINDEX(b,ABC)', 'CONTROL ASIS', 'WRITE &SYSINDEX(b,ABC)', 'SET SYSASIS = OFF', 'WRITE &SYSINDEX(b,ABC)')).toEqual(['2', '0', '2']);
  });
  it('folds ISPEXEC and ISREDIT but not other commands', async () => {
    const { commands } = await run(['ispexec vget abc', 'alloc f(in) da(my.txt)'], { codes: { ISPEXEC: 0, ALLOC: 0 } });
    expect(commands).toEqual(['ISPEXEC VGET ABC', 'alloc f(in) da(my.txt)']);
  });
  it('keeps text in any script', async () => {
    expect(await output('CONTROL ASIS', 'SET A = שלום 🌍 Straße', 'WRITE &A &LENGTH(&A)')).toEqual(['שלום 🌍 Straße 13']);
  });
});

describe('loops, SELECT and GOTO', () => {
  it('uses the value that the body gives the variable', async () => {
    expect(await output('DO I = 1 TO 5', 'WRITE &I', 'SET I = &I + 1', 'END')).toEqual(['1', '3', '5']);
  });
  it('checks the increment', async () => {
    expect(await code(['DO I = 2147483647 TO 2147483647', 'END'])).toBe(832);
    expect(await code(['DO I = 1 TO 2', 'SET I = ABC', 'END'])).toBe(852);
  });
  it.each([['DO I = 1 TO X\nEND', 500], ['DO I = X TO 1\nEND', 502], ['DO I = 1 TO 2 BY X\nEND', 504], ['DO WHILE ABC\nEND', 844]])('%s gives %i', async (source, expected) => {
    expect(await code(source.split('\n'))).toBe(expected);
  });
  it('starts the next pass after a GOTO to the END', async () => {
    expect(await output('DO I = 1 TO 3', 'IF &I = 2 THEN GOTO NEXT', 'WRITE &I', 'NEXT: END')).toEqual(['1', '3']);
  });
  it('leaves nested loops with GOTO, and starts them again', async () => {
    expect(await output('SET N = 0', 'A: DO I = 1 TO 2', 'DO J = 1 TO 2', 'SET N = &N + 1', 'IF &N = 1 THEN GOTO A', 'WRITE &I&J', 'END', 'END'))
      .toEqual(['11', '12', '21', '22']);
  });
  it('goes on after the END of a loop that a GOTO jumped into', async () => {
    expect(await output('GOTO IN', 'DO I = 1 TO 9', 'IN: WRITE IN', 'END', 'WRITE AFTER')).toEqual(['IN', 'AFTER']);
  });
  it('gives an error in a WHEN the line of the WHEN', async () => {
    const { outcome } = await run(['SELECT', 'WHEN (1 = 2) WRITE A', 'WHEN (1/0 = 2) WRITE B', 'END']);
    expect(outcome).toMatchObject({ kind: 'failed', code: 864, line: 3 });
  });
  it('does nothing when no WHEN is true and there is no OTHERWISE', async () => {
    expect(await output('SELECT (3)', 'WHEN (1) WRITE A', 'END', 'WRITE B')).toEqual(['B']);
  });
  it.each([['GOTO', 956], ['GOTO &NONE', 956], ['GOTO A-B', 948]])('%s gives %i', async (source, expected) => {
    expect(await code([source])).toBe(expected);
  });
});

describe('&LASTCC and &MAXCC', () => {
  it('stays the same in IF, DO and SELECT, and is 0 after a SET', async () => {
    const source = ['FAIL', 'IF &LASTCC = 1 THEN WRITE A', 'ELSE IF &LASTCC = 8 THEN DO', 'WRITE &LASTCC', 'END', 'WRITE &LASTCC &MAXCC'];
    expect((await run(source, { codes: { FAIL: 8 } })).out).toEqual(['8', '0 8']);
  });
  it('keeps what the CLIST assigns to it', async () => {
    expect(await output('SET LASTCC = 7', 'WRITE &LASTCC')).toEqual(['7']);
    expect(await code(['SET LASTCC = 7'])).toBe(7);
  });
  it('gives 964 when the CLIST ends with a code that is no number, without the ERROR routine', async () => {
    expect(await code(['ERROR WRITE NEVER', 'SET LASTCC = ABC'])).toBe(964);
  });
  it('ends with the code of the last command after an END command', async () => {
    expect(await code(['FAIL', 'SET X = 1', 'END'], { codes: { FAIL: 8 } })).toBe(8);
  });
});

describe('ERROR', () => {
  it('ends the CLIST without a routine, and shows the statement', async () => {
    const { outcome, out, trace } = await run(['SET A = ABC', 'SET X = &A+1', 'WRITE NEVER']);
    expect(outcome).toMatchObject({ kind: 'failed', code: 852, line: 2 });
    expect(out).toEqual([]);
    expect(trace[0]).toMatch(/^CLIST TEST, line 2: .*\(code 852\)$/);
    expect(trace.slice(1)).toEqual(['  SET X = &A+1', '  SET X = ABC+1']);
  });
  it('shows the condition of the loop when it fails at the END', async () => {
    const { outcome, trace } = await run(['SET A = 1', 'DO UNTIL &A+1 = 2', 'SET A = X', 'END']);
    expect(outcome).toMatchObject({ kind: 'failed', code: 852, line: 4 });
    expect(trace.at(-1)).toBe('  DO UNTIL X+1 = 2');
  });
  it('handles the errors that the parser found', async () => {
    expect(await output('ERROR DO', 'WRITE &LASTCC', 'RETURN', 'END', 'EXIT NOW', 'WRITE ON')).toEqual(['304', 'ON']);
  });
  it('acts as RETURN when the routine just ends', async () => {
    expect(await output('ERROR WRITE E&LASTCC', 'SET X = A+1', 'WRITE ON &LASTCC')).toEqual(['E852', 'ON 0']);
  });
  it('keeps &LASTCC in the routine, and RETURN CODE sets it', async () => {
    const source = ['ERROR DO', 'SET A = 1', 'OTHER', 'WRITE &LASTCC', 'RETURN CODE(3)', 'END', 'FAIL', 'WRITE &LASTCC &MAXCC'];
    expect((await run(source, { codes: { FAIL: 8, OTHER: 4 } })).out).toEqual(['8', '3 8']);
  });
  it('ends the CLIST with 908 after an error in the routine', async () => {
    expect(await code(['ERROR SET X = A+1', 'SET Y = B+1'])).toBe(908);
    // Also in a subprocedure that the routine calls.
    expect(await code(['ERROR SYSCALL S', 'SET Y = B+1', 'EXIT', 'S: PROC 0', 'SET Z = C+1', 'END'])).toBe(908);
  });
  it('skips a control statement that failed as a whole', async () => {
    expect(await output('ERROR RETURN', 'IF A+1 = 2 THEN WRITE T', 'ELSE WRITE E', 'DO WHILE A+1 = 2', 'WRITE D', 'END', 'WRITE ON')).toEqual(['ON']);
  });
  it('keeps the loops that were active, wherever the routine stands and whatever loops it has', async () => {
    expect(await output('ERROR DO', 'DO J = 1 TO 2', 'WRITENR &J', 'END', 'WRITE', 'RETURN', 'END', 'DO I = 1 TO 2', 'SET X = A+1', 'WRITE I&I', 'END'))
      .toEqual(['12', 'I1', '12', 'I2']);
  });
  it('can leave the routine with GOTO, and an error after that is handled again', async () => {
    const source = ['SET N = 0', 'ERROR GOTO FIX', 'AGAIN: SET N = &N + 1', 'IF &N < 3 THEN SET X = A+1', 'WRITE &N', 'EXIT', 'FIX: WRITE FIX', 'GOTO AGAIN'];
    expect(await output(...source)).toEqual(['FIX', 'FIX', '3']);
  });
  it('jumps inside the routine without leaving it', async () => {
    expect(await output('ERROR DO', 'GOTO IN', 'WRITE BAD', 'IN: WRITE IN &LASTCC', 'RETURN', 'END', 'DO I = 1 TO 2', 'SET X = A+1', 'END', 'WRITE &I')).toEqual(['IN 852', 'IN 852', '3']);
  });
  it('without operands shows the statement and goes on with code 0', async () => {
    const { out, trace } = await run(['ERROR', 'SET X = A+1', 'WRITE &LASTCC']);
    expect(out).toEqual(['0']);
    expect(trace).toEqual(['SET X = A+1']);
  });
  it('without operands does nothing when LIST is on', async () => {
    expect(await code(['CONTROL LIST', 'ERROR', 'SET X = A+1'])).toBe(852);
    const { out, trace } = await run(['CONTROL LIST', 'ERROR', 'FAIL', 'WRITE &LASTCC'], { codes: { FAIL: 8 } });
    expect([out, trace]).toEqual([['8'], ['FAIL']]);
  });
  it('ignores an assignment to &LASTCC in the routine', async () => {
    expect(await output('ERROR DO', 'SET LASTCC = 5', 'WRITE &LASTCC', 'RETURN', 'END', 'SET X = A+1', 'WRITE &LASTCC')).toEqual(['852', '0']);
  });
  it('is not run by LISTDSI', async () => {
    const { out } = await run(['ERROR WRITE BAD', 'LISTDSI my.txt FILE', 'WRITE &LASTCC &SYSREASON'], {
      host: { listdsi: async (operands) => ({ rc: 16, set: new Map([['SYSREASON', operands === 'my.txt FILE' ? '5' : 'x']]) }) },
    });
    expect(out).toEqual(['16 5']);
  });
});

describe('subprocedures', () => {
  it('skips a PROC that the main code reaches', async () => {
    expect(await output('WRITE A', 'S: PROC 0', 'WRITE BAD', 'END', 'WRITE B')).toEqual(['A', 'B']);
  });
  it('calls itself', async () => {
    const source = ['SET R = 1', 'SYSCALL F 5 R', 'WRITE &R', 'EXIT', 'F: PROC 2 N P', 'SYSREF P', 'IF &N > 1 THEN DO', 'SET P = &P * &N', 'SYSCALL F &N-1 P', 'END', 'END'];
    expect(await output(...source)).toEqual(['120']);
  });
  it('limits the depth', async () => {
    const { outcome } = await run(['SYSCALL F', 'EXIT', 'F: PROC 0', 'SYSCALL F', 'END']);
    expect(outcome).toMatchObject({ kind: 'failed', code: 999, message: expect.stringContaining(String(MAX_CALLS)) });
  });
  it('gives null for missing parameters, defaults for keywords, and refuses unknown ones', async () => {
    const proc = ['EXIT', 'S: PROC 2 A B K(DEF) V() W', 'WRITE &A./&B./&K./&V./&W', 'END'];
    expect(await output('SYSCALL S 1+2', ...proc)).toEqual(['3//DEF//']);
    expect(await output("SYSCALL S &STR(X Y),Z V('P Q') W K(N)", ...proc)).toEqual(['X Y/Z/N/P Q/W']);
    expect(await code(['SYSCALL S 1 2 NO', ...proc])).toBe(560);
  });
  it('gives codes 572 and 576 for SYSREF', async () => {
    expect(await code(['SYSCALL S', 'EXIT', 'S: PROC 1 A', 'SYSREF A', 'END'])).toBe(572);
    expect(await code(['SYSCALL S X', 'EXIT', 'S: PROC 1 A', 'SYSREF B', 'END'])).toBe(576);
    expect(await code(['SYSREF B'])).toBe(576);
  });
  it('shares NGLOBAL variables by name and keeps their value', async () => {
    expect(await output('SET V = 1', 'NGLOBAL V', 'SYSCALL S', 'WRITE &V', 'EXIT', 'S: PROC 0', 'WRITE &V', 'SET V = 2', 'END')).toEqual(['1', '2']);
    expect(await code(['SYSCALL S 1', 'EXIT', 'S: PROC 1 A', 'NGLOBAL A', 'END'])).toBe(312);
  });
  it('undoes CONTROL options and ERROR when it returns', async () => {
    const source = ['SYSCALL S', 'WRITE low', 'SET X = A+1', 'EXIT', 'S: PROC 0', 'CONTROL ASIS', 'ERROR RETURN', 'WRITE low', 'END'];
    const { out, outcome } = await run(source);
    expect(out).toEqual(['low', 'LOW']);
    expect(codeOf(outcome)).toBe(852);
  });
  it('inherits the ERROR routine, which returns into the subprocedure', async () => {
    expect(await output('ERROR DO', 'WRITE E &V', 'RETURN', 'END', 'SYSCALL S', 'WRITE BACK', 'EXIT', 'S: PROC 0', 'SET V = IN', 'SET X = A+1', 'WRITE ON', 'END'))
      .toEqual(['E IN', 'ON', 'BACK']);
  });
  it('ends the calls before a GOTO in an inherited routine', async () => {
    const source = ['SET V = MAIN', 'ERROR GOTO OUT', 'DO I = 1 TO 2', 'SYSCALL S1', 'END', 'WRITE BAD', 'OUT: WRITE &V &I', 'RETURN', 'WRITE HERE', 'EXIT',
      'S1: PROC 0', 'SYSCALL S2', 'END', 'S2: PROC 0', 'SET V = SUB', 'SET X = A+1', 'END'];
    // RETURN does nothing, because no call and no routine is left.
    expect(await output(...source)).toEqual(['MAIN 1', 'HERE']);
  });
  it('runs no ERROR routine for RETURN CODE, and does not change &MAXCC', async () => {
    expect(await output('ERROR WRITE BAD', 'SYSCALL S', 'WRITE &LASTCC &MAXCC', 'EXIT', 'S: PROC 0', 'RETURN CODE(8)', 'END')).toEqual(['8 0']);
  });
  it('makes &LASTCC null with RETURN CODE()', async () => {
    expect(await output('SYSCALL S', 'WRITE [&LASTCC]', 'EXIT', 'S: PROC 0', 'RETURN CODE()', 'END')).toEqual(['[]']);
  });
  it.each([['ERROR', 580], ['ATTN', 584]])('refuses %s in a routine of a subprocedure', async (statement) => {
    const { trace } = await run(['SYSCALL S', 'EXIT', 'S: PROC 0', 'ERROR DO', `${statement} WRITE X`, 'RETURN', 'END', 'SET X = A+1', 'END']);
    // It is an error in an ERROR routine, so the code is 908 and the message has the first one.
    expect(trace[0]).toMatch(statement === 'ERROR' ? /code 580.*code 908/ : /code 584.*code 908/);
  });
});

describe('GLOBAL', () => {
  it('accepts a statement that runs again, and declares new names with it', async () => {
    expect(await output('SYSCALL S', 'SYSCALL S', 'WRITE &G', 'EXIT', 'S: PROC 0', 'GLOBAL G', 'SET G = &G.X', 'END')).toEqual(['XX']);
    expect(await output('DO I = 1 TO 2', 'GLOBAL X&I', 'SET X&I = &I', 'END', 'WRITE &X1&X2')).toEqual(['12']);
    expect(await code(['GLOBAL A', 'GLOBAL A'])).toBe(312);
  });
  it('limits the storage and the number of names for all CLISTs together', async () => {
    // One string that is used again and again, so that the test itself needs little memory.
    const value = 'A'.repeat(1_000_000);
    const globals = new GlobalVariables();
    for (let i = 0; i <= 100; i++) globals.declare();
    for (let i = 1; i <= 100; i++) globals.set(i, value);
    expect(await code(['GLOBAL A', 'SET A = X'], { request: { level: 2, globals } })).toBe(980);
    globals.set(1, '');
    expect(await code(['GLOBAL A', 'SET A = X'], { request: { level: 2, globals } })).toBe(0);
    while (globals.size < MAX_GLOBALS) globals.declare();
    expect(() => globals.declare()).toThrow(ClistError);
  });  it('refuses more names than the first CLIST has, and names that are in use', async () => {
    const { out } = await run(['GLOBAL A', '%SUB', 'WRITE &LASTCC'], { library: { SUB: ['GLOBAL X Y'] } });
    expect(out).toEqual(['312']);
    expect(await code(['SET A = 1', 'GLOBAL A'])).toBe(312);
  });
  it('starts a new chain for ISPEXEC', async () => {
    const seen: boolean[] = [];
    await run(['GLOBAL A', 'ISPEXEC SELECT CMD(%X)', 'EXEC X'], { execute: (c) => { seen.push(c.globals !== undefined); return { rc: 0 }; } });
    expect(seen).toEqual([false, true]);
  });
});

describe('PROC of the main procedure', () => {
  const args = (text: string, input: string[] = []): Setup => ({ request: { args: text }, input });
  it('keeps the quotes of a positional parameter and removes those of a keyword', async () => {
    const { out } = await run(['PROC 1 D K()', 'WRITE &D &K'], args("'user.x' k('it''s (me')"));
    expect(out).toEqual(["'USER.X' IT'S (ME"]);
  });
  it('accepts shortened keywords', async () => {
    const source = ['PROC 0 STATE() STREET() PRINT', 'WRITE &STATE &STREET &PRINT'];
    expect((await run(source, args('sta(ny) str(main) p'))).out).toEqual(['NY MAIN PRINT']);
    expect(await code(source, args('st(ny)'))).toBe(560);
  });
  it('asks again until there is a value, and asks for a keyword without one', async () => {
    const { out } = await run(['PROC 1 A K()', 'WRITE &A &K'], args('', ['', '  ', 'x']));
    expect(out).toEqual([...Array.from({ length: 3 }, () => 'ENTER POSITIONAL PARAMETER A -'), 'X ']);
    expect((await run(['PROC 0 K()', 'WRITE &K'], args('k', ['a b']))).out).toEqual(['ENTER VALUE FOR KEYWORD K -', 'A B']);
  });
  it('is interrupted when the user cancels, and fails in background', async () => {
    expect(await code(['PROC 1 A'], { input: [undefined] })).toBe('interrupted');
    expect(await code(['PROC 1 A'], { system: { foreground: false } })).toBe(976);
  });
  it('names a parameter that is too much', async () => {
    const { outcome } = await run(['PROC 1 A'], args('x y'));
    expect(outcome).toMatchObject({ kind: 'failed', code: 560, message: expect.stringContaining('Y') });
  });
  it('ignores parameters without PROC, with a message', async () => {
    const { out, trace } = await run(['WRITE A'], args('x'));
    expect([out, trace.length]).toEqual([['A'], 1]);
  });
  it('gives no parameters to PROC 0 of an edit macro, and refuses positional names there', async () => {
    const { outcome, trace } = await run(['PROC 0', 'EXIT CODE(1)'], { request: { args: 'a b', editMacro: true } });
    expect([codeOf(outcome), trace]).toEqual([1, []]);
    expect(await code(['PROC 1 A'], { request: { args: 'a', editMacro: true } })).toBe(560);
  });
});

describe('splitting values', () => {
  it('follows the rules of READ', () => {
    expect(splitInput('15,24,,73')).toEqual(['15', '24', '', '73']);
    expect(splitInput("'15' '24' '' '73'")).toEqual(['15', '24', '', '73']);
    expect(splitInput("a , b\t'it''s x'y O'BRIEN 'open")).toEqual(['a', 'b', "it's x", 'y', "O'BRIEN", "'open"]);
    expect(splitInput(',a,')).toEqual(['', 'a']);
  });
  it('does not take much time for many open parentheses and quotes', () => {
    const start = performance.now();
    splitValues(FlaggedText.source('('.repeat(100_000)), true);
    splitValues(FlaggedText.source(" '".repeat(100_001)), true);
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('takes the last one of a keyword that is given twice', () => {
    const proc = { positional: [], keywords: [{ name: 'K', takesValue: true, initial: '' }] };
    const bound = bindParameters(proc, splitValues(FlaggedText.source('K K(1) K (2)'), true));
    expect([bound.values.get('K')?.toString(), bound.withoutValue]).toEqual(['2', []]);
  });
});

describe('READ and ATTN', () => {
  it('joins continued input', async () => {
    const { out } = await run(['READ', 'WRITE &SYSDVAL'], { input: ['a +', '   b -', '  c'] });
    expect(out).toEqual(['A B   C']);
  });
  it('fails in background', async () => {
    expect(await code(['READ A'], { system: { foreground: false } })).toBe(976);
  });
  it('ends the CLIST when the user cancels and there is no routine', async () => {
    const { outcome, out, trace } = await run(['READ A', 'WRITE NEVER'], { input: [undefined] });
    expect([outcome.kind, out, trace.length]).toEqual(['interrupted', [], 1]);
  });
  it('runs the routine, and ends after it without CONTROL MAIN', async () => {
    const { outcome, out } = await run(['ATTN DO', 'WRITE ATT', 'RETURN', 'END', 'READ A', 'WRITE NEVER'], { input: [undefined] });
    expect([outcome.kind, out]).toEqual(['interrupted', ['ATT']]);
  });
  it('goes on after the READ with RETURN, and reads again after a null line', async () => {
    const source = (last: string): string[] => ['CONTROL MAIN', 'ATTN DO', 'WRITE ATT', last, 'END', 'SET A = OLD', 'READ A', 'WRITE &A'];
    expect((await run(source('RETURN'), { input: [undefined] })).out).toEqual(['ATT', 'OLD']);
    expect((await run(source('&NULL'), { input: [undefined, 'new'] })).out).toEqual(['ATT', 'NEW']);
  });
  it('goes from a nested CLIST to its caller', async () => {
    const library = { SUB: ['DO WHILE 1=1', 'END'] };
    const prepare = (one: ClistRun, name: string): void => { if (name === '%SUB') setTimeout(() => one.interrupt(), 10); };
    const handled = await run(['CONTROL MAIN', 'ERROR WRITE BAD', 'ATTN DO', 'WRITE ATT', 'RETURN', 'END', '%SUB', 'WRITE ON &MAXCC'], { library, prepare });
    expect(handled.out).toEqual(['ATT', 'ON 12']);
    const ended = await run(['WRITE A', '%SUB', 'WRITE BAD'], { library, prepare });
    expect([ended.outcome.kind, ended.out]).toEqual(['interrupted', ['A']]);
    expect(ended.trace.at(-1)).toBe('CLIST TEST was interrupted at line 2');
  });
  it('goes through three levels only as far as a routine lets it', async () => {
    const prepare = (one: ClistRun, name: string): void => { if (name === '%LOW') setTimeout(() => one.interrupt(), 10); };
    const top = ['CONTROL MAIN', 'ATTN DO', 'WRITE ATT TOP', 'RETURN', 'END', '%MID', 'WRITE TOP ON'];
    const middle = ['ATTN DO', 'WRITE ATT MID', 'RETURN', 'END', '%LOW', 'WRITE MID ON'];
    const LOW = ['DO WHILE 1=1', 'END'];
    // With MAIN the middle one handles it, and the first one hears nothing of it.
    expect((await run(top, { library: { MID: ['CONTROL MAIN', ...middle], LOW }, prepare })).out).toEqual(['ATT MID', 'MID ON', 'TOP ON']);
    // Without it the middle one ends after its routine, and the interruption goes on to the first one.
    expect((await run(top, { library: { MID: middle, LOW }, prepare })).out).toEqual(['ATT MID', 'ATT TOP', 'TOP ON']);
  });
  it('runs no ERROR routine for a command that is interrupted in an ATTN routine', async () => {
    const source = ['CONTROL MAIN', 'ERROR WRITE BAD', 'ATTN DO', 'CMD', 'WRITE ATT &LASTCC', 'RETURN', 'END', 'READ', 'WRITE ON'];
    expect((await run(source, { input: [undefined], execute: () => ({ rc: 12, interrupted: true }) })).out).toEqual(['ATT 12', 'ON']);
  });
  it('waits for the command that is running, and does not run it again', async () => {
    let one: ClistRun | undefined;
    const { out, commands } = await run(['CONTROL MAIN', 'ATTN DO', 'WRITE ATT', '&NULL', 'END', 'CMD', 'WRITE ON'], {
      prepare: (r) => { one = r; },
      execute: async () => { one?.interrupt(); await new Promise((resolve) => setTimeout(resolve, 5)); return { rc: 0 }; },
    });
    expect([out, commands]).toEqual([['ATT', 'ON'], ['CMD']]);
  });
  it('can interrupt an ERROR routine, which then goes on with the same &LASTCC', async () => {
    let one: ClistRun | undefined;
    const source = ['CONTROL MAIN', 'ATTN DO', 'WRITE ATT &LASTCC', 'RETURN CODE(3)', 'END', 'ERROR DO', 'CMD', 'WRITE ERR &LASTCC', 'RETURN', 'END', 'SET X = A+1', 'WRITE ON'];
    const { out } = await run(source, { prepare: (r) => { one = r; }, execute: () => { one?.interrupt(); return { rc: 0 }; } });
    expect(out).toEqual(['ATT 852', 'ERR 852', 'ON']);
  });
  it('stops an endless loop with the attention key', async () => {
    let one: ClistRun | undefined;
    const timer = setTimeout(() => one?.interrupt(), 20);
    const { outcome } = await run(['DO WHILE 1=1', 'END'], { prepare: (r) => { one = r; } });
    clearTimeout(timer);
    expect(outcome.kind).toBe('interrupted');
  });
  it('can leave an endless loop with GOTO in the routine', async () => {
    let one: ClistRun | undefined;
    setTimeout(() => one?.interrupt(), 20);
    const { outcome, out } = await run(['ATTN GOTO OUT', 'DO WHILE 1=1', 'END', 'OUT: WRITE OUT', 'EXIT CODE(2)'], { prepare: (r) => { one = r; } });
    expect([codeOf(outcome), out]).toEqual([2, ['OUT']]);
  });
});

describe('the AbortSignal', () => {
  it.each([
    ['a loop', ['DO WHILE 1=1', 'END']],
    ['a GOTO', ['L: GOTO L']],
    ['an ERROR routine', ['ERROR GOTO L', 'L: SET X = A+1']],
    ['commands that are ready at once', ['L: CMD', 'GOTO L']],
  ])('stops %s, and other work goes on until then', async (_name, source) => {
    const abort = new AbortController();
    let ticks = 0;
    const timer = setInterval(() => { if (++ticks === 3) abort.abort(); }, 5);
    const { outcome, files } = await run(source, { signal: abort.signal, codes: { CMD: 0 } });
    clearInterval(timer);
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(files.closed).toBe(1);
  });
  it('does not wait for a host that never answers', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 10);
    const never = (): Promise<never> => new Promise(() => undefined);
    expect(await code(['READ'], { signal: abort.signal, host: { read: never } })).toBe('cancelled');
  });
  it('does not wait for a command that is running', async () => {
    const abort = new AbortController();
    const { outcome } = await run(['CMD'], { signal: abort.signal, execute: () => { setTimeout(() => abort.abort(), 5); return new Promise(() => undefined); } });
    expect(outcome.kind).toBe('cancelled');
  });
  it.each([
    ['open', ['OPENFILE IN']],
    ['get', ['OPENFILE IN', 'GETFILE IN']],
    ['put', ['OPENFILE IN OUTPUT', 'PUTFILE IN']],
    ['close', ['OPENFILE IN', 'CLOSFILE IN']],
  ])('does not wait for the file call %s, and closes the files', async (method, source) => {
    const abort = new AbortController();
    const files = new FakeFiles(new Map([['IN', ['a']]]));
    Object.assign(files, { [method]: () => { setTimeout(() => abort.abort(), 5); return new Promise(() => undefined); } });
    expect(await code(source, { signal: abort.signal, host: { files } })).toBe('cancelled');
    expect(files.closed).toBe(1);
  });
  it('limits the time for closing the files only after the abort', async () => {
    // Only these two, because the interpreter needs a real setImmediate.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const abort = new AbortController();
      const files = new FakeFiles(new Map());
      const closing = new Promise<void>((resolve) => {
        files.closeAll = () => { resolve(); return new Promise(() => undefined); };
      });
      let ended = false;
      const running = run(['WRITE A'], { signal: abort.signal, host: { files } }).then((result) => { ended = true; return result; });
      await closing;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ended).toBe(false);
      abort.abort();
      await vi.advanceTimersByTimeAsync(5000);
      expect((await running).outcome.kind).toBe('cancelled');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    ['is done', undefined],
    ['fails with a CLIST error', new ClistError(348, 0, 'The disk is full')],
    ['fails in another way', new Error('host is broken')],
  ])('is cancelled when the abort comes while the files are closed, also when that %s', async (_name, problem) => {
    const abort = new AbortController();
    const files = new FakeFiles(new Map());
    files.closeAll = async () => {
      abort.abort();
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (problem) throw problem;
    };
    expect((await run(['WRITE A'], { signal: abort.signal, host: { files } })).outcome).toEqual({ kind: 'cancelled' });
  });
  it('stops a long SELECT', async () => {
    const abort = new AbortController();
    let ticks = 0;
    const timer = setInterval(() => { if (++ticks === 3) abort.abort(); }, 5);
    const clauses = Array.from({ length: 5000 }, () => 'WHEN (&LENGTH(&STR(&B)) = 1) WRITE X');
    const start = performance.now();
    const { outcome } = await run([`SET B = ${'A'.repeat(100_000)}`, 'SELECT', ...clauses, 'END'], { signal: abort.signal });
    clearInterval(timer);
    expect(outcome.kind).toBe('cancelled');
    // Far less than all clauses take.
    expect(performance.now() - start).toBeLessThan(3000);
  });
  it('leaves no listener after a host call that throws at once', async () => {
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    await expect(run(['CMD'], { signal, host: { execute: () => { throw new Error('host is broken'); } } })).rejects.toThrow('host is broken');
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });
  it('runs nothing when it is aborted already', async () => {
    const { outcome, out } = await run(['WRITE A'], { signal: AbortSignal.abort() });
    expect([outcome.kind, out]).toEqual(['cancelled', []]);
  });
});

describe('CONTROL', () => {
  it('shows the options', async () => {
    expect(await output('CONTROL MAIN ASIS LIST', 'CONTROL')).toEqual(['NOPROMPT NOSYMLIST LIST NOCONLIST NOCAPS MSG NOFLUSH MAIN END(END)']);
  });
  it('is the same as the control variables', async () => {
    expect(await output('SET SYSASIS = ON', 'write', 'WRITE a &SYSASIS &SYSFLUSH &SYSMSG')).toEqual(['a ON ON ON']);
  });
  it('lists statements before and after substitution, and commands', async () => {
    const source = ['SET A = 1', 'CONTROL SYMLIST', 'WRITE &A', 'CONTROL NOSYMLIST CONLIST', 'WRITE &A', 'IF &A = 1 THEN CMD &A', 'CONTROL NOCONLIST LIST', 'CMD &A'];
    const { trace } = await run(source, { codes: { CMD: 0 } });
    expect(trace).toEqual(['WRITE &A', 'CONTROL NOSYMLIST CONLIST', 'CONTROL NOSYMLIST CONLIST', 'WRITE 1', 'IF 1 = 1 THEN', 'CMD 1']);
  });
  it('tells the command about MSG and PROMPT', async () => {
    const seen: [boolean, boolean][] = [];
    await run(['CMD', 'CONTROL NOMSG PROMPT', 'CMD'], { execute: (c) => { seen.push([c.messages, c.prompt]); return { rc: 0 }; } });
    expect(seen).toEqual([[true, false], [false, true]]);
  });
});

describe('files', () => {
  it('reads, writes and closes, with the name in a variable', async () => {
    const { files, outcome } = await run(['SET F = OUT', 'OPENFILE IN', 'OPENFILE &F OUTPUT', 'GETFILE IN', 'SET &&F = [&IN]', 'PUTFILE &F', 'CLOSFILE IN'], {
      files: { IN: ['a b'], OUT: ['old'] },
    });
    expect(outcome).toEqual({ kind: 'completed', rc: 0, quit: false });
    expect(files.content.get('OUT')).toEqual(['[A B]']);
    expect(files.closed).toBe(1);
  });
  it('keeps an ampersand in a record', async () => {
    const { files } = await run(['OPENFILE IN', 'GETFILE IN', 'SET OUT = &SYSNSUB(1,&IN)', 'OPENFILE OUT OUTPUT', 'SET OUT = &SYSNSUB(1,&IN)', 'PUTFILE OUT'], {
      files: { IN: ['A &B C'], OUT: [] },
    });
    expect(files.content.get('OUT')).toEqual(['A &B C']);
  });
  it.each([['OPENFILE', 332], ['GETFILE TOOLONGNAME', 332], ['OPENFILE IN BOTH', 344], ['OPENFILE IN A,B', 340], ['GETFILE IN', 352], ['PUTFILE IN', 360], ['CLOSFILE IN', 368]])('%s gives %i', async (source, expected) => {
    expect(await code([source], { files: { IN: [] } })).toBe(expected);
  });
  it('reports an error when the files are closed at the end', async () => {
    const files = new FakeFiles(new Map());
    files.closeAll = async () => { throw new ClistError(348, 0, 'The disk is full'); };
    expect(await code(['WRITE A'], { host: { files } })).toBe(348);
  });
});

describe('commands', () => {
  it('never runs a CLIST statement from a variable or from DATA', async () => {
    const { commands, trace } = await run(['SET C = &STR(SET X = 1)', '&C', 'DATA', 'WRITE A', 'ENDDATA', 'set y = 1']);
    expect(commands).toEqual(['SET X = 1', 'WRITE A', 'set y = 1']);
    expect(trace.at(-1)).toBe('COMMAND SET IS NOT AVAILABLE OUTSIDE TSO/E. CLIST statement names must be uppercase.');
  });
  it('does nothing for a null line', async () => {
    const { commands, out } = await run(['&NONE', 'WRITE A']);
    expect([commands, out]).toEqual([[], ['A']]);
  });
  it('gives 968 for DATA PROMPT', async () => {
    expect(await code(['CMD', 'DATA PROMPT', 'YES', 'ENDDATA'], { codes: { CMD: 0 } })).toBe(968);
  });
  it('gives the command the variables of the procedure, and takes those that it sets', async () => {
    const values: (string | undefined)[][] = [];
    const { out } = await run(['SET A = 1', 'SYSCALL S', 'WRITE &B', 'EXIT', 'S: PROC 0', 'SET A = 2', 'ISPEXEC X', 'WRITE &B', 'END'], {
      execute: async (c) => { values.push(await c.getVariables(['A', 'b', 'NONE'])); return { rc: 0, set: new Map([['B', 'low & 1']]) }; },
    });
    expect(values).toEqual([['2', undefined, undefined]]);
    expect(out).toEqual(['LOW & 1', '']);
  });
  it('unwinds with EXIT QUIT to a CLIST with NOFLUSH', async () => {
    const library = { ONE: ['%TWO', 'WRITE BAD'], TWO: ['EXIT CODE(4) QUIT'] };
    expect((await run(['CONTROL NOFLUSH', '%ONE', 'WRITE &LASTCC'], { library })).out).toEqual(['4']);
    const { outcome, out } = await run(['%ONE', 'WRITE BAD'], { library });
    expect([outcome, out]).toEqual([{ kind: 'completed', rc: 4, quit: true }, []]);
  });
  it('limits CLISTs that call themselves', async () => {
    const { trace } = await run(['%SELF'], { library: { SELF: ['%SELF'] } });
    expect(trace[0]).toContain(`more than ${MAX_LEVEL} levels`);
  });
  it('rejects with an exception of the host, after closing the files', async () => {
    const files = new FakeFiles(new Map());
    await expect(run(['CMD'], { host: { files }, execute: () => { throw new Error('host is broken'); } })).rejects.toThrow('host is broken');
    expect(files.closed).toBe(1);
  });
});

describe('control variables', () => {
  it('tells the date, the time, the user and the screen', async () => {
    expect(await output('WRITE &SYSDATE &SYSSDATE &SYSJDATE &SYS4DATE &SYS4SDATE &SYS4JDATE', 'WRITE &SYSTIME &SYSSTIME', 'WRITE &SYSUID &SYSPREF &SYSLTERM &SYSWTERM &SYSENV &SYSISPF &SYSCPU'))
      .toEqual(['01/05/26 26/01/05 26.005 01/05/2026 2026/01/05 2026.005', '07:08:09 07:08', 'MOSHE MOSHE 43 132 FORE ACTIVE 1.50']);
  });
  it('knows how the CLIST was called, and the last command', async () => {
    const { out } = await run(['WRITE &SYSNEST/&SYSICMD/&SYSPCMD', '%SUB', 'WRITE &SYSPCMD'], { library: { SUB: ['WRITE &SYSNEST/&SYSICMD/&SYSPCMD'] } });
    expect(out).toEqual(['NO//EXEC', 'YES/SUB/EXEC', '%SUB']);
    const macro = await run(['WRITE &SYSPCMD &SYSSCMD', 'ISREDIT X', 'WRITE &SYSPCMD &SYSSCMD'], { request: { editMacro: true }, codes: { ISREDIT: 0 } });
    expect(macro.out).toEqual(['EDIT EXEC', 'EDIT ISREDIT']);
  });
});
