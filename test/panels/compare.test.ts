import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Where the fields of the panel are on a screen of 24 by 80: their row, and a column in them. */
const AT: Record<string, [number, number]> = { new: [3, 20], old: [4, 20], out: [6, 20], patch: [7, 20], ctx: [9, 20], icase: [10, 20], iblank: [11, 20], exclude: [12, 20] };

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-comparepanel-'));
  readonly app: App;
  constructor(files: Record<string, string> = {}, readonly state = new StateStore(join(mkdtempSync(join(tmpdir(), 'ispf-state-')), 'state'))) {
    made.push(this.dir, join(state.folder, '..'));
    for (const [name, text] of Object.entries(files)) { mkdirSync(join(this.dir, name, '..'), { recursive: true }); writeFileSync(join(this.dir, name), text); }
    this.app = new App({
      state, cwd: this.dir, helper: 'none', terminal: 'TEST', clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => undefined, onExit: () => undefined,
    });
    this.app.resize(24, 80);
    this.app.start();
  }
  async send(...events: InputEvent[]): Promise<string> {
    for (const e of events) this.app.handle(e);
    while (this.app.busy) await new Promise((r) => setTimeout(r, 2));
    return this.text;
  }
  key(key: NamedKey): InputEvent { return { type: 'key', key }; }
  async command(text: string): Promise<string> {
    return this.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, this.key('EraseEof'), { type: 'text', text }, this.key('Enter'));
  }
  /** Opens the panel with =3.12 and fills in the fields that are given. */
  async compare(fields: Record<string, string>): Promise<string> {
    await this.send({ type: 'function', number: 4 }, { type: 'text', text: '=3.12' }, this.key('Enter'));
    for (const [id, value] of Object.entries(fields)) {
      const [row, col] = AT[id]!;
      await this.send({ type: 'mouse', action: 'down', at: { row, col } }, this.key('Home'), this.key('EraseEof'), ...(value ? [{ type: 'text', text: value } as const] : []));
    }
    return this.send(this.key('Enter'));
  }
  line(n: number): string { return frameText(this.app.render())[n] ?? ''; }
  get text(): string { return frameText(this.app.render()).join('\n'); }
}

const pair = {
  'old/a.txt': 'one\ntwo\nthree\n', 'old/gone.txt': 'bye\n', 'old/same.txt': 's\n', 'old/.git/x': '1',
  'new/a.txt': 'one\nTWO\nthree\nfour\n', 'new/sub/added.txt': 'hi\n', 'new/same.txt': 's\n', 'new/.git/x': '2',
};

describe('SUPERCOMPARE utility (3.12)', () => {
  it('is option 12 of the utilities, and =3.12 goes there', async () => {
    const d = new Driver();
    expect(await d.send({ type: 'text', text: '3' }, d.key('Enter'))).toMatch(/12 +SUPERCOMPARE +- Compare files or folders; listing or patch/);
    expect(await d.send({ type: 'text', text: '12' }, d.key('Enter'))).toContain('SUPERCOMPARE UTILITY');
    expect(d.text).toMatch(/OUTPUT +===> L +\(L = listing, P = patch file\)/);
    expect(d.text).toMatch(/CONTEXT LINES ===> 3/);
    expect(d.text).toMatch(/EXCLUDE +===> \.git node_modules/);
    expect(await d.send({ type: 'function', number: 1 })).toContain('TUTORIAL - UTILITIES');
    await d.send({ type: 'function', number: 3 });
    await d.command('=0');
    expect(await d.command('=3.12')).toContain('SUPERCOMPARE UTILITY');
  });

  it('checks the fields', async () => {
    const d = new Driver(pair);
    expect(await d.compare({ new: '', old: '' })).toContain('ENTER NEW');
    expect(await d.compare({ new: 'new', old: '' })).toContain('ENTER OLD');
    expect(await d.compare({ new: 'new', old: 'old', out: 'X' })).toContain('ENTER L OR P');
    expect(await d.compare({ new: 'new', old: 'old', out: 'L', ctx: '100' })).toContain('INVALID NUMBER');
    expect(await d.compare({ new: 'new', old: 'old', ctx: '3', icase: 'maybe' })).toContain('ENTER Y OR N');
    expect(await d.compare({ new: 'new', old: 'old', out: 'P', icase: 'Y' })).toContain('NOT WITH A PATCH');
    expect(await d.compare({ new: 'nothing', old: 'old', out: 'L', icase: 'N' })).toContain('FILE NOT FOUND');
    expect(await d.compare({ new: 'new', old: 'old', exclude: 'a/b' })).toContain('INVALID NAME PATTERN');
    expect(await d.compare({ new: 'new/same.txt', old: 'old/same.txt', exclude: '.git' })).toContain('NO DIFFERENCES');
  });

  it('lists the differences of two folders, colored, and EDIT opens a file at its line', async () => {
    const d = new Driver(pair);
    const text = await d.compare({ new: 'new', old: 'old' });
    expect(text).toContain('3 FILES DIFFER');
    expect(text).toMatch(/FILES +4 compared: 1 changed, 1 added, 1 removed/);
    expect(text).toMatch(/LINES +3 inserted, 2 deleted/);
    expect(text).toMatch(/LEFT OUT 1 excluded/);
    const frame = d.app.render();
    const rows = frameText(frame);
    const row = rows.findIndex((r) => r.includes('+TWO'));
    expect(row).toBeGreaterThan(0);
    // Inserted lines turquoise, deleted ones red, headers yellow, as the DIFF colors of HILITE do.
    const colorAt = (r: number, text: string): string | undefined => {
      // The run that has the first column of the text; these rows are ASCII, one column per character.
      let col = rows[r]!.indexOf(text);
      for (const run of frame.lines[r] ?? []) {
        if (col < run.text.length) return run.fg;
        col -= run.text.length;
      }
      return undefined;
    };
    expect(colorAt(row, '+TWO')).toBe('turquoise');
    expect(colorAt(row - 1, '-two')).toBe('red');
    const header = rows.findIndex((r) => r.includes('--- a/a.txt'));
    expect(colorAt(header, '--- a/a.txt')).toBe('yellow');
    // The cursor on the line of +TWO, then EDIT.
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 12 } });
    await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, { type: 'text', text: 'EDIT' }, d.key('Down'), d.key('Down'));
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 12 } }, d.key('Enter'));
    expect(d.text).toMatch(/EDIT +.*a\.txt/);
    expect(d.text).toContain('TWO');
    await d.send({ type: 'function', number: 3 });
    expect(d.text).toContain('SUPERCOMPARE SUMMARY');
    // With the cursor on the command line, the top line counts: here the summary, which has no file.
    expect(await d.command('BROWSE')).toContain('NO FILE ON THIS LINE');
  });

  it('writes a patch, asks before replacing it, and remembers the fields', async () => {
    const d = new Driver(pair);
    const text = await d.compare({ new: 'new', old: 'old', out: 'P', patch: '' });
    expect(text).toContain('PATCH WRITTEN');
    expect(text).toMatch(/PATCH FILE +===> .*new\.patch/);
    const patch = readFileSync(join(d.dir, 'new.patch'), 'utf8');
    expect(patch).toContain('--- a/a.txt\t');
    expect(patch).toContain('+++ b/sub/added.txt\t');
    expect(patch).toContain('+++ /dev/null\t');
    expect(patch).not.toContain('.git');
    await d.send({ type: 'function', number: 1 });
    await d.send({ type: 'function', number: 3 });
    // The message tells how to apply the patch.
    await d.send(d.key('Enter'));
    expect(await d.compare({})).toContain('CONFIRM REPLACE');
    expect(await d.send({ type: 'text', text: 'NO' }, d.key('Enter'))).toContain('NOT REPLACED');
    writeFileSync(join(d.dir, 'new/a.txt'), 'changed\n');
    await d.send(d.key('Home'), d.key('EraseEof'), { type: 'text', text: 'YES' }, d.key('Enter'));
    // The compare was made before the question; the patch has what it found then.
    expect(d.text).toContain('PATCH WRITTEN');
    expect(d.text).toContain('SUPERCOMPARE UTILITY');
    expect(readFileSync(join(d.dir, 'new.patch'), 'utf8')).toBe(patch);
    const again = new Driver({}, new StateStore(d.state.folder));
    expect(await again.send({ type: 'text', text: '=3.12' }, again.key('Enter'))).toMatch(/NEW +===> new/);
    expect(again.text).toMatch(/OUTPUT +===> P/);
  });

  it('writes the patch of two files in another folder, and refuses NEW as the patch file', async () => {
    const d = new Driver({ 'x/t.txt': 'a\r\nb\r\n', 'y/t.txt': 'a\nb' });
    expect(await d.compare({ new: 'y', old: 'x/t.txt', out: 'P', patch: 'y/t.txt' })).toContain('SAME FILE AS NEW');
    expect(await d.compare({ new: 'y/t.txt', old: 'x/t.txt', out: 'P', patch: 'out/t.diff' })).toContain('PATCH WRITTEN');
    expect(readFileSync(join(d.dir, 'out/t.diff'), 'utf8')).toMatch(/^diff -u a\/t\.txt b\/t\.txt\n--- a\/t\.txt\t.*\n\+\+\+ b\/t\.txt\t.*\n@@ -1,2 \+1,2 @@\n-a\r\n-b\r\n\+a\n\+b\n\\ No newline at end of file\n$/);
    await d.send(d.key('Enter'));
    expect(existsSync(join(d.dir, 'out/t.diff'))).toBe(true);
  });

  it('refuses a PATCH FILE in NEW or OLD that is not a patch, and shows the full path before replacing one', async () => {
    const d = new Driver({ ...pair, 'new/main.c': 'int main;\n', 'new/old.patch': '\ndiff -ruN a/x b/x\n' });
    expect(await d.compare({ new: 'new', old: 'old', out: 'P', patch: 'new/main.c' })).toContain('NOT A PATCH FILE');
    expect(readFileSync(join(d.dir, 'new/main.c'), 'utf8')).toBe('int main;\n');
    const text = await d.compare({ new: 'new', old: 'old', out: 'P', patch: 'new/old.patch' });
    expect(text).toContain('CONFIRM REPLACE');
    d.app.resize(24, 250);
    expect(d.text).toContain(`PATH:    ${join(d.dir, 'new/old.patch')}`);
  });

  it('works on small and large screens and when they change', async () => {
    const d = new Driver(pair);
    await d.compare({ new: 'new', old: 'old' });
    for (const [rows, cols] of [[4, 20], [10, 40], [24, 80], [30, 132], [60, 200], [5, 30]] as const) {
      d.app.resize(rows, cols);
      const listing = frameText(d.app.render());
      expect(listing).toHaveLength(rows);
      expect(listing.every((r) => r.length <= cols)).toBe(true);
    }
    d.app.resize(24, 80);
    await d.send({ type: 'function', number: 3 });
    for (const [rows, cols] of [[4, 20], [10, 40], [24, 80], [30, 132], [60, 200]] as const) {
      d.app.resize(rows, cols);
      const panel = frameText(d.app.render());
      expect(panel).toHaveLength(rows);
      if (rows >= 24) expect(panel.join('\n')).toContain('EDIT opens the file of the cursor line');
      if (cols >= 40) expect(panel[0]).toContain('SUPERCOMPARE');
    }
    // In a low window the fields scroll into view, and Enter still compares.
    d.app.resize(10, 40);
    expect(await d.send(d.key('Enter'))).toContain('3 FILES DIFFER');
  });
});
