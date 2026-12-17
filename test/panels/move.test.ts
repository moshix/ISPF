import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { frameText, type InputEvent } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-move-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  private changed = 0;
  readonly app: App;
  constructor() {
    folders.push(this.dir);
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => void this.changed++, onExit: () => undefined,
    });
    this.app.resize(24, 80);
    this.app.start();
  }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async enter(text: string): Promise<string> {
    const events: InputEvent[] = [{ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, { type: 'key', key: 'EraseEof' }, { type: 'text', text }, { type: 'key', key: 'Enter' }];
    for (const e of events) this.app.handle(e);
    await this.settle();
    return frameText(this.app.render()).join('\n');
  }
}

describe('MOVE and COMPARE with real files', () => {
  it('deletes the moved file only after the save, and keeps it when it changed', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\n');
    writeFileSync(join(d.dir, 'src.txt'), 'Grüße\n漢字\n');
    writeFileSync(join(d.dir, 'other.txt'), 'x\n');
    await d.app.openFile(join(d.dir, 'a.txt'));
    expect(await d.enter('MOVE src.txt AFTER .ZL')).toContain('SRC.TXT MOVED');
    expect(existsSync(join(d.dir, 'src.txt'))).toBe(true);
    await d.enter('SAVE');
    expect(readFileSync(join(d.dir, 'a.txt'), 'utf8')).toBe('one\nGrüße\n漢字\n');
    expect(existsSync(join(d.dir, 'src.txt'))).toBe(false);
    await d.enter('MOVE other.txt AFTER .ZL');
    writeFileSync(join(d.dir, 'other.txt'), 'x\nchanged by another program\n');
    expect(await d.enter('SAVE')).toContain('MOVED FILE KEPT');
    expect(readFileSync(join(d.dir, 'other.txt'), 'utf8')).toBe('x\nchanged by another program\n');
    // The edited file itself is never deleted.
    expect(await d.enter('MOVE a.txt AFTER .ZL')).toContain('A.TXT MOVED');
    expect(await d.enter('SAVE')).toContain('MOVED FILE KEPT');
    expect(existsSync(join(d.dir, 'a.txt'))).toBe(true);
  });

  it('keeps the moved file when the moved lines were changed before the save', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\n');
    writeFileSync(join(d.dir, 'src.txt'), 'alpha\nbeta\n');
    await d.app.openFile(join(d.dir, 'a.txt'));
    await d.enter('MOVE src.txt AFTER .ZL');
    await d.enter('CHANGE beta gamma ALL');
    expect(await d.enter('SAVE')).toContain('MOVED FILE KEPT');
    expect(readFileSync(join(d.dir, 'a.txt'), 'utf8')).toBe('one\nalpha\ngamma\n');
    expect(readFileSync(join(d.dir, 'src.txt'), 'utf8')).toBe('alpha\nbeta\n');
    // MOVE no longer waits for it: a later save does not delete it either.
    await d.enter('CHANGE gamma beta ALL');
    await d.enter('SAVE');
    expect(existsSync(join(d.dir, 'src.txt'))).toBe(true);
  });

  it('does not delete a moved file that another screen shows in BROWSE', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\n');
    writeFileSync(join(d.dir, 'src.txt'), 'alpha\n');
    await d.app.openTwo({ name: join(d.dir, 'a.txt') }, { name: join(d.dir, 'src.txt'), options: { browse: true } });
    await d.settle();
    const top = frameText(d.app.render()).join('\n');
    expect(top).toContain('BROWSE');
    await d.enter('MOVE src.txt AFTER .ZL');
    expect(await d.enter('SAVE')).toContain('MOVED FILE KEPT');
    expect(existsSync(join(d.dir, 'src.txt'))).toBe(true);
  });

  it('compares with a file and with the saved version, and saves no information lines', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(d.dir, 'b.txt'), 'one\n2\n');
    await d.app.openFile(join(d.dir, 'a.txt'));
    const shown = await d.enter('COMPARE b.txt');
    expect(shown).toContain('==CHG> 2');
    expect(shown).toContain('.OAAAA two');
    await d.enter('SAVE');
    expect(readFileSync(join(d.dir, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
  });
});
