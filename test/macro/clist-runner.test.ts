/** MacroRunner with CLISTs, tables and built-in files. No Regina is needed: REXX programs are functions here. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandError, defaultProfile, frameText, type EditSession, type InputEvent } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { MacroRunner, findRegina, type DialogHost, type DialogTable, type MacroHost, type MacroOutcome, type MacroRequest, type MacroRun, type RexxEngine, type RunnerOptions, type SaveConflict } from '@ispf/macro';
import { App } from '@ispf/panels';
import { GlobalVariables, VariableStorage } from '../../packages/macro/src/clist/variables.ts';
import { open, texts } from '../core/helpers.ts';

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const done = (rc = 0): MacroOutcome => ({ kind: 'completed', rc, result: '' });

type Program = (edit: (text: string) => Promise<number>, host: MacroHost, signal: AbortSignal, request: MacroRequest) => Promise<MacroOutcome | void>;
interface Setup {
  /** Files by path: rexx/A.rexx or clist/B. */
  readonly files?: Record<string, string>;
  /** What the REXX programs do, by their source. */
  readonly rexx?: Record<string, Program>;
  readonly restricts?: boolean;
  readonly dialog?: Partial<DialogHost>;
  readonly input?: (string | undefined)[];
  readonly options?: Partial<RunnerOptions>;
}
interface World {
  readonly s: EditSession;
  readonly runner: MacroRunner;
  readonly said: string[];
  readonly requests: MacroRequest[];
  readonly folder: string;
  readonly another: (lines: string[]) => EditSession;
}

function world(lines: string[], setup: Setup = {}): World {
  const folder = mkdtempSync(join(tmpdir(), 'ispf-runner-'));
  for (const name of ['rexx', 'clist', 'tables', 'panels']) mkdirSync(join(folder, name));
  for (const [path, text] of Object.entries(setup.files ?? {})) writeFileSync(join(folder, path), text);
  const said: string[] = [];
  const requests: MacroRequest[] = [];
  const engine: RexxEngine = {
    id: 'fake', restricts: setup.restricts ?? true,
    run: async (request, host, signal) => {
      requests.push(request);
      const program = setup.rexx?.[request.source.trim()];
      if (!program) return done();
      const edit = async (text: string): Promise<number> => (await host.execute({ environment: 'ISREDIT', text, getVariables: async (names) => names.map(() => undefined) })).rc;
      // As a real engine: after an abort it does not wait for the program.
      const aborted = new Promise<MacroOutcome>((resolve) => { signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true }); });
      return Promise.race([program(edit, host, signal, request).then((outcome) => outcome ?? done()), aborted]);
    },
  };
  const dialog: DialogHost = { panelFolders: () => [join(folder, 'panels')], display: async () => ({ rc: 0 }), ...setup.dialog };
  const input = [...(setup.input ?? [])];
  const runner = new MacroRunner(() => engine, () => [join(folder, 'rexx')], { shared: new Map(), profile: new Map(), saveProfile: () => undefined }, {
    say: (text) => void said.push(text), pull: async () => input.shift() ?? '', read: async () => input.shift(), dialog,
  }, {
    clistFolders: () => [join(folder, 'clist')],
    clist: { cwd: () => folder, library: () => ({ root: join(folder, 'lib'), extensions: {} }), protectedPaths: () => [], confirm: async () => undefined, screenSize: () => ({ lines: 43, columns: 132 }) },
    tableLibraries: () => ({ input: [join(folder, 'tables')], output: join(folder, 'tables') }),
    ...setup.options,
  });
  const another = (own: string[]): EditSession => {
    const s = open(own);
    s.host.runMacro = (session, name, args) => runner.run(session, name, args);
    return s;
  };
  return { s: another(lines), runner, said, requests, folder, another };
}
const failure = async (work: Promise<unknown>): Promise<CommandError> => {
  const error = await work.then(() => undefined, (e: unknown) => e);
  if (!(error instanceof CommandError)) throw new Error(`No CommandError: ${String(error)}`);
  return error;
};

describe('finding a program', () => {
  it('takes REXX before CLIST, and the files of the user before the built-in ones', async () => {
    const { s, runner, said, requests } = world(['a'], {
      files: { 'rexx/BOTH.rexx': 'say 1', 'clist/BOTH.clist': 'WRITE CLIST', 'clist/OWN': 'WRITE OWN', 'rexx/THIRD.clist': 'WRITE THIRD' },
      options: { builtInProgram: (name) => (/^(own|pack)$/i.test(name) ? { path: `x/${name}.clist`, text: 'PROC 0\r\nWRITE PACKED' } : undefined) },
    });
    for (const name of ['both', 'own', 'pack', 'third']) expect(await runner.run(s, name, '')).toBe(0);
    expect(requests).toHaveLength(1);
    expect(said).toEqual(['OWN', 'PACKED', 'THIRD']);
    expect(await runner.run(s, 'none', '')).toBeUndefined();
    expect(await runner.run(s, '../BOTH', '')).toBeUndefined();
  });

  it('ignores a folder with that name, and tells why a file is no program', async () => {
    const { s, runner, folder } = world(['a'], { files: {} });
    mkdirSync(join(folder, 'clist', 'SUB'));
    expect(await runner.run(s, 'SUB', '')).toBeUndefined();
    writeFileSync(join(folder, 'clist', 'BAD'), Buffer.from([0x57, 0xe4]));
    expect((await failure(runner.run(s, 'BAD', ''))).long).toContain('is not UTF-8');
  });

  it('runs a CLIST from a folder with EXEC', async () => {
    const { s, runner, said, folder } = world(['a'], { files: { 'clist/A': "EXEC 'my programs/b c.clist'\nEXEC LIB(C)" } });
    mkdirSync(join(folder, 'my programs'));
    mkdirSync(join(folder, 'LIB'));
    writeFileSync(join(folder, 'my programs', 'b c.clist'), 'WRITE B');
    writeFileSync(join(folder, 'LIB', 'C.clist'), 'WRITE C');
    await runner.run(s, 'A', '');
    expect(said).toEqual(['B', 'C']);
  });
});

describe('no way to the system shell from a CLIST', () => {
  it('restricts every macro below a CLIST, however deep, and no other', async () => {
    const { s, runner, requests } = world(['a'], {
      files: { 'clist/TOP': 'ISREDIT MACRO\nISREDIT R1', 'rexx/R1.rexx': 'one', 'rexx/R2.rexx': 'two' },
      rexx: { one: async (edit) => { await edit('MACRO'); await edit('R2'); } },
    });
    await runner.run(s, 'TOP', '');
    expect(requests.map((r) => r.restricted)).toEqual([true, true]);
    requests.length = 0;
    await runner.run(s, 'R1', '');
    expect(requests.map((r) => r.restricted ?? false)).toEqual([false, false]);
  });

  it('does not start an engine that cannot restrict', async () => {
    const { s, runner, requests } = world(['a'], { restricts: false, files: { 'clist/TOP': 'ISREDIT MACRO\nISPEXEC CONTROL ERRORS RETURN\nISREDIT R1\nEXIT CODE(&LASTCC)', 'rexx/R1.rexx': 'one' } });
    expect(await runner.run(s, 'TOP', '')).toBe(20);
    expect(requests).toEqual([]);
    expect(await runner.run(s, 'R1', '')).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('restricts the initial macro of a file that it opens, also after its end', async () => {
    const w = world(['a'], { files: { 'clist/TOP': 'ISREDIT MACRO\nISREDIT OPENER', 'rexx/OPENER.rexx': 'open', 'rexx/FIRST.rexx': 'first' }, rexx: {
      open: async (edit) => {
        await edit('MACRO');
        origin = w.runner.originOf(w.s);
        await w.runner.run(w.another(['b']), 'FIRST', '', origin);
      },
    } });
    let origin: ReturnType<MacroRunner['originOf']>;
    await w.runner.run(w.s, 'TOP', '');
    expect(w.requests.map((r) => [r.source, r.restricted])).toEqual([['open', true], ['first', true]]);
    w.requests.length = 0;
    await w.runner.run(w.another(['c']), 'FIRST', '', origin);
    expect(w.requests[0]?.restricted).toBe(true);
  });

  it.each([
    'IMACRO EVIL', 'BUILTIN IMACRO EVIL', 'IMACRO = EVIL', 'DEFINE EVIL MACRO', 'DEF FIND ALIAS EVIL', 'BUILTIN DEFINE FIND ALIAS EVIL', 'IM EVIL', '=6', 'BUILTIN =6',
  ])('refuses %s', async (command) => {
    const { s, runner } = world(['a'], { files: { 'clist/TOP': `ISREDIT MACRO\nISPEXEC CONTROL ERRORS RETURN\nISREDIT ${command}\nEXIT CODE(&LASTCC)` } });
    let saved = 0;
    s.host.saveProfile = () => { saved++; };
    s.definitions.set('IM', [{ kind: 'ALIAS', target: 'IMACRO' }]);
    const before = JSON.stringify([...s.definitions]);
    expect(await runner.run(s, 'TOP', '')).toBe(12);
    expect(s.message?.short).toBe('Not allowed in a CLIST');
    expect([s.profile.imacro, JSON.stringify([...s.definitions]), saved]).toEqual(['', before, 0]);
  });

  it('refuses USER_STATE with another initial macro, and restores one without', async () => {
    const macro = (change: string): string => ['ISREDIT MACRO', 'CONTROL ASIS', 'ISPEXEC CONTROL ERRORS RETURN', 'ISREDIT (S) = USER_STATE', ...(change ? [change] : []), 'ISREDIT USER_STATE = (S)', 'EXIT CODE(&LASTCC)'].join('\n');
    const { s, runner } = world(['a'], { files: { 'clist/SAME': macro(''), 'rexx/OTHER.rexx': 'other', 'clist/TOP': 'ISREDIT MACRO\nISREDIT OTHER' }, rexx: {
      other: async (edit, host) => {
        await edit('MACRO');
        const state = JSON.stringify({ profile: { ...defaultProfile('TXT'), imacro: 'EVIL' }, cursor: s.cursor, top: -1, left: 0 });
        await host.execute({ environment: 'ISREDIT', text: 'USER_STATE = (S)', getVariables: async () => [state] });
      },
    } });
    expect(await runner.run(s, 'SAME', '')).toBe(0);
    await runner.run(s, 'TOP', '').catch(() => undefined);
    expect(s.profile.imacro).toBe('');
    await runner.run(s, 'OTHER', '');
    expect(s.profile.imacro).toBe('EVIL');
  });

  it('leaves all of that to a macro that the user starts', async () => {
    const { s, runner } = world(['a'], { files: { 'rexx/R.rexx': 'r' }, rexx: { r: async (edit) => { await edit('MACRO'); await edit('IMACRO MINE'); await edit('DEFINE FOO MACRO'); } } });
    await runner.run(s, 'R', '');
    expect([s.profile.imacro, s.definitions.get('FOO')?.length]).toEqual(['MINE', 1]);
  });
});

describe('Escape', () => {
  it('waits for the last command of every level before it restores the text', async () => {
    const log: string[] = [];
    const w = world(['a'], { files: { 'rexx/OUT.rexx': 'out', 'rexx/IN.rexx': 'in' }, rexx: {
      out: async (edit) => { await edit('MACRO'); await edit('LINE 1 = "out"'); await edit('IN'); },
      in: async (edit) => { await edit('MACRO'); await edit('SLOW'); },
    } });
    const runMacro = w.s.host.runMacro;
    w.s.host.runMacro = async (session, name, args) => {
      if (name !== 'SLOW') return runMacro(session, name, args);
      w.runner.interrupt();
      await later(80);
      session.store.update(session.store.dataAt(1), { text: 'late' });
      log.push('late');
      return 0;
    };
    expect((await failure(w.runner.run(w.s, 'OUT', ''))).short).toBe('Macro interrupted');
    expect(log).toEqual(['late']);
    expect(texts(w.s)).toEqual(['a']);
    expect([w.runner.running, w.s.macroLevel]).toEqual([false, 0]);
  });

  it('refuses commands that come after the end', async () => {
    let late: Promise<unknown> | undefined;
    const { s, runner } = world(['a'], { files: { 'rexx/R.rexx': 'r' }, rexx: {
      r: async (edit) => { await edit('MACRO'); late = later(50).then(() => edit('LINE 1 = "late"')).catch((e: unknown) => e); },
    } });
    await runner.run(s, 'R', '');
    expect(await late).toBeInstanceOf(Error);
    expect(texts(s)).toEqual(['a']);
  });

  it('stops one run and leaves the other one alone', async () => {
    let go = (): void => undefined;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const w = world(['a'], { files: { 'rexx/WAIT.rexx': 'wait', 'rexx/HANG.rexx': 'hang' }, rexx: {
      wait: async (edit) => { await edit('MACRO'); await gate; await edit('LINE 1 = "goes on"'); },
      hang: () => new Promise(() => undefined),
    } });
    const first = w.runner.run(w.s, 'WAIT', '');
    await later(20);
    const other = w.another(['b']);
    const second = failure(w.runner.run(other, 'HANG', ''));
    await later(20);
    const runs: readonly MacroRun[] = [...w.runner.runs];
    expect([w.s.macroLevel, other.macroLevel, runs.length]).toEqual([1, 1, 2]);
    expect(w.runner.runOf(other)).toBe(runs[1]);
    w.runner.interrupt(runs[1]);
    expect((await second).short).toBe('Macro interrupted');
    expect(runs[0]?.stopped).toBe(false);
    go();
    expect(await first).toBe(0);
    expect(texts(w.s)).toEqual(['goes on']);
  });
});

describe('the attention key', () => {
  const rexx: Record<string, Program> = {
    hang: async (edit) => { await edit('MACRO'); await edit('LINE 1 = "changed"'); await new Promise(() => undefined); },
    call: async (edit) => { await edit('MACRO'); await edit('HANG'); },
  };
  it('ends a REXX macro and those that called it, and their changes stay', async () => {
    const { s, runner } = world(['a'], { files: { 'rexx/HANG.rexx': 'hang', 'rexx/CALL.rexx': 'call' }, rexx });
    const result = failure(runner.run(s, 'CALL', ''));
    await later(20);
    expect(runner.attention()).toBe(true);
    expect((await result).short).toBe('Macro interrupted');
    expect(texts(s)).toEqual(['changed']);
    expect(runner.attention()).toBe(false);
  });

  it('gives a CLIST the chance to handle it', async () => {
    const { s, runner, said } = world(['a'], { files: {
      'rexx/HANG.rexx': 'hang', 'clist/TOP': 'ISREDIT MACRO\nCONTROL MAIN\nATTN DO\nWRITE ATTN\nRETURN\nEND\nISREDIT HANG\nWRITE ON',
    }, rexx });
    const result = runner.run(s, 'TOP', '');
    await later(50);
    expect(runner.attention()).toBe(true);
    expect(await result).toBe(0);
    expect(said).toEqual(['ATTN', 'ON']);
  });
});

describe('table services', () => {
  const RETURNS = 'ISPEXEC CONTROL ERRORS RETURN';
  it('work in a CLIST, and the table is there for the next one', async () => {
    const { s, runner, said, folder } = world(['a'], { files: {
      'clist/MAKE': `${RETURNS}\nISPEXEC TBCREATE T KEYS(K) NAMES(V) WRITE\nSET K = 1\nSET V = &STR(O'BRIEN)\nISPEXEC TBADD T\nISPEXEC TBCLOSE T\nWRITE &LASTCC`,
      'clist/SHOW': `${RETURNS}\nISPEXEC TBOPEN T NOWRITE\nISPEXEC TBSKIP T\nWRITE &K &V\nISPEXEC TBGET X\nWRITE &LASTCC &ZERRSM`,
    } });
    await runner.run(s, 'MAKE', '');
    await runner.run(s, 'SHOW', '');
    expect(existsSync(join(folder, 'tables', 'T.ispt'))).toBe(true);
    // The texts are those of the service, and not an old message of the editor.
    expect(said).toEqual(['0', "1 O'BRIEN", expect.stringMatching(/^12 table not open$/i)]);
  });

  it('get the variables of a REXX program replaced once', async () => {
    const results: number[] = [];
    const { s, runner } = world(['a'], { files: { 'rexx/R.rexx': 'r' }, rexx: {
      r: async (_edit, host) => {
        const values = new Map([['T', 'TAB'], ['C', '&T']]);
        const ispexec = async (text: string): Promise<number> => (await host.execute({ environment: 'ISPEXEC', text, getVariables: async (names) => names.map((n) => values.get(n)) })).rc;
        await ispexec('CONTROL ERRORS RETURN');
        results.push(await ispexec('TBCREATE &T NAMES(A) NOWRITE'), await ispexec('TBTOP TAB'), await ispexec('TBTOP &C'));
      },
    } });
    await runner.run(s, 'R', '');
    expect(results).toEqual([0, 0, 20]);
  });

  it('stop a program with their own message', async () => {
    const { s, runner } = world(['a'], { files: { 'clist/A': 'ISPEXEC TBTOP NOTOPEN' } });
    expect((await failure(runner.run(s, 'A', ''))).long).toMatch(/NOTOPEN.*RC 12/);
  });

  it.each([true, false])('ask about unsaved changes at the end, and the answer is %s', async (answer) => {
    const asked: string[] = [];
    const { s, runner, said, folder } = world(['a'], {
      files: { 'clist/A': 'ISPEXEC TBCREATE T NAMES(A) WRITE\nISPEXEC TBADD T' },
      dialog: { saveTables: async (tables: readonly DialogTable[]) => { asked.push(...tables.map((t) => t.name)); return answer; } },
    });
    await runner.run(s, 'A', '');
    expect(asked).toEqual(['T']);
    expect(existsSync(join(folder, 'tables', 'T.ispt'))).toBe(answer);
    expect(existsSync(join(folder, 'tables', 'T.ispt.lock'))).toBe(false);
    expect(said).toEqual(answer ? [] : ['The changes of table T were not saved']);
  });

  it('ask before a table that somebody changed is replaced', async () => {
    const conflicts: SaveConflict[] = [];
    const w = world(['a'], {
      files: { 'clist/NEW': 'ISPEXEC TBCREATE T NAMES(A) WRITE\nISPEXEC TBCLOSE T', 'clist/A': 'ISPEXEC TBOPEN T WRITE\nISPEXEC TBADD T\nISREDIT CHANGED\nISPEXEC TBCLOSE T\nWRITE &LASTCC' },
      dialog: { replaceTable: async (conflict: SaveConflict) => { conflicts.push(conflict); return true; } },
    });
    const runMacro = w.s.host.runMacro;
    const table = join(w.folder, 'tables', 'T.ispt');
    w.s.host.runMacro = async (session, name, args) => { if (name !== 'CHANGED') return runMacro(session, name, args); writeFileSync(table, 'something else'); return 0; };
    await w.runner.run(w.s, 'NEW', '');
    writeFileSync(join(w.folder, 'clist', 'A'), `ISREDIT MACRO\n${'ISPEXEC TBOPEN T WRITE\nISPEXEC TBADD T\nISREDIT CHANGED\nISPEXEC TBCLOSE T\nWRITE &LASTCC'}`);
    await w.runner.run(w.s, 'A', '');
    expect(conflicts.map((c) => c.name)).toEqual(['T']);
    expect(w.said).toEqual(['0']);
  });

  // YES to the question about unsaved tables: whatever happens to the file meanwhile, nothing may be lost.
  it.each([true, false])('save a table at the end that somebody changed, and the answer to that is %s', async (answer) => {
    const conflicts: [string, boolean | undefined][] = [];
    const w = world(['a'], {
      files: { 'clist/NEW': 'ISPEXEC TBCREATE T NAMES(A) WRITE\nISPEXEC TBCLOSE T', 'clist/A': 'ISREDIT MACRO\nISPEXEC TBOPEN T WRITE\nISPEXEC TBADD T\nISREDIT CHANGED' },
      dialog: { saveTables: async () => true, replaceTable: async ({ name }: SaveConflict, _run: MacroRun | undefined, ending?: boolean) => { conflicts.push([name, ending]); return answer; } },
    });
    const runMacro = w.s.host.runMacro;
    const table = join(w.folder, 'tables', 'T.ispt');
    const taken = join(w.folder, 'tables', 'T1.ispt');
    writeFileSync(taken, 'mine');
    w.s.host.runMacro = async (session, name, args) => { if (name !== 'CHANGED') return runMacro(session, name, args); writeFileSync(table, 'something else'); return 0; };
    await w.runner.run(w.s, 'NEW', '');
    await w.runner.run(w.s, 'A', '');
    expect(conflicts).toEqual([['T', true]]);
    expect(readFileSync(table, 'utf8') === 'something else').toBe(!answer);
    // A name that is taken is left alone.
    expect(readFileSync(taken, 'utf8')).toBe('mine');
    expect(existsSync(join(w.folder, 'tables', 'T2.ispt'))).toBe(!answer);
    expect(w.said).toEqual(answer ? [] : [expect.stringContaining('was saved as T2')]);
  });
});

describe('panels', () => {
  const PANEL = ')BODY\n%TITLE\n%===>_ZCMD    +\n)END\n';
  it('show the message of SETMSG once, on the next panel, from built-in files too', async () => {
    const shown: (string | undefined)[] = [];
    const { s, runner } = world(['a'], {
      files: { 'panels/P.panel': PANEL, 'clist/A': 'ISPEXEC SETMSG MSG(ABCD001)\nISPEXEC DISPLAY PANEL(P)\nISPEXEC DISPLAY PANEL(Q)' },
      dialog: {
        builtInPanel: (name) => (name === 'Q' ? { text: PANEL } : undefined),
        builtInMessage: (id) => ({ id, short: 'Hello', long: 'Hello world', alarm: false, type: '' }),
        display: async (run) => { shown.push(run.message?.short); return { rc: 0 }; },
      },
    });
    expect(await runner.run(s, 'A', '')).toBe(0);
    expect(shown).toEqual(['Hello', undefined]);
    expect(s.message).toBeUndefined();
  });

  it('show the message of SETMSG and not the one of MSG when there are both', async () => {
    const shown: (string | undefined)[] = [];
    const { s, runner } = world(['a'], {
      files: { 'panels/P.panel': PANEL, 'clist/A': 'ISPEXEC SETMSG MSG(ABCD001)\nISPEXEC DISPLAY PANEL(P) MSG(ABCD002)\nISPEXEC DISPLAY PANEL(P) MSG(ABCD002)' },
      dialog: {
        builtInMessage: (id) => ({ id, short: id, long: id, alarm: false, type: '' }),
        display: async (run) => { shown.push(run.message?.short); return { rc: 0 }; },
      },
    });
    await runner.run(s, 'A', '');
    expect(shown).toEqual(['ABCD001', 'ABCD002']);
  });

  it('leave the message for the end when there is no other panel', async () => {
    const { s, runner } = world(['a'], {
      files: { 'clist/A': 'ISPEXEC SETMSG MSG(ABCD001)\nEXIT CODE(12)' },
      dialog: { builtInMessage: (id) => ({ id, short: 'Hello', long: 'Hello world', alarm: true, type: '' }) },
    });
    expect(await runner.run(s, 'A', '')).toBe(12);
    expect(s.message?.short).toBe('Hello');
  });
});

describe('the memory of CLISTs', () => {
  it('is counted for all of them together', () => {
    const storage = new VariableStorage();
    const [one, two] = [new GlobalVariables(storage), new GlobalVariables(storage)];
    one.declare();
    two.declare();
    storage.take(99_999_990);
    one.set(0, '12345678');
    expect(() => two.set(0, '12345678')).toThrow('too much memory');
  });
});

describe('the application', () => {
  const realHelper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
  const rexx = existsSync(realHelper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');
  class Driver {
    readonly dir = mkdtempSync(join(tmpdir(), 'ispf-clist-app-'));
    readonly state = new StateStore(join(this.dir, 'state'));
    private changed = 0;
    readonly app: App;
    constructor(files: Record<string, string>, helper = join(this.dir, 'none', 'ispf-rexx')) {
      const { settings } = this.state;
      // Never the folders of the person who runs the tests.
      settings.macroFolders = [join(this.dir, 'rexx')];
      settings.clistFolders = [join(this.dir, 'clist')];
      settings.panelFolders = [join(this.dir, 'panels')];
      settings.tableFolders = [join(this.dir, 'tables')];
      for (const name of ['rexx', 'clist', 'panels', 'tables']) mkdirSync(join(this.dir, name));
      for (const [path, text] of Object.entries(files)) writeFileSync(join(this.dir, path), text);
      this.app = new App({
        state: this.state, cwd: this.dir, helper, terminal: 'TEST',
        clipboard: { read: async () => '', write: async () => undefined }, onChange: () => void this.changed++, onExit: () => undefined,
      });
      this.app.resize(30, 100);
      this.app.start();
    }
    async send(...events: InputEvent[]): Promise<string> {
      for (const e of events) { this.app.handle(e); this.app.render(); }
      for (let last = -1, quiet = 0; quiet < (this.app.busy ? 12 : 2);) {
        quiet = last === this.changed ? quiet + 1 : 0;
        last = this.changed;
        await later(25);
      }
      return frameText(this.app.render()).join('\n');
    }
    enter(text: string): Promise<string> {
      return this.send({ type: 'text', text }, { type: 'key', key: 'Enter' });
    }
  }

  it('runs a program of the menu, the one of the user first, and says nothing after a good end', async () => {
    const d = new Driver({ 'clist/ROLODEX': 'PROC 0\nEXIT CODE(0)' });
    const before = await d.send();
    const text = await d.enter('E');
    expect(text).not.toMatch(/return code|program output/i);
    expect(text.split('\n')[0]).toBe(before.split('\n')[0]);
  });

  it('shows the message and no REXX title for a CLIST', async () => {
    const d = new Driver({ 'clist/ROLODEX': 'WRITE HELLO\nEXIT CODE(8)' });
    const text = await d.enter('E');
    expect(text).toContain('PROGRAM OUTPUT');
    expect(text).toContain('HELLO');
    expect(text).not.toMatch(/REXX|return code/i);
  });

  it('asks for READ, and F3 there is the attention key', async () => {
    const d = new Driver({ 'clist/ROLODEX': 'CONTROL MAIN\nATTN DO\nWRITE STOPPED\nEXIT\nEND\nWRITE NAME?\nREAD X\nWRITE GOT &X' });
    expect(await d.enter('E')).toMatch(/PROGRAM INPUT[^]*NAME\?/);
    expect(await d.enter('joe')).toContain('GOT JOE');
    const other = new Driver({ 'clist/ROLODEX': 'CONTROL MAIN\nATTN DO\nWRITE STOPPED\nEXIT\nEND\nREAD X\nWRITE GOT &X' });
    await other.enter('E');
    expect(await other.send({ type: 'function', number: 3 })).toContain('STOPPED');
  });

  it('asks before DELETE, and Escape there deletes nothing', async () => {
    const d = new Driver({ 'clist/ROLODEX': "DELETE 'old.txt'" });
    const file = join(d.dir, 'old.txt');
    writeFileSync(file, 'x');
    expect(await d.enter('E')).toContain('CONFIRM DELETE');
    await d.send({ type: 'key', key: 'Escape' });
    expect(existsSync(file)).toBe(true);
    // What the program wrote is shown first.
    expect(await d.send({ type: 'function', number: 3 })).toContain('PRIMARY OPTION MENU');
    await d.enter('E');
    await d.enter('yes');
    expect(existsSync(file)).toBe(false);
  });

  // The settings folder stands for all protected files, so that no test can damage a real program.
  const COMMANDS = ['REPLACE state/guard .ZFIRST .ZLAST', 'CREATE state/new .ZFIRST .ZLAST', 'MOVE state/guard AFTER .ZLAST', 'SAVE'];
  const tryIt = async (command: string, files: Record<string, string>, helper?: string): Promise<{ text: string; guard: string; created: boolean }> => {
    const d = new Driver(files, helper);
    await d.send();
    mkdirSync(join(d.dir, 'state'), { recursive: true });
    const guard = join(d.dir, 'state', 'guard');
    writeFileSync(guard, 'guard\n');
    writeFileSync(join(d.dir, 'a.txt'), 'aaa\n');
    await d.app.openFile(command === 'SAVE' ? 'state/guard' : 'a.txt');
    const text = await d.enter('TRYIT');
    return { text, guard: readFileSync(guard, 'utf8'), created: existsSync(join(d.dir, 'state', 'new')) };
  };

  it.each(COMMANDS)('refuses %s of a protected file in a CLIST', async (command) => {
    const result = await tryIt(command, {
      'clist/TRYIT': `ISREDIT MACRO\nCONTROL ASIS\nISPEXEC CONTROL ERRORS RETURN\nISREDIT LINE 1 = "changed"\nISREDIT ${command}\nWRITE RC=&LASTCC`,
    });
    expect(result.text).toContain('RC=12');
    expect([result.guard, result.created]).toEqual(['guard\n', false]);
  });

  it.skipIf(!rexx).each(COMMANDS)('refuses %s of a protected file in REXX that a CLIST called, and only there', async (command) => {
    const inner = `/* REXX */\naddress isredit 'MACRO'\naddress ispexec 'CONTROL ERRORS RETURN'\naddress isredit 'LINE 1 = "changed"'\naddress isredit '${command}'\nsay 'RC='rc`;
    const result = await tryIt(command, { 'clist/TRYIT': 'ISREDIT MACRO\nISREDIT INNER', 'rexx/INNER.rexx': inner }, realHelper);
    expect(result.text).toContain('RC=12');
    expect([result.guard, result.created]).toEqual(['guard\n', false]);
    // The same program of the user itself.
    expect((await tryIt(command, { 'rexx/TRYIT.rexx': inner }, realHelper)).text).toContain('RC=0');
  });

  describe('programs on two split screens', () => {
    const PANEL = (title: string): string => `)BODY\n%${title}\n%===>_ZCMD    +\n)END\n`;
    const key = (name: 'Enter' | 'Escape'): InputEvent => ({ type: 'key', key: name });
    const swap: InputEvent = { type: 'function', number: 9 };
    /** The upper part of the window, with the first screen, and the lower one. */
    const parts = (text: string): string[] => text.split(/^\. \. .*$/m);
    /** ONE shows its panel on the first screen, and TWO on the second one, which is active. */
    const both = async (one: string, two: string): Promise<Driver> => {
      const d = new Driver({ 'clist/ONE': `ISPEXEC DISPLAY PANEL(PONE)\n${one}`, 'clist/TWO': `ISPEXEC DISPLAY PANEL(PTWO)\n${two}`, 'panels/PONE.panel': PANEL('FIRST PANEL'), 'panels/PTWO.panel': PANEL('SECOND PANEL') });
      await d.enter('=6');
      expect(await d.enter('%ONE')).toContain('FIRST PANEL');
      // F2 splits at the row of the cursor. A command would be for the panel of the program.
      await d.send({ type: 'mouse', action: 'down', at: { row: 14, col: 5 } }, { type: 'function', number: 2 });
      await d.enter('=6');
      expect(await d.enter('%TWO')).toContain('SECOND PANEL');
      return d;
    };

    it('still stops the other program after the first one has ended', async () => {
      const d = await both('WRITE ONE ENDED', 'WRITE TWO ENDED');
      expect(await d.send(swap)).toContain('FIRST PANEL');
      const text = await d.send(key('Enter'));
      // Each output has only its own lines and return code.
      expect(parts(text)[0]).toContain('ONE ENDED');
      expect(text).not.toContain('TWO');
      expect(text.match(/\*\*\* Return code/g)).toHaveLength(1);
      // The window must not close without a question.
      expect(d.app.busy).toBe(true);
      expect(await d.send(swap)).toContain('SECOND PANEL');
      const stopped = await d.send(key('Escape'));
      expect(stopped).not.toContain('SECOND PANEL');
      expect(stopped).not.toContain('TWO ENDED');
      expect(d.app.busy).toBe(false);
    });

    it('stops the one that works, and the one that waits goes on', async () => {
      const d = await both('WRITE ONE ENDED', 'SET I = 0\nDO WHILE &I = 0\nEND');
      await d.send(key('Enter'));
      // Keys wait while a program works, whatever screen they are for.
      await d.send(swap);
      expect(d.app.busy).toBe(true);
      // The one that works ends, and the other one still shows its panel.
      const [upper, lower] = parts(await d.send(key('Escape')));
      expect(upper).toContain('FIRST PANEL');
      expect(lower).toContain('COMMAND ENTRY PANEL');
      expect(d.app.busy).toBe(true);
      expect(await d.send(swap)).toContain('FIRST PANEL');
      expect(await d.send(key('Enter'))).toContain('ONE ENDED');
      expect(d.app.busy).toBe(false);
    });

    it('asks the questions of both, and each gets its own answer', async () => {
      const d = await both('WRITE ONE ASKS\nREAD X\nWRITE ONE GOT &X', 'WRITE TWO ASKS\nREAD X\nWRITE TWO GOT &X');
      expect(await d.send(key('Enter'))).toMatch(/PROGRAM INPUT[^]*TWO ASKS/);
      // The question keeps the window until it is answered.
      expect(await d.send(swap)).toMatch(/PROGRAM INPUT[^]*TWO ASKS/);
      expect(await d.enter('b')).toContain('TWO GOT B');
      expect(await d.send(swap)).toContain('FIRST PANEL');
      const [question] = parts(await d.send(key('Enter')));
      expect(question).toMatch(/PROGRAM INPUT[^]*ONE ASKS/);
      expect(question).not.toContain('TWO');
      const [end, other] = parts(await d.enter('a'));
      expect(end).toContain('ONE GOT A');
      expect(end).not.toContain('TWO');
      expect(other).not.toContain('ONE');
      expect(d.app.busy).toBe(false);
    });

    it('shows one question after the other when two programs ask at the same time', async () => {
      const d = new Driver({});
      await d.send();
      const run = (name: string): MacroRun => ({ screen: {}, session: open(['']), language: 'CLIST', stopped: false, name }) as MacroRun;
      // Two programs hardly ever work at the same moment, so this asks directly.
      const ask = Reflect.get(d.app, 'question') as (run: MacroRun, title: string, below: string[]) => Promise<string | undefined>;
      const answers = [ask.call(d.app, run('A'), 'QUESTION A', []), ask.call(d.app, run('B'), 'QUESTION B', [])];
      expect(await d.send()).toContain('QUESTION A');
      expect(await d.enter('one')).toContain('QUESTION B');
      expect(await d.enter('two')).not.toContain('QUESTION');
      expect(await Promise.all(answers)).toEqual(['one', 'two']);
    });
  });
});
