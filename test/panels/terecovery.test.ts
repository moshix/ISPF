import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

// Text typed in the area of the TE line command is no line yet. A crash must not lose it, and
// leaving must ask about it, as about any other change.

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-te-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  private changed = 0;
  readonly app: App;
  constructor() {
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
  async send(...events: (InputEvent | string)[]): Promise<void> {
    for (const e of events) this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
    await this.settle();
  }
  key(key: NamedKey): InputEvent { return { type: 'key', key }; }
  get text(): string { return frameText(this.app.render()).join('\n'); }
  /** Opens the file and starts TE on its first line; the cursor is then in the area. */
  async entering(file: string): Promise<void> {
    await this.app.openFile(file);
    await this.send(this.key('Tab'), this.key('Tab'), 'te', this.key('Enter'));
  }
  /** The recovery copy that this process wrote for its files. findRecovery is for those of other processes. */
  own(): string[][] {
    const folder = join(this.dir, 'state/recovery');
    let names: string[] = [];
    try { names = readdirSync(folder).filter((n) => n.endsWith(`.${process.pid}.json`)); } catch { /* none yet */ }
    return names.map((n) => (JSON.parse(readFileSync(join(folder, n), 'utf8')) as { lines: string[] }).lines);
  }
  /** Makes the recovery data of this process look like that of an editor that crashed. */
  crash(): void {
    const folder = join(this.dir, 'state/recovery');
    for (const name of readdirSync(folder).filter((n) => n.endsWith(`.${process.pid}.json`))) {
      const data = JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>;
      rmSync(join(folder, name));
      writeFileSync(join(folder, name.replace(/\.\d+\.json$/, '.99999998.json')), JSON.stringify({ ...data, pid: 99_999_998 }));
    }
  }
}

describe('text typed for TE', () => {
  it('is in the recovery copy, flowed and at its place, while text entry goes on', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'first\nlast\n');
    await d.entering(f);
    await d.send('typed into the area');
    d.app.flushRecovery();
    expect(d.own()).toEqual([['first', 'typed into the area', 'last']]);
    // The session itself is unchanged: still in text entry, the lines not yet in the file.
    expect(d.text).not.toContain('000002 typed');
    await d.send(' and more');
    d.app.flushRecovery();
    expect(d.own()).toEqual([['first', 'typed into the area and more', 'last']]);
    // Erasing all of it is no change any more.
    for (let i = 0; i < 28; i++) await d.send(d.key('Backspace'));
    d.app.flushRecovery();
    expect(d.own()).toEqual([]);
  });

  it('is written by the recovery timer while the user types', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'first\n');
    await d.entering(f);
    for (let i = 0; i < 10; i++) { await d.send('word '); await new Promise((r) => setTimeout(r, 200)); }
    // The timer writes at most every few seconds, so the copy has at least the words typed before the last write.
    const [copy] = d.own();
    expect(copy?.[0]).toBe('first');
    expect(copy?.[1]).toMatch(/^word( word)*$/);
  });

  it('is offered by a new editor after a crash', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'first\nlast\n');
    await d.entering(f);
    await d.send('rescued text');
    d.app.flushRecovery();
    d.crash();
    // The same state folder, as after a restart.
    const again = new App({
      state: new StateStore(join(d.dir, 'state')), cwd: d.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined }, onChange: () => undefined, onExit: () => undefined,
    });
    again.resize(24, 80);
    again.start();
    await again.openFile(f);
    const shown = (): string => frameText(again.render()).join('\n');
    expect(shown()).toContain('RECOVERY DATA FOUND');
    again.handle({ type: 'text', text: 'recover' });
    again.handle({ type: 'key', key: 'Enter' });
    await new Promise((r) => setTimeout(r, 300));
    expect(shown()).toContain('000002 rescued text');
    expect(shown()).toContain('000003 last');
    expect(readFileSync(f, 'utf8')).toBe('first\nlast\n');
  });

  it('is saved by =X from the tutorial', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'first\nlast\n');
    await d.entering(f);
    await d.send('typed text', { type: 'function', number: 1 });
    expect(d.text).toContain('TUTORIAL');
    await d.send('=2', d.key('Enter'));
    expect(d.text).toContain('EDIT - ENTRY PANEL');
    expect(readFileSync(f, 'utf8')).toBe('first\ntyped text\nlast\n');
  });

  it('counts as a change when leaving', async () => {
    const d = new Driver();
    const f = join(d.dir, 'r.txt');
    writeFileSync(f, 'first\n');
    await d.entering(f);
    expect(d.app.hasUnsavedChanges()).toBe(false);
    await d.send('x');
    expect(d.app.hasUnsavedChanges()).toBe(true);
    await d.send({ type: 'function', number: 3 });
    // AUTOSAVE ON saves it.
    expect(d.app.hasUnsavedChanges()).toBe(false);
    expect(readFileSync(f, 'utf8')).toContain('x');
  });
});
