import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PICK, frameText, type InputEvent, type NamedKey, type Run, type ScreenFrame } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App, TOPICS, TutorialScreen, type Navigator } from '@ispf/panels';
import { layoutTutorial, pageStarts } from '../../packages/panels/src/tutoriallayout.ts';
import type { TutorialTopic } from '../../packages/panels/src/tutorialtext.ts';

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

const KEYS: Readonly<Record<number, string>> = { 1: 'HELP', 3: 'END', 5: 'RFIND', 7: 'UP', 8: 'DOWN' };
const f = (number: number): InputEvent => ({ type: 'function', number });
const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
const text = (value: string): InputEvent => ({ type: 'text', text: value });

/** The panel alone, which can be narrower than the application lets it be. */
class Alone {
  left = 0;
  readonly screen: TutorialScreen;
  constructor(topic: string | undefined, public rows = 24, public cols = 80) {
    const nav: Navigator = { keyCommand: (n) => KEYS[n] ?? '', command: async () => false, back: () => void this.left++, push: () => undefined, measuring: false, cropped: false, tooSmall: false, isTop: () => true };
    this.screen = new TutorialScreen(nav, topic);
    this.frame();
  }
  frame(): ScreenFrame { return this.screen.render(this.rows, this.cols); }
  get lines(): string[] { return frameText(this.frame()); }
  get all(): string { return this.lines.join('\n'); }
  async send(...events: InputEvent[]): Promise<string> {
    for (const e of events) { await this.screen.handle(e); this.frame(); }
    return this.all;
  }
  enter(command = ''): Promise<string> { return this.send(...(command ? [text(command)] : []), key('Enter')); }
  /** Colors of the runs with this text, from the first row of the topic on. */
  styles(part: string): Run[] { return this.frame().lines.slice(2).flat().filter((r) => r.text.trim() === part); }
  /** Every page of the topic. */
  async pages(): Promise<string[]> {
    const pages = [this.all];
    for (;;) {
      const next = await this.send(f(8));
      if (next === pages.at(-1)) return pages;
      pages.push(next);
    }
  }
}

const words = (t: string): string[] => t.split(/\s+/).filter(Boolean).sort();
/** All words of a topic as they were written. */
function source(topic: TutorialTopic): string[] {
  return words(topic.parts.map((p) => ('heading' in p ? p.heading : 'text' in p ? p.text : 'warning' in p ? p.warning : 'bullets' in p ? p.bullets.map((b) => `- ${b}`).join('\n')
    : 'example' in p ? p.example.join('\n') : p.terms.flat().join('\n'))).join('\n').replace(/\[\[|\]\]/g, ''));
}

describe('tutorial layout', () => {
  const sizes = [[24, 80], [10, 60], [24, 40], [4, 60], [4, 40], [24, 60], [24, 120], [24, 132], [40, 120], [50, 180], [16, 60], [7, 80]] as const;
  it.each(sizes)('shows every word of every topic once at %i by %i', async (rows, cols) => {
    for (const topic of TOPICS) {
      const d = new Alone(topic.id, rows, cols);
      const pages = await d.pages();
      const body = pages.flatMap((p) => p.split('\n').slice(2, rows < 7 ? rows : rows - 1));
      expect(words(body.join('\n')), topic.id).toEqual(source(topic));
      for (const page of pages) {
        expect(page.split('\n')[1]).toMatch(/^ COMMAND ===>/);
        // At 40 columns there is room for the title without the word TUTORIAL.
        expect(page.split('\n')[0]).toContain(` ${topic.title.toUpperCase()} `.trimEnd());
        if (rows >= 7) expect(page.split('\n')[rows - 1]).toMatch(/^ F1 (Topics|List) +F3 Back .*Enter (Next|List|Topics)/);
      }
    }
  });

  it('never makes a row wider than its room, and keeps lines short on a wide screen', () => {
    for (const { id, parts } of TOPICS) for (const width of [38, 58, 63, 78, 96]) {
      for (const { pieces } of layoutTutorial(parts, width).rows) for (const p of pieces) expect(p.col + p.text.length, `${id} ${width}: ${p.text}`).toBeLessThanOrEqual(width);
    }
    for (const { id } of TOPICS) for (const cols of [100, 119]) {
      const lines = new Alone(id, 24, cols).lines.slice(2);
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(97);
    }
  });

  it('puts descriptions below their terms only where two columns do not fit', () => {
    const wide = new Alone('COMMANDS').lines.find((l) => l.includes('LOCATE 120'));
    expect(wide).toMatch(/^ {3}LOCATE 120 {7}Goes to a line/);
    const narrow = new Alone('COMMANDS', 24, 40).lines;
    const at = narrow.findIndex((l) => l.includes('LOCATE 120'));
    expect(narrow[at]).toBe('   LOCATE 120');
    expect(narrow[at + 1]).toMatch(/^ {5}Goes to a line/);
    // Short terms leave enough room.
    expect(new Alone('LEAVE', 24, 40).all).toMatch(/^ {3}D {3}Leaves without saving$/m);
  });

  it('uses two columns for long topics on a wide screen', () => {
    const d = new Alone('COMMANDS', 24, 132);
    expect(d.lines[3]).toMatch(/^ Finding and changing {20,}Picked lines$/);
    expect(new Alone('COMMANDS', 24, 80).lines[3]).toBe(' Finding and changing');
    expect(new Alone('ENTRY', 24, 180).lines[3]).toBe(' One file');
  });

  it('starts a page with a heading where it can, and never ends it with one', () => {
    for (const { id, parts } of TOPICS) for (const [width, height] of [[78, 19], [58, 7], [38, 19], [63, 35]] as const) {
      const { rows } = layoutTutorial(parts, width);
      for (const start of pageStarts(rows, height)) {
        expect(rows[start]?.pieces.length, id).toBeGreaterThan(0);
        expect(rows[start]?.starts).toBe(true);
        expect(start && rows[start - 1]?.heading).toBeFalsy();
      }
    }
  });

  it('keeps the place when the window changes', async () => {
    const d = new Alone('COMMANDS');
    await d.send(f(8), f(8));
    expect(d.lines[3]).toBe(' Saving and leaving');
    d.cols = 40;
    expect(d.all).toContain(' Saving and leaving');
    d.rows = 8;
    expect(d.all).toContain(' Saving and leaving');
    d.cols = 180;
    d.rows = 24;
    expect(d.all).toContain(' Saving and leaving');
    d.cols = 80;
    expect(d.lines[3]).toBe(' Saving and leaving');
  });
});

describe('tutorial panel', () => {
  it('has the colors of the other panels', () => {
    const d = new Alone('COMMANDS');
    const only = (part: string): string[] => [...new Set(d.styles(part).map((r) => r.fg))];
    expect(only('Finding and changing')).toEqual(['white']);
    expect(only('LOCATE 120')).toEqual(['turquoise']);
    expect(only('LOCATE .ABC')).toEqual(['turquoise']);
    expect(only('Goes to a line.')).toEqual(['green']);
    expect(d.frame().lines[0]!.every((r) => r.text.trim() === '' || r.fg === 'white')).toBe(true);
    expect(d.frame().lines[23]!.filter((r) => r.text.trim()).map((r) => [r.text.trim(), r.fg])).toEqual([
      ['F1', 'turquoise'], ['Topics', 'blue'], ['F3', 'turquoise'], ['Back', 'blue'], ['F7 F8', 'turquoise'], ['Page', 'blue'], ['Enter', 'turquoise'], ['Next page', 'blue'],
    ]);
    const warnings = new Alone('AI').frame().lines.slice(2).flat().filter((r) => r.fg === 'yellow').map((r) => r.text).join(' ');
    expect(warnings).toMatch(/^Each question sends the whole text of the file.*charges your account\.$/);
    expect(d.all).not.toMatch(/TOP OF DATA|BOTTOM OF DATA|COLUMNS|000001/);
  });

  it('uses the names of picking lines from one place', () => {
    const all = JSON.stringify(TOPICS);
    for (const name of [`[[${PICK.line}]]`, `[[${PICK.block}]]`, `RESET ${PICK.operand}`]) expect(all).toContain(name);
  });

  it('has a title and different names for all topics that the panels ask for', () => {
    const files = ['packages/panels/src', 'packages/panels/src/dialogtest'].flatMap((folder) => readdirSync(folder).filter((file) => file.endsWith('.ts')).map((file) => join(folder, file)));
    const asked = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/\btopic(?:: | = )'([A-Z]+)'/g)].map((m) => m[1]!));
    expect(asked).toContain('LEAVE');
    expect(asked).toContain('DTEST');
    const ids = TOPICS.map((t) => t.id);
    expect(asked.filter((id) => !ids.includes(id))).toEqual([]);
    expect(new Set(TOPICS.map((t) => t.name)).size).toBe(TOPICS.length);
  });

  it('pages, scrolls and goes to the next topic with Enter', async () => {
    const d = new Alone('COMMANDS');
    expect(d.lines[0]).toMatch(/^ TUTORIAL - PRIMARY COMMANDS -+ PAGE 1 OF 5$/);
    const first = d.all;
    expect(await d.send(f(8))).toContain('PAGE 2 OF 5');
    expect(await d.send(f(7))).toBe(first);
    expect(await d.send(f(7))).toBe(first);
    expect(await d.send(key('PageDown'))).toContain('PAGE 2 OF 5');
    expect(await d.send(key('PageUp'))).toBe(first);
    const lines = first.split('\n');
    // The arrows move the cursor, and scroll only from the last and the first row.
    const last = d.frame().rows - 1;
    for (let row = d.frame().cursor.row; row < last; row++) expect(await d.send(key('Down'))).toBe(first);
    expect(d.frame().cursor.row).toBe(last);
    expect((await d.send(key('Down'))).split('\n')[3]).toBe(lines[4]);
    expect(d.frame().cursor.row).toBe(last);
    expect((await d.send({ type: 'wheel', lines: 3 })).split('\n')[3]).toBe(lines[7]);
    expect(await d.send({ type: 'wheel', lines: -4 })).toBe(first);
    expect(await d.send(key('End'))).toContain('PAGE 5 OF 5');
    expect(d.all).toContain('Enter Next topic: FIND and CHANGE');
    expect(await d.send(key('Home'))).toBe(first);
    expect(await d.enter('bottom')).toContain('PAGE 5 OF 5');
    expect(await d.enter('up max')).toBe(first);
    expect((await d.enter('down 2')).split('\n')[3]).toBe(lines[5]);
    await d.enter('down m');
    expect(await d.enter()).toContain('TUTORIAL - FIND AND CHANGE');
    for (let i = TOPICS.length * 8; i && !d.all.includes('END OF THE TUTORIAL'); i--) await d.enter();
    expect(d.all).toContain('Type the number or the name of a topic');
  });

  it('goes to topics by number, name and click, and F3 goes back the same way', async () => {
    const d = new Alone(undefined);
    expect(d.lines[0]).toMatch(/^ TUTORIAL -+ PAGE 1 OF 2$/);
    expect(await d.enter('7')).toContain('PRIMARY COMMANDS');
    expect(await d.enter('find')).toContain('FIND AND CHANGE');
    expect(await d.enter('screens')).toContain('SEVERAL SCREENS');
    expect(await d.send(f(3))).toContain('Type the number or the name of a topic');
    const row = d.lines.findIndex((l) => l.includes('MACROS'));
    await d.send({ type: 'mouse', action: 'down', at: { row, col: 20 } });
    expect(d.frame().cursor).toEqual({ row, col: 20 });
    expect(await d.enter()).toContain('REXX AND CLIST MACROS');
    await d.send(f(3));
    expect(d.left).toBe(0);
    await d.send(f(3));
    expect(d.left).toBe(1);
    expect(await d.enter('99')).toContain('INVALID COMMAND');
    expect(d.lines[1]).toContain('99');
    expect(d.lines[2]).toContain('"99" is not a topic');
  });

  it('opened with F1 it goes back to the panel, also by way of the list', async () => {
    const d = new Alone('AI');
    expect(await d.send(f(1))).toContain('Type the number or the name of a topic');
    await d.enter('5');
    await d.send(f(1));
    await d.enter('5');
    expect(await d.send(f(3))).toContain('Type the number');
    expect(await d.send(f(3))).toContain('QUESTIONS TO THE AI');
    expect(d.left).toBe(0);
    await d.send(f(3));
    expect(d.left).toBe(1);
  });

  it('finds text, marks it, repeats it and goes on in another topic', async () => {
    const d = new Alone('COMMANDS');
    await d.enter('find showblocks');
    expect(d.lines[0]).toMatch(/ CHARS 'showblocks' FOUND$/);
    const { cursor } = d.frame();
    expect(d.lines[cursor.row]!.slice(cursor.col)).toMatch(/^SHOWBLOCKS/);
    expect(d.styles('SHOWBLOCKS')).toEqual([expect.objectContaining({ fg: 'white', reverse: true })]);
    expect(await d.send(f(5))).toContain('* BOTTOM OF DATA REACHED *');
    expect(d.lines[2]).toContain('Press the repeat key again');
    expect(await d.send(f(5))).toContain("CHARS 'showblocks' FOUND");
    expect(await d.enter('find showblocks c\'x\'')).toContain('TOO MANY OPERANDS');
    expect(await d.enter('f absent')).toContain("NO CHARS 'absent' FOUND");
    await d.enter('find label all');
    await d.enter('8');
    expect(await d.send(f(5))).toContain("CHARS 'label' FOUND");
    expect(await d.enter('find')).toContain('FIND AND CHANGE');
    await d.enter('reset');
    expect(d.frame().lines.flat().some((r) => r.reverse)).toBe(false);
  });

  it('finds text that the width of the window has broken into two rows', async () => {
    const d = new Alone('AI', 24, 40);
    await d.enter("find 'the whole text of the file, with unsaved changes'");
    // The message is longer than its place in the title, so F1 shows all of it.
    expect(d.lines[0]).toContain("CHARS 'the whole text".toUpperCase());
    expect(await d.send(f(1))).toMatch(/ changes' found$/m);
    await d.send(key('Left'));
    const marked = d.frame().lines.flatMap((runs) => runs.filter((r) => r.reverse).map((r) => r.text.trim()));
    expect(marked.length).toBeGreaterThan(1);
    expect(marked.join(' ')).toBe('the whole text of the file, with unsaved changes');
  });

  it('shows messages whole in a narrow window', async () => {
    const d = new Alone('AI', 24, 40);
    await d.enter('abcdef');
    expect(d.lines[0]).toContain('INVALID COMMAND');
    expect(d.lines.slice(2, 6).join(' ').replace(/\s+/g, ' ')).toContain('"abcdef" is not a topic or a command of the tutorial. T shows the list of topics.');
    await d.send(key('Home'), key('EraseEof'), key('Enter'));
    expect(d.all).not.toContain('INVALID COMMAND');
  });
});

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-tutorial-'));
  readonly app: App;
  exited = false;
  constructor(rows = 24, cols = 80) {
    made.push(this.dir);
    this.app = new App({
      state: new StateStore(join(this.dir, 'state')), cwd: this.dir, helper: 'none', terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined }, onChange: () => undefined, onExit: () => void (this.exited = true),
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  async send(...events: InputEvent[]): Promise<string> {
    for (const e of events) this.app.handle(e);
    while (this.app.busy) await new Promise((r) => setTimeout(r, 2));
    return this.text;
  }
  enter(command = ''): Promise<string> { return this.send(...(command ? [text(command)] : []), key('Enter')); }
  get text(): string { return frameText(this.app.render()).join('\n'); }
}

describe('tutorial in the application', () => {
  it('F1 opens the topic of each panel, and F3 goes back to it', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'a.txt'), 'abc\n');
    const panels: [string, string, string][] = [
      ['', 'PRIMARY OPTION MENU', 'GENERAL USE'], ['=0.1', 'TERMINAL CHARACTERISTICS', 'SETTINGS'], ['=2', 'EDIT - ENTRY PANEL', 'OPENING FILES'], ['=3', 'UTILIT', 'UTILITIES'],
      ['=3.14', 'SEARCH-FOR', 'SEARCHING FILES'], ['=6', 'COMMAND', 'OPERATING SYSTEM COMMANDS'],
    ];
    for (const [command, panel, title] of panels) {
      if (command) await d.send(f(4), text(command), key('Enter'));
      expect(d.text).toContain(panel);
      expect(await d.send(f(1)), command).toContain(`TUTORIAL - ${title}`);
      expect((await d.send(f(3))).split('\n')[0]).toContain(panel);
    }
    await d.send(f(4));
    await d.enter('swap list');
    expect(await d.send(f(1))).toContain('TUTORIAL - SEVERAL SCREENS');
    await d.enter('=x');
    const e = new Driver();
    writeFileSync(join(e.dir, 'a.txt'), 'abc\n');
    await e.app.openFile('a.txt');
    // The first F1 explains the message, the next ones open the topic.
    await e.enter('find absent');
    expect(await e.send(f(1))).toContain('was not found in the lines');
    await e.enter('reset');
    expect(await e.send(f(1))).toContain('TUTORIAL - THE EDITOR');
    expect(await e.send(f(3))).toContain('a.txt');
    await e.enter('autosave off');
    await e.enter('c abc xyz');
    await e.send(f(3));
    await e.send(f(1));
    expect(e.text).toContain('TUTORIAL - LEAVING A CHANGED FILE');
  });

  it('explains a message of a panel before it opens the topic', async () => {
    const d = new Driver();
    await d.enter('99');
    expect(await d.send(f(1))).toContain('"99" is not an option of this menu');
    expect(await d.send(f(1))).toContain('TUTORIAL - GENERAL USE');
  });

  it('takes the commands that all panels have', async () => {
    const d = new Driver();
    expect(await d.enter('t')).toContain('Type the number or the name of a topic');
    expect(await d.enter('theme amber')).toContain('THEME AMBER');
    expect(d.app.theme.id).toBe('AMBER');
    expect(await d.enter('keys')).toContain('PF KEY DEFINITIONS');
    expect(await d.send(f(3))).toContain('Type the number or the name of a topic');
    expect(await d.enter('=2')).toContain('EDIT - ENTRY PANEL');
    await d.send(f(4));
    await d.enter('t');
    await d.enter('=x');
    expect(d.exited).toBe(true);
  });

  it('works in parts of a split screen', async () => {
    const d = new Driver();
    await d.send(f(1));
    // As in an edit session, the window is divided where the cursor is.
    await d.send({ type: 'mouse', action: 'down', at: { row: 4, col: 10 } }, f(2));
    expect(d.text.split('\n')[4]).toMatch(/^\. \. \./);
    expect(d.text.split('\n').slice(0, 4).join('\n')).toMatch(/^ TUTORIAL - GENERAL.* PAGE 1 OF \d+\n COMMAND ===>\n Going to a panel\n {3}Type an option/);
    await d.send(f(9), f(8));
    expect(d.text.split('\n')[0]).toContain('PAGE 2 OF');
    await d.enter('swap');
    await d.enter('t');
    expect(d.text.split('\n')[5]).toMatch(/^ TUTORIAL --/);
    await d.enter('7');
    expect(d.text.split('\n')[5]).toContain('TUTORIAL - PRIMARY COMMANDS');
    d.app.resize(30, 132);
    expect(d.text.split('\n')[5]!.length).toBeGreaterThan(125);
    for (const runs of d.app.render().lines) expect(runs.map((r) => r.text).join('')).toHaveLength(132);
  });
});
