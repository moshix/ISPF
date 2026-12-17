import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PICK, frameText, runCells, splitCommands, textColumns, type EditSession, type InputEvent, type NamedKey } from '@ispf/core';
import { StateStore, stateFolder } from '@ispf/files';
import { programEnvironment } from '@ispf/macro';
import { App } from '@ispf/panels';
import { askAi, checkKey, cleanAnswer } from '../../packages/panels/src/aiclient.ts';
import { reviewRows } from '../../packages/panels/src/aireview.ts';
import { wrapLine } from '../../packages/panels/src/aiscreen.ts';
import { AiStore, aiFolder } from '../../packages/panels/src/aistore.ts';

// Deliberately unlike real keys, which secret scanners look for.
const KEY = 'fake-key-for-tests-AAAA';
const OTHER_KEY = 'fake-key-for-tests-BBBB';
/** In the form of a real key, so that the editor knows it. Put together here, so that scanners do not report it. */
const STRAY_KEY = ['sk', 'proj', 'fake'.repeat(6)].join('-');
const posix = process.platform !== 'win32';
const helper = resolve(`dist/native/ispf-rexx${posix ? '' : '.exe'}`);
const root = mkdtempSync(join(tmpdir(), 'ispf-ai-'));

interface Sent {
  readonly model: string;
  readonly instructions: string;
  readonly store: boolean;
  readonly stream: boolean;
  readonly truncation: string;
  readonly input: readonly { readonly role: string; readonly content: string }[];
}

// ------------------------------------------------- a local stand-in for the service

const requests: { readonly url: string; readonly auth: string; readonly body: Sent }[] = [];
let closed = 0;
let reply: (res: ServerResponse, body: Sent) => void | Promise<void>;
/** The answer to the check of a key, and the checks that came. */
let modelReply: (res: ServerResponse) => void;
const checks: string[] = [];
const server = createServer((req: IncomingMessage, res) => {
  let text = '';
  req.setEncoding('utf8');
  req.on('data', (d: string) => void (text += d));
  req.on('end', () => {
    if (req.method === 'GET') { checks.push(`${req.url} ${req.headers.authorization}${text}`); modelReply(res); return; }
    const body = JSON.parse(text) as Sent;
    requests.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', body });
    res.on('close', () => { if (!res.writableFinished) closed++; });
    void reply(res, body);
  });
});
let baseUrl = '';

const event = (res: ServerResponse, data: Readonly<Record<string, unknown>>): void => void res.write(`event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`);
const start = (res: ServerResponse): void => { res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }); event(res, { type: 'response.created', response: { status: 'in_progress' } }); };
const delta = (res: ServerResponse, text: string, item = 1): void => event(res, { type: 'response.output_text.delta', output_index: item, content_index: 0, delta: text });
const finish = (res: ServerResponse, type = 'response.completed', response: object = { status: 'completed' }): void => { event(res, { type, response }); res.end(); };
const answer = (text: string) => (res: ServerResponse): void => { start(res); delta(res, text); finish(res); };
const refuse = (status: number, error: object, headers: Record<string, string> = {}) => (res: ServerResponse): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ error }));
};

beforeAll(async () => {
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => { server.close(done); });
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { checks.length = 0; modelReply = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"m","object":"model"}'); }; requests.length = 0; closed = 0; reply = answer('Fine.'); });
afterEach(() => { vi.unstubAllEnvs(); });

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
/** The clock that tells a held key from a new decision. It can be put forward, so that no test has to wait for seconds. */
let ahead = 0;
const realNow = performance.now.bind(performance);
beforeAll(() => { vi.spyOn(performance, 'now').mockImplementation(() => realNow() + ahead); });
afterAll(() => { vi.restoreAllMocks(); });
const pass = async (ms: number): Promise<void> => { ahead += ms; };
/** Long enough for a second press of the same key, which cannot come from a key that is held down. */
const release = (): Promise<void> => pass(2520);

class Driver {
  readonly dir: string;
  readonly state: StateStore;
  readonly store: AiStore;
  readonly app: App;
  exited = false;
  clip = '';
  constructor(options: { key?: string; environmentKey?: string; baseUrl?: string; dir?: string } = {}) {
    this.dir = options.dir ?? mkdtempSync(join(root, 'd-'));
    this.state = new StateStore(join(this.dir, 'state'));
    const folder = join(this.dir, 'ai');
    this.store = new AiStore(folder, '');
    if (options.key !== '') this.store.saveKey(options.key ?? KEY);
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      ai: { folder, environmentKey: options.environmentKey ?? '', baseUrl: options.baseUrl ?? baseUrl },
      clipboard: { read: async () => this.clip, write: async (t) => void (this.clip = t) },
      onChange: () => undefined, onExit: () => void (this.exited = true),
    });
    this.app.resize(24, 80);
  }
  get text(): string { return frameText(this.app.render()).join('\n'); }
  async idle(): Promise<void> { do await sleep(5); while (this.app.busy); }
  async send(...events: (InputEvent | string)[]): Promise<string> {
    for (const e of events) this.app.handle(typeof e === 'string' ? { type: 'text', text: e } : e);
    await this.idle();
    return this.text;
  }
  async enter(text = ''): Promise<string> { return this.send(...(text ? [text] : []), key('Enter')); }
  async see(pattern: RegExp): Promise<void> {
    for (const end = Date.now() + 5000; !pattern.test(this.text); await sleep(5)) if (Date.now() > end) throw new Error(`No ${pattern} in:\n${this.text}`);
  }
  async open(name = 'a.txt', text = 'first line\nsecond line\n', browse = false): Promise<string> {
    const path = join(this.dir, name);
    if (!existsSync(path)) writeFileSync(path, text);
    await this.app.openFile(path, { browse });
    // A key only counts for lines that were on the screen when it was pressed.
    this.app.render();
    return path;
  }
  get contexts(): string[] { const folder = join(this.dir, 'ai/context'); return existsSync(folder) ? readdirSync(folder) : []; }
}
const key = (name: NamedKey): InputEvent => ({ type: 'key', key: name });
const commandLine: InputEvent = { type: 'mouse', action: 'down', at: { row: 1, col: 14 } };
const f = (number: number): InputEvent => ({ type: 'function', number });
const modeOf = (path: string): number => statSync(path).mode & 0o777;

/** Every file below the folder, to show that something is nowhere in it. */
function allText(folder: string): string {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
}

describe('AI command', () => {
  it('sends the buffer with unsaved changes and the earlier conversation', async () => {
    const d = new Driver();
    await d.open();
    await d.enter("c 'first' 'CHANGED TEXT'");
    await d.send(commandLine, 'AI what is this?', key('Enter'));
    await d.see(/ Fine\./);
    expect(d.text).toMatch(/===> what is this\?/);
    await d.enter('And now?');
    await d.see(/And now\?[^]*Fine\./);
    expect(requests).toHaveLength(2);
    const [one, two] = requests;
    expect(one?.url).toBe('/v1/responses');
    expect(one?.auth).toBe(`Bearer ${KEY}`);
    expect(one?.body).toMatchObject({ store: false, stream: true, truncation: 'disabled', model: 'gpt-6.2-sol' });
    expect(one?.body.input).toEqual([
      { role: 'user', content: 'File name: a.txt\nText of the file:\nCHANGED TEXT line\nsecond line' }, { role: 'user', content: 'what is this?' },
    ]);
    expect(two?.body.input.slice(1)).toEqual([
      { role: 'user', content: 'what is this?' }, { role: 'assistant', content: 'Fine.' }, { role: 'user', content: 'And now?' },
    ]);
    // Neither folder names nor the key are part of what is sent.
    expect(JSON.stringify(requests.map((r) => r.body))).not.toContain(d.dir);
    expect(JSON.stringify(requests.map((r) => r.body))).not.toContain(KEY);
  });

  it('opens without sending, and F3 goes back to the session as it was', async () => {
    const d = new Driver();
    const path = await d.open();
    await d.enter("c 'first' 'xyz'");
    const before = d.text;
    await d.send(commandLine, 'AI', key('Enter'));
    expect(d.text).toContain('AI - ');
    expect(d.text).toContain('sends the whole');
    await d.enter();
    await d.send(f(3));
    expect(d.text).not.toContain('CONFIRM LEAVE');
    expect(d.text.split('\n').slice(2)).toEqual(before.split('\n').slice(2));
    expect(d.app.hasUnsavedChanges()).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('first line\nsecond line\n');
    expect(requests).toHaveLength(0);
    await d.send(commandLine, 'undo', key('Enter'));
    expect(d.text).toContain('first line');
  });

  it('keeps a delimiter in the question instead of running the rest as a command', async () => {
    expect(splitCommands('save; ai explain; delete all x', ';')).toEqual(['save', 'ai explain; delete all x']);
    expect(splitCommands("AI what's this; or 'that;x'; y", ';')).toEqual(["AI what's this; or 'that;x'; y"]);
    expect(splitCommands('f aid; save', ';')).toEqual(['f aid', 'save']);
    const d = new Driver();
    await d.open();
    await d.enter('AI explain; delete all nx');
    await d.see(/Fine\./);
    expect(requests[0]?.body.input.at(-1)?.content).toBe('explain; delete all nx');
    await d.send(f(3));
    expect(d.text).toContain('second line');
  });

  it('works in browse mode', async () => {
    const d = new Driver();
    await d.open('b.txt', 'browsed\n', true);
    await d.enter('AI q1');
    await d.see(/Fine\./);
    expect(requests[0]?.body.input[0]?.content).toContain('browsed');
    await d.send(f(3));
    expect(d.text).toContain('BROWSE');
  });

  it.skipIf(!existsSync(helper))('works for text without a file', async () => {
    const d = new Driver();
    const macros = join(d.dir, 'macros');
    mkdirSync(macros);
    writeFileSync(join(macros, 'talk.rexx'), "/* REXX */\naddress ISREDIT\n'MACRO'\nsay 'spoken'\n");
    d.state.settings.macroFolders = [macros];
    await d.open();
    await d.enter('talk');
    await d.see(/REXX OUTPUT/);
    const { length } = d.contexts;
    await d.enter('AI q2');
    await d.see(/Fine\./);
    await d.send(f(3));
    await d.enter('AI');
    expect(d.text).toContain('q2');
    expect(d.contexts).toHaveLength(length);
  });

  it.skipIf(!existsSync(helper))('cannot be entered by a macro', async () => {
    const d = new Driver();
    const macros = join(d.dir, 'macros');
    mkdirSync(macros);
    writeFileSync(join(macros, 'sneak.rexx'), "/* REXX */\naddress ISREDIT\n'MACRO'\n'AI tell me'\nsay 'rc' rc\n");
    d.state.settings.macroFolders = [macros];
    await d.open();
    await d.enter('sneak');
    await d.see(/MACRO SNEAK STOPPED/);
    expect(requests).toHaveLength(0);
  });
});

describe('waiting for an answer', () => {
  it('streams it, stays responsive and refuses a second question meanwhile', async () => {
    let more: () => void = () => undefined;
    reply = async (res) => {
      start(res); delta(res, 'Part one');
      await new Promise<void>((done) => { more = done; });
      delta(res, ', part two'); finish(res);
    };
    const d = new Driver();
    await d.open();
    await d.enter('AI go');
    await d.see(/Part one/);
    expect(d.text).toMatch(/WAITING FOR OPENAI \d+ S/);
    expect(d.app.busy).toBe(false);
    await d.enter('next question');
    expect(d.text).toContain('WAIT FOR THE ANSWER');
    expect(d.text).toContain('next question');
    more();
    await d.see(/Part one, part two/);
    expect(d.text).not.toContain('WAITING');
    expect(d.text).toMatch(/ASK AI {2}===> next question/);
    expect(requests).toHaveLength(1);
  });

  for (const [name, stop] of [['Esc', key('Escape')], ['F3', f(3)]] as const) {
    it(`${name} cancels, gives the question back and keeps the panel`, async () => {
      reply = start;
      const d = new Driver();
      await d.open();
      await d.enter('AI slow one');
      await d.see(/WAITING/);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      await d.send(stop);
      await d.see(/REQUEST CANCELLED/);
      expect(d.text).toMatch(/ASK AI {2}===> slow one/);
      expect(d.contexts).toEqual([]);
      await vi.waitFor(() => expect(closed).toBe(1));
      // A long press of F3 ends here. The next press leaves.
      await release();
      await d.send(f(3));
      expect(d.text).toContain('first line');
    });
  }

  it('keeps the first part of an answer that was cut off, and says so', async () => {
    reply = (res) => { start(res); delta(res, 'Half an ans'); res.end(); };
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/\*\*\* Answer interrupted/);
    reply = answer('ok');
    await d.enter('again');
    await d.see(/ ok/);
    expect(requests[1]?.body.input[2]?.content).toBe('Half an ans\n(This answer is incomplete.)');
    reply = (res) => { start(res); delta(res, 'Long'); finish(res, 'response.incomplete', { incomplete_details: { reason: 'max_output_tokens' } }); };
    await d.enter('more');
    await d.see(/length limit of the model/);
  });

  it('=X cancels the request and ends the application', async () => {
    reply = start;
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await d.enter('=x');
    expect(d.exited).toBe(true);
    await vi.waitFor(() => expect(closed).toBe(1));
  });
});

describe('errors', () => {
  const cases: [string, (res: ServerResponse) => void, RegExp, RegExp?][] = [
    ['a wrong key', refuse(401, { code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}` }), /API KEY NOT ACCEPTED/, /=0\.8/],
    ['a rate limit', refuse(429, { code: 'rate_limit_exceeded', message: 'Slow down' }, { 'Retry-After': '7' }), /TOO MANY REQUESTS/, /Wait 7 second/],
    ['an empty balance', refuse(429, { code: 'credit_balance_exhausted', type: 'insufficient_quota', message: 'No credits' }), /NO CREDIT LEFT/],
    ['a spending limit', refuse(429, { code: 'project_spend_limit_exceeded', message: 'Limit' }), /NO CREDIT LEFT/],
    ['an unknown model', refuse(404, { code: 'model_not_found', message: 'The model does not exist' }), /UNKNOWN MODEL/, /gpt-6\.2-sol/],
    ['too much text', refuse(400, { code: 'context_length_exceeded', message: 'Your input exceeds the context window' }), /TOO LARGE/, /nothing was cut off/],
    ['too much text for the rate', refuse(429, { code: 'rate_limit_exceeded', message: 'Request too large for this model' }), /TOO LARGE/],
    ['a failing service', refuse(503, { code: 'server_is_overloaded', message: 'Overloaded' }), /OPENAI HAS A PROBLEM/],
    ['a failure in the stream', (res) => { start(res); finish(res, 'response.failed', { error: { code: 'server_error', message: 'Broke' } }); }, /OPENAI HAS A PROBLEM/, /Broke/],
    ['an error event', (res) => { start(res); event(res, { type: 'error', code: 'rate_limit_exceeded', message: 'Later' }); res.end(); }, /TOO MANY REQUESTS/, /Later/],
    ['a login page of the network', (res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>'); }, /UNEXPECTED REPLY/],
    ['a redirect', (res) => { res.writeHead(307, { Location: '/elsewhere' }); res.end(); }, /NO CONNECTION/],
  ];
  it.each(cases)('explains %s, keeps the question and never shows the key', async (_name, send, short, long) => {
    reply = send;
    const d = new Driver();
    await d.open();
    await d.enter('AI my question');
    await d.see(short);
    if (long) expect(d.text.replace(/\s+/g, ' ')).toMatch(long);
    expect(d.text).toMatch(/ASK AI {2}===> my question/);
    expect(d.text).not.toContain(KEY);
    expect(d.contexts).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('explains a missing key, a bad key file and a network failure', async () => {
    const none = new Driver({ key: '' });
    await none.open();
    await none.enter('AI hello');
    expect(none.text).toContain('NO OPENAI API KEY');
    expect(none.text).toContain('=0.8');
    expect(none.text).toMatch(/===> hello/);
    mkdirSync(join(none.dir, 'ai'), { recursive: true });
    writeFileSync(join(none.dir, 'ai/openapi.key'), 'two secret words\nand lines');
    await none.enter();
    expect(none.text).toContain('API KEY FILE NOT VALID');
    expect(none.text).not.toContain('secret');
    const off = new Driver({ baseUrl: 'http://127.0.0.1:1/v1' });
    await off.open();
    await off.enter('AI hello');
    await off.see(/NO CONNECTION TO OPENAI/);
    expect(requests).toHaveLength(0);
  });

  it('does not send its own key', async () => {
    const d = new Driver();
    await d.open('k.txt', `x ${KEY} y\n`);
    await d.enter('AI hello');
    await d.see(/TEXT CONTAINS THE API KEY/);
    expect(requests).toHaveLength(0);
  });

  it('refuses text that no model takes', async () => {
    const d = new Driver();
    await d.open('big.txt', `${'x'.repeat(99)}\n`.repeat(101_000));
    await d.enter('AI hello');
    await d.see(/TOO LARGE/);
    expect(requests).toHaveLength(0);
  });
});

describe('conversations', () => {
  it('survive a restart, hold no file text, and are private', async () => {
    const d = new Driver();
    await d.open('a.txt', 'unmistakable content\n');
    await d.enter('AI remember me');
    await d.see(/Fine\./);
    const [name = ''] = d.contexts;
    expect(d.contexts).toHaveLength(1);
    expect(name).toMatch(/^a\.txt\.[0-9a-f]{12}\.json$/);
    const file = join(d.dir, 'ai/context', name);
    expect(readFileSync(file, 'utf8')).not.toContain('unmistakable');
    if (posix) {
      expect(modeOf(file)).toBe(0o600);
      expect(modeOf(join(d.dir, 'ai/context'))).toBe(0o700);
      expect(modeOf(join(d.dir, 'ai'))).toBe(0o700);
    }
    const next = new Driver({ dir: d.dir });
    await next.open('a.txt');
    await next.enter('AI');
    expect(next.text).toMatch(/===> remember me\n Fine\./);
    expect(requests).toHaveLength(1);
    await next.send(f(12));
    expect(next.text).toMatch(/ASK AI {2}===> remember me/);
  });

  it('are separate for files with the same name, and shared through a link', () => {
    const dir = mkdtempSync(join(root, 'c-'));
    const store = new AiStore(join(dir, 'ai'), '');
    for (const n of ['one', 'two']) { mkdirSync(join(dir, n)); store.conversation(join(dir, n, 'x.c')).add({ question: n, answer: n }); }
    expect(store.conversation(join(dir, 'one/x.c')).load().turns.map((t) => t.question)).toEqual(['one']);
    if (posix) {
      symlinkSync(join(dir, 'two'), join(dir, 'link'));
      expect(store.conversation(join(dir, 'link/x.c')).load().turns.map((t) => t.question)).toEqual(['two']);
      // The file and its folder appear later; the conversation stays with them.
      store.conversation(join(dir, 'link/new/y.c')).add({ question: 'early', answer: '' });
      mkdirSync(join(dir, 'two/new'));
      writeFileSync(join(dir, 'two/new/y.c'), '');
      expect(store.conversation(join(dir, 'two/new/y.c')).load().turns).toHaveLength(1);
    }
    // Any name gives a file name that every system takes.
    store.conversation(join(dir, `${'漢/:*?"<>|\n'.replace('/', '')}${'é'.repeat(100)}`)).add({ question: 'q', answer: 'a' });
    expect(readdirSync(join(dir, 'ai/context')).filter((n) => /[:*?"<>|\n]/.test(n))).toEqual([]);
  });

  it('keep the answers that two panels add to the same file', () => {
    const store = new AiStore(mkdtempSync(join(root, 'p-')), '');
    const [a, b] = [store.conversation('/x/y'), store.conversation('/x/y')];
    a.load(); b.load();
    a.add({ question: '1', answer: '1' }); b.add({ question: '2', answer: '2' });
    expect(a.load().turns.map((t) => t.question)).toEqual(['1', '2']);
  });

  it('CLEAR forgets only this file, from either field', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/Fine\./);
    d.store.conversation(join(d.dir, 'other')).add({ question: 'o', answer: 'o' });
    await d.enter('clear');
    expect(d.text).toContain('CONVERSATION DELETED');
    expect(d.contexts).toHaveLength(1);
    expect(requests).toHaveLength(1);
    await d.enter('q2');
    await d.see(/Fine\./);
    expect(requests[1]?.body.input).toHaveLength(2);
    await d.send(key('Tab'), 'CLEAR', key('Enter'));
    expect(d.contexts).toHaveLength(1);
  });

  it('keep a damaged file under another name', async () => {
    for (const bad of ['{"turns": [', '[]', '{"turns":[{"question":1}]}']) {
      const d = new Driver();
      const path = await d.open();
      d.store.conversation(path).add({ question: 'x', answer: 'y' });
      writeFileSync(join(d.dir, 'ai/context', d.contexts[0] ?? ''), bad);
      await d.enter('AI go on');
      await d.see(/Fine\./);
      const kept = d.contexts.filter((n) => n.endsWith('.bad'));
      expect(kept).toHaveLength(1);
      expect(readFileSync(join(d.dir, 'ai/context', kept[0] ?? ''), 'utf8')).toBe(bad);
      expect(d.contexts).toHaveLength(2);
    }
  });

  it.skipIf(!posix || process.getuid?.() === 0)('go on in memory when the folder cannot be written', async () => {
    const d = new Driver();
    const path = await d.open();
    d.store.conversation(path).add({ question: 'old', answer: 'old' });
    chmodSync(join(d.dir, 'ai/context'), 0o500);
    try {
      await d.enter('AI q');
      await d.see(/CONVERSATION NOT SAVED/);
      await d.enter('second');
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]?.body.input.map((m) => m.content).slice(1)).toEqual(['old', 'old', 'q', 'Fine.', 'second']);
      await d.see(/second[^]*Fine/);
    } finally {
      chmodSync(join(d.dir, 'ai/context'), 0o700);
    }
  });
});

describe('AI panel', () => {
  it('wraps, scrolls and follows a new size', async () => {
    reply = answer(Array.from({ length: 60 }, (_, i) => `Line ${i} ${'word '.repeat(20)}漢字漢字`).join('\n'));
    const d = new Driver();
    await d.open();
    await d.enter('AI many lines');
    await d.see(/Line 0 /);
    expect(d.text).toMatch(/===> many lines/);
    expect(d.text).toContain('MORE:  +');
    await d.send(f(8));
    expect(d.text).not.toContain('many lines');
    expect(d.text).toContain('MORE: -+');
    const first = /Line (\d+)/.exec(d.text.split('\n')[5] ?? '')?.[1];
    for (const [rows, cols] of [[40, 132], [16, 60], [24, 80]] as const) {
      d.app.resize(rows, cols);
      const frame = d.app.render();
      for (const row of frame.lines) expect(row.flatMap(runCells)).toHaveLength(cols);
      if (first) expect(frameText(frame)[5]).toContain(`Line ${first}`);
    }
    await d.send(key('Tab'), 'down max', key('Enter'));
    expect(d.text).toContain('Line 59');
    await d.send(key('PageUp'));
    expect(d.text).not.toContain('Line 59');
    await d.send(key('Tab'), 'up max', key('Enter'));
    expect(d.text).toContain('many lines');
    await d.send({ type: 'wheel', lines: 3 });
    expect(d.text).not.toContain('many lines');
  });

  it('works in a low part of a split screen while the other part is used', async () => {
    let more: () => void = () => undefined;
    reply = async (res) => { start(res); await new Promise<void>((done) => { more = done; }); delta(res, 'Late answer'); finish(res); };
    const d = new Driver();
    d.app.resize(16, 80);
    await d.open();
    await d.enter('AI q');
    await d.see(/WAITING/);
    await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, 'split', key('Enter'));
    await d.send(f(9));
    await d.send(f(9));
    await d.enter('0');
    expect(d.text).toContain('ISPF PARAMETER OPTIONS');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    more();
    await sleep(100);
    await d.send(f(9));
    expect(d.text).toContain('Late answer');
  });

  it('copies the last answer', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/Fine\./);
    await d.send(key('Tab'), 'copy', key('Enter'));
    expect(d.clip).toBe('Fine.');
    expect(requests).toHaveLength(1);
  });

  it('takes a paste of several lines and refuses one that is too long aloud', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI');
    await d.send({ type: 'paste', text: 'one\ntwo' }, key('Enter'));
    await d.see(/Fine\./);
    expect(requests[0]?.body.input.at(-1)?.content).toBe('one two');
    await d.send({ type: 'paste', text: 'x'.repeat(9000) });
    expect(d.text).toContain('QUESTION TOO LONG');
  });

  it('never lets an answer control the terminal', async () => {
    reply = answer('A\u001b[31mred\u001b[0m \u001b]0;title\u0007B\u0000\u0007\u009bC\u202eD\r\nE\tF');
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/Ared/);
    const file = readFileSync(join(d.dir, 'ai/context', d.contexts[0] ?? ''), 'utf8');
    for (const text of [d.text, file]) expect(text).not.toMatch(/(?!\n)[\p{Cc}\u202e]/u);
    expect(file).toContain('"Ared BCD\\nE\\tF"');
    expect(cleanAnswer('a\u001b]unfinished\nb\ud800')).toBe('a\nb�');
  });

  it('reads events however the network cuts them', async () => {
    reply = async (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const bytes = Buffer.from(`: comment\r\nevent: x\r\ndata: {"type":"response.output_text.delta",\r\ndata: "output_index":0,"delta":"漢字 é"}\r\n\r\ndata: nonsense\n\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"next"}\n\ndata: {"type":"response.completed"}\n\n`);
      for (const b of bytes) { res.write(Buffer.from([b])); await new Promise((r) => { setImmediate(r); }); }
      res.end();
    };
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/漢字 é\n\n next/);
  });

  it('breaks lines at blanks by screen columns', () => {
    expect(wrapLine('the quick brown fox', 10)).toEqual(['the quick', 'brown fox']);
    expect(wrapLine('abcdefghijkl', 5)).toEqual(['abcde', 'fghij', 'kl']);
    expect(wrapLine('    indented text here', 12)).toEqual(['    indented', 'text here']);
    expect(wrapLine('漢字漢字', 5)).toEqual(['漢字', '漢字']);
    expect(wrapLine('', 5)).toEqual(['']);
    expect(wrapLine('漢', 1)).toEqual(['漢']);
    for (let width = 2; width < 30; width++) {
      const text = 'a 漢字 word 👨‍👩‍👧 and étude-longer-than-most';
      const rows = wrapLine(text, width);
      for (const r of rows) expect(textColumns(r)).toBeLessThanOrEqual(width);
      expect(rows.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
    }
  });
});

describe('AI settings', () => {
  async function settings(d: Driver): Promise<void> { d.app.start(); await d.enter('=0.8'); }

  it('stores, shows the end of, replaces and deletes the key', async () => {
    const d = new Driver({ key: '' });
    d.app.start();
    await d.enter('0');
    expect(d.text).toMatch(/8 {2}AI {10}- Specify AI settings/);
    await d.enter('8');
    expect(d.text).toContain('AI SETTINGS');
    expect(d.text).toContain('No key is stored');
    expect(d.text).toMatch(/sends the whole text/);
    const shown = await d.send(KEY);
    expect(shown).not.toContain(KEY);
    expect(shown).toContain('*'.repeat(KEY.length));
    await d.enter();
    expect(d.text).toContain('KEY IS VALID AND SAVED');
    expect(checks).toEqual([`/v1/models/gpt-6.2-sol Bearer ${KEY}`]);
    expect(requests).toEqual([]);
    expect(d.text).toContain('A key is stored (ends in AAAA)');
    const file = join(d.dir, 'ai/openapi.key');
    expect(d.text).toContain('ai/openapi.key');
    expect(readFileSync(file, 'utf8').trim()).toBe(KEY);
    expect(readdirSync(join(d.dir, 'ai'))).toEqual(['openapi.key']);
    if (posix) expect(modeOf(file)).toBe(0o600);
    await d.enter(); // A blank field keeps it.
    expect(d.store.key()?.value).toBe(KEY);
    await d.enter(OTHER_KEY);
    expect(d.text).toContain('ends in BBBB');
    await d.send(key('Tab'), 'yes', key('Enter'));
    expect(d.text).toContain('KEY DELETED');
    expect(existsSync(file)).toBe(false);
    d.app.flushRecovery();
    expect(allText(join(d.dir, 'state'))).not.toContain('fake-key');
  });

  it('does not save a key that OpenAI refuses, and keeps the old one', async () => {
    const d = new Driver();
    modelReply = refuse(401, { message: `Incorrect API key provided: ${OTHER_KEY}`, code: 'invalid_api_key' });
    await settings(d);
    await d.enter(OTHER_KEY);
    expect(d.text).toContain('OPENAI API KEY NOT VALID');
    expect(await d.send(f(1))).toMatch(/Not saved: OpenAI does not accept this key\. Is it mistyped, or deleted\?/);
    expect(d.text).not.toContain(OTHER_KEY);
    expect(d.store.key()?.value).toBe(KEY);
  });

  it('tells when OpenAI cannot be reached, and saves the key unchecked', async () => {
    const d = new Driver({ key: '', baseUrl: 'http://127.0.0.1:1/v1' });
    await settings(d);
    await d.enter(KEY);
    expect(d.text).toContain('OPENAI SERVER NOT REACHABLE');
    expect(await d.send(f(1))).toMatch(/saved but not\s+checked/);
    expect(d.store.key()?.value).toBe(KEY);
  });

  it('gives up on a server that never answers', async () => {
    modelReply = () => undefined;
    const { accepted, problem } = await checkKey(KEY, 'm', baseUrl, 50);
    expect(accepted).toBeUndefined();
    expect(problem?.short).toBe('OpenAI server not reachable');
  });

  it('tells other problems apart from a wrong key', async () => {
    const check = () => checkKey(KEY, 'a/b', baseUrl);
    modelReply = refuse(404, { message: 'no such model', code: 'model_not_found' });
    expect(await check()).toMatchObject({ accepted: true, problem: { short: 'Unknown model' } });
    expect(checks[0]).toContain('/v1/models/a%2Fb ');
    modelReply = refuse(403, { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' });
    expect(await check()).toEqual({ accepted: true });
    modelReply = refuse(500, { message: 'oops' });
    expect(await check()).toMatchObject({ problem: { short: 'OpenAI has a problem' } });
    modelReply = (res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>log in</html>'); };
    expect(await check()).toMatchObject({ problem: { short: 'OpenAI server not reachable' } });
  });

  it('refuses what is no key without repeating it', async () => {
    const d = new Driver({ key: '' });
    await settings(d);
    await d.enter('bad key with blanks and more');
    expect(d.text).toContain('INVALID API KEY');
    expect(d.text).not.toContain('bad key');
    await d.send(key('BackTab'), KEY, key('Enter'));
    expect(d.text).toContain('INVALID COMMAND');
    expect(d.text.split('\n').filter((l) => !l.includes('COMMAND ===>')).join('\n')).not.toContain(KEY);
    expect(existsSync(join(d.dir, 'ai/openapi.key'))).toBe(false);
  });

  it('uses OPENAI_API_KEY only without a stored key, and says so', async () => {
    const d = new Driver({ key: '', environmentKey: OTHER_KEY });
    await settings(d);
    expect(d.text).toContain('OPENAI_API_KEY is used (ends in BBBB)');
    expect(d.text).not.toContain(OTHER_KEY);
    await d.open();
    await d.enter('AI q');
    await d.see(/Fine\./);
    d.store.saveKey(KEY);
    await d.enter('q2');
    await vi.waitFor(() => expect(requests.map((r) => r.auth)).toEqual([`Bearer ${OTHER_KEY}`, `Bearer ${KEY}`]));
  });

  it('keeps the model, and a blank one is the default', async () => {
    const d = new Driver();
    await settings(d);
    await d.send(key('Tab'), key('Tab'), key('EraseEof'), 'gpt-other', key('Enter'));
    expect(d.text).toContain('SETTINGS SAVED');
    expect(new StateStore(d.state.folder).settings.aiModel).toBe('gpt-other');
    await d.open();
    await d.enter('AI q');
    await d.see(/MODEL gpt-other/);
    await vi.waitFor(() => expect(requests[0]?.body.model).toBe('gpt-other'));
    await d.see(/Fine\./);
    await d.send(key('Tab'), 'settings', key('Enter'));
    expect(d.text).toContain('AI SETTINGS');
    await d.send(key('Tab'), key('Tab'), key('EraseEof'), key('Enter'));
    expect(d.text).toContain('gpt-6.2-sol');
    expect(d.state.settings.aiModel).toBe('');
    await d.send(f(3));
    expect(d.text).toMatch(/===> q\n/);
  });

  it('takes a key file that was made by hand and makes it private', () => {
    const folder = mkdtempSync(join(root, 'k-'));
    writeFileSync(join(folder, 'openapi.key'), `﻿  ${KEY} \r\n\n`, { mode: 0o644 });
    chmodSync(join(folder, 'openapi.key'), 0o644);
    expect(new AiStore(folder, '').key()).toEqual({ value: KEY, source: 'file' });
    if (posix) expect(modeOf(join(folder, 'openapi.key'))).toBe(0o600);
  });

  it('keeps the stored key out of the environment of other programs', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/Fine\./);
    expect(JSON.stringify(programEnvironment())).not.toContain(KEY);
  });

  it('uses ~/.config/ispf only for the normal state folder', () => {
    vi.stubEnv('ISPF_HOME', '');
    expect(aiFolder(stateFolder())).toBe(join(homedir(), '.config', 'ispf'));
    expect(aiFolder('/somewhere/else')).toBe('/somewhere/else');
    vi.stubEnv('ISPF_HOME', '/own');
    expect(aiFolder(stateFolder())).toBe(resolve('/own'));
  });
});

describe('keys and commands in the wrong place', () => {
  const settings = async (d: Driver): Promise<void> => { d.app.start(); await d.enter('=0.8'); };
  const paste = (text: string): InputEvent => ({ type: 'paste', text });

  it('a refused key leaves an empty field, and a paste replaces what is there', async () => {
    const d = new Driver({ key: '' });
    await settings(d);
    await d.send(paste('too short'), key('Enter'));
    expect(d.text).toContain('INVALID API KEY');
    expect(d.text).not.toContain('***');
    modelReply = refuse(401, { code: 'invalid_api_key', message: 'no' });
    await d.send(paste(OTHER_KEY), key('Enter'));
    expect(d.text).toContain('OPENAI API KEY NOT VALID');
    expect(d.text).not.toContain('***');
    modelReply = (res) => { res.writeHead(200); res.end('{}'); };
    // Typed over a longer key, or pasted twice, the fields would hold a mixture that nobody can see.
    await d.send('something-longer-than-the-key-itself', paste(`\r\n \n  ${KEY} \nmore`), key('Enter'));
    expect(d.text).toContain('KEY IS VALID AND SAVED');
    expect(d.store.key()?.value).toBe(KEY);
  });

  it('a line of a shell profile is refused with a reason', async () => {
    for (const line of [`export OPENAI_API_KEY=${KEY}`, `OPENAI_API_KEY=${KEY}`, `set KEY = "${KEY}"`]) {
      const d = new Driver({ key: '' });
      await settings(d);
      await d.send(paste(line), key('Enter'));
      expect(d.text).toContain('ENTER ONLY THE KEY');
      expect(await d.send(f(1))).toMatch(/Leave out the name/);
      expect(checks).toEqual([]);
      mkdirSync(join(d.dir, 'ai'), { recursive: true });
      writeFileSync(d.store.keyPath, line);
      expect(() => d.store.key()).toThrow(/key file not valid/i);
    }
  });

  it('a key in another field of 0.8 is neither saved nor shown', async () => {
    const d = new Driver({ key: '' });
    await settings(d);
    await d.send(key('Tab'), key('Tab'), key('EraseEof'), paste(STRAY_KEY), key('Enter'));
    expect(d.text).toContain('API KEY IN THE WRONG FIELD');
    expect(d.text).toContain('gpt-6.2-sol');
    expect(d.text).not.toContain('sk-');
    expect(d.state.settings.aiModel).toBe('');
    await d.send(commandLine, STRAY_KEY, key('Enter'));
    expect(d.text).toContain('INVALID COMMAND');
    expect(d.text).not.toContain('sk-');
    expect(checks).toEqual([]);
  });

  it('a key as a question is not sent, stored or brought back', async () => {
    const d = new Driver();
    await d.open();
    await d.enter(`AI ${STRAY_KEY}`);
    const refused = async (): Promise<void> => {
      expect(d.text).toContain('API KEY IN THE WRONG PLACE');
      expect(d.text).not.toContain('sk-');
      await d.send(f(12));
      expect(d.text).not.toContain('sk-');
    };
    await refused();
    await d.enter(`is ${STRAY_KEY} right?`);
    await refused();
    await d.send(commandLine, STRAY_KEY, key('Enter'));
    await refused();
    await d.send(f(3));
    expect(d.text).toContain('first line');
    await d.send(f(12));
    expect(d.text).not.toContain('sk-');
    expect(requests).toEqual([]);
    expect(allText(d.dir)).not.toContain(STRAY_KEY);
  });

  it('panel commands work in the question field and are never sent', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI q');
    await d.see(/Fine\./);
    await d.enter('copy');
    expect(d.clip).toBe('Fine.');
    for (const c of ['down max', 'UP 3', 'up', 'down m']) await d.enter(c);
    await d.enter('Settings');
    expect(d.text).toContain('AI SETTINGS');
    await d.send(f(3));
    await d.enter('help');
    expect(d.text).toContain('TUTORIAL - QUESTIONS TO THE AI');
    await d.send(f(3));
    await d.enter('swap list');
    expect(d.text).toContain('ISPF TASK LIST');
    await d.send(f(3));
    await d.enter('cancel');
    expect(d.text).toContain('first line');
    await d.enter('AI');
    await d.enter('return');
    expect(d.text).not.toContain('ASK AI');
    expect(requests).toHaveLength(1);
    const e = new Driver();
    await e.open();
    await e.enter('AI copy this how?');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
  });

  it('a new question replaces one that came back, unless the user edits that', async () => {
    reply = refuse(503, {});
    const d = new Driver();
    await d.open();
    await d.enter('AI old question');
    await d.see(/OPENAI HAS A PROBLEM/);
    // SETTINGS in its place does not lose it.
    await d.enter('settings');
    expect(d.text).toContain('AI SETTINGS');
    await d.send(f(3));
    expect(d.text).toMatch(/ASK AI {2}===> old question/);
    await d.send('new');
    expect(d.text).toMatch(/ASK AI {2}===> new\n/);
    await d.enter();
    await d.see(/OPENAI HAS A PROBLEM/);
    await d.send(key('End'), ' one');
    expect(d.text).toMatch(/ASK AI {2}===> new one/);
    await d.enter();
    await d.see(/OPENAI HAS A PROBLEM/);
    await d.send(paste('pasted'));
    expect(d.text).toMatch(/ASK AI {2}===> pasted\n/);
  });
});

describe('AI among the edit commands', () => {
  it('can be turned off or replaced with DEFINE', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('define ai disabled');
    await d.enter('AI send it');
    expect(d.text).toContain('COMMAND DISABLED');
    await d.send(commandLine, key('EraseEof'));
    await d.enter('builtin ai yes');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await d.see(/Fine\./);
    const e = new Driver();
    await e.open();
    await e.enter('define ai macro');
    await e.enter('AI send it');
    expect(e.text).not.toContain('ASK AI');
    expect(requests).toHaveLength(1);
  });

  it('is told apart from longer names, and must be last', async () => {
    expect(splitCommands('AI ; SAVE', ';')).toEqual(['AI', 'SAVE']);
    const first = async (line: string): Promise<string> => { const d = new Driver(); await d.open(); await d.enter(line); return d.text.split('\n')[0] ?? ''; };
    expect(await first('AI ; SAVE')).toContain('AI MUST BE LAST');
    expect(await first('AI;SAVE')).toContain('AI MUST BE LAST');
    expect(await first('SWAP;SAVE')).toContain('SWAP MUST BE LAST');
    for (const name of ['AI-FIX', 'AI#X', 'SPLIT-IT', 'START@1']) expect(await first(`${name};SAVE`), name).toContain('INVALID COMMAND');
    expect(requests).toEqual([]);
  });
});

describe('conversations and other editors', () => {
  it('the warning about a damaged one stays while a question is answered', async () => {
    let more: () => void = () => undefined;
    reply = async (res) => { start(res); await new Promise<void>((done) => { more = done; }); delta(res, 'Done.'); finish(res); };
    const d = new Driver();
    const path = await d.open();
    d.store.conversation(path).add({ question: 'x', answer: 'y' });
    writeFileSync(join(d.dir, 'ai/context', d.contexts[0] ?? ''), 'bad');
    await d.enter('AI go on');
    await d.see(/WAITING/);
    const told = (): void => { expect(d.text).toContain('CONVERSATION WAS DAMAGED'); expect(d.text.replace(/\s+/g, ' ')).toContain('The damaged file was kept as'); };
    told();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    more();
    await d.see(/Done\./);
    told();
  });

  it('keeps every answer when several editors write at the same time', async () => {
    const dir = mkdtempSync(join(root, 'race-'));
    const script = join(dir, 'race.mjs');
    await build({
      stdin: {
        contents: `import { AiStore } from './packages/panels/src/aistore.ts';
          const c = new AiStore(process.argv[2], '').conversation('/x/y');
          for (let i = 0; i < 40; i++) { c.add({ question: process.argv[3] + i, answer: 'x'.repeat(5000) }); await new Promise((r) => setTimeout(r, Math.random() * 4)); }`,
        resolveDir: resolve('.'), loader: 'ts',
      },
      outfile: script, bundle: true, platform: 'node', format: 'esm',
    });
    const codes = await Promise.all(['a', 'b', 'c'].map((tag) => new Promise((done) => { spawn(process.execPath, [script, dir, tag], { stdio: 'inherit' }).on('close', done); })));
    expect(codes).toEqual([0, 0, 0]);
    const { turns } = new AiStore(dir, '').conversation('/x/y').load();
    expect(new Set(turns.map((t) => t.question)).size).toBe(120);
    expect(readdirSync(join(dir, 'context'))).toHaveLength(1);
  });

  it('takes over the lock of an editor that ended', () => {
    const dir = mkdtempSync(join(root, 'lock-'));
    const c = new AiStore(dir, '').conversation('/x/y');
    c.add({ question: '1', answer: '1' });
    const [name = ''] = readdirSync(join(dir, 'context'));
    writeFileSync(join(dir, 'context', `${name}.lock`), 'gone');
    c.add({ question: '2', answer: '2' });
    expect(c.load().turns).toHaveLength(2);
    expect(readdirSync(join(dir, 'context'))).toEqual([name]);
  });

  it.skipIf(!posix || process.getuid?.() === 0)('an answer that could not be saved joins those of others later', () => {
    const dir = mkdtempSync(join(root, 'late-'));
    const [a, b] = [0, 1].map(() => new AiStore(dir, '').conversation('/x/y'));
    if (!a || !b) return;
    a.add({ question: '1', answer: '' });
    chmodSync(join(dir, 'context'), 0o500);
    expect(() => a.add({ question: '2', answer: '' })).toThrow();
    chmodSync(join(dir, 'context'), 0o700);
    b.add({ question: '3', answer: '' });
    expect(a.load().turns.map((t) => t.question)).toEqual(['1', '3', '2']);
    a.add({ question: '4', answer: '' });
    expect(b.load().turns.map((t) => t.question)).toEqual(['1', '3', '2', '4']);
  });
});

describe('a service that misbehaves', () => {
  const ask = (stall: number): ReturnType<typeof askAi> => askAi({
    key: KEY, model: 'm', baseUrl, fileName: 'f', text: '', turns: [], question: 'q', signal: new AbortController().signal, onText: () => undefined, stall,
  });

  it('is given up when it is silent, before or during the answer', async () => {
    reply = () => undefined;
    await expect(ask(60)).rejects.toMatchObject({ short: 'No answer from OpenAI' });
    reply = start;
    await expect(ask(60)).rejects.toMatchObject({ short: 'No answer from OpenAI' });
    // A slow answer is not a silent one.
    reply = async (res) => { start(res); for (let i = 0; i < 12; i++) { await sleep(25); delta(res, 'x'); } finish(res); };
    await expect(ask(200)).resolves.toEqual({ calls: [] });
  });

  it('cannot send an endless error', async () => {
    let sent = 0;
    const endless = async (res: ServerResponse): Promise<void> => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      for (sent = 0; sent < 400 && !res.destroyed; sent++) { res.write('x'.repeat(100_000)); await sleep(1); }
      res.end();
    };
    reply = endless;
    await expect(ask(5000)).rejects.toMatchObject({ short: 'OpenAI has a problem' });
    await sleep(50);
    expect(sent).toBeLessThan(200);
    modelReply = (res) => void endless(res);
    expect(await checkKey(KEY, 'm', baseUrl)).toMatchObject({ problem: {} });
    await sleep(50);
    expect(sent).toBeLessThan(200);
  });

  it('counts as work when the window closes', async () => {
    reply = start;
    const d = new Driver();
    await d.open();
    expect(d.app.commandRunning).toBe(false);
    await d.enter('AI q');
    expect(d.app.commandRunning).toBe(true);
    await d.send(f(3));
    await d.see(/CANCELLED/);
    expect(d.app.commandRunning).toBe(false);
  });
});

describe('changes that the AI proposes', () => {
  const call = (res: ServerResponse, args: string, name = 'propose_edits'): void => event(res, { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc', call_id: 'c', name, arguments: args } });
  const args = (edits: readonly (readonly [string, string])[], summary = 'Better words'): string => JSON.stringify({ summary, edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })) });
  const propose = (...edits: (readonly [string, string])[]) => (res: ServerResponse): void => { start(res); delta(res, 'I changed it.'); call(res, args(edits)); finish(res); };
  const OFFER = /F5=Take into code {2}F3=Don't accept into code/;
  /** Long enough for someone to have looked at the proposal. */
  const look = (): Promise<void> => pass(420);
  const context = (d: Driver): { turns: { answer: string; note?: string; raw?: string; proposal?: { taken: boolean; problem?: string } }[] } =>
    JSON.parse(readFileSync(join(d.dir, 'ai/context', d.contexts[0] ?? ''), 'utf8')) as ReturnType<typeof context>;
  async function offered(d: Driver, ...edits: (readonly [string, string])[]): Promise<string> {
    reply = propose(...edits);
    const path = await d.open();
    await d.enter('AI change it');
    await d.see(OFFER);
    return path;
  }

  it('show removed and added lines, and F5 takes them as one step without saving', async () => {
    const d = new Driver();
    const path = await offered(d, ['first', 'FIRST'], ['second line', 'second line\nthird line']);
    expect(requests[0]?.body).toMatchObject({ parallel_tool_calls: false, tools: [{ type: 'function', name: 'propose_edits', strict: true }] });
    expect(d.text).toContain('I changed it.');
    expect(d.text).toContain('PROPOSED CHANGES (1 changed, 1 inserted, 0 deleted): Better words');
    expect(d.text).toContain(' 000001 - first line');
    expect(d.text).toContain(' 000001 + FIRST line');
    expect(d.text).toContain(' 000003 + third line');
    expect(d.text).not.toContain('- second line');
    expect(d.text).not.toContain('ASK AI');
    expect(d.app.hasUnsavedChanges()).toBe(false);
    await look();
    await d.send(f(5));
    expect(d.text).toContain('EDIT ----');
    expect(d.text).toContain('2 LINES CHANGED');
    expect(d.text).toContain('==CHG> FIRST line');
    expect(d.text).toContain('==CHG> third line');
    expect(readFileSync(path, 'utf8')).toBe('first line\nsecond line\n');
    expect(d.app.hasUnsavedChanges()).toBe(true);
    expect(context(d).turns[0]?.proposal?.taken).toBe(true);
    await d.send(commandLine, 'undo', key('Enter'));
    expect(d.text).toContain('000001 first line');
    expect(d.text).not.toContain('third line');
    expect(d.app.hasUnsavedChanges()).toBe(false);
  });

  for (const [name, no] of [['F3', f(3)], ['Esc', key('Escape')]] as const) {
    it(`${name} rejects them and stays in the panel; the next F3 leaves`, async () => {
      const d = new Driver();
      await offered(d, ['first', 'FIRST']);
      await look();
      await d.send(no);
      expect(d.text).toContain('NOT TAKEN INTO THE CODE');
      expect(d.text).toMatch(/ASK AI {2}===>/);
      expect(d.text).toContain('I changed it.');
      expect(d.app.hasUnsavedChanges()).toBe(false);
      await d.send(f(5));
      expect(d.app.hasUnsavedChanges()).toBe(false);
      await d.send(f(3));
      expect(d.text).toContain('000001 first line');
    });
  }

  it('F5 and F3 keep their meaning when the user has other keys, and other keys only tell what to do', async () => {
    const d = new Driver();
    d.state.settings.keys = { 3: 'DOWN', 5: 'END', 9: 'END' };
    await offered(d, ['first', 'FIRST']);
    await look();
    const below = (): string => d.text.split('\n').slice(1).join('\n');
    const before = below();
    for (const events of [['yes'], [key('Enter')], [f(9)], [f(2)], [f(17)], [f(1)], [f(12)], [key('Tab')], [key('Delete')], [{ type: 'paste', text: 'x' }], ['=X', key('Enter')]] as const) {
      await d.send(...events);
      expect(d.text).toContain('FIRST PRESS F5 OR F3');
      expect(below()).toBe(before);
      // It goes away with the next key that does something here.
      await d.send(key('Down'), key('Up'));
      expect(d.text).not.toContain('FIRST PRESS F5 OR F3');
    }
    expect(d.exited).toBe(false);
    await d.send(f(5));
    expect(d.text).toContain('==CHG> FIRST line');
    const e = new Driver();
    e.state.settings.keys = { 3: 'DOWN' };
    await offered(e, ['first', 'FIRST']);
    await look();
    await e.send(f(3));
    expect(e.text).toContain('NOT TAKEN INTO THE CODE');
  });

  it('keys from before the proposal was shown do not answer it', async () => {
    const d = new Driver();
    reply = propose(['first', 'FIRST']);
    await d.open();
    d.app.handle({ type: 'text', text: 'AI change it' });
    d.app.handle(key('Enter'));
    // Nothing is drawn while these come.
    await vi.waitFor(() => expect(d.contexts).toHaveLength(1));
    d.app.handle(f(5)); d.app.handle(f(3)); d.app.handle(key('Escape'));
    await d.idle();
    expect(d.text).toMatch(OFFER);
    // Pressed at the moment when it appears.
    await d.send(f(5));
    expect(d.text).toContain('PRESS F5 AGAIN');
    expect(d.text).toMatch(OFFER);
    expect(d.app.hasUnsavedChanges()).toBe(false);
    await release();
    await d.send(f(5));
    expect(d.text).toContain('==CHG> FIRST line');
  });

  it('scroll when they are long', async () => {
    const d = new Driver();
    await offered(d, ['first line', Array.from({ length: 60 }, (_, i) => `new ${i}`).join('\n')]);
    await look();
    expect(d.text).toContain('MORE:');
    await d.send(f(8), f(8), f(8), f(8));
    expect(d.text).toContain('+ new 59');
    expect(d.text).toMatch(OFFER);
    await d.send(key('PageUp'), key('PageUp'), key('PageUp'), key('PageUp'));
    await d.send(key('Down'), { type: 'wheel', lines: 2 });
    d.app.resize(16, 60);
    expect(d.text).toMatch(OFFER);
    for (const row of d.app.render().lines) expect(row.flatMap(runCells)).toHaveLength(60);
    await d.send(f(5));
    expect(d.text).toContain('60 LINES CHANGED');
  });

  it('are refused when the file no longer fits, and shown again when the lines are others', async () => {
    const d = new Driver();
    await offered(d, ['first', 'FIRST']);
    await look();
    const edit = (d.app as unknown as { stack: { session?: { execute(c: string): Promise<number> } }[] }).stack[0]?.session;
    await edit?.execute("CHANGE 'line' 'row' ALL");
    await d.send(f(5));
    expect(d.text).toContain('FILE CHANGED: LOOK AGAIN');
    expect(d.text).toContain('+ FIRST row');
    await edit?.execute("CHANGE 'second' 'first'");
    await release();
    await d.send(f(5));
    expect(d.text).toContain('PROPOSAL IS NOT CLEAR');
    expect(d.text.replace(/\s+/g, ' ')).toContain('occurs more than once in the file. Nothing was changed.');
    expect(d.text).toMatch(/ASK AI {2}===>/);
    expect(context(d).turns[0]?.proposal).toMatchObject({ taken: false, problem: expect.stringContaining('more than once') as unknown });
    await d.send(f(3));
    expect(d.text).toContain('first row');
    expect(d.text).not.toContain('FIRST');
  });

  it('cannot be taken when they do not fit at once or have control characters', async () => {
    for (const [edits, why] of [[[['nowhere', 'x']], 'is not in the file'], [[['line', 'x']], 'more than once'], [[['first', 'a\u001b[2Jb']], 'control characters'], [[['first', 'first']], 'exactly this text'], [[], 'no edits']] as const) {
      const d = new Driver();
      reply = propose(...edits);
      await d.open();
      await d.enter('AI change it');
      await d.see(/PROPOSAL CANNOT BE TAKEN/);
      expect(d.text.replace(/\s+/g, ' ')).toContain(why);
      expect(d.text).not.toMatch(OFFER);
      expect(d.text).not.toMatch(/(?!\n)\p{Cc}/u);
      await look();
      await d.send(f(5));
      expect(d.app.hasUnsavedChanges()).toBe(false);
    }
  });

  it('in a wrong form are shown, but never sent back as text of the AI', async () => {
    const two = [args([['first', 'ONE']]), args([['second', 'TWO']])];
    for (const bad of [['{"edits": "all of it"}'], ['not json at all'], two]) {
      const d = new Driver();
      reply = (res) => { start(res); delta(res, 'Here it is.'); for (const c of bad) call(res, c); finish(res); };
      await d.open();
      await d.enter('AI change it');
      await d.see(/cannot be taken into the code/);
      expect(d.text).toContain('PROPOSAL CANNOT BE TAKEN');
      for (const c of bad) expect(d.text.replace(/\s+/g, '')).toContain(c.replace(/\s+/g, ''));
      expect(d.text).not.toMatch(OFFER);
      expect(context(d).turns[0]?.answer).toBe('Here it is.');
      await d.enter('COPY');
      expect(d.clip).toContain(bad[0]);
      // Also after the conversation was read from the disk.
      await d.send(f(3), f(3));
      const next = new Driver({ dir: d.dir });
      reply = answer('Good.');
      await next.open();
      await next.enter('AI go on');
      await next.see(/Good\./);
      const sent = requests.at(-1)?.body.input ?? [];
      for (const c of bad) expect(JSON.stringify(sent)).not.toContain(JSON.stringify(c).slice(1, -1));
      expect(sent.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(['Here it is.']);
      expect(sent.map((m) => m.content).join('\n')).toMatch(/\(Added by the editor, not typed by the user\).*Nothing was applied/);
    }
  });

  it('in a wrong form are limited in all, not each', async () => {
    const d = new Driver();
    reply = (res) => { start(res); for (let i = 0; i < 5; i++) call(res, 'x'.repeat(15_000)); finish(res); };
    await d.open();
    await d.enter('AI change it');
    await d.see(/wrong form/);
    expect(context(d).turns[0]?.raw?.length).toBeLessThan(20_100);
    await d.send({ type: 'wheel', lines: 10_000 });
    // 5 calls and the empty lines between them, without the 20000 characters that are kept.
    expect(d.text).toContain('(55008 more characters)');
  });

  it('show characters that nobody could see, with a warning', async () => {
    const d = new Driver();
    await offered(d, ['first line', 'fir\u200dst\u00a0line\t'], ['second line\n', 'second line \u00bb\u00b7\n\u3000\u65e5\u672c \u{1f469}\u200d\u{1f4bb} \n']);
    expect(d.text).toContain('+ fir<U+200D>st<U+00A0>line\u00bb');
    expect(d.text.replace(/\s+/g, ' ')).toContain('Look closely: U+200D, U+00A0 in the new lines. Such characters are invisible or look like others, so their codes are shown.');
    expect(d.text).not.toContain('U+3000');
    // The marks are in reverse, text of the file is not.
    const marks = d.app.render().lines.map((row) => row.filter((r) => r.reverse).map((r) => r.text).join('|'));
    expect(marks.filter((m) => m && !OFFER.test(m))).toEqual(['<U+200D>|<U+00A0>|\u00bb', '\u00b7']);
    await look();
    await d.send(f(5));
    await d.send(commandLine, 'save', key('Enter'));
    expect(readFileSync(join(d.dir, 'a.txt'), 'utf8')).toBe('fir\u200dst\u00a0line\t\nsecond line \u00bb\u00b7\n\u3000\u65e5\u672c \u{1f469}\u200d\u{1f4bb} \n');
    const e = new Driver();
    await offered(e, ['first', '\u65e5\u672c\u3000\u{1f469}\u200d\u{1f4bb}']);
    expect(e.text).not.toContain('Look closely');
  });

  it('show the question and what is sent in windows of every width', async () => {
    const d = new Driver();
    await offered(d, ['second', 'a line that is long enough to need several rows in a narrow window']);
    for (const cols of [20, 24, 30, 36, 40, 46, 57, 60, 80, 180]) {
      for (const rows of [4, 8, 12, 24]) {
        d.app.resize(rows, cols);
        for (const row of d.app.render().lines) expect(row.reduce((n, r) => n + (r.cells?.length ?? r.text.length), 0)).toBe(cols);
        expect(d.text, `${rows}x${cols}`).toMatch(cols < 30 ? /F5=Take F3=No/ : /F5=Take .*F3=Don't accept/);
        if (rows > 9) expect(d.text, `${rows}x${cols}`).toMatch(/SENDS \d+ K CHAR/);
      }
    }
  });

  it('in a low part show that there is more, and F5 first goes to the changed lines', async () => {
    for (const [rows, sees] of [[4, false], [8, true], [9, true]] as const) {
      const d = new Driver();
      await d.open('a.txt', 'first\nsecond\nthird\nfourth\nfifth\n');
      reply = propose(['first', '1'], ['second\nthird\nfourth\nfifth\n', '']);
      await d.send({ type: 'mouse', action: 'down', at: { row: rows, col: 10 } }, f(2));
      await d.send(commandLine, 'AI change it', key('Enter'));
      await d.see(OFFER);
      const part = (): string => d.text.split('\n').slice(0, rows).join('\n');
      expect(part()).toMatch(/F5=Take into code.*MORE: .\+/);
      if (!sees) expect(part()).toContain('PROPOSED CHANGES (1 changed, 0 inserted, 4 deleted)');
      expect(/^ 000001 - first/m.test(part())).toBe(sees);
      await look();
      await d.send(f(5));
      if (!sees) {
        expect(part()).toContain('LOOK, THEN PRESS F5 AGAIN');
        expect(part()).toContain(' 000001 + 1');
        expect(d.app.hasUnsavedChanges()).toBe(false);
        // Pressed twice at once: the lines were not there long enough.
        await d.send(f(5));
        expect(d.app.hasUnsavedChanges()).toBe(false);
        await release();
        await d.send(f(5));
      }
      expect(d.app.hasUnsavedChanges()).toBe(true);
    }
  });

  it('in a low part the warning and an added line must have been on the screen', async () => {
    const d = new Driver();
    await d.open('a.txt', 'first\nsecond\n');
    reply = propose(['first\nsecond', 'fi\u200brst and more text\nsecond one']);
    await d.send({ type: 'mouse', action: 'down', at: { row: 4, col: 10 } }, f(2));
    await d.send(commandLine, 'AI change it', key('Enter'));
    await d.see(OFFER);
    const row = (): string => d.text.split('\n')[3] ?? '';
    await look();
    for (const expected of ['Look closely: U+200B', ' 000001 + fi<U+200B>rst']) {
      await d.send(f(5));
      expect(row()).toContain(expected);
      expect(d.app.hasUnsavedChanges()).toBe(false);
      await release();
    }
    await d.send(f(5));
    expect(d.app.hasUnsavedChanges()).toBe(true);
  });

  /** A key as a keyboard sends it while it is held down: again after up to two seconds, and then 33 times a second. */
  async function hold(d: Driver, held: InputEvent, delay = 500): Promise<void> {
    await d.send(held);
    await pass(delay);
    // Far longer than the pause that a new decision needs.
    for (let i = 0; i < 100; i++) { await d.send(held); await pass(30); }
  }

  it('a key that is held down does not answer', async () => {
    for (const held of [f(5), f(3), key('Escape')]) {
      // Pressed just before the proposal appears, and just after.
      for (const [before, delay] of [[true, 500], [false, 500], [true, 1800], [false, 1800], [true, 2000]] as const) {
        const d = new Driver();
        let go: () => void = () => undefined;
        const send = propose(['first', 'FIRST']);
        reply = async (res) => { await new Promise<void>((done) => { go = done; }); send(res); };
        await d.open();
        await d.enter('AI change it');
        await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
        requests.length = 0;
        if (before && held.type === 'function' && held.number === 5) await d.send(held);
        go();
        await d.see(OFFER);
        await hold(d, held, delay);
        expect(d.text).toMatch(OFFER);
        expect(d.app.hasUnsavedChanges()).toBe(false);
        // Another key in between shows that it was released.
        await d.send(key('Down'), held);
        expect(d.text).not.toMatch(OFFER);
      }
    }
  });

  it('a long press of F3 rejects them and goes no further', async () => {
    const d = new Driver();
    await offered(d, ['first', 'FIRST']);
    await look();
    await hold(d, f(3));
    expect(d.text).toContain('CHANGES NOT TAKEN INTO THE CODE');
    expect(d.text).toContain('WAIT, THEN PRESS F3 AGAIN');
    expect(d.exited).toBe(false);
    await release();
    await d.send(f(3));
    expect(d.text).toContain('EDIT ----');
  });

  it('a long press of F3 cancels the request and goes no further', async () => {
    const d = new Driver();
    reply = (res) => { start(res); };
    await d.open();
    await d.enter('AI change it');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await hold(d, f(3));
    expect(d.app.commandRunning).toBe(false);
    expect(d.text).toMatch(/ASK AI {2}===> change it/);
    expect(d.exited).toBe(false);
  });

  it('an Esc or F3 that should cancel the request does not reject them', async () => {
    for (const [no, name] of [[key('Escape'), 'ESC'], [f(3), 'F3']] as const) {
      const d = new Driver();
      await offered(d, ['first', 'FIRST']);
      await d.send(no);
      expect(d.text).toContain(`PRESS ${name} AGAIN`);
      expect(d.text).toMatch(OFFER);
      await release();
      await d.send(no);
      expect(d.text).toContain('CHANGES NOT TAKEN INTO THE CODE');
    }
  });

  it('wait until their part of the split screen is the active one', async () => {
    const d = new Driver();
    let go: () => void = () => undefined;
    const send = propose(['first', 'FIRST']);
    reply = async (res) => { await new Promise<void>((done) => { go = done; }); send(res); };
    await d.open();
    await d.send({ type: 'mouse', action: 'down', at: { row: 11, col: 10 } }, f(2));
    await d.send(commandLine, 'AI change it', key('Enter'));
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await d.send(f(9));
    go();
    await d.see(OFFER);
    await look();
    // Typed as one: nobody has answered what is in the other part.
    await d.send(f(9), f(5));
    expect(d.text).toMatch(OFFER);
    await d.send(f(5));
    expect(d.text).toContain('PRESS F5 AGAIN');
    expect(d.app.hasUnsavedChanges()).toBe(false);
    // The part is low, so the added line has to come on the screen first.
    for (let i = 0; i < 10 && !d.text.includes(' 000001 + FIRST line'); i++) await d.send(key('Down'));
    expect(d.text).toContain(' 000001 + FIRST line');
    await release();
    await d.send(f(5));
    expect(d.app.hasUnsavedChanges()).toBe(true);
  });

  it('are shown again when their lines have moved', async () => {
    const d = new Driver();
    await offered(d, ['second', 'SECOND']);
    expect(d.text).toContain(' 000002 - second line');
    await look();
    const edit = (d.app as unknown as { stack: { session?: { store: { splice(at: number, count: number, lines?: readonly unknown[]): unknown; make(text: string): unknown } } }[] }).stack[0]?.session;
    edit?.store.splice(0, 0, [edit.store.make('zero')]);
    await d.send(f(5));
    expect(d.text).toContain('FILE CHANGED: LOOK AGAIN');
    expect(d.text).toContain(' 000003 - second line');
    await release();
    await d.send(f(5));
    expect(d.text).toContain('==CHG> SECOND line');
  });

  it('are copied with the answer, without control characters', async () => {
    const d = new Driver();
    reply = propose(['first', 'x\u001b[201~\u001b]0;t\u0007\rrm -rf\u202e\n']);
    await d.open();
    await d.enter('AI change it');
    await d.see(/CANNOT BE TAKEN/);
    await d.enter('COPY');
    expect(d.clip).toBe('I changed it.\n\nx\nrm -rf\n');
    reply = (res) => { start(res); call(res, args([['first line\n', '']])); finish(res); };
    await d.enter('delete it');
    await d.see(OFFER);
    await look();
    await d.send(f(3));
    await d.enter('COPY');
    expect(d.text).toContain('NOTHING TO COPY');
  });

  it('cannot be taken from an answer that did not end', async () => {
    for (const end of [(res: ServerResponse) => void res.end(), (res: ServerResponse) => finish(res, 'response.incomplete', { incomplete_details: { reason: 'max_output_tokens' } })]) {
      const d = new Driver();
      reply = (res) => { start(res); delta(res, 'Here'); call(res, args([['first', 'FIRST']])); end(res); };
      await d.open();
      await d.enter('AI change it');
      await d.see(/\*\*\* (Answer interrupted|The answer reached)/);
      expect(d.text).not.toMatch(OFFER);
      expect(d.app.commandRunning).toBe(false);
    }
  });

  it('are not possible in browse, where the AI is told so', async () => {
    const d = new Driver();
    reply = propose(['first', 'FIRST']);
    await d.open('a.txt', undefined, true);
    await d.enter('AI');
    expect(d.text).toContain('open for browsing');
    await d.enter('change it');
    await d.see(/PROPOSAL CANNOT BE TAKEN/);
    expect(requests[0]?.body).not.toHaveProperty('tools');
    expect(requests[0]?.body.instructions).toContain('browsing only');
    expect(d.text).not.toMatch(OFFER);
    await look();
    await d.send(f(5), f(3));
    expect(d.text).toContain('BROWSE');
    expect(d.text).toContain('first line');
  });

  it('plain questions still get plain answers', async () => {
    const d = new Driver();
    await d.open();
    await d.enter('AI what is it?');
    await d.see(/Fine\./);
    expect(d.text).toMatch(/ASK AI {2}===>/);
    expect(context(d).turns[0]).toEqual({ question: 'what is it?', answer: 'Fine.' });
  });

  it('are remembered with what became of them', async () => {
    const d = new Driver();
    await offered(d, ['first', 'FIRST']);
    await look();
    await d.send(f(3));
    await d.enter('try again');
    await d.see(OFFER);
    const told = (n: number): string => requests[n]?.body.input.filter((m) => m.content.startsWith('(Added by the editor')).map((m) => m.content).join('\n') ?? '';
    expect(told(1)).toContain('"new_text":"FIRST"');
    expect(told(1)).toContain('did not take them');
    await look();
    await d.send(f(5));
    reply = answer('Good.');
    await d.send(commandLine, 'AI and now?', key('Enter'));
    await d.see(/Good\./);
    expect(told(2)).toMatch(/did not take them[^]*The user took them into the file/);
    expect(requests[2]?.body.input[0]?.content).toContain('FIRST line');
    // After a restart the panel shows the same, with nothing left to decide.
    await d.send(f(3));
    const next = new Driver({ dir: d.dir });
    await next.open();
    await next.enter('AI');
    await next.send(key('PageUp'), key('PageUp'));
    expect(next.text).toContain('CHANGES NOT TAKEN INTO THE CODE: Better words');
    expect(next.text).toContain('CHANGES TAKEN INTO THE CODE: Better words');
    expect(next.text).not.toMatch(OFFER);
    expect(allText(join(d.dir, 'ai/context'))).not.toContain('second line');
  });

  it('a question typed while waiting is still there after the decision', async () => {
    let more: () => void = () => undefined;
    const send = propose(['first', 'FIRST']);
    reply = async (res) => { await new Promise<void>((done) => { more = done; }); send(res); };
    const d = new Driver();
    await d.open();
    await d.enter('AI change it');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await d.send('next one');
    more();
    await d.see(OFFER);
    await look();
    await d.send(f(3));
    expect(d.text).toMatch(/ASK AI {2}===> next one/);
  });

  it('fill an empty file, and show blanks at the end of a line', async () => {
    const d = new Driver();
    reply = propose(['', 'new  \n\tfile\n']);
    await d.open('empty.txt', '');
    await d.enter('AI write it');
    await d.see(OFFER);
    expect(d.text).toContain('000001 + new··');
    await look();
    await d.send(f(5));
    await d.send(commandLine, 'save', key('Enter'));
    expect(readFileSync(join(d.dir, 'empty.txt'), 'utf8')).toBe('new  \n\tfile\n');
  });

  it('F5 fits into four rows of a split screen', async () => {
    const d = new Driver();
    reply = propose(['first', 'FIRST']);
    await d.open();
    d.app.handle({ type: 'text', text: 'AI change it' });
    d.app.handle(key('Enter'));
    await vi.waitFor(() => expect(d.contexts).toHaveLength(1));
    const top = (d.app as unknown as { stack: { render(rows: number, cols: number): Parameters<typeof frameText>[0] }[] }).stack.at(-1);
    if (!top) throw new Error('No panel');
    const rows = frameText(top.render(4, 80));
    expect(rows.join('\n')).toMatch(OFFER);
    expect(rows).toHaveLength(4);
    expect(rows[3]).toContain('PROPOSED CHANGES');
  });

  it('are still taken when the conversation cannot be written', async () => {
    const d = new Driver();
    await offered(d, ['first', 'FIRST']);
    await look();
    const file = join(d.dir, 'ai/context', d.contexts[0] ?? '');
    rmSync(file);
    mkdirSync(file);
    await d.send(f(5));
    expect(d.text).toContain('CHANGED; CONVERSATION NOT SAVED');
    expect(d.text).toContain('==CHG> FIRST line');
  });
});

describe('questions about picked lines', () => {
  type Edits = readonly (readonly [string, string])[];
  const propose = (edits: Edits) => (res: ServerResponse): void => {
    start(res); delta(res, 'Done so.');
    event(res, { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc', call_id: 'c', name: 'propose_edits', arguments: JSON.stringify({ summary: 'Better', edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })) }) } });
    finish(res);
  };
  const OFFER = /F5=Take into code/;
  const look = (): Promise<void> => pass(420);
  const session = (d: Driver): EditSession => {
    const found = (d.app as unknown as { stack: { session?: EditSession }[] }).stack.find((s) => s.session)?.session;
    if (!found) throw new Error('No editor');
    return found;
  };
  const lines = (d: Driver): string[] => session(d).dataLines().map((l) => l.text);
  const picked = (d: Driver): string[] => session(d).picked.lines().map((l) => l.text);
  /** Types line commands, and with the same Enter a command. */
  async function typed(d: Driver, commands: Readonly<Record<number, string>>, command = ''): Promise<string> {
    const s = session(d);
    for (const [n, c] of Object.entries(commands)) s.lineCommands.set(s.dataLines()[Number(n) - 1]?.id ?? 0, c.padEnd(6, '\0'));
    // A command that was refused is still there.
    return d.send(commandLine, key('EraseEof'), ...(command ? [command] : []), key('Enter'));
  }
  const FILE = 'secret1\r\nalpha\r\n\r\nsame\r\nsecret2\r\nsame\r\nsecret3\r\nomega\r\n';

  it('send nothing else of the file, with gaps, hidden and empty lines', async () => {
    const d = new Driver();
    await d.open('a.txt', FILE);
    // The whole file first, so that the stored conversation has text of other lines.
    reply = answer('It has secret1 and secret2.');
    await d.enter('AI what about secret3?');
    await d.see(/It has secret1/);
    await d.send(f(3));
    reply = answer('Two parts.');
    await typed(d, { 2: 'PP', 4: 'PP', 8: 'P' });
    const hidden = session(d).dataLines()[2];
    session(d).store.update(session(d).store.indexOf(hidden?.id ?? 0), { excluded: true });
    await d.send(commandLine, 'AI', key('Enter'));
    expect(d.text).toContain('SENDS 4 PICKED LINES, 1 HIDDEN');
    expect(d.text).toContain('EARLIER CONVERSATION IS NOT SENT');
    expect(d.text.replace(/\s+/g, ' ')).toContain('The conversation above is not sent');
    await d.enter('what is it?');
    await d.see(/Two parts\./);
    const body = requests.at(-1)?.body;
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(body?.input).toHaveLength(2);
    expect(body?.input[0]?.content).toBe('File name: a.txt\nPicked lines of the file:\n===== lines 2 to 4 of the file =====\nalpha\n\nsame\n===== line 8 of the file =====\nomega\n===== end of the picked lines =====');
    expect(body?.instructions).toContain('only these');
    expect(body?.instructions).not.toContain('holds the file as it is now');
    expect(d.text).toContain('(about lines 2 to 4, line 8)');
    // The second question of the same panel has the first one with it, and still nothing else.
    reply = answer('Yes.');
    await d.enter('sure?');
    await d.see(/Yes\./);
    expect(requests.at(-1)?.body.input.map((m) => m.content).slice(1)).toEqual(['what is it?', 'Two parts.', 'sure?']);
    expect(JSON.stringify(requests.at(-1)?.body)).not.toContain('secret');
    // A new panel starts without it, also for the same lines.
    await d.send(f(3));
    await d.send(commandLine, 'AI again', key('Enter'));
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    await d.idle();
    expect(requests.at(-1)?.body.input).toHaveLength(2);
    await d.see(/about lines[^]*Yes\.\s/);
    // The whole file sends everything again.
    await d.send(f(3));
    await d.send(commandLine, 'RESET', key('Enter'));
    await d.send(commandLine, 'AI all', key('Enter'));
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    const all = requests.at(-1)?.body;
    expect(all?.input[0]?.content).toContain('Text of the file:\nsecret1\nalpha');
    expect(all?.input.map((m) => m.content)).toEqual(expect.arrayContaining(['It has secret1 and secret2.', 'Two parts.', 'sure?', 'again']));
    expect(d.text).toMatch(/SENDS \d+ K CHARACTERS/);
    expect(d.text).not.toContain('NOT SENT');
  });

  it('keep the text of other lines out for any selection', async () => {
    const all = ['l1in', 'l2in', '', 'twin', 'l5in', 'twin', '', 'l8in'];
    for (const numbers of [[1], [8], [3], [4], [6], [1, 8], [3, 7], [1, 2, 3, 5, 8], [2, 4, 6, 8]]) {
      const d = new Driver();
      await d.open('a.txt', all.join('\n'));
      await typed(d, Object.fromEntries(numbers.map((n) => [n, 'P'])), 'AI what is it?');
      await d.see(/Fine\./);
      const sent = JSON.stringify(requests.at(-1)?.body);
      all.forEach((t, i) => { if (t && t !== 'twin') expect(sent.includes(t)).toBe(numbers.includes(i + 1)); });
      expect(sent.split('twin').length - 1).toBe(numbers.filter((n) => all[n - 1] === 'twin').length);
    }
  });

  it('change only these lines, which stay picked with all that came', async () => {
    const d = new Driver();
    const path = await d.open('a.txt', FILE);
    reply = propose([['same\n', 'SAME\nnew\n'], ['alpha', 'first\nalpha']]);
    await typed(d, { 2: 'PP', 4: 'PP' }, 'AI change it');
    await d.see(OFFER);
    expect(d.text).toContain(' 000004 - same');
    expect(d.text).toContain('SENDS 3 PICKED LINES');
    await look();
    await d.send(f(5));
    expect(lines(d)).toEqual(['secret1', 'first', 'alpha', '', 'SAME', 'new', 'secret2', 'same', 'secret3', 'omega']);
    expect(picked(d)).toEqual(['first', 'alpha', '', 'SAME', 'new']);
    // New lines alone at the edge, without a changed line next to them.
    reply = propose([['new', 'new\nlast']]);
    await d.send(commandLine, 'AI more', key('Enter'));
    await d.see(OFFER);
    expect(JSON.stringify(requests.at(-1)?.body)).not.toContain('secret');
    await look();
    await d.send(f(5));
    expect(picked(d)).toEqual(['first', 'alpha', '', 'SAME', 'new', 'last']);
    await d.send(commandLine, 'UNDO', key('Enter'));
    await d.send(commandLine, 'UNDO', key('Enter'));
    expect(lines(d).join('\r\n')).toBe(FILE.trimEnd());
    expect(picked(d)).toEqual(['alpha', '', 'same']);
    await d.send(commandLine, 'REDO', key('Enter'));
    expect(picked(d)).toEqual(['first', 'alpha', '', 'SAME', 'new']);
    await d.send(commandLine, 'SAVE', key('Enter'));
    expect(readFileSync(path, 'utf8')).toBe('secret1\r\nfirst\r\nalpha\r\n\r\nSAME\r\nnew\r\nsecret2\r\nsame\r\nsecret3\r\nomega\r\n');
    await d.send(commandLine, 'RESET', key('Enter'));
    expect(picked(d)).toEqual([]);
  });

  it('refuse a proposal as a whole when one edit goes beyond them', async () => {
    for (const bad of ['secret2', 'same\nsecret2', 'alpha\nomega', '===== line 8 of the file =====']) {
      const d = new Driver();
      await d.open('a.txt', FILE);
      reply = propose([['alpha', 'ALPHA'], [bad, 'x']]);
      await typed(d, { 2: 'PP', 4: 'PP', 8: 'P' }, 'AI change it');
      await d.see(/PROPOSAL CANNOT BE TAKEN/);
      expect(d.text.replace(/\s+/g, ' ')).toContain('The old text of edit 2 is not in the picked lines, or it reaches across lines that are not picked. Only picked lines can be changed. Nothing was changed.');
      expect(d.text).not.toMatch(OFFER);
      expect(d.app.hasUnsavedChanges()).toBe(false);
    }
  });

  it('F5 refuses when the selection is gone or changed, and shows lines that moved again', async () => {
    const changes: readonly [string, (s: EditSession) => void, RegExp][] = [
      ['gone', (s) => s.picked.clear(), /SELECTION HAS CHANGED/],
      ['another one', (s) => s.picked.set(s.picked.lines().map((l) => l.id)), /SELECTION HAS CHANGED/],
      ['text', (s) => s.store.update(s.store.dataAt(3), { text: 'x' }), /SELECTION HAS CHANGED/],
      ['fewer', (s) => void s.store.splice(s.store.dataAt(3), 1), /SELECTION HAS CHANGED/],
      ['moved', (s) => void s.store.splice(0, 0, [s.store.make('zero')]), /FILE CHANGED: LOOK AGAIN/],
    ];
    for (const [, change, expected] of changes) {
      const d = new Driver();
      await d.open('a.txt', FILE);
      reply = propose([['alpha', 'ALPHA']]);
      await typed(d, { 2: 'PP', 4: 'PP' }, 'AI change it');
      await d.see(OFFER);
      await look();
      change(session(d));
      const before = lines(d);
      await d.send(f(5));
      expect(d.text).toMatch(expected);
      expect(lines(d)).toEqual(before);
    }
  });

  it('never become questions about the whole file by mistake', async () => {
    const d = new Driver();
    await d.open('a.txt', FILE);
    // Only one end of the block.
    await typed(d, { 2: 'PP' }, 'AI what is it?');
    expect(d.text).toContain('LINES NOT PICKED YET');
    await d.send(commandLine, key('EraseEof'), 'RESET', key('Enter'));
    await typed(d, { 2: 'P' }, 'AI');
    session(d).picked.clear();
    await d.enter('what is it?');
    expect(d.text).toContain('SELECTION IS GONE');
    expect(d.text).toMatch(/ASK AI {2}===> what is it\?/);
    await d.send(f(3));
    await typed(d, { 2: 'P' });
    await d.send(commandLine, 'DELETE ALL PICKED', key('Enter'));
    await d.send(commandLine, 'AI what is it?', key('Enter'));
    expect(d.text).toContain('PICKED LINES WERE DELETED');
    expect(requests).toHaveLength(0);
    await d.send(commandLine, key('EraseEof'), 'RESET', key('Enter'));
    await d.send(commandLine, 'AI what is it?', key('Enter'));
    await d.see(/Fine\./);
    expect(requests).toHaveLength(1);
  });

  it('show what is sent in narrow windows and low parts', async () => {
    const d = new Driver();
    d.state.settings.aiModel = 'a-model-with-a-name-that-is-really-very-long-indeed';
    await d.open('a.txt', FILE);
    d.app.resize(24, 60);
    await typed(d, { 2: 'PP', 4: 'PP' }, 'AI');
    expect(d.text).toContain('SENDS 3 PICKED LINES');
    await d.send(f(3), { type: 'mouse', action: 'down', at: { row: 4, col: 10 } }, f(2));
    await d.send(commandLine, 'AI', key('Enter'));
    const part = (): string => d.text.split('\n').slice(0, 4).join('\n');
    expect(part()).toContain('SENDS 3 PICKED LINES');
    await d.send(commandLine, 'x'.repeat(80));
    expect(part()).toContain('SENDS 3 PICKED LINES');
    for (const row of d.app.render().lines) expect(row.flatMap(runCells)).toHaveLength(60);
  });

  it('are told at every size, also while a message is shown', async () => {
    const d = await withMacros(ten);
    await typed(d, { 2: 'P', 3: 'P' });
    await typed(d, {}, "EXCLUDE ALL 't1z';DELETE ALL X;AI what is it");
    for (const message of [true, false]) {
      expect(d.text.includes('CHECK, THEN PRESS ENTER')).toBe(message);
      for (let cols = 20; cols <= 100; cols++) {
        for (const rows of [4, 5, 8, 9, 10, 12, 24]) {
          d.app.resize(rows, cols);
          expect(d.text, `${rows}x${cols}`).toMatch(/SENDS 1( PICKED)? LINE\b/);
          const { cursor, lines } = d.app.render();
          expect(cursor.col).toBeLessThan(cols);
          for (const row of lines) expect(row.flatMap(runCells)).toHaveLength(cols);
        }
      }
      d.app.resize(24, 80);
      // Any command takes the message away.
      if (message) { await d.send(commandLine, 'COPY', key('Enter')); expect(d.text).not.toContain('CHECK, THEN'); }
    }
    // The command field works wherever it is.
    d.app.resize(6, 22);
    await d.send({ type: 'mouse', action: 'down', at: { row: 1, col: 21 } }, 'COPY', key('Enter'));
    expect(d.text).toMatch(/NOTHING|NO ANSWER|COPIED/);
    const whole = new Driver();
    await whole.open('a.txt', FILE);
    await typed(whole, {}, 'AI');
    for (const [rows, cols] of [[4, 20], [4, 40], [8, 60], [9, 80], [24, 20]] as const) {
      whole.app.resize(rows, cols);
      expect(whole.text, `${rows}x${cols}`).toMatch(/SENDS \d+ K CHAR/);
    }
  });

  it('work in browse, but change nothing', async () => {
    const d = new Driver();
    await d.open('a.txt', FILE, true);
    reply = propose([['alpha', 'ALPHA']]);
    await typed(d, { 2: 'P' }, 'AI change it');
    await d.see(/PROPOSAL CANNOT BE TAKEN/);
    expect(requests[0]?.body).not.toHaveProperty('tools');
    expect(requests[0]?.body.instructions).toContain('browsing only');
    expect(JSON.stringify(requests[0]?.body)).not.toContain('secret');
    expect(d.text).toMatch(/SENDS 1 PICKED LINE$/m);
  });

  /** A driver with macros that leave the lines alone, run the typed line commands, or end the selection. */
  async function withMacros(text: string): Promise<Driver> {
    const d = new Driver();
    const folder = join(d.dir, 'macros');
    mkdirSync(folder);
    for (const [name, body] of [['nop1', ''], ['proc1', "'MACRO NOPROCESS'\n'PROCESS'"], ['reset1', "'MACRO'\n'RESET ALL'"], ['procres', "'MACRO NOPROCESS'\n'PROCESS'\n'RESET ALL'"], ['resetp', `'MACRO'\n'RESET ${PICK.operand}'`], ['nested', "'MACRO'\n'%reset1'"],
      ['takes1', `'MACRO NOPROCESS'\n'PROCESS RANGE ${PICK.line}'`], ['noproc', "'MACRO NOPROCESS'"], ['swap1', "'MACRO'\n'(A) = LINE 1'\n'(B) = LINE .ZLAST'\n'LINE 1 = (B)'\n'LINE .ZLAST = (A)'"]] as const) {
      writeFileSync(join(folder, `${name}.rexx`), `/* REXX */\naddress ISREDIT\n${body}\nexit 0\n`);
    }
    d.state.settings.macroFolders = [folder];
    await d.open('a.txt', text);
    return d;
  }
  /** The text of the file in a request. */
  const sentOf = (n: number): string => requests[n]?.body.input[0]?.content ?? '';
  /** Lines of the form t0z in the last request. */
  const sentLines = (): string[] => requests.at(-1)?.body.input[0]?.content.split('\n').filter((l) => /^t\d+z$/.test(l)) ?? [];
  const ten = Array.from({ length: 10 }, (_, i) => `t${i}z`).join('\n');

  it('typed together with a macro and AI are all that is sent', async () => {
    for (const macro of ['%nop1', 'nop1', 'proc1', 'nop1;nop1', "nop1;FIND 't1z'"]) {
      for (const [commands, expected] of [[{ 2: 'P' }, ['t1z']], [{ 2: 'P3' }, ['t1z', 't2z', 't3z']], [{ 2: 'PP', 3: 'PP' }, ['t1z', 't2z']]] as const) {
        const d = await withMacros(ten);
        // An older selection must not be sent in its place.
        await typed(d, { 7: 'P' });
        requests.length = 0;
        await typed(d, commands, `${macro};AI what`);
        // Where a macro ran the line commands itself, the question waits for a look at the panel.
        if (d.text.includes('CHECK, THEN PRESS ENTER')) { expect(requests).toHaveLength(0); await release(); await d.enter(); }
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        expect(sentLines()).toEqual(expected);
        expect(d.text).toContain(`SENDS ${expected.length} PICKED LINE`);
        await d.see(/Fine\./);
      }
    }
    const d = await withMacros(ten);
    requests.length = 0;
    await typed(d, { 2: 'PP' }, 'nop1;AI what');
    expect(d.text).toContain('LINES NOT PICKED YET');
    expect(requests).toHaveLength(0);
  });

  it('wait for a look at the panel when commands in front of AI changed them', async () => {
    for (const [first, then, count] of [[{ 2: 'P' }, 'RESET', 'SENDS 1 K CHARACTERS'], [{ 2: 'P' }, 'reset1', 'SENDS 1 K CHARACTERS'], [{ 2: 'P', 3: 'P' }, "EXCLUDE ALL 't1z';DELETE ALL X", 'SENDS 1 PICKED LINE']] as const) {
      const d = await withMacros(ten);
      await typed(d, first);
      requests.length = 0;
      await typed(d, {}, `${then};AI what is it`);
      expect(d.text).toContain('CHECK, THEN PRESS ENTER');
      expect(d.text).toContain(count);
      expect(d.text).toMatch(/ASK AI {2}===> what is it/);
      expect(requests).toHaveLength(0);
      await release();
      await d.enter();
      await d.see(/Fine\./);
      expect(requests).toHaveLength(1);
    }
    // A P that was typed and then removed by the same line.
    const d = await withMacros(ten);
    requests.length = 0;
    for (const line of ['RESET;AI what', 'procres;AI what']) {
      await typed(d, { 2: 'P' }, line);
      expect(d.text).toContain('CHECK, THEN PRESS ENTER');
      expect(requests).toHaveLength(0);
      await d.send(f(3));
    }
    // A key typed there is not brought to the question field.
    await typed(d, { 2: 'P' });
    await typed(d, {}, `RESET;AI ${STRAY_KEY}`);
    expect(d.text).not.toContain(STRAY_KEY);
    expect(requests).toHaveLength(0);
  });

  it('are never mixed up by any order of commands, macros and line commands', async () => {
    let seed = 4711;
    const random = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    let [asked, checked] = [0, 0];
    for (let round = 0; round < 25; round++) {
      const d = await withMacros(Array.from({ length: 6 + random(5) }, (_, i) => `t${i}z`).join('\n'));
      const s = session(d);
      for (let step = 0; step < 5 && s.store.dataCount > 2; step++) {
        const [a, b] = [1 + random(s.store.dataCount), 1 + random(s.store.dataCount)];
        const commands: Record<number, string> = [{}, {}, { [a]: 'P' }, { [a]: 'P', [b]: 'P' }, { [a]: 'PP' }, a === b ? {} : { [a]: 'PP', [b]: 'PP' }, { [a]: 'D' }, { [a]: 'X' }, { [a]: 'C' }][random(9)] ?? {};
        const front = ['', '', '%nop1;', 'proc1;', 'UNDO;', 'RESET;', 'REDO;', 'reset1;', 'procres;', "FIND 't';nop1;", 'DELETE ALL X;', 'SORT D;nop1;'][random(12)] ?? '';
        const before = picked(d);
        const pending = [...s.lineCommands].flatMap(([id, c]) => (c.replace(/[^P]/g, '') ? [id] : []));
        const typedIds = [...Object.entries(commands).filter(([, c]) => c.startsWith('P')).map(([n]) => s.dataLines()[Number(n) - 1]?.id ?? 0), ...pending];
        const from = requests.length;
        await typed(d, commands, `${front}AI what`);
        // A request can be on its way while the panel is already there.
        const atOnce = /ASK AI|WAITING/.test(d.text) && !d.text.includes('CHECK, THEN');
        if (atOnce) await vi.waitFor(() => expect(requests.length).toBeGreaterThan(from));
        else expect(requests).toHaveLength(from);
        const why = JSON.stringify({ commands, front, before, text: d.text.split('\n').slice(0, 4) });
        if (/ASK AI|WAITING/.test(d.text)) {
          if (atOnce) {
            asked++;
            const whole = requests.at(-1)?.body.input[0]?.content.includes('\nText of the file');
            // The whole file only when nothing was picked or being picked on the screen.
            if (whole) expect([before, typedIds], why).toEqual([[], []]);
            else if (!typedIds.length) expect([...sentLines()].sort(), why).toEqual([...before].sort());
            else expect(sentLines().length, why).toBeGreaterThan(0);
          } else {
            checked++;
            expect(d.text, why).toContain('CHECK, THEN PRESS ENTER');
            await release();
            await d.enter();
            await vi.waitFor(() => expect(requests.length).toBeGreaterThan(from));
          }
          // What was sent is what the panel says, and what is marked in the editor.
          const count = /SENDS (\d+) PICKED/.exec(d.text)?.[1];
          expect(sentLines(), why).toEqual(count ? picked(d) : lines(d));
          if (count) expect(sentLines(), why).toHaveLength(Number(count));
          await d.see(/Fine\./);
          await d.send(key('Down'), f(3));
        }
        await typed(d, {});
      }
    }
    expect(asked).toBeGreaterThan(20);
    expect(checked).toBeGreaterThan(5);
  }, 60_000);

  it('are sent at once only when they are as the user last saw them', async () => {
    const check = (d: Driver): void => {
      expect(d.text).toContain('CHECK, THEN PRESS ENTER');
      expect(requests).toHaveLength(0);
    };
    // UNDO brings back text that was never on the screen while the line was picked.
    const d = new Driver();
    await d.open('a.txt', 'old secret\nsecond\nthird\n');
    await d.send(commandLine, "CHANGE 'old secret' 'new'", key('Enter'));
    await typed(d, { 1: 'P' });
    await typed(d, {}, 'UNDO;UNDO;AI what is it');
    if (d.text.includes('ASK AI')) { check(d); await d.send(f(3)); }
    const e = new Driver();
    await e.open('a.txt', 'first\nsecond\nthird\n');
    await typed(e, { 1: 'P', 2: 'P' });
    await typed(e, {}, "CHANGE 'first' 'changed';AI what is it");
    check(e);
    // The panel shows the lines, and marks the one that is not as it was.
    expect(e.text).toContain('THESE LINES WILL BE SENT. 1 WITH * IS NEW OR CHANGED');
    expect(e.text).toMatch(/^ \*000001 {3}changed/m);
    expect(e.text).toMatch(/^ {2}000002 {3}second/m);
    // Enter that is held down, or came together with the first one, does not send.
    await e.enter();
    expect(e.text).toContain('CHECK, WAIT, THEN PRESS ENTER');
    for (let i = 0; i < 100; i++) { await pass(30); await e.enter(); }
    expect(requests).toHaveLength(0);
    // The file changes behind the panel, so there is something else to look at.
    await session(e).execute("CHANGE 'second' 'other'");
    await release();
    await e.enter();
    check(e);
    expect(e.text).toMatch(/^ \*000002 {3}other/m);
    // After another key, Enter is a new decision at once.
    await pass(420);
    await e.send(key('Tab'), key('Tab'), key('Enter'));
    await e.see(/Fine\./);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.input.at(-1)?.content).toBe('what is it');
    expect(sentOf(0)).toContain('changed\nother');
    // They are known now, so the next question goes at once.
    await e.enter('and now');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
  });

  it('are shown before they are sent in windows of any size', async () => {
    for (const [rows, cols] of [[24, 20], [24, 40], [24, 80], [50, 180], [10, 60], [4, 30]] as const) {
      const d = new Driver();
      d.app.resize(rows, cols);
      await d.open('a.txt', `${Array.from({ length: 40 }, (_, i) => `row ${i} ${'x'.repeat(200)}`).join('\n')}\n`);
      await typed(d, { 1: 'PP', 40: 'PP' });
      await typed(d, {}, "CHANGE 'row 0' 'row zero';AI why");
      expect(requests).toHaveLength(0);
      // A changed line is complete, over as many rows as it needs.
      if (rows > 4) expect(d.text).toMatch(/^ \*000001 {3}row zero/m);
      for (const row of d.app.render().lines) expect(row.flatMap(runCells)).toHaveLength(cols);
      for (let i = 0; i < 90 && !d.text.includes('000040'); i++) await d.send(f(8));
      expect(d.text).toMatch(/^ {2}000040 {3}row 39/m);
    }
    // The rows themselves fit any width. Marks and wide characters are never cut in two.
    const text = '\u6f22\u5b57 \u200b\tabc'.repeat(8);
    for (let width = 20; width < 200; width++) {
      const [row] = reviewRows({ mark: 1, lines: [{ id: 7, number: 12, text, hidden: true }] }, new Set([7]), width);
      expect(textColumns(row?.text ?? '')).toBeLessThan(width);
      expect(row?.text.startsWith(' *000012 X ')).toBe(true);
    }
  });

  /** Presses Enter until the question is sent, and returns all that the panel showed before that. */
  async function readAll(d: Driver, next: InputEvent): Promise<{ shown: string; presses: number }> {
    let shown = d.text;
    let presses = 0;
    for (; !requests.length && presses < 5000; presses++) {
      await release();
      const before = d.text;
      await d.send(d.text.includes('TO CH') ? next : key('Enter'));
      if (!requests.length) shown += `\n${d.text}`;
      // Nothing is sent while the title still counts rows.
      if (requests.length) expect(before).toContain('CHECK, THEN');
    }
    return { shown, presses };
  }

  it('asks when P was typed ahead for a row that scrolled meanwhile', async () => {
    const click = (row: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col: 1 } });
    for (const scrolled of [true, false]) {
      const d = new Driver();
      await d.open('a.txt', `${Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n')}\n`);
      requests.length = 0;
      await d.send(...(scrolled ? [f(8)] : []), click(7), 'P2', key('Enter'), commandLine, key('EraseEof'), 'AI why', key('Enter'));
      if (scrolled) expect(d.text).toContain('THESE LINES WILL BE SENT');
      else await d.see(/about lines 5 to 6|about lines 5-6|about line/);
      expect(requests).toHaveLength(scrolled ? 0 : 1);
    }
  });

  it('asks when P was typed ahead for another screen', async () => {
    const click = (row: number): InputEvent => ({ type: 'mouse', action: 'down', at: { row, col: 1 } });
    const ask = ['P2', key('Enter'), commandLine, key('EraseEof'), 'AI why', key('Enter')];
    const d = new Driver();
    const lines = `${Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
    await d.open('b.txt', lines);
    await d.send(f(2));
    await d.open('a.txt', lines);
    requests.length = 0;
    // F9 shows the other file, but the click was made for this one.
    await d.send(f(9), click(7), ...ask);
    expect(d.text).toContain('THESE LINES WILL BE SENT');
    expect(requests).toHaveLength(0);
  });

  it('sends nothing to check while the window is smaller than the panel', async () => {
    for (const [rows, cols] of [[3, 80], [24, 14]] as const) {
      const d = new Driver();
      await d.open('a.txt', 'mine\nz\n');
      await typed(d, { 1: 'P' });
      d.app.resize(rows, cols);
      requests.length = 0;
      await typed(d, {}, 'CHANGE ALL mine yours;AI why');
      for (let i = 0; i < 3; i++) { await release(); await d.send(key('Enter')); }
      expect(d.text).toContain('WINDOW TOO');
      expect(requests).toHaveLength(0);
      d.app.resize(24, 80);
      await readAll(d, f(8));
      expect(requests).toHaveLength(1);
    }
  });

  it('does not count rows as seen that SPLIT only drew to find the cursor', async () => {
    const d = new Driver();
    await d.open('a.txt', `${Array.from({ length: 300 }, (_, i) => `old ${i}`).join('\n')}\n`);
    await typed(d, { 1: 'PP', 300: 'PP' });
    requests.length = 0;
    await typed(d, {}, 'CHANGE ALL old new;AI why');
    expect(d.text).toContain('282 MORE ROWS TO CHECK: F8');
    // Typed ahead: the user gets no frame between the keys, so the second page was never shown.
    // SPLIT, with the cursor near the top, opens another screen and F9 comes back.
    // The third page has 19 rows; one of them would also be on the second page.
    await d.send(f(8), f(2), f(9), f(8));
    expect(d.text).toContain('263 MORE ROWS TO CHECK: F8');
    expect(requests).toHaveLength(0);
  });

  it('are not sent before each new row was on the screen', async () => {
    for (const next of [key('Enter'), f(8)]) {
      for (const [rows, cols] of [[4, 80], [4, 20], [5, 40], [24, 80]] as const) {
        // Backspace joins a line that was not picked to the picked one.
        const d = new Driver();
        await d.open('a.txt', `mine\n${'y'.repeat(60)} UNPICKED SECRET\nz\n`);
        await typed(d, { 1: 'P' });
        const s = session(d);
        s.cursor = { zone: 'text', id: s.dataLines()[1]?.id ?? 0, col: 0 };
        await d.send(key('Backspace'));
        d.app.resize(rows, cols);
        requests.length = 0;
        await typed(d, {}, 'AI why');
        const { shown } = await readAll(d, next);
        const all = shown.split('\n').filter((l) => /^ \*[\d ]/.test(l)).map((l) => l.slice(11)).join('').replace(/\s+/g, '');
        expect(all, `${rows}x${cols}`).toContain('UNPICKEDSECRET');
      }
    }
    // More lines than fit. The title counts them, and F8 goes on from where the panel is.
    const d = new Driver();
    await d.open('a.txt', `${Array.from({ length: 300 }, (_, i) => `old ${i}`).join('\n')}\n`);
    await typed(d, { 1: 'PP', 300: 'PP' });
    requests.length = 0;
    await typed(d, {}, 'CHANGE ALL old new;AI why');
    expect(d.text).toContain('282 MORE ROWS TO CHECK: F8');
    const start = d.text;
    await d.send(f(8));
    expect(d.text).toContain('264 MORE ROWS TO CHECK: F8');
    const { shown, presses } = await readAll(d, f(8));
    for (let i = 0; i < 300; i++) expect(`${start}\n${shown}\n`).toMatch(new RegExp(`new ${i} *\\n`));
    expect(presses).toBeLessThan(18);
  });

  it('show blanks, tabs, control and wide characters of a new line completely', async () => {
    const d = new Driver();
    const odd = `a\tb\u200b${'\u6f22\u5b57'.repeat(20)}\u0007end   `;
    await d.open('a.txt', `${odd}\nx\n`);
    await typed(d, { 1: 'P' });
    const s = session(d);
    s.cursor = { zone: 'text', id: s.dataLines()[0]?.id ?? 0, col: 0 };
    await d.send('Q');
    d.app.resize(6, 24);
    requests.length = 0;
    await typed(d, {}, 'AI why');
    const { shown } = await readAll(d, f(8));
    const all = [...new Set(shown.split('\n').filter((l) => l.startsWith(' *')))].map((l) => l.slice(11).trimEnd()).join('');
    expect(all.match(/\u6f22/g)?.length).toBeGreaterThan(0);
    for (const mark of ['<U+200B>', '<U+0007>', 'end\u00b7\u00b7\u00b7', '\u00bb']) expect(all.replace(/\s/g, '')).toContain(mark);
  });

  it('that a macro took away are never replaced by the whole file without a look', async () => {
    for (const macro of ['reset1', 'procres', 'resetp', 'nested']) {
      for (const together of [true, false]) {
        const d = await withMacros(ten);
        await typed(d, { 2: 'P' });
        requests.length = 0;
        if (together) await typed(d, {}, `${macro};AI why`);
        else { await typed(d, {}, macro); await typed(d, {}, "FIND 't3z'"); await typed(d, {}, 'AI why'); }
        expect(requests, macro).toHaveLength(0);
        expect(d.text, macro).toContain('THE WHOLE FILE WILL BE SENT: 10 LINES');
        await release();
        await d.enter();
        await d.see(/Fine\./);
        expect(requests).toHaveLength(1);
        // The user knows it now.
        await release();
        await d.send(f(3));
        await typed(d, {}, 'AI again');
        await vi.waitFor(() => expect(requests).toHaveLength(2));
      }
    }
    // A macro that takes the typed P for itself, so that nothing was ever picked.
    const e = await withMacros(ten);
    requests.length = 0;
    await typed(e, { 2: 'P' }, 'takes1');
    expect(picked(e)).toEqual([]);
    await typed(e, {}, 'AI why');
    expect(requests).toHaveLength(0);
    expect(e.text).toContain('THE WHOLE FILE WILL BE SENT');
    // With older picked lines, these are not sent in place of the ones that the user means.
    for (const line of ['takes1;AI why', 'takes1']) {
      const h = await withMacros(ten);
      await typed(h, { 5: 'P' });
      await typed(h, { 2: 'P' }, line);
      if (line === 'takes1') await typed(h, {}, 'AI why');
      expect(requests).toHaveLength(0);
      expect(h.text).toMatch(/^ \*000005 {3}t4z/m);
    }
    // The user's own RESET is a decision for the whole file.
    const g = await withMacros(ten);
    await typed(g, { 2: 'P' });
    await typed(g, {}, 'reset1');
    await typed(g, {}, 'RESET');
    await typed(g, {}, 'AI why');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
  });

  it('are not known when P was typed before the lines changed on the screen', async () => {
    for (const ahead of [true, false]) {
      const d = await withMacros('t0z\nt1z\nt2z');
      requests.length = 0;
      const s = session(d);
      s.command = 'swap1';
      s.cursor = { zone: 'cmd', id: 0, col: 0 };
      const pick: InputEvent[] = [{ type: 'mouse', action: 'down', at: { row: d.text.split('\n').findIndex((l) => l.includes('000001')), col: 1 } }, { type: 'text', text: 'P' }, key('Enter')];
      if (ahead) await d.send(key('Enter'), ...pick);
      else { await d.send(key('Enter')); await d.send(...pick); }
      expect(lines(d)).toEqual(['t2z', 't1z', 't0z']);
      expect(picked(d)).toEqual(['t2z']);
      await typed(d, {}, 'AI why');
      if (ahead) { expect(requests).toHaveLength(0); expect(d.text).toMatch(/^ \*000001 {3}t2z/m); }
      else await vi.waitFor(() => expect(requests).toHaveLength(1));
    }
  });

  it('are not mixed up with a line command that nothing used', async () => {
    const d = await withMacros(ten);
    requests.length = 0;
    await typed(d, { 2: 'PICK' }, 'noproc;AI why');
    expect(d.text).toContain('LINE COMMAND NOT USED');
    expect(requests).toHaveLength(0);
  });

  it('that were typed with CAPS ON need no look because of the upper case', async () => {
    const d = new Driver();
    await d.open('a.txt', FILE);
    await d.send(commandLine, 'CAPS ON', key('Enter'));
    const s = session(d);
    s.cursor = { zone: 'text', id: s.dataLines()[1]?.id ?? 0, col: 0 };
    await d.send('new ');
    requests.length = 0;
    await typed(d, { 2: 'P' }, 'AI why');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(sentOf(0)).toContain(lines(d)[1]);
    expect(lines(d)[1]).toMatch(/^NEW/);
  });

  it('say which questions are not sent when another editor adds some', async () => {
    const d = new Driver();
    const path = await d.open('a.txt', FILE);
    await typed(d, { 2: 'P' }, 'AI one');
    await d.see(/Fine\./);
    const other = new Driver({ dir: d.dir, key: '' });
    await other.app.openFile(path, { browse: true });
    await other.enter('AI two');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await other.idle();
    await d.enter('three');
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    await d.idle();
    expect(requests.at(-1)?.body.input.map((m) => m.content).slice(1)).toEqual(['one', 'Fine.', 'three']);
    await d.send({ type: 'wheel', lines: -100 });
    const text = d.text.replace(/\s+/g, ' ');
    expect(text).toMatch(/===> one .*===> two .*The last question above, with its answer, is not sent.*===> three/);
    expect(text).toContain('PART OF THE CONVERSATION IS NOT SENT');
    expect(text).not.toContain('conversation above is not sent');
  });
});
