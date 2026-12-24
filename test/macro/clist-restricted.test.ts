/**
 * REXX programs that a CLIST starts must not reach the system shell. These tests need the helper
 * that is built from the present native/regina-helper (npm run build) and an installed Regina;
 * without them the first group is skipped.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProgramEngine, ReginaEngine, findRegina } from '@ispf/macro';
import { ClistEngine, systemInformation, type ClistFileService } from '../../packages/macro/src/clist/engine.ts';
import type { MacroHost, MacroOutcome, MacroRequest, RexxEngine } from '../../packages/macro/src/engine.ts';

const windows = process.platform === 'win32';
const helper = process.env['ISPF_REXX_HELPER'] ?? resolve(`dist/native/ispf-rexx${windows ? '.exe' : ''}`);
const library = findRegina(process.env['REGINA_LIB'] ?? '') ?? '';
const ready = !windows && existsSync(helper) && existsSync(library);

interface Result { readonly outcome: MacroOutcome; readonly said: string[]; readonly commands: string[] }
async function run(engine: RexxEngine, source: string, restricted: boolean): Promise<Result> {
  const said: string[] = [];
  const commands: string[] = [];
  const host: MacroHost = {
    execute: async (c) => { commands.push(`${c.environment}: ${c.text}`); return { rc: 0, set: new Map([['V', 'set']]) }; },
    say: (text) => void said.push(text), trace: () => undefined, pull: async () => 'typed',
  };
  const request: MacroRequest = {
    name: '/macros/T.rexx', source: `/* REXX */\n${source}`, args: '', environments: ['TSO', 'ISREDIT', 'ISPEXEC'], defaultEnvironment: 'TSO', restricted,
  };
  return { outcome: await engine.run(request, host, new AbortController().signal), said, commands };
}

describe.skipIf(!ready)('restricted REXX with the real helper', () => {
  const engine = new ReginaEngine(helper, library);
  const folder = mkdtempSync(join(tmpdir(), 'ispf-restricted-'));
  let count = 0;
  const marker = (): string => join(folder, `marker${++count}`);
  writeFileSync(join(folder, 'other.rexx'), `/* REXX */\naddress system 'touch ${folder}/other'\n`);

  it('really runs these commands when it is not restricted', async () => {
    // Else the tests below would prove nothing.
    const file = marker();
    expect((await run(engine, `address system 'touch ${file}'`, false)).outcome).toMatchObject({ kind: 'completed' });
    expect(existsSync(file)).toBe(true);
  });

  it.each([
    ...['SYSTEM', 'COMMAND', 'CMD', 'PATH', 'ENVIRONMENT', 'OS2ENVIRONMENT', 'REXX', 'REGINA'].map((e) => [`ADDRESS ${e}`, `address ${e} 'touch FILE'`]),
    ['ADDRESS SYSTEM with redirection', "address system 'touch FILE' with output stem o."],
    ['ADDRESS SYSTEM as a statement of its own', "address system; 'touch FILE'"],
    ['POPEN', "x = popen('touch FILE')"],
    ['an external function', `x = '${folder}/other.rexx'()`],
    ['an external routine', "call 'touch' 'FILE'"],
    ['RXFUNCADD', "call rxfuncadd 'F', 'libc', 'system'"],
    ['LINEOUT', "call lineout 'FILE', 'x'"],
    ['CHAROUT', "call charout 'FILE', 'x'"],
    ['STREAM OPEN WRITE', "call stream 'FILE', 'C', 'OPEN WRITE'"],
    ['VALUE', "x = value('A', 'b', 'ENVIRONMENT')"],
  ])('refuses %s', async (_name, source) => {
    const file = marker();
    const { outcome, said } = await run(engine, `${source.replaceAll('FILE', file)}\nsay 'reached'`, true);
    expect(outcome).toMatchObject({ kind: 'rexxError', code: 95 });
    expect(said).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(folder, 'other'))).toBe(false);
  });

  it('runs nothing for an environment that nobody knows', async () => {
    const file = marker();
    await run(engine, `address nothing 'touch ${file}'`, true);
    expect(existsSync(file)).toBe(false);
  });

  it('stays restricted after a trapped error and in INTERPRET', async () => {
    const file = marker();
    const { said } = await run(engine, `signal on syntax\ninterpret "address system 'touch ${file}'"\nexit\nsyntax: say 'trapped' rc\nsignal on syntax name again\naddress system 'touch ${file}'\nexit\nagain: say 'again' rc`, true);
    expect(said).toEqual(['trapped 95', 'again 95']);
    expect(existsSync(file)).toBe(false);
  });

  it('runs everything else as always', async () => {
    const { outcome, said, commands } = await run(engine, "'ISREDIT UP'\naddress ISREDIT 'DOWN'\nsay v rc\npull x\nsay x\nexit twice(4)\ntwice: return arg(1) * 2", true);
    expect(commands).toEqual(['TSO: ISREDIT UP', 'ISREDIT: DOWN']);
    expect(said).toEqual(['set 0', 'TYPED']);
    expect(outcome).toMatchObject({ kind: 'completed', rc: 8 });
  });

  it('is used for a REXX program that a CLIST calls', async () => {
    const file = marker();
    const service: ClistFileService = {
      files: () => ({ open: async () => undefined, get: async () => '', put: async () => undefined, close: async () => undefined, closeAll: async () => undefined }),
      sysdsn: () => 'OK', listdsi: async () => ({ rc: 0 }), command: async () => 0,
    };
    const clist = new ClistEngine({
      system: systemInformation({ foreground: true, ispf: true, screen: () => ({ lines: 24, columns: 80 }) }), files: () => service, rexx: () => engine,
      find: async () => ({ path: '/macros/RX.rexx', source: `/* REXX */\naddress system 'touch ${file}'`, language: 'REXX' }),
    });
    const said: string[] = [];
    const host: MacroHost = { execute: async () => ({ rc: 0 }), say: (t) => void said.push(t), trace: () => undefined, pull: async () => '' };
    await clist.run({ name: 'MAIN.clist', source: '%RX\nWRITE &LASTCC', args: '', environments: ['TSO', 'ISREDIT', 'ISPEXEC'], defaultEnvironment: 'TSO' }, host, new AbortController().signal);
    expect(said).toEqual(['20']);
    expect(existsSync(file)).toBe(false);
  });
});

describe('engines that cannot restrict a program', () => {
  it('are not started for one', async () => {
    const { outcome, said } = await run(new ProgramEngine('sample', resolve('examples/rexx-engine/engine.mjs')), "say 'ran'", true);
    expect(outcome).toMatchObject({ kind: 'engineFailure', message: expect.stringContaining('system shell') });
    expect(said).toEqual([]);
  });

  it.skipIf(windows)('get a message that an older helper refuses', async () => {
    // Stands for the helper of an earlier release, which ends for every first message but S.
    const old = join(mkdtempSync(join(tmpdir(), 'ispf-old-')), 'helper');
    writeFileSync(old, [
      `#!${process.execPath}`,
      "process.stdin.once('data', (d) => { if (d[4] !== 0x53) process.exit(72); process.stderr.write('RAN'); process.exit(1); });",
    ].join('\n'), { mode: 0o755 });
    class OldHelper extends ProgramEngine { override readonly restricts = true; }
    const { outcome } = await run(new OldHelper('old', old), "say 'ran'", true);
    expect(outcome).toMatchObject({ kind: 'engineFailure', message: expect.stringContaining('72') });
  });
});

describe.skipIf(windows)('a command that goes on after its engine has ended', () => {
  it('gets no values for its variables, and does not wait for ever', async () => {
    const program = join(mkdtempSync(join(tmpdir(), 'ispf-late-')), 'engine');
    // It gives one command and never answers.
    writeFileSync(program, [
      `#!${process.execPath}`,
      "const parts = ['ISREDIT', 'FIND X'].map((p) => { const b = Buffer.from(p); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); });",
      "const body = Buffer.concat([Buffer.from('C'), ...parts]); const size = Buffer.alloc(4); size.writeUInt32LE(body.length);",
      "process.stdout.write(Buffer.concat([size, body])); process.stdin.resume();",
    ].join('\n'), { mode: 0o755 });
    const abort = new AbortController();
    let end = (): void => undefined;
    const ended = new Promise<void>((done) => { end = done; });
    let command: Promise<(string | undefined)[][]> | undefined;
    const outcome = await new ProgramEngine('late', program).run(
      { name: 'T', source: '', args: '', environments: ['ISREDIT'], defaultEnvironment: 'ISREDIT' },
      {
        execute: async (c) => {
          const pending = c.getVariables(['A']);
          abort.abort();
          command = ended.then(async () => [await pending, await c.getVariables(['A', 'B'])]);
          await command;
          return { rc: 0 };
        },
        say: () => undefined, trace: () => undefined, pull: async () => '',
      },
      abort.signal,
    );
    end();
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(await command).toEqual([[undefined], [undefined, undefined]]);
  });
});
