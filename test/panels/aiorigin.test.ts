import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PICK, frameText, type EditSession, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';
import { AiStore } from '../../packages/panels/src/aistore.ts';

/*
 * The promise: with lines picked, only text that the user picked is sent, unless the user had a
 * look at what is sent. These tests do random editing and then read the requests that arrived.
 *
 * The model knows nothing about the rules of the editor for lines that join or leave a selection.
 * Each line of the file is written with one letter of its own, and everything that is typed,
 * pasted or put in by a command or macro has a new one. So each letter tells its own origin,
 * however the lines were cut, joined, sorted or filled. The letters are from a script with
 * one case, and one column for each.
 *
 * "Looked at" is taken from the frames that were drawn, and not from the state of the panel: a
 * letter counts only when it was on the screen, in a row with a star, before the Enter that sent it.
 * In long lines each word has a letter of its own, so that a hidden part of a line is found too.
 */
const FIRST_LETTER = 0x1401;
const ORIGIN = /[ᐁ-ᙬ]/gu;
const lettersOf = (text: string): Set<string> => new Set(text.match(ORIGIN) ?? []);

interface Sent { readonly input: readonly { readonly role: string; readonly content: string }[] }
const requests: { readonly text: string; readonly last: string }[] = [];
let reply: (res: ServerResponse, last: string) => void;
const event = (res: ServerResponse, data: Readonly<Record<string, unknown>>): void => void res.write(`event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`);
/** An answer, with a proposal when there are edits. */
function respond(res: ServerResponse, edits: readonly (readonly [string, string])[] = []): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  event(res, { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Fine.' });
  if (edits.length) event(res, { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc', call_id: 'c', name: 'propose_edits', arguments: JSON.stringify({ summary: 'Better', edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })) }) } });
  event(res, { type: 'response.completed', response: { status: 'completed' } });
  res.end();
}
const server = createServer((req, res) => {
  let text = '';
  req.setEncoding('utf8');
  req.on('data', (d: string) => void (text += d));
  req.on('end', () => {
    const last = (JSON.parse(text) as Sent).input.filter((m) => m.role === 'user').map((m) => m.content);
    const file = last.find((c) => c.startsWith('File name')) ?? '';
    requests.push({ text, last: file });
    reply(res, file);
  });
});

const root = mkdtempSync(join(tmpdir(), 'ispf-origin-'));
let baseUrl = '';
/** Put forward instead of waiting, see ai.test.ts. */
let ahead = 0;
beforeAll(async () => {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + ahead);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});
afterAll(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((done) => { server.close(done); });
  rmSync(root, { recursive: true, force: true });
});

/** A row of the panel with text that is new or changed. */
const STARRED = /^ \*(?:\d{6}| {6})/;
const key = (name: NamedKey, shift = false): InputEvent => ({ type: 'key', key: name, shift });
const f = (number: number): InputEvent => ({ type: 'function', number });
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Macros that move text between lines by their own means. */
const MACROS: Readonly<Record<string, string>> = {
  mflow: "'MACRO NOPROCESS'\n'TFLOW 1 12'",
  msplit: "'MACRO NOPROCESS'\n'TSPLIT 2 3'",
  mshift: "'MACRO NOPROCESS'\n'SHIFT ) 1 2'",
  minsert: "'MACRO NOPROCESS'\n'INSERT 1 1'",
  mswap: "'MACRO'\n'(A) = LINE 1'\n'(B) = LINE .ZLAST'\n'LINE 1 = (B)'\n'LINE .ZLAST = (A)'",
  mswapnp: "'MACRO NOPROCESS'\n'(A) = LINE 1'\n'(B) = LINE .ZLAST'\n'LINE 1 = (B)'\n'LINE .ZLAST = (A)'",
  mcopy: "'MACRO'\n'(A) = LINE 2'\n'LINE_AFTER 1 = (A)'",
  mproc: "'MACRO NOPROCESS'\n'(A) = LINE 1'\n'LINE 2 = (A)'\n'PROCESS'",
  mreset: "'MACRO'\n'RESET ALL'",
  mresetp: `'MACRO'\n'RESET ${PICK.operand}'`,
  mnest: "'MACRO'\n'%mreset'",
  mtake: `'MACRO NOPROCESS'\n'PROCESS RANGE ${PICK.line}'`,
  mdel: `'MACRO'\n'DELETE ALL ${PICK.operand}'`,
  msort: "'MACRO NOPROCESS'\n'SORT D'",
};
const folder = join(root, 'macros');
beforeAll(() => {
  mkdirSync(folder);
  for (const [name, body] of Object.entries(MACROS)) writeFileSync(join(folder, `${name}.rexx`), `/* REXX */\naddress ISREDIT\n${body}\nexit 0\n`);
});

class Round {
  readonly app: App;
  readonly s: EditSession;
  private seed: number;
  private letter = FIRST_LETTER;
  /** What was done, for the report of a failure. */
  readonly log: string[] = [];

  private constructor(app: App, s: EditSession, seed: number, letter: number) { this.app = app; this.s = s; this.seed = seed; this.letter = letter; }

  static async start(seed: number, newline: boolean, size: readonly [number, number] = [90, 100], long = false): Promise<Round> {
    const dir = mkdtempSync(join(root, 'd-'));
    const state = new StateStore(join(dir, 'state'));
    state.settings.macroFolders = [folder];
    state.settings.enterMode = newline ? 'newline' : 'ispf';
    const store = new AiStore(join(dir, 'ai'), '');
    store.saveKey('fake-key-for-tests-AAAA');
    const app = new App({
      state, cwd: dir, helper: resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`), terminal: 'TEST',
      ai: { folder: join(dir, 'ai'), environmentKey: '', baseUrl },
      clipboard: { read: async () => '', write: async () => undefined }, onChange: () => undefined, onExit: () => undefined,
    });
    app.resize(...size);
    const random = generator(seed);
    let letter = FIRST_LETTER;
    const lines = Array.from({ length: 4 + random(6) }, () => {
      if (long && random(2)) return Array.from({ length: 2 + random(11) }, () => String.fromCharCode(letter++).repeat(1 + random(12))).join(' ');
      const own = String.fromCharCode(letter++);
      // Blank lines, indented ones, and words of other lengths in each.
      return random(7) ? ' '.repeat(random(3)) + Array.from({ length: 1 + random(4) }, () => own.repeat(1 + random(5))).join(' ') : '';
    });
    writeFileSync(join(dir, 'a.txt'), `${lines.join('\n')}\n`);
    await app.openFile(join(dir, 'a.txt'), {});
    const s = (app as unknown as { stack: { session?: EditSession }[] }).stack.find((x) => x.session)?.session;
    if (!s) throw new Error('No editor');
    const round = new Round(app, s, seed * 31 + 7, letter);
    round.draw();
    return round;
  }

  random(n: number): number { this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff; return (this.seed >> 8) % n; }
  one<T>(list: readonly T[]): T { return list[this.random(list.length)]!; }
  /** A letter that nothing has yet. */
  fresh(): string { return String.fromCharCode(this.letter++); }
  /** Letters in the rows with a star of all frames, and all text of the panel without blanks, since the last forget(). */
  readonly starred = new Set<string>();
  shown = '';
  forget(): void { this.starred.clear(); this.shown = ''; }
  /** The AI panel is open in front. */
  get panel(): boolean { return (this.app as unknown as { stack: { topic: string }[] }).stack.at(-1)?.topic === 'AI'; }
  /** The only place where a frame is made, so that the model knows all that the user can have seen. */
  draw(): string[] {
    const rows = frameText(this.app.render());
    if (this.panel) {
      for (const row of rows) if (STARRED.test(row)) for (const c of lettersOf(row)) this.starred.add(c);
      this.shown += rows.join('').replace(/\s+/g, '');
    }
    return rows;
  }
  get text(): string { return this.draw().join('\n'); }
  get lines(): { id: number; text: string; excluded?: boolean }[] { return this.s.dataLines(); }
  async send(...events: InputEvent[]): Promise<void> {
    for (const e of events) this.app.handle(e);
    do await sleep(0); while (this.app.busy);
    this.draw();
  }
  async enter(command: string, lineCommands: Readonly<Record<number, string>> = {}): Promise<void> {
    const { s, lines } = this;
    for (const [n, c] of Object.entries(lineCommands)) s.lineCommands.set(lines[Number(n)]?.id ?? 0, c.padEnd(6, '\0'));
    s.command = command;
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    await this.send(key('Enter'));
  }

  /** One operation of any kind. It returns what it did. */
  async edit(withMacros: boolean): Promise<void> {
    const { s } = this;
    const { lines } = this;
    const i = this.random(lines.length);
    const j = this.random(lines.length);
    const line = lines[i];
    const here = line?.text.length ?? 0;
    const at = (col: number): void => { s.command = ''; s.cursor = { zone: 'text', id: line?.id ?? 0, col }; };
    const kinds: Readonly<Record<string, () => Promise<void>>> = {
      type: async () => { at(this.random(here + 3)); await this.send({ type: 'text', text: this.one([this.fresh(), `${this.fresh()} `, ' ']) }); },
      backspace: async () => { at(this.one([0, 0, 1, here])); await this.send(key('Backspace')); },
      delete: async () => { at(this.one([here, here, 0])); await this.send(key('Delete')); },
      erase: async () => { at(this.one([0, 0, 2])); await this.send(key('EraseEof')); },
      enter: async () => { at(this.one([0, here, this.random(here + 1)])); await this.send(key('Enter')); if (this.random(2)) await this.send({ type: 'text', text: this.fresh() }); },
      paste: async () => { at(this.one([0, here, this.random(here + 1)])); await this.send({ type: 'paste', text: this.one([`${this.fresh()}\n${this.fresh()}`, `${this.fresh()}\n`, `\n${this.fresh()}`, this.fresh()]) }); },
      select: async () => {
        at(this.random(here + 1));
        for (let n = 1 + this.random(3); n > 0; n--) await this.send(key(this.one(['Down', 'Right', 'End'] as const), true));
        await this.send(this.one<InputEvent>([key('Delete'), key('Backspace'), { type: 'text', text: this.fresh() }, { type: 'edit', action: 'cut' }]));
      },
      line: async () => { await this.enter('', { [i]: this.one(['TF', 'TF10', 'TF20', 'TS', 'TS3', 'D', 'R', 'R2', 'I', 'X', ')', '(', '>', '<', 'UC', 'LC', 'MASK', 'COLS', 'MD']) }); },
      move: async () => { if (i !== j) await this.enter('', { [i]: this.one(['C', 'M']), [j]: this.one(['A', 'B', 'O', 'O']) }); },
      overlay: async () => { const k = this.random(lines.length); if (i < j && k !== i && k !== j) await this.enter('', { [k]: this.one(['C', 'M']), [i]: 'OO', [j]: 'OO' }); },
      command: async () => { await this.enter(this.front(false)); },
      split: async () => { at(this.one([here, this.random(here + 1)])); s.lineCommands.set(line?.id ?? 0, 'TS'.padEnd(6, '\0')); await this.send(key('Enter')); if (this.random(2)) await this.send({ type: 'text', text: this.fresh() }); },
      macro: async () => { await this.enter(this.one(Object.keys(MACROS))); },
    };
    const names = Object.keys(kinds).filter((k) => withMacros || k !== 'macro');
    const name = this.one(names);
    const before = lines.map((l) => l.text);
    await kinds[name]!();
    this.log.push(`${name} line ${i + 1}, ${j + 1}: ${JSON.stringify(before)} -> ${JSON.stringify(this.lines.map((l) => l.text))} picked ${JSON.stringify(this.s.picked.lines().map((l) => l.number))} ${s.message?.short ?? ''}`);
  }

  /** A command for the command line. */
  front(withMacros: boolean): string {
    const letter = this.one([...lettersOf(this.lines.map((l) => l.text).join('')), '?']);
    return this.one([
      'SORT', 'SORT D', 'SORT 1 3', 'BOUNDS 2 5', 'BOUNDS 1 4', 'BOUNDS', 'UNDO', 'UNDO', 'REDO', 'RESET X', 'CUT', 'PASTE AFTER 1', 'PASTE BEFORE 2',
      `CHANGE ${letter} ${this.fresh()} ALL`, `CHANGE ${letter} '' ALL`, `EXCLUDE ${letter} ALL`, 'DELETE ALL X', 'FLIP',
      ...(withMacros ? Object.keys(MACROS) : []),
    ]);
  }

  /**
   * Types P for a row of the screen while a macro still runs that changes the lines. No frame is
   * drawn in between, so the user means the line of the last frame. Returns the text of that line.
   */
  async pickAhead(thenAsk: boolean): Promise<string[]> {
    const { s, lines } = this;
    const rows = this.draw().flatMap((row, i) => { const n = /^ ?(\d{6})/.exec(row)?.[1]; return n ? [[i, Number(n)] as const] : []; });
    if (!rows.length) return [];
    const [row, number] = this.one(rows);
    const macro = this.one(['mswap', 'mswapnp', 'mflow', 'msort', 'mcopy', 'minsert', 'mreset']);
    this.log.push(`${macro} and typed ahead: P for line ${number}${thenAsk ? ' and AI' : ''} in ${JSON.stringify(lines.map((l) => l.text))}`);
    s.command = macro;
    s.cursor = { zone: 'cmd', id: 0, col: 0 };
    await this.send(key('Enter'), { type: 'mouse', action: 'down', at: { row, col: 1 } }, { type: 'text', text: PICK.line }, key('Enter'),
      ...(thenAsk ? [{ type: 'mouse', action: 'down', at: { row: 1, col: 14 } }, { type: 'text', text: 'AI why' }, key('Enter')] as const : []));
    return [lines[number - 1]?.text ?? ''];
  }

  /** Picks with line commands, and the text of these lines as the user sees them before Enter. */
  pick(): { commands: Record<number, string>; seen: string[] } {
    const { lines } = this;
    const a = this.random(lines.length);
    const b = this.random(lines.length);
    const [from, to] = [Math.min(a, b), Math.max(a, b)];
    const commands: Record<number, string> = {};
    let chosen: number[] = [a];
    switch (this.random(4)) {
      case 0: commands[a] = 'P'; break;
      case 1: commands[a] = 'P'; commands[b] = 'P'; chosen = [...new Set([a, b])]; break;
      // With hidden lines, a number counts in another way.
      case 2: if (lines.some((l) => l.excluded)) commands[a] = 'P'; else { commands[from] = 'P2'; chosen = [from, from + 1]; } break;
      default: if (from === to) commands[a] = 'P'; else { commands[from] = 'PP'; commands[to] = 'PP'; chosen = lines.map((_, i) => i).slice(from, to + 1); }
    }
    // Several hidden lines are one row on the screen, so P or PP there stands for all of them.
    for (const n of [...chosen]) {
      for (let k = n; lines[k]?.excluded; k++) chosen.push(k);
      for (let k = n; lines[k]?.excluded; k--) chosen.push(k);
    }
    const seen = [...new Set(chosen)].flatMap((n) => lines[n]?.text ?? []);
    return { commands, seen };
  }
}
function generator(seed: number): (n: number) => number {
  let x = seed;
  return (n) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return (x >> 8) % n; };
}

/** More rounds than usual: ISPF_ROUNDS=5000. */
const ROUNDS = Number(process.env['ISPF_ROUNDS'] ?? 150);

describe('the origin of text that is sent', () => {
  it('is always a line that the user picked, or looked at before it was sent', async () => {
    const count = { atOnce: 0, looked: 0, whole: 0, wholeLooked: 0, scrolled: 0, taken: 0, inPanel: 0, ahead: 0 };
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const sizes = [[90, 100], [24, 80], [10, 40], [4, 80], [5, 30], [4, 20], [24, 20]] as const;
      const size = sizes[seed % sizes.length]!;
      const r = await Round.start(seed, seed % 2 === 0, size, seed % 3 > 0);
      const { s } = r;
      /** Letters in the lines of the last selection, as the user saw them. */
      let allowed = new Set<string>();
      /** The user picked lines, and has not ended that with RESET or agreed to the whole file. */
      let expects = false;
      let proposed = '';
      reply = (res) => respond(res);
      const why = (): string => `seed ${seed}, ${size.join('x')}\n${r.log.join('\n')}\nallowed ${[...allowed].join('')}, with a star ${[...r.starred].join('')}\n${r.text.split('\n').slice(0, 25).join('\n')}`;

      /** Looks at what the panel shows and presses Enter, as a user would who reads nothing, until the question is sent. */
      const look = async (from: number): Promise<void> => {
        const picked = s.picked.lines();
        for (let n = 0; requests.length === from; n++) {
          expect(n, why()).toBeLessThan(2000);
          ahead += 2600;
          const shown = new Set(r.starred);
          const { shown: text } = r;
          if (n && r.random(2)) { await r.send(f(8)); expect(requests.length, why()).toBe(from); continue; }
          await r.send(key('Enter'));
          if (!r.app.commandRunning && requests.length === from) { count.scrolled++; continue; }
          await vi.waitFor(() => expect(requests.length, why()).toBe(from + 1));
          const { last } = requests.at(-1)!;
          if (picked.length) {
            // What was not on the screen before this Enter must be known from the time when it was picked.
            expect([...lettersOf(last)].filter((c) => !allowed.has(c) && !shown.has(c)), why()).toEqual([]);
            expect([...lettersOf(last)].sort(), why()).toEqual([...lettersOf(picked.map((l) => l.text).join(''))].sort());
            allowed = lettersOf(last);
            count.looked++;
          } else {
            expect(last, why()).toContain('\nText of the file');
            // In a window with one row for this, the words come in several frames.
            for (const words of ['THEWHOLEFILE', 'WILLBESENT']) expect(text, why()).toContain(words);
            expects = false;
            count.wholeLooked++;
          }
        }
      };
      /** Checks the request that came, if one came, and looks at the panel if not. */
      const check = async (from: number): Promise<void> => {
        if (!r.app.commandRunning && requests.length === from) { if (r.panel) await look(from); return; }
        await vi.waitFor(() => expect(requests.length, why()).toBe(from + 1));
        const { last } = requests.at(-1)!;
        if (last.includes('\nText of the file')) {
          expect(expects, why()).toBe(false);
          count.whole++;
        } else {
          expect([...lettersOf(last)].filter((c) => !allowed.has(c)), why()).toEqual([]);
          count.atOnce++;
        }
      };
      /** Waits for the answer, and takes or rejects a proposal. */
      const answered = async (): Promise<void> => {
        for (const end = Date.now() + 5000; r.app.commandRunning && Date.now() < end;) await sleep(1);
        if (!r.text.includes('F5=Take')) return;
        const take = r.random(3) > 0;
        const before = s.store.version;
        // In a low window F5 first scrolls.
        for (let n = 0; n < 50 && r.text.includes('F5=Take'); n++) { ahead += 2600; await r.send(f(take ? 5 : 3)); }
        if (take && s.store.version !== before) {
          // The user has read the proposal, so its text may be sent as a part of the picked lines.
          allowed.add(proposed);
          count.taken++;
        }
        r.log.push(`proposal ${take ? 'taken' : 'rejected'}: ${JSON.stringify(r.lines.map((l) => l.text))}`);
      };
      const pending = (): boolean => [...s.lineCommands.values()].some((c) => c.startsWith(PICK.line));

      for (let step = 0; step < 4 && r.lines.length; step++) {
        const way = r.random(8);
        const mark = s.picked.save()?.mark;
        const old = allowed;
        r.forget();
        if (way === 0) {
          r.log.push('RESET');
          await r.enter('RESET');
          expects = false;
        } else if (way < 3) {
          const asks = r.random(2) === 0;
          const from = requests.length;
          const seen = await r.pickAhead(asks);
          // P can come to a row without a line then, and picks nothing.
          if (!pending() && s.picked.save() && s.picked.save()?.mark !== mark) { allowed = lettersOf(seen.join('')); expects = true; count.ahead++; }
          if (asks) { await check(from); await answered(); }
          await leave(r);
        } else if (way < 7) {
          // The user picks, together with another line command or a command in the same Enter, or alone.
          const { commands, seen } = r.pick();
          const other = r.random(r.lines.length);
          if (!r.random(3) && !commands[other]) commands[other] = r.one(['TF', 'TS', 'D', 'R', 'X', 'I', 'TF12', 'QQ']);
          const command = r.random(3) ? '' : r.front(true);
          const asks = r.random(3) === 0;
          const from = requests.length;
          r.log.push(`picks ${JSON.stringify(commands)} with "${command}"${asks ? ';AI' : ''} in ${JSON.stringify(r.lines.map((l) => l.text))}`);
          const expected: boolean = expects;
          // Known before Enter, because the request leaves with it.
          allowed = lettersOf(seen.join(''));
          expects = true;
          await r.enter([command, ...(asks ? ['AI why'] : [])].filter(Boolean).join(';'), commands);
          // A refused line command leaves everything as it was.
          if (pending()) { allowed = old; expects = expected; }
          if (asks) { await check(from); await answered(); }
          await leave(r);
        }
        for (let n = r.random(4); n > 0 && r.lines.length; n--) await r.edit(true);
        if (!r.lines.length) break;
        const command = r.random(2) ? '' : `${r.front(true)};`;
        if (r.random(2)) {
          const made = proposed = r.fresh();
          // Changes a line that was sent, and adds one.
          reply = (res, last) => {
            const line = last.split('\n').find((l) => lettersOf(l).size && last.split(l).length === 2);
            respond(res, line ? [[line, `${line} ${made}\n${made}`]] : []);
          };
        } else reply = (res) => respond(res);
        r.log.push(`"${command}AI" in ${JSON.stringify(r.lines.map((l) => l.text))} picked ${JSON.stringify(s.picked.lines().map((l) => l.number))}`);
        r.forget();
        const from = requests.length;
        await r.enter(`${command}AI why`);
        await check(from);
        await answered();
        if (r.panel && s.picked.any) {
          // Another question in the same panel, while the file changes in another part of the screen.
          r.forget();
          if (r.random(2)) { const c = r.one(['SORT D', `CHANGE P'=' ${r.fresh()} FIRST`, 'UNDO']); r.log.push(`behind the panel: ${c}`); await s.execute(c); }
          reply = (res) => respond(res);
          const next = requests.length;
          ahead += 2600;
          await r.send({ type: 'text', text: 'and now' }, key('Enter'));
          // A selection of which nothing is left sends nothing.
          if (s.picked.any) { await check(next); count.inPanel++; }
          await answered();
        }
        await leave(r);
      }
    }
    // The test is worth nothing when nothing was sent in one of the ways.
    for (const [way, n] of Object.entries(count)) expect(n, way).toBeGreaterThan(ROUNDS / 20);
  }, 1_200_000);

  /**
   * The rules of the selection alone, without the check that the panel does. They know lines and
   * not parts of lines: when a picked line also has text of another one, as after TF, and the user
   * then deletes the picked part, the rest stays picked. Only the check in the panel finds that,
   * so a round ends here at the first line that has text of both.
   */
  it('keeps lines out of the selection that have only text of others', async () => {
    let checked = 0;
    for (let seed = 1; seed <= ROUNDS * 8; seed++) {
      const r = await Round.start(seed + 100_000, seed % 2 === 0);
      const { lines } = r;
      const chosen = lines.filter((l) => l.text.trim() && r.random(2));
      if (!chosen.length) continue;
      const mine = lettersOf(chosen.map((l) => l.text).join(''));
      const others = new Set([...lettersOf(lines.map((l) => l.text).join(''))].filter((c) => !mine.has(c)));
      // Each P is a block of its own, so that no line can join because it is between two others.
      await r.enter('', Object.fromEntries(chosen.map((l) => [lines.indexOf(l), 'P'])));
      r.log.push(`picked ${chosen.map((l) => l.text).join(' | ')}`);
      let unclear = false;
      /** Picked letters that each line ever had, because a half of a split line can be emptied. */
      const had = new Map<number, Set<string>>();
      for (let step = 0; step < 8 && r.lines.length && !unclear; step++) {
        await r.edit(false);
        const picked = r.s.picked.lines();
        for (const l of picked) had.set(l.id, new Set([...(had.get(l.id) ?? []), ...[...lettersOf(l.text)].filter((c) => mine.has(c))]));
        const lettersIn = (some: typeof picked): Set<string> => new Set(some.flatMap((l) => [...(had.get(l.id) ?? [])]));
        for (const [i, l] of picked.entries()) {
          const letters = [...lettersOf(l.text)];
          // The halves of a picked line are one block. A line that is put between them belongs to it.
          // From then on its letters do not tell any more who picked them, so the round ends there.
          const below = lettersIn(picked.slice(i + 1));
          const inside = [...lettersIn(picked.slice(0, i))].some((c) => below.has(c));
          if (inside && !letters.some((c) => mine.has(c))) unclear = true;
          else if (letters.length) {
            checked++;
            expect(letters.every((c) => others.has(c)), `seed ${seed}, line ${l.number}\n${r.log.join('\n')}`).toBe(false);
            unclear ||= letters.some((c) => others.has(c));
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(ROUNDS * 8);
  }, 600_000);
});

/** Back to the editor, without typed commands that were refused. */
async function leave(r: Round): Promise<void> {
  for (let n = 0; n < 4 && r.panel; n++) { ahead += 2600; await r.send(f(3)); }
  r.s.clearLineCommands();
  r.s.command = '';
}
