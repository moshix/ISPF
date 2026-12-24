import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-searchpanel-'));
  readonly root = join(this.dir, 'root');
  readonly seen = new Set<string>();
  readonly app: App;
  constructor(files: Record<string, string>, readonly state = new StateStore(join(mkdtempSync(join(tmpdir(), 'ispf-state-')), 'state'))) {
    made.push(this.dir, join(state.folder, '..'));
    mkdirSync(this.root);
    for (const [name, text] of Object.entries(files)) { mkdirSync(join(this.root, name, '..'), { recursive: true }); writeFileSync(join(this.root, name), text); }
    this.app = new App({
      state, cwd: this.root, helper: 'none', terminal: 'TEST', clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => { if (this.app.busy) this.seen.add(this.line(0)); }, onExit: () => undefined,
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
  /** Opens the panel and fills in its fields, which are reached by clicking next to their label. */
  async search(fields: Record<string, string>): Promise<string> {
    const at: Record<string, [number, number]> = { text: [3, 20], path: [4, 20], names: [5, 20], exclude: [6, 20], without: [7, 20], from: [9, 20], to: [9, 50], min: [10, 20], max: [10, 50], case: [11, 20] };
    // F4 goes to the main menu, because the cursor can be in a field of the panel.
    await this.send({ type: 'function', number: 4 }, { type: 'text', text: '=3.14' }, this.key('Enter'));
    for (const [id, value] of Object.entries(fields)) {
      const [row, col] = at[id]!;
      await this.send({ type: 'mouse', action: 'down', at: { row, col } }, this.key('Home'), this.key('EraseEof'), ...(value ? [{ type: 'text', text: value } as const] : []));
    }
    return this.send(this.key('Enter'));
  }
  line(n: number): string { return frameText(this.app.render())[n] ?? ''; }
  get text(): string { return frameText(this.app.render()).join('\n'); }
  /** The text that starts at the cursor. */
  get atCursor(): string { const { row, col } = this.app.render().cursor; return this.line(row).slice(col); }
}

describe('SEARCH-FOR panel', () => {
  it('fits on a small screen, and so does its help', async () => {
    const d = new Driver({});
    await d.send({ type: 'text', text: '=3.14' }, d.key('Enter'));
    expect(d.line(0)).toContain('SEARCH-FOR UTILITY');
    expect(d.line(18)).toContain('files over 20 MB. F1 has more help.');
    expect(d.line(11)).toMatch(/EXACT CASE +===> NO +\(YES or NO\)/);
    expect(await d.send({ type: 'function', number: 1 })).toContain('TUTORIAL - SEARCHING FILES');
  });

  it('finds lines with all filters, opens one at its line and remembers the fields', async () => {
    const d = new Driver({ 'a.ts': 'one\nNeedle two\nneedle skip', 'a.log': 'needle', 'dist/b.ts': 'needle', 'sub/c.ts': 'needle', 'old.ts': 'needle' });
    utimesSync(join(d.root, 'old.ts'), new Date(2020, 1, 1), new Date(2020, 1, 1));
    const text = await d.search({ text: 'needle', names: '*.ts, *.js', exclude: 'dist', without: 'SKIP', from: '7D', min: '2', max: '1K' });
    expect(text).toContain('2 LINES FOUND');
    expect(d.line(3)).toMatch(/^ {3}a\.ts:2 +Needle two$/);
    expect(d.line(4)).toMatch(/^ {3}sub.c\.ts:1 +needle$/);
    await d.send(d.key('Down'), { type: 'text', text: 'S' }, d.key('Enter'));
    expect(d.text).toContain('a.ts');
    expect(d.atCursor).toMatch(/^Needle two|^0+2/);
    const again = new Driver({}, new StateStore(d.state.folder));
    await again.send({ type: 'text', text: '=3.14' }, again.key('Enter'));
    for (const value of [/STRING ===> needle/, /NAMES {4}===> \*\.ts, \*\.js/, /FILES ===> dist/, /TEXT {2}===> SKIP/, /FROM {2}===> 7D/, /===> 2 .*===> 1K/]) expect(again.text).toMatch(value);
  });

  it('lists files with their date and size when there is no search string', async () => {
    const d = new Driver({ 'a.ts': 'x'.repeat(1234), 'b.js': '' });
    utimesSync(join(d.root, 'a.ts'), new Date(2026, 5, 28, 8, 5), new Date(2026, 5, 28, 8, 5));
    await d.search({ names: '*.ts' });
    expect(d.line(0)).toContain('1 FILE FOUND');
    expect(d.line(2)).toMatch(/NAME +CHANGED +SIZE/);
    expect(d.line(3)).toMatch(/^ {3}a\.ts +28\/June\/2026 +08:05 +1234$/);
  });

  it('puts the cursor on a wrong field and says what is wrong', async () => {
    const d = new Driver({ a: 'a' });
    const cases: [Record<string, string>, string, number, number][] = [
      [{ text: '' }, 'ENTER A SEARCH STRING', 3, 20],
      [{ without: 'x' }, 'ENTER A SEARCH STRING', 3, 20],
      [{ text: 'a', names: 'x/y' }, 'INVALID NAME PATTERN', 5, 20],
      [{ text: 'a', exclude: 'x/y' }, 'INVALID NAME PATTERN', 6, 20],
      [{ text: 'a', from: '06/07/2026' }, 'AMBIGUOUS DATE', 9, 20],
      [{ text: 'a', to: '31/June/2026' }, 'INVALID DATE', 9, 50],
      [{ text: 'a', from: '2/June/2026', to: '1/June/2026' }, 'FROM IS AFTER TO', 9, 50],
      [{ text: 'a', min: 'big' }, 'INVALID SIZE', 10, 20],
      [{ text: 'a', min: '2K', max: '1K' }, 'FROM IS LARGER THAN TO', 10, 50],
      [{ text: 'a', case: 'x' }, 'ENTER YES OR NO', 11, 20],
      [{ text: 'a', path: 'none' }, 'FOLDER NOT FOUND', 4, 20],
    ];
    for (const [fields, message, row, col] of cases) {
      await d.search(fields);
      expect(d.line(0)).toContain(message);
      const { cursor } = d.app.render();
      expect(cursor.row).toBe(row);
      expect(Math.abs(cursor.col - col)).toBeLessThan(5);
    }
    await d.search({ text: 'a', from: '06/07/2026' });
    expect(await d.send({ type: 'function', number: 1 })).toContain('such as 28/June/2026');
  });

  it('tells what it did not search, also when nothing was found', async () => {
    const d = new Driver({ '.git/x': 'needle', 'bin': '\0', 'large': 'a\n'.repeat(10_100_000), ok: 'needle' });
    await d.search({ text: 'needle' });
    expect(d.line(0)).toContain('1 LINE FOUND');
    expect(d.line(2)).toBe(' Not searched: 1 over 20 MB, 1 binary, 1 folder (F1: which)');
    await d.search({ text: 'absent' });
    expect(d.line(0)).toContain('STRING NOT FOUND, 1 NOT READ');
    expect(await d.send({ type: 'function', number: 1 })).toContain('Not searched: 1 over 20 MB, 1 binary');
    await d.search({ text: 'absent', min: '1' });
    expect(d.line(0)).toMatch(/STRING NOT FOUND, SEE F1$/);
  });

  it('says that the list ends at the limit', async () => {
    const d = new Driver({ a: 'x\n'.repeat(6000) });
    await d.search({ text: 'x' });
    expect(d.line(0)).toContain('FIRST 5000 LINES ONLY');
    expect(d.line(2)).toContain('There are more than 5000 lines.');
  });

  it('shows long paths, wide characters and very long lines', async () => {
    const path = `${'long-folder-name/'.repeat(5)}file.ts`;
    const d = new Driver({ [path]: '日本語 needle 😀日本\n', 'z.min.js': `${'x;'.repeat(500_000)}needle${'y;'.repeat(500_000)}` });
    await d.search({ text: 'needle' });
    expect(d.line(3)).toMatch(/^ {3}\.\.\..*file\.ts:1 日本語 needle 😀日本$/);
    expect(d.line(4)).toMatch(/^ {3}z\.min\.js:1 +\.\.\.x?;?(x;)+needley;y;/);
    for (const row of d.app.render().lines) expect(row.reduce((n, r) => n + (r.cells?.length ?? r.text.length), 0)).toBe(80);
  });

  it('shows progress, and Escape stops the search', async () => {
    const d = new Driver({ large: 'some text\n'.repeat(1_900_000) });
    // Links make a tree of 8 GB that takes no time to create.
    for (let i = 0; i < 400; i++) symlinkSync(join(d.root, 'large'), join(d.root, `link${i}`));
    const running = d.search({ text: 'absent' });
    while (![...d.seen].some((l) => /\d+ FILES, 0 FOUND\. ESC STOPS/.test(l))) await new Promise((r) => setTimeout(r, 1));
    const pressed = performance.now();
    d.app.handle(d.key('Escape'));
    expect(await running).toContain('SEARCH STOPPED');
    expect(performance.now() - pressed).toBeLessThan(500);
    expect(d.text).toMatch(/STRING ===> absent/);
  });

  it('names the filters when nothing was found, and counts the excluded lines', async () => {
    const d = new Driver({ 'a.ts': 'needle one\nneedle two', b: '\0' });
    await d.search({ text: 'needle', without: 'E' });
    expect(d.line(0)).toContain('ONLY IN EXCLUDED LINES, SEE F1');
    expect(await d.send({ type: 'function', number: 1 })).toContain('2 lines left out by EXCLUDE TEXT. Not searched: 1 binary');
    // Nothing was left out by EXCLUDE TEXT here, so the other filters are the reason.
    await d.search({ text: 'NEEDLE', without: 'x', names: '*.js', from: '7D', min: '1', case: 'YES' });
    expect(d.line(0)).toContain('STRING NOT FOUND, SEE F1');
    expect(await d.send({ type: 'function', number: 1 })).toContain('Filters: FILE NAMES, CHANGED, SIZE, EXACT CASE');
    const plain = new Driver({ a: 'x' });
    await plain.search({ text: 'absent' });
    expect(plain.line(0)).toMatch(/STRING NOT FOUND$/);
    expect(await plain.send({ type: 'function', number: 1 })).toContain('No line of 1 file has "absent"');
  });

  it('keeps the active field in view in a low window', async () => {
    // SPLIT at the cursor in row 5 leaves five rows for the panel.
    const low = new Driver({ a: 'a' });
    await low.send({ type: 'text', text: '=3.14' }, low.key('Enter'), { type: 'mouse', action: 'down', at: { row: 5, col: 30 } });
    await low.send({ type: 'function', number: 2 }, { type: 'function', number: 9 });
    expect(frameText(low.app.render())[5]).toMatch(/^\. \. /);
    expect(low.atCursor).not.toMatch(/^\. /);
    for (const label of ['EXCLUDE FILES', 'EXCLUDE TEXT', 'CHANGED FROM', 'SIZE FROM', 'EXACT CASE']) {
      // Tab goes to the next field and scrolls to it. Down would leave this part at its last row.
      for (let i = 0; i < 10 && !low.line(low.app.render().cursor.row).includes(label); i++) await low.send(low.key('Tab'));
      const { cursor } = low.app.render();
      expect(cursor.row).toBeLessThan(5);
      expect(low.line(cursor.row)).toContain(label);
      expect(low.line(1)).toContain('COMMAND ===>');
    }
    // A click goes to the field that is shown there.
    await low.send({ type: 'mouse', action: 'down', at: { row: 3, col: 20 } }, { type: 'text', text: '3' });
    expect(low.line(3)).toContain('SIZE FROM     ===> 3');
  });

  it('says that a file or a line is gone, and REFRESH searches again', async () => {
    const d = new Driver({ 'a.txt': 'x\nx\nneedle', 'b.txt': 'needle', 'c.txt': 'needle' });
    await d.search({ text: 'needle' });
    expect(d.line(0)).toContain('3 LINES FOUND');
    rmSync(join(d.root, 'b.txt'));
    writeFileSync(join(d.root, 'a.txt'), 'x\n');
    await d.send(d.key('Down'), d.key('Down'), { type: 'text', text: 'E' }, d.key('Enter'));
    expect(d.line(0)).toContain('FILE NOT FOUND');
    expect(d.line(2)).toContain('b.txt:1 is gone');
    expect(existsSync(join(d.root, 'b.txt'))).toBe(false);
    await d.send(d.key('Up'), { type: 'text', text: 'E' }, d.key('Enter'));
    expect(d.text).toContain('LINE 3 IS GONE');
    await d.send({ type: 'function', number: 3 });
    // Coming back does not search, so the list is the same.
    expect(d.text).toContain('b.txt:1');
    await d.send(d.key('Home'), { type: 'text', text: 'REFRESH' }, d.key('Enter'));
    expect(d.line(0)).toContain('1 LINE FOUND');
    expect(d.line(3)).toContain('c.txt:1');
    expect(d.line(4)).toContain('**END**');
  });

  it('uses the current folder when FOLDER is blank', async () => {
    const d = new Driver({ a: 'needle' });
    expect(await d.search({ text: 'needle', path: '' })).toContain('1 LINE FOUND');
    for (const option of ['=3.14', '=3.4']) {
      await d.send({ type: 'function', number: 4 }, { type: 'text', text: option }, d.key('Enter'));
      expect(d.text).toContain(`===> ${d.root.slice(0, 30)}`);
    }
  });
});
