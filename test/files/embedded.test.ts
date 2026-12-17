import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { embeddedHelper, writeHelpers } from '../../packages/cli/src/embedded.ts';

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'ispf-embedded-')); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const helpers = (rexx: string): Map<string, Buffer> => new Map([['ispf-rexx', Buffer.from(rexx)], ['ispf-pty', Buffer.from('pty')]]);

describe('helpers inside the single-file program', () => {
  it('writes both as programs, side by side and without leftovers', () => {
    const path = writeHelpers(folder, helpers('one'));
    expect(readFileSync(path, 'utf8')).toBe('one');
    expect(readFileSync(join(dirname(path), 'ispf-pty'), 'utf8')).toBe('pty');
    expect(readdirSync(dirname(path)).sort()).toEqual(['ispf-pty', 'ispf-rexx']);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o700);
  });

  it('keeps a good copy and repairs a damaged one', () => {
    const path = writeHelpers(folder, helpers('one'));
    const { ino } = statSync(path);
    expect(writeHelpers(folder, helpers('one'))).toBe(path);
    expect(statSync(path).ino).toBe(ino);
    writeFileSync(path, 'on');
    writeHelpers(folder, helpers('one'));
    expect(readFileSync(path, 'utf8')).toBe('one');
  });

  it('gives another version its own copies', () => {
    const path = writeHelpers(folder, helpers('one'));
    expect(writeHelpers(folder, helpers('two'))).not.toBe(path);
    expect(readFileSync(path, 'utf8')).toBe('one');
  });

  it('has nothing to write when Node.js runs the editor', () => {
    expect(embeddedHelper(folder)).toBeUndefined();
  });
});
