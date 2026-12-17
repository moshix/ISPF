import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { StateStore, decode, encode, loadFile, memberTarget, parseDataSet, patternMatcher, resolveTarget, sameFile, saveFile } from '@ispf/files';

const dir = (): string => mkdtempSync(join(tmpdir(), 'ispf-'));

describe('round trips', () => {
  it.each<[string, Buffer]>([
    ['UTF-8', Buffer.from('a\nü漢😀  \n')], ['BOM', Buffer.from('﻿a\r\nb')], ['Latin-1', Buffer.from([0x61, 0xe9, 0x0a, 0xff])],
    ['mixed endings', Buffer.from('a\r\nb\nc\r\n')], ['no final newline', Buffer.from('a\nb')], ['old Mac', Buffer.from('a\rb\r')],
    ['UTF-16', Buffer.from('﻿a\r\nb\r\n', 'utf16le')], ['empty', Buffer.alloc(0)], ['one blank line', Buffer.from('\n')],
  ])('%s', (_n, bytes) => {
    const d = decode(bytes);
    expect(encode(d.lines, d.format)).toEqual(bytes);
  });
  it('any bytes', () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 60 }), (a) => {
      const d = decode(Buffer.from(a));
      expect(encode(d.lines, d.format)).toEqual(Buffer.from(a));
    }), { numRuns: 2000 });
  });
  it('refuses to lose characters', () => {
    const d = decode(Buffer.from([0xe9]));
    expect(() => encode([{ text: '漢' }], d.format)).toThrow('Cannot encode');
  });
});

describe('saving', () => {
  it('keeps the mode, follows links and leaves no temporary files', async () => {
    const d = dir();
    const p = join(d, 'a.sh');
    writeFileSync(p, 'x\n');
    chmodSync(p, 0o750);
    symlinkSync(p, join(d, 'link'));
    const f = await loadFile(join(d, 'link'));
    await saveFile(join(d, 'link'), Buffer.from('y\n'), f.print);
    expect(readFileSync(p, 'utf8')).toBe('y\n');
    expect(statSync(p).mode & 0o777).toBe(0o750);
    expect(lstatSync(join(d, 'link')).isSymbolicLink()).toBe(true);
    expect(readdirSync(d).sort()).toEqual(['a.sh', 'link']);
  });
  it('keeps hard links together', async () => {
    const d = dir();
    writeFileSync(join(d, 'a'), '1');
    linkSync(join(d, 'a'), join(d, 'b'));
    await saveFile(join(d, 'a'), Buffer.from('2'), (await loadFile(join(d, 'a'))).print);
    expect(readFileSync(join(d, 'b'), 'utf8')).toBe('2');
  });
  it('refuses to overwrite outside changes unless forced', async () => {
    const p = join(dir(), 'a');
    writeFileSync(p, '1');
    const f = await loadFile(p);
    writeFileSync(p, 'other');
    await expect(saveFile(p, Buffer.from('mine'), f.print)).rejects.toThrow('File changed on disk');
    await saveFile(p, Buffer.from('mine'), f.print, true);
    expect(readFileSync(p, 'utf8')).toBe('mine');
  });
  it('does not overwrite a file that appeared after a new edit began', async () => {
    const p = join(dir(), 'a');
    const f = await loadFile(p);
    writeFileSync(p, 'other');
    await expect(saveFile(p, Buffer.from('mine'), f.print)).rejects.toThrow('File changed on disk');
  });
});

describe('review findings', () => {
  it('creates the target of a dangling link', async () => {
    const d = dir();
    symlinkSync(join(d, 'real'), join(d, 'link'));
    await saveFile(join(d, 'link'), Buffer.from('x'), undefined);
    expect(readFileSync(join(d, 'real'), 'utf8')).toBe('x');
    expect(lstatSync(join(d, 'link')).isSymbolicLink()).toBe(true);
  });
  it.runIf(process.platform === 'darwin')('keeps extended attributes and the group', async () => {
    const { execFileSync } = await import('node:child_process');
    const p = join(dir(), 'a');
    writeFileSync(p, 'old text');
    execFileSync('xattr', ['-w', 'user.note', 'kept', p]);
    const { gid } = statSync(p);
    await saveFile(p, Buffer.from('new'), (await loadFile(p)).print);
    expect(execFileSync('xattr', ['-p', 'user.note', p]).toString().trim()).toBe('kept');
    expect(statSync(p).gid).toBe(gid);
    expect(readFileSync(p, 'utf8')).toBe('new');
  });
  it('prefers the usual extension and refuses to guess', async () => {
    const root = dir();
    const lib = { root, extensions: { JCL: '.jcl' } };
    const ds = { qualifiers: ['A', 'JCL'] };
    mkdirSync(join(root, 'A/JCL/SUB.x'), { recursive: true });
    for (const n of ['TEST.bak', 'TEST.jcl', 'TWO.a', 'TWO.b']) writeFileSync(join(root, 'A/JCL', n), '');
    expect((await memberTarget(lib, ds, 'TEST')).path).toMatch(/TEST\.jcl$/);
    await expect(memberTarget(lib, ds, 'TWO')).rejects.toThrow('Ambiguous member');
    expect((await memberTarget(lib, ds, 'SUB')).path).toMatch(/SUB\.jcl$/);
  });
  it('two editors keep each other\'s profiles and settings', () => {
    const d = dir();
    const [a, b] = [new StateStore(d), new StateStore(d)];
    a.saveProfile({ ...a.loadProfile('REXX'), caps: true });
    b.saveProfile({ ...b.loadProfile('C'), hex: true });
    a.settings.theme = 'LIGHT';
    a.saveSettings();
    b.settings.delimiter = '#';
    b.saveSettings();
    const c = new StateStore(d);
    expect([c.loadProfile('REXX').caps, c.loadProfile('C').hex, c.settings.theme, c.settings.delimiter]).toEqual([true, true, 'LIGHT', '#']);
    writeFileSync(join(d, 'settings.json'), '{broken');
    new StateStore(d);
    expect(readdirSync(d)).toContain('settings.json.bad');
  });
});

describe('library names', () => {
  const lib = (root: string) => ({ root, extensions: { JCL: '.jcl' } });
  it('maps data sets to folders', async () => {
    const root = dir();
    expect((await resolveTarget('P53.WORK.JCL(TEST)', lib(root), '/')).path).toBe(join(root, 'P53', 'WORK', 'JCL', 'TEST.jcl'));
    mkdirSync(join(root, 'P53/WORK/JCL'), { recursive: true });
    writeFileSync(join(root, 'P53/WORK/JCL/test.txt'), '');
    const t = await memberTarget(lib(root), { qualifiers: ['P53', 'WORK', 'JCL'] }, 'TEST');
    expect(t).toEqual({ path: join(root, 'P53/WORK/JCL/test.txt'), name: 'P53.WORK.JCL(TEST)', type: 'JCL' });
  });
  it('treats ordinary names as paths and blocks escapes', async () => {
    expect(parseDataSet('test.jcl')).toBeUndefined();
    expect((await resolveTarget('test.jcl', lib('/r'), '/w')).path).toBe('/w/test.jcl');
    await expect(memberTarget(lib('/r'), { qualifiers: ['A', 'B'] }, '../x')).rejects.toThrow('Invalid name');
  });
  it('matches patterns', () => {
    expect(['ABC', 'abd.jcl', 'XAB'].filter(patternMatcher('AB*'))).toEqual(['ABC', 'abd.jcl']);
    expect(patternMatcher('A%C')('abc')).toBe(true);
  });
});

it('stores settings, profiles and recovery data', () => {
  const d = dir();
  const s = new StateStore(d);
  s.settings.theme = 'AMBER';
  s.saveSettings();
  s.saveProfile({ ...s.loadProfile('JCL'), caps: true });
  s.writeRecovery('/x', ['a']);
  const t = new StateStore(d);
  expect(t.settings.theme).toBe('AMBER');
  expect(t.loadProfile('JCL').caps).toBe(true);
  const [found] = t.findRecovery('/x');
  expect(found?.lines).toEqual(['a']);
  t.dropRecovery(found!.file);
  expect(t.findRecovery('/x')).toEqual([]);
});
it('keeps several generations of recovery data, and knows whose is in use', () => {
  const d = dir();
  const s = new StateStore(d);
  s.writeRecovery('/x', ['big']);
  expect(s.findRecovery('/x')).toHaveLength(1);
  // The earlier data was moved aside, so new data does not overwrite it.
  s.writeRecovery('/x', ['small']);
  expect(s.findRecovery('/x').map((r) => r.lines[0]).sort()).toEqual(['big', 'small']);
  const other = readdirSync(join(d, 'recovery'))[0]!;
  const data = JSON.parse(readFileSync(join(d, 'recovery', other), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(d, 'recovery', other.replace(/\.[^.]+\.json$/, `.${process.ppid}.json`)), JSON.stringify({ ...data, pid: process.ppid }));
  expect(s.findRecovery('/x').filter((r) => r.alive)).toHaveLength(1);
  s.clearRecovery('/x');
  expect(s.findRecovery('/x').some((r) => r.alive)).toBe(true);
});
it('recognizes one file under two names', async () => {
  const d = dir();
  writeFileSync(join(d, 'f'), '');
  symlinkSync(join(d, 'f'), join(d, 'l'));
  expect(await sameFile(join(d, 'f'), join(d, 'l'))).toBe(true);
  expect(await sameFile(join(d, 'f'), join(d, 'x/../f'))).toBe(true);
  expect(await sameFile(join(d, 'f'), join(d, 'g'))).toBe(false);
});
it('merges macro variables of two editors, and ignores damaged or very old foreign recovery data', () => {
  const d = dir();
  const [a, b] = [new StateStore(d), new StateStore(d)];
  a.loadVariables();
  b.loadVariables();
  a.saveVariables({ VA: '1' });
  b.saveVariables({ VB: '2' });
  expect(new StateStore(d).loadVariables()).toEqual({ VA: '1', VB: '2' });
  a.writeRecovery('/x', ['t']);
  const name = readdirSync(join(d, 'recovery'))[0]!;
  const data = JSON.parse(readFileSync(join(d, 'recovery', name), 'utf8')) as Record<string, unknown>;
  const stem = name.split('.')[0]!;
  writeFileSync(join(d, 'recovery', `${stem}.5.json`), '{}');
  writeFileSync(join(d, 'recovery', `${stem}.6.json`), JSON.stringify({ ...data, pid: 1, host: 'elsewhere', saved: '2020-01-01T00:00:00.000Z' }));
  expect(a.findRecovery('/x').map((r) => r.alive)).toEqual([false, false]);
});
it.runIf(process.platform === 'darwin')('saves a file whose ACL forbids replacing it, and leaves no copy', async () => {
  const { execFileSync } = await import('node:child_process');
  const d = dir();
  const p = join(d, 'f');
  writeFileSync(p, 'old');
  execFileSync('/bin/chmod', ['+a', 'everyone deny delete', p]);
  await saveFile(p, Buffer.from('new'), (await loadFile(p)).print);
  expect(readFileSync(p, 'utf8')).toBe('new');
  expect(readdirSync(d)).toEqual(['f']);
});
