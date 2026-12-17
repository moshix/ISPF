import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EditSession } from '@ispf/core';
import { MacroRunner, ReginaEngine, findRegina } from '@ispf/macro';
import { cmd, open, texts } from '../core/helpers.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const ready = existsSync(helper) && existsSync(findRegina(process.env['REGINA_LIB'] ?? '') ?? '');

function setup(lines: string[], source: string): { s: EditSession & { host: ReturnType<typeof open>['host'] }; said: string[] } {
  const folder = mkdtempSync(join(tmpdir(), 'ispf-cmp-'));
  writeFileSync(join(folder, 'T.rexx'), source);
  const said: string[] = [];
  const runner = new MacroRunner(() => new ReginaEngine(helper, process.env['REGINA_LIB'] ?? ''), () => [folder], { shared: new Map(), profile: new Map(), saveProfile: () => undefined },
    { say: (t) => void said.push(t), pull: async () => '' });
  const s = open(lines);
  s.host.runMacro = (session, name, args) => runner.run(session, name, args);
  return { s, said };
}
const M = "/* REXX */\naddress ISREDIT\n'MACRO'\n";

describe.skipIf(!ready)('macro forms of NUMBER, RENUM, AUTONUM, UNNUMBER, COMPARE and HIDE', () => {
  it('sets and queries number mode as in the manual', async () => {
    const { s, said } = setup(['        a', '        b'], `${M}
address ISPEXEC 'CONTROL ERRORS RETURN'
'(A,B) = NUMBER'; say A B
'UNNUMBER'; say 'UNNUMBER' rc
'NUMBER = ON STD'
'(A,B) = NUMBER'; say A B
'AUTONUM = ON'; '(N) = AUTONUM'; say 'AUTONUM' N
'RENUM'; say 'RENUM' rc
'NUMBER OFF'
'(A,B) = NUMBER'; say A B`);
    await cmd(s, 'T');
    expect(said).toEqual(['OFF STD NOCOBOL NODISPL', 'UNNUMBER 12', 'ON STD NOCOBOL NODISPL', 'AUTONUM ON', 'RENUM 0', 'OFF STD NOCOBOL NODISPL']);
    expect(texts(s)).toEqual(['00000100a', '00000200b']);
  });

  it('runs COMPARE with return code 8 for a missing file, and COMPARE X with HIDE X', async () => {
    const { s, said } = setup(['a', 'b', 'c', 'd', 'e', 'f'], `${M}
address ISPEXEC 'CONTROL ERRORS RETURN'
'COMPARE NOSUCH'; say 'missing' rc
'COMPARE OLD X 0'; say 'compare' rc
'(L) = LABEL 4'; say L
'HIDE X'; say 'hide' rc`);
    s.host.files.set('OLD', ['a', 'b', 'c', 'x', 'e', 'f']);
    await cmd(s, 'T');
    expect(said).toEqual(['missing 8', 'compare 0', '.OAAAA', 'hide 0']);
    expect(s.dataLines().filter((l) => !l.excluded).map((l) => l.text)).toEqual(['d']);
    expect(s.hideExcluded).toBe(true);
  });
});
