import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PICK, type EditSession } from '@ispf/core';
import { MacroRunner, ProgramEngine, ReginaEngine, createEngine, findRegina } from '@ispf/macro';
import { cmd, lc, open, texts } from '../core/helpers.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const ready = existsSync(helper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');

interface Setup { s: EditSession; said: string[]; runner: MacroRunner; add: (name: string, source: string) => void; pools: Map<string, string> }
function setup(lines: string[], source = '', answers: string[] = []): Setup {
  const folder = mkdtempSync(join(tmpdir(), 'ispf-mac-'));
  const add = (name: string, text: string): void => writeFileSync(join(folder, `${name}.rexx`), text);
  if (source) add('T', source);
  const said: string[] = [];
  const profile = new Map<string, string>();
  const runner = new MacroRunner(() => new ReginaEngine(helper, process.env['REGINA_LIB'] ?? ''), () => [folder], { shared: new Map(), profile, saveProfile: () => undefined },
    { say: (t) => void said.push(t), pull: async () => answers.shift() ?? '' });
  const s = open(lines);
  s.host.runMacro = (session, name, args) => runner.run(session, name, args);
  return { s, said, runner, add, pools: profile };
}
const M = "/* REXX */\naddress ISREDIT\n'MACRO (P1,P2)'\n";

describe.skipIf(!ready)('REXX macros with Regina', () => {
  it('reads and changes lines', async () => {
    const { s, said } = setup(['one', 'two'], `${M}
'(L) = LINE .ZFIRST'; '(N) = LINENUM .ZLAST'
say L N P1 '/' P2
NEW = reverse(L) "it's"
'LINE 1 = (NEW)'
'LINE_AFTER .ZL = "a ''quoted'' line"'
'LINE_BEFORE 1 = DATALINE <3 C 5 (P1)>'
'LINE_AFTER 0 = NOTELINE "note"'`);
    await cmd(s, 't hello big world');
    expect(s.message?.long).toBeUndefined();
    expect(said).toEqual(['one 000002 hello / big world']);
    expect(texts(s)).toEqual(['  C hello', "eno it's", 'two', "a 'quoted' line"]);
    expect(s.store.at(0)?.kind).toBe('note');
    await cmd(s, 'undo');
    expect(texts(s)).toEqual(['one', 'two']);
  });

  it('works on the whole file unless it asks for the picked lines', async () => {
    const { s, said } = setup(['c', 'b', 'a'], `${M}
"SEEK ALL P'=' ${PICK.operand}"
'(N) = SEEK_COUNTS'; say N
'SORT'`);
    lc(s, 1, `${PICK.line}2`);
    await cmd(s, 't');
    expect(said).toEqual(['00000002']);
    expect(texts(s)).toEqual(['a', 'b', 'c']);
    expect(s.picked.lines().map((l) => l.text)).toEqual(['b', 'c']);
  });

  it('FIND, SEEK and EXCLUDE take CAPS, NOCAPS and FUZZY, with return codes and counts', async () => {
    const { s, said } = setup(['customer custommer', 'x', 'Custmer', 'CUSTOMER_ID'], `${M}
'SEEK custmer FUZZY ALL'; Z = rc; '(H,L) = SEEK_COUNTS'; say Z H L
'FIND elephant FUZZY ALL'; Z = rc; '(H,L) = FIND_COUNTS'; say Z H L
'FIND Custmer CAPS FIRST'; Z = rc; '(R,C) = CURSOR'; say Z R C
"FIND C'customer' NOCAPS ALL"; Z = rc; '(H,L) = FIND_COUNTS'; say Z H L
'FIND Customer CAPS ALL'; say rc
'EXCLUDE custmer FUZZY ALL'; Z = rc; '(H,L) = EXCLUDE_COUNTS'; say Z H L
'FIND custmer FUZZY FIRST'; 'RFIND'; '(R,C) = CURSOR'; '(S) = USER_STATE'; 'USER_STATE = (S)'
'RFIND'; '(R2) = LINENUM .ZCSR'; say R C R2
'CHANGE custmer y FUZZY ALL'; say 'not reached'`);
    await cmd(s, 't');
    expect(said).toEqual(['0 00000004 00000003', '4 00000000 00000000', '0 000003 001', '0 00000002 00000002', '4', '0 00000004 00000003', '000001 010 000003']);
    expect(s.message?.long).toMatch(/CHANGE does not take FUZZY/);
    expect(texts(s)).toEqual(['customer custommer', 'x', 'Custmer', 'CUSTOMER_ID']);
  });

  it('picks the same lines whether or not it looks at them in between', async () => {
    for (const look of ['', `"SEEK 'a' ${PICK.operand}"`]) {
      const { s } = setup(['a', 'b', 'c'], `${M}
'LINE_AFTER 2 = NEW'
${look}
'DELETE 2 2'
'RESET'`);
      lc(s, 1, PICK.line);
      lc(s, 3, PICK.line);
      await cmd(s, '');
      await cmd(s, 't');
      expect(texts(s)).toEqual(['a', 'NEW', 'c']);
      expect(s.picked.lines().map((l) => l.text)).toEqual(['a', 'c']);
    }
  });

  it('cuts no character at a record length, in a note or in a template', async () => {
    const wide = `${'x'.repeat(71)}😀`;
    const { s } = setup(['one', '日😀b'], `${M}
'LINE_AFTER 0 = NOTELINE "${wide}"'
'LINE_AFTER .ZL = "${wide}"'
'LINE_BEFORE 1 = DATALINE <1 "a😀b" 3 "Z">'`);
    await cmd(s, 't');
    expect(s.message?.long).toBeUndefined();
    expect(texts(s).join('').isWellFormed()).toBe(true);
    expect(texts(s)[0]).toBe('a Zb');
    expect(s.store.lines.find((l) => l.kind === 'note')?.text).toBe('x'.repeat(71));
  });

  it('sets and reads SHOWBLOCKS', async () => {
    const { s, said } = setup(['one'], `${M}'SHOWBLOCKS = ON'; '(A) = SHOWBLOCKS'; 'SHOWBLOCKS OFF'; '(B) = SHOWBLOCKS'; say A B`);
    await cmd(s, 't');
    expect(said).toEqual(['ON OFF']);
  });

  it('finds, changes and counts', async () => {
    const { s, said } = setup(['a b', 'b', 'c'], `${M}
'FIND b ALL'; '(H,LN) = FIND_COUNTS'; say rc H LN
'FIND zzz'; say rc
'CHANGE b xy ALL'; '(C,E) = CHANGE_COUNTS'; say C E
'EXCLUDE c ALL'; '(X) = XSTATUS 3'; say X
'CURSOR = 2 1'; '(R,C) = CURSOR'; say R C`);
    await cmd(s, 't');
    expect(said).toEqual(['0 00000002 00000002', '4', '00000002 00000000', 'X', '000002 001']);
  });

  it('uses typed line commands through PROCESS', async () => {
    const { s } = setup(['a', 'b', 'c', 'd'], `/* REXX */
address ISREDIT
'MACRO NOPROCESS'
'PROCESS DEST RANGE Q'
'(F) = LINENUM .ZFRANGE'; '(L) = LINENUM .ZLRANGE'
do i = F to L; "(T) = LINE" i; T = translate(T); "LINE" i "= (T)"; end
"LINE_AFTER .ZDEST = 'dest'"`);
    lc(s, 1, 'QQ'); lc(s, 2, 'QQ'); lc(s, 3, 'A');
    await cmd(s, 't');
    expect(texts(s)).toEqual(['A', 'B', 'c', 'dest', 'd']);
    expect(s.lineCommands.size).toBe(0);
  });

  it('runs commands in the default environment, shares variables and sets messages', async () => {
    const { s, pools } = setup(['a'], `/* REXX */
"ISREDIT MACRO"
KEEP = 'v1'
"ISPEXEC VPUT (KEEP) PROFILE"
drop KEEP
address ISPEXEC "VGET (KEEP) PROFILE"
zedsmsg = 'Short' KEEP; zedlmsg = 'Long text'
address ISPEXEC "SETMSG MSG(ISRZ001)"`);
    await cmd(s, 't');
    expect(s.message).toMatchObject({ short: 'Short v1', long: 'Long text' });
    expect(s.alarm).toBe(true);
    expect(pools.get('KEEP')).toBe('v1');
  });

  it('stops on severe errors unless CONTROL ERRORS RETURN is set', async () => {
    const { s, said, add } = setup(['a'], `${M}'(L) = LINE 99'\nsay 'not reached'`);
    await cmd(s, 't');
    expect(s.message?.short).toBe('Macro T stopped');
    add('T', `${M}address ISPEXEC 'CONTROL ERRORS RETURN'\n'(L) = LINE 99'\nsay rc zerrsm`);
    await cmd(s, 't');
    expect(said).toEqual(['12 Invalid line']);
  });

  it('nests macros and keeps their labels apart', async () => {
    const { s, said, add } = setup(['a', 'b'], `${M}'LABEL 1 = .MINE'\n'INNER 5'\nsay 'inner rc' rc\n'(N) = LINENUM .MINE'\nsay N`);
    add('INNER', `${M}'(V) = MACRO_LEVEL'\nsay V P1\n'LABEL 2 = .MINE'\n'(N) = LINENUM .MINE'\nsay N\nexit 4`);
    await cmd(s, 't');
    expect(said).toEqual(['002 5', '000002', 'inner rc 4', '000001']);
    expect(s.dataLines().every((l) => !l.labels)).toBe(true);
  });

  it('answers PULL, passes UTF-8 and long values', async () => {
    const { s, said } = setup(['ü漢'], `${M}parse pull A; say '<'A'>'\n'(L) = LINE 1'; L = L || copies('x', 5000)\n'LINE 1 = (L)'`, ['typed']);
    await cmd(s, 't');
    expect(said).toEqual(['<typed>']);
    expect(texts(s)).toEqual([`ü漢${'x'.repeat(5000)}`]);
  });

  it('interrupts an endless loop and undoes its changes', async () => {
    const { s, runner } = setup(['a'], `${M}"LINE 1 = 'changed'"\ndo forever; nop; end`);
    setTimeout(() => runner.interrupt(), 300);
    await cmd(s, 't');
    expect(s.message?.short).toBe('Macro interrupted');
    expect(texts(s)).toEqual(['a']);
  });

  it('reports syntax errors, crashes of the macro and a missing interpreter', async () => {
    const { s, add } = setup(['a'], `${M}x = 1 +* 2`);
    await cmd(s, 't');
    expect(s.message?.severity).toBe('error');
    add('T', `${M}say 1/0`);
    await cmd(s, 't');
    expect(s.message?.short).toBe('Macro T error');
    const bad = new ReginaEngine(helper, '/nonexistent/libregina');
    const outcome = await bad.run({ name: 'X', source: 'nop', args: '', environments: ['TSO'], defaultEnvironment: 'TSO' },
      { execute: async () => ({ rc: 0 }), say: () => undefined, trace: () => undefined, pull: async () => '' }, new AbortController().signal);
    expect(outcome.kind).toBe('engineFailure');
  });

  it('keeps shell output out of the protocol', async () => {
    const { s } = setup(['a'], `${M}address system 'echo noise'\n"LINE 1 = 'ok'"`);
    await cmd(s, 't');
    expect(texts(s)).toEqual(['ok']);
  });

  it('is quick with many commands', async () => {
    const { s } = setup(Array.from({ length: 5000 }, (_, i) => `l${i}`), `${M}'(N) = LINENUM .ZL'\ndo i = 1 to N; "(T) = LINE" i; T = T'!'; "LINE" i "= (T)"; end`);
    const start = performance.now();
    await cmd(s, 't');
    expect(texts(s)[4999]).toBe('l4999!');
    expect(performance.now() - start).toBeLessThan(4000);
  });

  // Defects found in the senior review.
  it('runs typed line commands before a NOPROCESS macro moves the text', async () => {
    for (const [change, lines] of [['TFLOW 1 40', ['a PICK c d']], ['TSPLIT 1 1', ['a', '', 'PICK', 'c', 'd']], ['INSERT 1 1', ['a', '', 'PICK', 'c', 'd']], ['SHIFT ) 1 2', ['  a', 'PICK', 'c', 'd']]] as const) {
      const { s } = setup(['a', 'PICK', 'c', 'd'], `/* REXX */\naddress ISREDIT\n'MACRO NOPROCESS'\n'${change}'`);
      lc(s, 2, PICK.line);
      await cmd(s, 't');
      expect(texts(s).map((t) => t.trimEnd()), change).toEqual(expect.arrayContaining(lines.filter(Boolean)));
      // Not the line that took its place.
      expect(s.picked.lines().map((l) => l.text).join(), change).toContain('PICK');
      expect(s.picked.count, change).toBe(1);
    }
  });

  it('gives typed built-in line commands to a NOPROCESS macro first', async () => {
    const { s, said } = setup(['a', 'b', 'c'], `/* REXX */
address ISREDIT
'MACRO NOPROCESS'; 'PROCESS RANGE D'
'(F) = LINENUM .ZFRANGE'; '(L) = LINENUM .ZLRANGE'; say rc F L`);
    lc(s, 1, 'D2');
    await cmd(s, 't');
    expect(texts(s)).toEqual(['a', 'b', 'c']);
    expect(said).toEqual(['0 000001 000002']);
  });
  it('runs ordinary line commands before a macro, and reports unknown ones after it', async () => {
    const { s, said } = setup(['a', 'b'], `${M}'(N) = LINENUM .ZL'; say N`);
    lc(s, 1, 'D');
    await cmd(s, 't');
    expect(said).toEqual(['000001']);
    lc(s, 1, 'QQQ');
    await cmd(s, 't');
    expect(s.message?.short).toBe('Invalid line command');
  });
  it('undoes the work of all levels after an interrupt', async () => {
    const { s, runner, add } = setup(['a', 'b'], `${M}"LINE 1 = 'x'"\n'INNER'`);
    add('INNER', `${M}"LINE 2 = 'y'"\ndo forever; nop; end`);
    setTimeout(() => runner.interrupt(), 300);
    await cmd(s, 't');
    expect(texts(s)).toEqual(['a', 'b']);
    expect(s.message?.short).toBe('Macro interrupted');
  });
  it('PROCESS without a range and destination does not stop the macro', async () => {
    const { s, said } = setup(['a'], `/* REXX */\naddress ISREDIT\n'MACRO NOPROCESS'\n'PROCESS DEST RANGE Q'\nsay rc`);
    await cmd(s, 't');
    expect(said).toEqual(['12']);
  });
  it('supports BUILTIN, aliases, INSERT and one-label commands', async () => {
    const { s } = setup(['a', 'b', 'c'], `${M}'BUILTIN FIND b'\n'DEFINE FOO ALIAS FIND'\n'FOO c'\n'DELETE .ZLAST'\n'INSERT 1 2'`);
    await cmd(s, 't');
    expect(s.message).toBeUndefined();
    expect(texts(s)).toEqual(['a', 'b']);
    expect(s.store.lines.filter((l) => l.kind === 'insert')).toHaveLength(2);
  });
  it('keeps user labels, and removes macro labels after an error', async () => {
    const { s, add } = setup(['a'], `${M}'LABEL 1 = .MAC'\n'(X) = LINE 99'`);
    s.setLabel(0, '.USR', 0);
    await cmd(s, 't');
    expect(s.store.at(0)?.labels).toEqual([{ name: '.USR', level: 0 }]);
    add('T', `${M}"LABEL .USR = ''"`);
    await cmd(s, 't');
    expect(s.message).toBeUndefined();
    expect(s.store.at(0)?.labels).toBeUndefined();
  });
  it('USER_STATE keeps a one-column FIND working', async () => {
    const { s, said } = setup(['ab', 'ab'], `${M}'FIND b 2 FIRST'\n'(U) = USER_STATE'\n'USER_STATE = (U)'\n'RFIND'\nsay rc`);
    await cmd(s, 't');
    expect(said).toEqual(['0']);
  });
  it('does not wait for programs that a failed macro left running', async () => {
    const { s } = setup(['a'], `${M}address system 'sleep 5 &'\nsay 1/0`);
    const start = performance.now();
    await cmd(s, 't');
    expect(performance.now() - start).toBeLessThan(2500);
    expect(s.message?.short).toBe('Macro T error');
  });
  it('keeps U+FFFD in lines', async () => {
    const { s } = setup(['a\ufffdb é'], `${M}'(L) = LINE 1'\n'LINE 1 = (L)'`);
    await cmd(s, 't');
    expect(texts(s)).toEqual(['a\ufffdb é']);
  });
  it('the helper stops when the editor is killed', async () => {
    const { spawn } = await import('node:child_process');
    // A shell stands in for the editor, so that it can be killed.
    const script = `const {spawn}=require('node:child_process');const c=spawn(${JSON.stringify(helper)},[${JSON.stringify(findRegina(''))},String(process.pid)],{detached:true,stdio:['pipe','ignore','ignore']});
const f=(t,p)=>{const b=Buffer.concat(p.map(x=>{const y=Buffer.from(x);const n=Buffer.alloc(4);n.writeUInt32LE(y.length);return Buffer.concat([n,y])}));const h=Buffer.alloc(5);h.writeUInt32LE(b.length+1);h.write(t,4);return Buffer.concat([h,b])};
c.stdin.write(f('S',['X','do forever; nop; end','','TSO','TSO']));console.log(c.pid);setInterval(()=>{},1000)`;
    const editor = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const pid = Number(await new Promise<string>((ok) => editor.stdout.once('data', (d: Buffer) => ok(d.toString()))));
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(pid, 0)).not.toThrow();
    editor.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 1500));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('other engines', () => {
  it('chooses the engine from the settings', () => {
    expect([createEngine('REGINA', 'h', '').id, createEngine('', 'h', '').id, createEngine('/opt/x', 'h', '').id]).toEqual(['regina', 'regina', '/opt/x']);
  });
  // A script can only be started directly where the system knows #! lines.
  it.skipIf(process.platform === 'win32')('runs a macro with the sample engine', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ispf-engine-'));
    writeFileSync(join(folder, 'T.rexx'), "/* REXX */\n'ISREDIT MACRO'\n'ISREDIT (N) = LINENUM .ZLAST'\nsay N\n\"ISREDIT LINE 1 = 'new'\"\nsay rc\npull A\nsay A\nexit 4\n");
    const said: string[] = [];
    const runner = new MacroRunner(() => new ProgramEngine('sample', resolve('examples/rexx-engine/engine.mjs')), () => [folder], { shared: new Map(), profile: new Map(), saveProfile: () => undefined },
      { say: (t) => void said.push(t), pull: async () => 'typed' });
    const s = open(['a', 'b']);
    expect(await runner.run(s, 'T', '')).toBe(4);
    expect(said).toEqual(['000002', '0', 'typed']);
    expect(texts(s)).toEqual(['new', 'b']);
  });
  it.skipIf(process.platform === 'win32').each([
    ['plain text', 'while :; do echo yyyyyyyyyyyyyyyy; done'],
    ['a zero length', "printf '\\0\\0\\0\\0'; sleep 5"],
    ['an unknown letter', "printf '\\1\\0\\0\\0Z'; sleep 5"],
    ['a status that is no number', "printf '\\12\\0\\0\\0D\\1\\0\\0\\0xABCD'; sleep 5"],
    ['an early end', 'exit 3'],
  ])('reports an engine that sends %s', async (_name, script) => {
    const folder = mkdtempSync(join(tmpdir(), 'ispf-engine-'));
    const program = join(folder, 'engine');
    writeFileSync(program, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const outcome = await new ProgramEngine('bad', program).run({ name: 'x', source: '', args: '', environments: [], defaultEnvironment: 'TSO' },
      { execute: async () => ({ rc: 0 }), say: () => undefined, trace: () => undefined, pull: async () => '' }, new AbortController().signal);
    expect(outcome.kind).toBe('engineFailure');
  }, 3000);
  it.skipIf(process.platform === 'win32')('reports a file that is not a program', async () => {
    const program = join(mkdtempSync(join(tmpdir(), 'ispf-engine-')), 'engine');
    writeFileSync(program, 'text', { mode: 0o755 });
    const outcome = await new ProgramEngine('bad', program).run({ name: 'x', source: '', args: '', environments: [], defaultEnvironment: 'TSO' },
      { execute: async () => ({ rc: 0 }), say: () => undefined, trace: () => undefined, pull: async () => '' }, new AbortController().signal);
    expect(outcome.kind).toBe('engineFailure');
  });
});
