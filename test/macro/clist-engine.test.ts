import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClistEngine, detectLanguage, readProgram, systemInformation,
  type ClistFileCommand, type ClistFileService, type ClistHostResult, type ClistMacroHost, type ClistMacroOutcome, type FoundProgram, type ProgramReference,
} from '../../packages/macro/src/clist/engine.ts';
import { ClistError } from '../../packages/macro/src/clist/errors.ts';
import type { ClistFiles } from '../../packages/macro/src/clist/interpreter.ts';
import type { HostCommand, MacroOutcome, MacroRequest, RexxEngine } from '../../packages/macro/src/engine.ts';

interface Setup {
  /** Programs by their name in uppercase. Those that start with a REXX comment are REXX. */
  readonly library?: Record<string, readonly string[]>;
  readonly args?: string;
  /** Answers for `read`; undefined is a cancelled one. */
  readonly input?: readonly (string | undefined)[];
  /** The host has no `read`, only `pull`. */
  readonly onlyPull?: boolean;
  readonly execute?: (command: HostCommand) => Promise<ClistHostResult> | ClistHostResult;
  readonly rexx?: RexxEngine['run'];
  /** What the REXX engine says of itself; true unless given. */
  readonly restricts?: boolean;
  /** Programs of `library` that were not UTF-8. */
  readonly broken?: readonly string[];
  readonly onFiles?: (signal: AbortSignal) => void;
  readonly files?: Partial<ClistFiles>;
  readonly fileCommand?: (command: ClistFileCommand) => Promise<number>;
  readonly signal?: AbortSignal;
  readonly prepare?: (engine: ClistEngine, request: MacroRequest, host: ClistMacroHost) => void;
}
interface Result {
  readonly outcome: ClistMacroOutcome;
  readonly said: string[];
  readonly traced: string[];
  /** Environment and text of the commands that reached the macro host. */
  readonly commands: string[];
  readonly lookups: ProgramReference[];
}

async function run(source: readonly string[], setup: Setup = {}): Promise<Result> {
  const said: string[] = [];
  const traced: string[] = [];
  const commands: string[] = [];
  const lookups: ProgramReference[] = [];
  const input = [...(setup.input ?? [])];
  const files: ClistFiles = {
    open: async () => undefined, get: async () => { throw new ClistError(400, 0, 'End of file'); },
    put: async () => undefined, close: async () => undefined, closeAll: async () => undefined, ...setup.files,
  };
  const service: ClistFileService = {
    files: () => files, sysdsn: () => 'DATASET NOT FOUND', listdsi: async () => ({ rc: 16 }),
    command: setup.fileCommand ?? (async () => 0),
  };
  const engine = new ClistEngine({
    system: systemInformation({ foreground: true, ispf: true, screen: () => ({ lines: 30, columns: 100 }) }),
    files: (signal) => { setup.onFiles?.(signal); return service; },
    find: async (reference): Promise<FoundProgram | undefined> => {
      lookups.push(reference);
      const name = reference.name.toUpperCase();
      const lines = setup.library?.[name];
      return lines && { path: `/macros/${name}`, source: lines.join('\n'), language: /^\/\* REXX/.test(lines[0] ?? '') ? 'REXX' : 'CLIST', utf8: !setup.broken?.includes(name) };
    },
    rexx: () => ({ id: 'fake', restricts: setup.restricts ?? true, run: setup.rexx ?? (async () => ({ kind: 'completed', rc: 0, result: '' })) }),
  });
  const host: ClistMacroHost = {
    execute: async (command) => {
      commands.push(`${command.environment}: ${command.text}`);
      return setup.execute ? setup.execute(command) : { rc: 0 };
    },
    say: (text) => void said.push(text),
    trace: (text) => void traced.push(text),
    pull: async () => input.shift() ?? '',
    ...(setup.onlyPull ? {} : { read: async () => input.shift() }),
  };
  const request: MacroRequest = {
    name: '/macros/main.clist', source: source.join('\n'), args: setup.args ?? '', environments: ['TSO', 'ISREDIT', 'ISPEXEC'], defaultEnvironment: 'TSO',
  };
  setup.prepare?.(engine, request, host);
  const outcome = await engine.run(request, host, setup.signal ?? new AbortController().signal);
  return { outcome, said, traced, commands, lookups };
}
const completed = (rc: number): MacroOutcome => ({ kind: 'completed', rc, result: '' });
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('outcomes', () => {
  it('gives the return code and binds the parameters to PROC', async () => {
    const { outcome, said } = await run(['PROC 1 NAME STATE(NY)', 'WRITE &NAME-&STATE &SYSICMD', 'EXIT CODE(3)'], { args: 'joe state(ca)' });
    expect(outcome).toEqual(completed(3));
    expect(said).toEqual(['JOE-CA MAIN']);
  });

  it('reports an error of a statement with its line', async () => {
    const { outcome, traced } = await run(['WRITE A', 'SET X = 1 / 0']);
    expect(outcome).toMatchObject({ kind: 'rexxError', code: 864 });
    expect(traced[0]).toMatch(/^CLIST MAIN, line 2: /);
    expect(outcome).toMatchObject({ message: traced[0] });
  });

  it('runs nothing of a CLIST that cannot be loaded, and shows the line', async () => {
    const { outcome, said, traced } = await run(['WRITE A', 'DO WHILE 1 = 1', 'WRITE B']);
    expect(outcome).toMatchObject({ kind: 'rexxError', message: expect.stringMatching(/^CLIST MAIN, line \d+: /) });
    expect(said).toEqual([]);
    expect(traced[1]).toMatch(/^ {2}\S/);
  });

  it('passes an exception of the macro host on', async () => {
    const stop = new Error('severe');
    await expect(run(['ISREDIT FIND X'], { execute: () => { throw stop; } })).rejects.toBe(stop);
  });
});

describe('commands for ISPF and the editor', () => {
  it('sends them to the host with their environment, folded unless ASIS', async () => {
    const { commands } = await run(["ISREDIT FIND 'abc'", 'CONTROL ASIS', "ISREDIT FIND 'abc'", 'ISPEXEC VGET (A)']);
    expect(commands).toEqual(["ISREDIT: FIND 'ABC'", "ISREDIT: FIND 'abc'", 'ISPEXEC: VGET (A)']);
  });

  it('shares its variables with them', async () => {
    const seen: (string | undefined)[] = [];
    const { said } = await run(['SET A = 1', 'ISREDIT (B) = LINE 1', 'WRITE &STR(&B)', 'WRITE &LASTCC'], {
      execute: async (c) => { seen.push(...await c.getVariables(['A', 'NONE'])); return { rc: 4, set: new Map([['B', 'line']]) }; },
    });
    expect(seen).toEqual(['1', undefined]);
    expect(said[0]).toBe('LINE');
  });

  it('leaves the parameters of an edit macro to ISREDIT MACRO', async () => {
    const { outcome, traced, commands } = await run(['ISREDIT MACRO (P)', 'EXIT CODE(0)'], { args: 'some words' });
    expect(outcome).toEqual(completed(0));
    expect(traced).toEqual([]);
    expect(commands).toEqual(['ISREDIT: MACRO (P)']);
  });

  it('gives a macro its own return codes, also -3', async () => {
    const { said, traced } = await run(['ISREDIT INNER', 'WRITE &LASTCC'], { execute: () => ({ rc: -3 }) });
    expect(said).toEqual(['-3']);
    expect(traced).toEqual([]);
  });

  it('shows what a macro writes before a line that WRITENR left open', async () => {
    const { said } = await run(['WRITENR A', 'ISREDIT INNER', 'WRITE B'], {
      prepare: (_engine, _request, host) => { host.execute = async () => { host.say('inner'); return { rc: 0 }; }; },
    });
    expect(said).toEqual(['inner', 'AB']);
  });

  it('explains that an edit macro cannot be called with %NAME', async () => {
    const { said, traced, commands } = await run(['ISREDIT MACRO', '%SUB', 'WRITE &LASTCC'], { library: { SUB: ['ISREDIT MACRO (P)', 'ISREDIT UP'] } });
    expect(said).toEqual(['28']);
    expect(traced[0]).toMatch(/^CLIST SUB, line 1: SUB is an edit macro, so a CLIST must call it with ISREDIT SUB/);
    expect(commands).toEqual(['ISREDIT: MACRO']);
  });
});

describe('unknown commands', () => {
  it('give 12 and a message, and reach neither the host nor a shell', async () => {
    const { said, traced, commands } = await run(['rm -rf x', 'WRITE &LASTCC', 'SUBMIT *', 'set x = 1']);
    expect(said).toEqual(['12']);
    expect(commands).toEqual([]);
    expect(traced).toEqual([
      'COMMAND RM IS NOT AVAILABLE OUTSIDE TSO/E.', 'COMMAND SUBMIT IS NOT AVAILABLE OUTSIDE TSO/E.',
      'COMMAND SET IS NOT AVAILABLE OUTSIDE TSO/E. CLIST statement names must be uppercase.',
    ]);
  });

  it('are not looked up when they cannot be a member name', async () => {
    const { lookups } = await run(['../x/y', '%../x', '/bin/ls']);
    expect(lookups).toEqual([]);
  });

  it('explains ALTLIB and a missing %NAME', async () => {
    const { traced } = await run(['ALTLIB ACTIVATE', '%NONE A']);
    expect(traced).toEqual([expect.stringMatching(/^ALTLIB is not supported/), 'NONE is not in the macro folders']);
  });
});

describe('programs that a CLIST calls', () => {
  it('runs %NAME, a bare name and EXEC with their parameters and codes', async () => {
    const library = { SUB: ['PROC 0 T()', 'WRITE &T/&SYSICMD/&SYSNEST', 'EXIT CODE(5)'] };
    const { said } = await run(['%sub t(a)', 'WRITE &LASTCC', 'sub t(b)', "EXEC sub 't(''c d'')'"], { library });
    expect(said).toEqual(['A/SUB/YES', '5', 'B/SUB/YES', 'C D//YES']);
  });

  it('reads the forms of EXEC', async () => {
    const { lookups, traced } = await run(["EXEC lib(mem) 'x' LIST", "EX 'my dir/it''s.clist'", 'EXEC (mem)', 'EXEC mem a b', "EXEC mem 'a", 'EXEC']);
    expect(lookups).toEqual([
      { name: 'mem', library: 'lib', explicit: true }, { name: "my dir/it's.clist", library: undefined, explicit: true },
      { name: 'mem', library: undefined, explicit: true },
    ]);
    expect(traced.slice(3)).toEqual([
      expect.stringMatching(/does not know a\./), expect.stringMatching(/no closing quote/), expect.stringMatching(/needs the name/),
    ]);
  });

  it('shares GLOBAL variables by position', async () => {
    const { said } = await run(['GLOBAL A B', '%SUB', 'WRITE &B'], { library: { SUB: ['GLOBAL X Y', 'SET Y = 7'] } });
    expect(said).toEqual(['7']);
  });

  it('stops at 255 levels', async () => {
    const { outcome, traced } = await run(['%SUB'], { library: { SUB: ['%SUB', 'EXIT CODE(&LASTCC)'] } });
    expect(traced.filter((line) => /255 levels/.test(line))).toHaveLength(1);
    expect(outcome).toEqual(completed(999));
  });

  it('goes on after a called CLIST with an error, with its code', async () => {
    const { said, traced } = await run(['%BAD', 'WRITE &LASTCC', '%WORSE', 'WRITE &LASTCC'], { library: { BAD: ['SET X = 1 / 0'], WORSE: ['DO'] } });
    expect(said).toEqual(['864', '12']);
    expect(traced.some((line) => line.startsWith('CLIST WORSE, line 1: '))).toBe(true);
  });

  it('passes EXIT QUIT on', async () => {
    const library = { MID: ['%LOW', 'WRITE MID'], LOW: ['EXIT CODE(2) QUIT'] };
    expect((await run(['CONTROL NOFLUSH', '%MID', 'WRITE TOP &LASTCC'], { library })).said).toEqual(['TOP 2']);
    expect((await run(['%MID', 'WRITE TOP'], { library })).outcome).toEqual(completed(2));
  });

  it('runs REXX with the same host, output and input', async () => {
    const { said, commands } = await run(['WRITENR A', '%RX one Two', 'WRITE &LASTCC'], {
      library: { RX: ['/* REXX */'] }, input: ['typed'],
      rexx: async (request, host) => {
        host.say(request.args);
        host.say(await host.pull());
        await host.execute({ environment: 'ISREDIT', text: 'UP', getVariables: async () => [] });
        return { kind: 'completed', rc: 6, result: '' };
      },
    });
    expect(said).toEqual(['Aone Two', 'typed', '6']);
    expect(commands).toEqual(['ISREDIT: UP']);
  });

  it('runs REXX restricted, and not with an engine that cannot do that', async () => {
    const requests: MacroRequest[] = [];
    const setup: Setup = {
      library: { RX: ['/* REXX */'], SUB: ['%RX', 'EXIT CODE(&LASTCC)'] },
      rexx: async (request) => { requests.push(request); return { kind: 'completed', rc: 0, result: '' }; },
    };
    await run(['%RX', '%SUB'], setup);
    expect(requests.map((r) => r.restricted)).toEqual([true, true]);
    const { said, traced } = await run(['%RX', 'WRITE &LASTCC'], { ...setup, restricts: false });
    expect(requests).toHaveLength(2);
    expect(said).toEqual(['20']);
    expect(traced[0]).toMatch(/^REXX program RX was not started: .* system shell/);
  });

  it('filters the trace of a REXX program with its own source', async () => {
    const lines = ["     2 *-* 'FIND X'", '       +++ RC=4 +++', '     3 *-* say 1'];
    const rexx: RexxEngine['run'] = async (_request, host) => { lines.forEach((line) => host.trace(line)); return { kind: 'completed', rc: 0, result: '' }; };
    // The word TRACE in the CLIST does not count.
    expect((await run(['/* trace */ %RX'], { rexx, library: { RX: ['/* REXX */'] } })).traced).toEqual([lines[2]]);
    expect((await run(['%RX'], { rexx, library: { RX: ['/* REXX */', 'trace r'] } })).traced).toEqual(lines);
  });

  it('refuses EXEC ... CLIST for a file that is not UTF-8', async () => {
    const { traced, commands } = await run(['EXEC RX CLIST'], { library: { RX: ['/* REXX */', 'ISREDIT UP'] }, broken: ['RX'] });
    expect(traced).toEqual(['/macros/RX is not UTF-8 text']);
    expect(commands).toEqual([]);
  });

  it('lets EXEC ... CLIST and EXEC ... EXEC choose the language', async () => {
    const { said } = await run(['EXEC RX CLIST', 'EXEC SUB EXEC'], {
      library: { RX: ['/* REXX */', 'WRITE CLIST'], SUB: ['WRITE NEVER'] },
      rexx: async (_request, host) => { host.say('rexx'); return { kind: 'completed', rc: 0, result: '' }; },
    });
    expect(said).toEqual(['CLIST', 'rexx']);
  });

  it('shows why a REXX program failed', async () => {
    const { said, traced } = await run(['%RX', 'WRITE &LASTCC'], {
      library: { RX: ['/* REXX */'] }, rexx: async () => ({ kind: 'engineFailure', message: 'no Regina\n' }),
    });
    expect(said).toEqual(['20']);
    expect(traced).toEqual(['REXX program RX failed', '  no Regina']);
  });

  it('shows a lookup that fails as an error of the command', async () => {
    const { traced, outcome } = await run(['%SUB', 'EXIT CODE(&LASTCC)'], {
      library: Object.defineProperty({}, 'SUB', { get: () => { throw new Error('no permission'); } }),
    });
    expect(traced).toEqual(['SUB cannot be read: no permission']);
    expect(outcome).toEqual(completed(12));
  });
});

describe('output', () => {
  it('joins WRITENR over programs, ends the line before a message and at the end', async () => {
    const { said } = await run(['WRITENR A', '%SUB', 'WRITE C', 'WRITENR D', 'nothing', 'WRITENR E'], { library: { SUB: ['WRITENR B'] } });
    expect(said).toEqual(['ABC', 'D', 'E']);
  });

  it('keeps the output of a command for &SYSOUTTRAP', async () => {
    const { said, traced } = await run(
      ['SET &SYSOUTTRAP = 10', '%SUB', 'SET N = &SYSOUTLINE', 'SET &SYSOUTTRAP = 0', 'WRITE &N &SYSOUTLINE2'],
      { library: { SUB: ['WRITE 1', 'WRITENR 2', 'WRITE X', 'WRITENR 3'] } },
    );
    expect(said).toEqual(['3 2X']);
    expect(traced).toEqual([]);
  });
});

describe('input and the attention key', () => {
  it('shows a prompt although the output is saved for &SYSOUTTRAP', async () => {
    const { said } = await run(['WRITENR OPEN', 'SET &SYSOUTTRAP = 5', '%SUB', 'SET &SYSOUTTRAP = 0', 'WRITE &SYSOUTLINE &SYSOUTLINE1'], {
      library: { SUB: ['PROC 1 NAME', 'WRITE GOT &NAME'] }, input: ['joe'],
    });
    expect(said).toEqual(['OPENENTER POSITIONAL PARAMETER NAME -', '1 GOT JOE']);
  });

  it('shows the question of a file command although the output is saved', async () => {
    const { said } = await run(['SET &SYSOUTTRAP = 5', 'DELETE X'], { input: ['y'], fileCommand: async (c) => { await c.ask('Sure?'); return 0; } });
    expect(said).toEqual(['Sure?']);
  });

  it('completes a WRITENR prompt before it reads', async () => {
    const { said } = await run(['WRITENR NAME?', 'READ N', 'WRITE &N'], { input: ['bob'] });
    expect(said).toEqual(['NAME?', 'BOB']);
  });

  it('tells a cancelled READ from an empty line', async () => {
    expect((await run(['READ N', 'WRITE <&N>'], { input: [''] })).said).toEqual(['<>']);
    expect((await run(['READ N', 'WRITE <&N>'], { input: [undefined] })).outcome).toEqual({ kind: 'cancelled', interrupted: true });
    expect((await run(['READ N', 'WRITE <&N>'], { onlyPull: true })).said).toEqual(['<>']);
  });

  it('runs the ATTN routine of the caller when a called CLIST ends by the key', async () => {
    const { said, outcome } = await run(['CONTROL MAIN', 'ATTN DO', 'WRITE ATTN', 'RETURN', 'END', '%SUB', 'WRITE AFTER', 'EXIT CODE(0)'], {
      library: { SUB: ['READ X', 'WRITE NEVER'] }, input: [undefined],
    });
    expect(said).toEqual(['ATTN', 'AFTER']);
    expect(outcome).toEqual(completed(0));
  });

  it('gives the key to the innermost CLIST', async () => {
    const { said } = await run(['%SUB', 'WRITE TOP &LASTCC'], {
      library: { SUB: ['ATTN EXIT CODE(9)', 'DO WHILE 1 = 1', 'END'] },
      prepare: (engine, request) => {
        expect(engine.attention(request)).toBe(false);
        setTimeout(() => {
          expect(engine.attention({ ...request })).toBe(false);
          expect(engine.attention(request)).toBe(true);
        }, 40);
      },
    });
    expect(said).toEqual(['TOP 9']);
  });

  it('stops only the REXX program with the key', async () => {
    const { outcome, traced } = await run(['CONTROL MAIN', 'ATTN RETURN', '%RX', 'EXIT CODE(1)'], {
      library: { RX: ['/* REXX */'] },
      rexx: (_request, _host, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }))),
      prepare: (engine, request) => void setTimeout(() => engine.attention(request), 30),
    });
    expect(traced).toEqual(['REXX program RX was interrupted']);
    expect(outcome).toEqual(completed(1));
  });
});

describe('the attention key while a REXX program waits', () => {
  // The engine stops the program at once, as Regina does, and does not wait for the host.
  const rexx = (wait: (host: ClistMacroHost) => Promise<unknown>): RexxEngine['run'] => (_request, host, signal) => new Promise((resolve) => {
    void wait(host);
    signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }));
  });
  it.each(['execute', 'pull'] as const)('goes on only when %s has ended', async (what) => {
    const log: string[] = [];
    const slow = async (): Promise<void> => { await later(100); log.push('host'); };
    await run(['CONTROL MAIN', 'ATTN RETURN', '%RX', 'ISREDIT NEXT'], {
      library: { RX: ['/* REXX */'] },
      rexx: rexx((host) => (what === 'pull' ? host.pull() : host.execute({ environment: 'ISREDIT', text: 'SLOW', getVariables: async () => [] }))),
      prepare: (engine, request, host) => {
        host.pull = async () => { await slow(); return ''; };
        host.execute = async ({ text }) => { if (text === 'SLOW') await slow(); else log.push(text); return { rc: 0 }; };
        setTimeout(() => engine.attention(request), 30);
      },
    });
    expect(log).toEqual(['host', 'NEXT']);
  });
});

describe('a macro that is called with ISREDIT', () => {
  it('passes the attention key on to its caller', async () => {
    const execute: Setup['execute'] = () => ({ rc: 12, interrupted: true });
    expect((await run(['ERROR DO', 'WRITE ERROR', 'END', 'ISREDIT INNER', 'WRITE NEVER'], { execute })).outcome).toEqual({ kind: 'cancelled', interrupted: true });
    expect((await run(['CONTROL MAIN', 'ATTN DO', 'WRITE ATTN', 'RETURN', 'END', 'ISREDIT INNER', 'WRITE AFTER'], { execute })).said).toEqual(['ATTN', 'AFTER']);
  });
});

describe('two runs at once', () => {
  it('have an attention key and an abort of their own', async () => {
    let engine: ClistEngine | undefined;
    let first: MacroRequest | undefined;
    let second: Promise<ClistMacroOutcome> | undefined;
    const abort = new AbortController();
    const loop = ['DO WHILE 1 = 1', 'END'];
    const { outcome } = await run(loop, {
      prepare: (e, request, host) => {
        engine = e;
        first = request;
        // It starts later, so a list of all runs would have it as the innermost one.
        second = later(10).then(() => e.run({ ...request }, host, abort.signal));
        setTimeout(() => e.attention(request), 50);
      },
    });
    expect(outcome).toEqual({ kind: 'cancelled', interrupted: true });
    let ended = false;
    void second?.then(() => { ended = true; });
    await later(30);
    expect(ended).toBe(false);
    expect(first && engine?.attention(first)).toBe(false);
    abort.abort();
    expect(await second).toEqual({ kind: 'cancelled' });
  });
});

describe('an abort', () => {
  it('gives its signal to the file service', async () => {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    await run(['WRITE A'], { signal: abort.signal, onFiles: (signal) => signals.push(signal) });
    expect(signals).toEqual([abort.signal]);
    expect(signals[0]).toBe(abort.signal);
  });

  it('gives up work that hangs, and leaves nothing behind for the attention key', async () => {
    const abort = new AbortController();
    let attention: (() => boolean) | undefined;
    setTimeout(() => abort.abort(), 20);
    const start = performance.now();
    const { outcome } = await run(['ISREDIT HANG'], {
      signal: abort.signal, execute: () => new Promise(() => undefined), prepare: (engine, request) => { attention = () => engine.attention(request); },
    });
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(performance.now() - start).toBeLessThan(4000);
    expect(attention?.()).toBe(false);
  }, 10_000);

  it('ends an inner run before the outer one, also when the work of both hangs', async () => {
    const abort = new AbortController();
    const log: string[] = [];
    setTimeout(() => abort.abort(), 20);
    await run(['ISREDIT INNER'], {
      signal: abort.signal,
      prepare: (engine, request, host) => {
        host.execute = async () => {
          const inner: ClistMacroHost = { ...host, execute: () => new Promise(() => undefined) };
          await engine.run({ ...request, source: 'ISREDIT HANG' }, inner, abort.signal);
          log.push('inner');
          return { rc: 0 };
        };
      },
    });
    log.push('outer');
    expect(log).toEqual(['inner', 'outer']);
  }, 10_000);

  it('stops nested loops at once', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 30);
    const { outcome } = await run(['%SUB', 'WRITE NEVER'], { library: { SUB: ['DO WHILE 1 = 1', 'END'] }, signal: abort.signal });
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect((await run(['WRITE NEVER'], { signal: abort.signal })).said).toEqual([]);
  });

  it('waits for the work of the host before it returns', async () => {
    const abort = new AbortController();
    let done = false;
    const { outcome } = await run(['ISREDIT INNER'], {
      signal: abort.signal,
      execute: async () => { abort.abort(); await later(60); done = true; return { rc: 0 }; },
    });
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(done).toBe(true);
  });

  it('waits until the files are closed', async () => {
    const abort = new AbortController();
    const log: string[] = [];
    await run(['OPENFILE F'], {
      signal: abort.signal,
      files: { open: async () => { abort.abort(); await later(20); }, closeAll: async () => { await later(60); log.push('closed'); } },
    });
    expect(log).toEqual(['closed']);
  });
});

describe('files that are open when the CLIST ends', () => {
  /** What every call of closeAll got, and what the user saw. */
  async function ends(source: readonly string[], setup: Setup = {}): Promise<{ calls: (boolean | undefined)[]; result: Result | undefined; error: unknown; traced: string[]; said: string[] }> {
    const calls: (boolean | undefined)[] = [];
    const traced: string[] = [];
    const said: string[] = [];
    let result: Result | undefined;
    let error: unknown;
    const closeAll = async (failed?: boolean): Promise<void> => {
      calls.push(failed);
      if (failed && calls.length === 1) throw new ClistError(348, 0, 'The new records are in out.new');
    };
    try {
      result = await run(source, {
        ...setup, files: { closeAll, ...setup.files },
        prepare: (engine, request, host) => {
          host.trace = (text) => void traced.push(text);
          host.say = (text) => void said.push(text);
          setup.prepare?.(engine, request, host);
        },
      });
    } catch (e) { error = e; }
    return { calls, result, error, traced, said };
  }

  it('are kept after a good end, also with a return code, and after WHEN', async () => {
    for (const source of [['WRITE A'], ['EXIT CODE(12)'], ['ERROR RETURN', 'GETFILE F']]) {
      const { calls } = await ends(source);
      expect(calls.map(Boolean)).toEqual([false]);
    }
    const { calls, result } = await ends(['WHEN SYSRC(EQ 0) END']);
    expect(Boolean(calls[0])).toBe(false);
    expect(result?.outcome).toEqual(completed(0));
  });

  it.each([['an error', ['SET X = 1 / 0'], 864], ['the end of a file', ['OPENFILE F', 'GETFILE F'], 400]])('do not replace the old ones after %s', async (_name, source, code) => {
    const { calls, result, traced } = await ends(source);
    expect(calls).toEqual([true]);
    expect(result?.outcome).toMatchObject({ kind: 'rexxError', code });
    expect(traced).toContain('The new records are in out.new');
  });

  it('do not replace the old ones after the attention key', async () => {
    const { calls, result, traced } = await ends(['READ X'], { input: [undefined] });
    expect(calls).toEqual([true]);
    expect(result?.outcome).toEqual({ kind: 'cancelled', interrupted: true });
    expect(traced).toContain('The new records are in out.new');
  });

  it('do not replace the old ones after an exception of the host, which goes on', async () => {
    const stop = new Error('severe');
    const { calls, error, said, traced } = await ends(['ISREDIT FIND X'], { execute: () => { throw stop; } });
    expect(calls).toEqual([true]);
    expect(error).toBe(stop);
    expect([...said, ...traced]).toContain('The new records are in out.new');
  });
});

describe('file commands', () => {
  it('go to the file service without abbreviations and in their case', async () => {
    const seen: string[] = [];
    const { said, commands } = await run(["ALLOC F(IN) DA('Notes.txt')", 'WRITE &LASTCC'], {
      fileCommand: async (c) => { seen.push(`${c.name} ${c.operands}`); c.show('done'); return 4; },
    });
    expect(seen).toEqual(["ALLOCATE F(IN) DA('Notes.txt')"]);
    expect(said).toEqual(['done', '4']);
    expect(commands).toEqual([]);
  });

  it('show a ClistError and go on with 12', async () => {
    const { said, traced } = await run(['DELETE X', 'WRITE &LASTCC'], { fileCommand: async () => { throw new ClistError(348, 0, 'X does not exist'); } });
    expect(traced).toEqual(['DELETE: X does not exist']);
    expect(said).toEqual(['12']);
  });

  it('can ask the user', async () => {
    const answers: (string | undefined)[] = [];
    await run(['DELETE X'], { input: ['y'], fileCommand: async (c) => { answers.push(await c.ask('Sure?')); return 0; } });
    expect(answers).toEqual(['y']);
  });
});

describe('WHEN SYSRC', () => {
  const library = { SUB: ['EXIT CODE(8)'], NEXT: ['WRITE NEXT', 'EXIT CODE(1)'] };
  it('ends the CLIST with the code when it is true, else goes on', async () => {
    const { said, outcome } = await run(['%SUB', 'WHEN SYSRC(LT 8) END', 'WRITE ON &LASTCC', '%SUB', 'WHEN SYSRC(GE 8)', 'WRITE NEVER'], { library });
    expect(said).toEqual(['ON 8']);
    expect(outcome).toEqual(completed(8));
  });

  it('leaves the return code for the next WHEN, and runs no ERROR routine', async () => {
    const { said, outcome } = await run(
      ['%SUB', 'ERROR DO', 'WRITE ERROR', 'RETURN', 'END', 'WHEN SYSRC(EQ 4) END', 'WHEN SYSRC(EQ 5) END', 'WRITE &LASTCC &MAXCC &SYSCMDRC', 'WHEN SYSRC(EQ 8) %NEXT'], { library },
    );
    expect(said).toEqual(['0 8 8', 'NEXT']);
    expect(outcome).toEqual(completed(1));
  });

  it('runs a command after the end, and ends only this CLIST', async () => {
    const { said, outcome } = await run(['%MID', 'WRITE TOP &LASTCC'], { library: { ...library, MID: ['%SUB', 'WHEN SYSRC(= 8) %NEXT', 'WRITE NEVER'] } });
    expect(said).toEqual(['NEXT', 'TOP 1']);
    expect(outcome.kind).toBe('completed');
  });

  it('refuses what it cannot read', async () => {
    const { traced } = await run(['WHEN SYSRC(XX 8) END', 'WHEN SYSRC(EQ 12) WHEN SYSRC(EQ 0) END']);
    expect(traced).toEqual([expect.stringMatching(/^WHEN needs/), 'WHEN cannot run another WHEN']);
  });
});

describe('the language of a file', () => {
  it.each([
    ['a.clist', '/* REXX */', 'REXX'], ['a.clist', '/* text */', 'CLIST'], ['a', '#!/usr/bin/rexx\n/* Rexx */\nPROC 0', 'REXX'], ['a.clist', '\n/* Rexx */', 'CLIST'], ['a.clist', '#!/usr/bin/rexx\r\n/* Rexx */', 'REXX'], ['a.clist', '#!/usr/bin/rexx\n\n/* Rexx */', 'CLIST'], ['a.rexx', 'PROC 0', 'REXX'], ['a', '/* my rexx */\nPROC 0', 'REXX'],
    ['a', '/* no */ /* also REXX */\nPROC 0', 'REXX'], ['a', 'say 1', 'REXX'], ['a', '', 'REXX'],
    ['a', 'PROC 1 A', 'CLIST'], ['a', '\n/* x */\n/* y\n CONTROL LIST', 'CLIST'], ['a', 'isredit macro', 'CLIST'], ['a', "'ISREDIT MACRO'", 'REXX'],
    ['a', 'proc 0', 'REXX'], ['a', 'CONTROL = 5', 'REXX'], ['a', '/* text\n PROC of a comment\n*/ say 1', 'REXX'],
    ['clists/a', 'WRITE HELLO', 'CLIST'], ['clists/a', '/* Rexx */', 'REXX'], ['clists/a.rex', 'say', 'REXX'], ['clists/sub/a', 'say', 'REXX'],
  ])('%s with %j is %s', (path, source, language) => {
    expect(detectLanguage(`/x/${path}`, source, ['/x/clists/'])).toBe(language);
  });

  it('reads a file, keeps the line numbers, and refuses a CLIST that is not UTF-8', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ispf-clist-'));
    writeFileSync(join(folder, 'A'), '#!/bin/x\r\nPROC 0\r\nWRITE ä');
    expect(await readProgram(join(folder, 'A'))).toEqual({ path: join(folder, 'A'), source: '\nPROC 0\nWRITE ä', language: 'CLIST' });
    writeFileSync(join(folder, 'd.clist'), '#!/bin/x\n/* REXX */\nsay 1');
    expect(await readProgram(join(folder, 'd.clist'))).toMatchObject({ source: '\n/* REXX */\nsay 1', language: 'REXX' });
    writeFileSync(join(folder, 'e.clist'), '\n/* REXX */\nWRITE 1');
    expect((await readProgram(join(folder, 'e.clist'))).language).toBe('CLIST');
    writeFileSync(join(folder, 'b.clist'), Buffer.from([0x57, 0xe4]));
    await expect(readProgram(join(folder, 'b.clist'))).rejects.toThrow('is not UTF-8');
    writeFileSync(join(folder, 'c.rexx'), Buffer.from([0x57, 0xe4]));
    expect(await readProgram(join(folder, 'c.rexx'))).toMatchObject({ language: 'REXX', utf8: false });
  });

  it('refuses what is no ordinary file, a file that is too large, and an aborted read', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ispf-clist-'));
    await expect(readProgram(folder)).rejects.toThrow('is not an ordinary file');
    writeFileSync(join(folder, 'big.clist'), Buffer.alloc(10_000_001, 0x20));
    await expect(readProgram(join(folder, 'big.clist'))).rejects.toThrow('is larger than 10 MB');
    writeFileSync(join(folder, 'a.clist'), 'PROC 0');
    await expect(readProgram(join(folder, 'a.clist'), [], AbortSignal.abort())).rejects.toThrow();
  });
});
