import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CommandError, type Message } from '@ispf/core';
import { stateFolder } from '@ispf/files';
import type { AiEdit, AiEdits } from './aiedits.ts';

/** Changes that the AI proposed with an answer. */
export interface AiProposal extends AiEdits {
  /** The user took them into the file. */
  readonly taken: boolean;
  /** Why they cannot be taken. */
  readonly problem?: string;
}

/** One question with its answer. */
export interface AiTurn {
  readonly question: string;
  readonly answer: string;
  /** Why the answer is not complete, for example because the user cancelled it. */
  readonly note?: string;
  /** A proposal that could not be read, as it came. It is shown, but never sent as a part of the answer. */
  readonly raw?: string;
  /** Finds the turn again, to change its proposal. */
  readonly id?: string;
  readonly proposal?: AiProposal;
  /** Only these lines were sent, such as "lines 5 to 9". Missing for the whole file. */
  readonly picked?: string;
}

/** The questions and answers about one file. */
export interface AiConversation {
  /** Reads the conversation again, because another panel or editor may have added to it. */
  load(): { readonly turns: readonly AiTurn[]; readonly warning?: Message };
  add(turn: AiTurn): void;
  /** Replaces the turn with the same id. */
  replace(turn: AiTurn): void;
  clear(): void;
}

export interface AiKey {
  readonly value: string;
  readonly source: 'file' | 'environment';
}

const KEY_FILE = 'openapi.key';
const defaultFolder = (): string => join(homedir(), '.config', 'ispf');

/**
 * Folder of the key and the conversations: ~/.config/ispf. An editor whose other data is
 * somewhere else, through ISPF_HOME or in a test, keeps these there too.
 */
export function aiFolder(folder: string): string {
  return process.env['ISPF_HOME'] || folder !== stateFolder() ? folder : defaultFolder();
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errorCode = (e: unknown): string => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : 'unknown error');

/**
 * A key goes into a request header. An invalid header makes fetch fail with a message that
 * contains the header, so anything that cannot be a key must be refused before that.
 */
export const isKey = (text: string): boolean => /^[\x21-\x7e]{16,1000}$/.test(text) && !isAssignment(text);

/** A line from a shell profile, such as `export OPENAI_API_KEY=...`, in place of the key itself. */
export const isAssignment = (text: string): boolean => /^((export|set)\s+)?[A-Za-z_]\w*\s*=\s*[^=\s]/i.test(text);

/** Text that holds an OpenAI key, typed into a place where it does not belong. */
export const holdsKey = (text: string): boolean => /\bsk-[\w-]{16,}/.test(text);

/** Writes a file that only the user can read. The old content stays until the new one is complete. */
function writePrivate(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  // One left by a crash could have other permissions, and 'wx' also refuses to follow a link.
  rmSync(temp, { force: true });
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

/** A lock that does not change for this long was left by an editor that ended. Holding one takes milliseconds. */
const STALE_LOCK_MS = 1500;
const LOCK_WAIT_MS = 10_000;

/**
 * Runs `action` while no other editor changes the file. The lock is a second file that only
 * one process can create. Its age is measured here, as clocks of a network disk can differ.
 */
function locked<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  const own = randomUUID();
  const started = performance.now();
  let seen = '';
  let since = started;
  for (;;) {
    try {
      writeFileSync(lock, own, { mode: 0o600, flag: 'wx' });
      break;
    } catch (e) {
      // Windows reports a file that is just being deleted as EPERM.
      const busy = errorCode(e) === 'EEXIST' || (process.platform === 'win32' && errorCode(e) === 'EPERM');
      if (!busy || performance.now() - started > LOCK_WAIT_MS) throw e;
    }
    const holder = readLock(lock);
    if (holder !== seen) [seen, since] = [holder, performance.now()];
    else if (performance.now() - since > STALE_LOCK_MS) rmSync(lock, { force: true });
    // A short sleep of the whole process; the random part keeps two editors from marching in step.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 8);
  }
  try {
    return action();
  } finally {
    // After a long pause of this process another one may have taken over.
    if (readLock(lock) === own) rmSync(lock, { force: true });
  }
}

function readLock(lock: string): string {
  try { return readFileSync(lock, 'utf8'); } catch { return ''; }
}

/** Takes away the rights of other users. */
function tighten(path: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    if (statSync(path).mode & 0o077) chmodSync(path, mode);
  } catch { /* missing, or owned by someone else */ }
}

/** The real path of a file that may not exist yet, so that links lead to the same conversation. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const folder = dirname(path);
    return folder === path ? path : join(realPath(folder), basename(path));
  }
}

/** The OpenAI key and the conversations on disk. */
export class AiStore {
  constructor(readonly folder: string, private readonly environmentKey = process.env['OPENAI_API_KEY'] ?? '') {}

  get keyPath(): string {
    return join(this.folder, KEY_FILE);
  }

  /** The stored key, or the one of the environment. Fails when the key cannot be used. */
  key(): AiKey | undefined {
    let text = '';
    try {
      text = readFileSync(this.keyPath, 'utf8');
      tighten(this.keyPath, 0o600);
    } catch (e) {
      // Another key must not be used silently in place of one that cannot be read.
      if (errorCode(e) !== 'ENOENT') throw new CommandError('API key not readable', `${this.keyPath} cannot be read (${errorCode(e)})`);
    }
    const stored = text.trim();
    if (stored) {
      if (!isKey(stored)) throw new CommandError('API key file not valid', `${this.keyPath} must hold the key and nothing else`);
      return { value: stored, source: 'file' };
    }
    const own = this.environmentKey.trim();
    if (!own) return undefined;
    if (!isKey(own)) throw new CommandError('API key not valid', 'OPENAI_API_KEY does not hold a usable key');
    return { value: own, source: 'environment' };
  }

  saveKey(key: string): void {
    this.prepare(this.folder);
    writePrivate(this.keyPath, `${key}\n`);
  }

  /** False when there was no stored key. */
  deleteKey(): boolean {
    try {
      rmSync(this.keyPath);
      return true;
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return false;
      throw e;
    }
  }

  private prepare(folder: string): void {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // A folder that the user chose with ISPF_HOME keeps its permissions.
    if (folder !== this.folder || folder === defaultFolder()) tighten(folder, 0o700);
  }

  /** The conversation about a file; without a path it lasts only as long as the returned object. */
  conversation(path: string): AiConversation {
    if (!path) return new MemoryConversation();
    const real = realPath(path);
    const hash = createHash('sha256').update(real).digest('hex').slice(0, 12);
    // The name is for people; the hash keeps files with the same name in different folders apart.
    const name = basename(real).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 60).toWellFormed();
    const folder = join(this.folder, 'context');
    return new FileConversation(join(folder, `${name}.${hash}.json`), real, () => this.prepare(folder));
  }
}

const exchange = (turns: readonly AiTurn[], turn: AiTurn): AiTurn[] => turns.map((t) => (t.id !== undefined && t.id === turn.id ? turn : t));

class MemoryConversation implements AiConversation {
  private turns: readonly AiTurn[] = [];
  load(): { turns: readonly AiTurn[] } { return { turns: this.turns }; }
  add(turn: AiTurn): void { this.turns = [...this.turns, turn]; }
  replace(turn: AiTurn): void { this.turns = exchange(this.turns, turn); }
  clear(): void { this.turns = []; }
}

class FileConversation implements AiConversation {
  /** Answers of this panel that could not be written yet. They follow those of the file. */
  private unsaved: readonly AiTurn[] = [];

  constructor(private readonly file: string, private readonly path: string, private readonly prepare: () => void) {}

  load(): { turns: readonly AiTurn[]; warning?: Message } {
    const { turns, ...rest } = this.read();
    return { turns: [...turns, ...this.unsaved], ...rest };
  }

  private read(): { turns: readonly AiTurn[]; warning?: Message } {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return { turns: [] };
      // Going on without it would replace it at the next answer.
      throw new CommandError('Conversation not readable', `${this.file} cannot be read (${errorCode(e)})`);
    }
    tighten(this.file, 0o600);
    const turns = parseTurns(text);
    if (turns) return { turns };
    const kept = `${this.file}.${new Date().toISOString().replace(/\D/g, '')}.bad`;
    try {
      renameSync(this.file, kept);
    } catch (e) {
      throw new CommandError('Conversation is damaged', `${this.file} is damaged and cannot be renamed (${errorCode(e)})`);
    }
    return { turns: [], warning: { short: 'Conversation was damaged', long: `A new one starts. The damaged file was kept as ${kept}`, severity: 'warning' } };
  }

  add(turn: AiTurn): void {
    this.unsaved = [...this.unsaved, turn];
    this.write((turns) => turns);
  }

  replace(turn: AiTurn): void {
    this.unsaved = exchange(this.unsaved, turn);
    this.write((turns) => exchange(turns, turn));
  }

  private write(change: (turns: readonly AiTurn[]) => readonly AiTurn[]): void {
    try {
      this.prepare();
      // Other panels and editors add to the same file, so it is read again before each change.
      locked(this.file, () => {
        const turns = [...change(this.read().turns), ...this.unsaved];
        writePrivate(this.file, JSON.stringify({ version: 1, path: this.path, updated: new Date().toISOString(), turns }, null, 1));
      });
      this.unsaved = [];
    } catch (e) {
      if (e instanceof CommandError) throw e;
      throw new CommandError('Conversation not saved', `It is kept only until you leave this file: ${this.file} cannot be written (${errorCode(e)})`);
    }
  }

  clear(): void {
    try {
      if (statSync(this.file, { throwIfNoEntry: false })) locked(this.file, () => rmSync(this.file, { force: true }));
    } catch (e) {
      throw new CommandError('Conversation not deleted', `${this.file} cannot be deleted (${errorCode(e)})`);
    }
    this.unsaved = [];
  }
}

function parseProposal(data: unknown): AiProposal | undefined {
  if (!isRecord(data) || typeof data['summary'] !== 'string' || typeof data['taken'] !== 'boolean' || !Array.isArray(data['edits'])) return undefined;
  const list: readonly unknown[] = data['edits'];
  const edits: AiEdit[] = [];
  for (const e of list) {
    if (!isRecord(e) || typeof e['oldText'] !== 'string' || typeof e['newText'] !== 'string') return undefined;
    edits.push({ oldText: e['oldText'], newText: e['newText'] });
  }
  return { summary: data['summary'], edits, taken: data['taken'], ...(typeof data['problem'] === 'string' ? { problem: data['problem'] } : {}) };
}

/** Undefined when the text is not a conversation. */
function parseTurns(text: string): AiTurn[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(data) || !Array.isArray(data['turns'])) return undefined;
  const list: readonly unknown[] = data['turns'];
  const turns: AiTurn[] = [];
  for (const t of list) {
    if (!isRecord(t)) return undefined;
    const { question, answer, note, raw, id, picked } = t;
    if (typeof question !== 'string' || typeof answer !== 'string') return undefined;
    const proposal = t['proposal'] === undefined ? undefined : parseProposal(t['proposal']);
    if (t['proposal'] !== undefined && !proposal) return undefined;
    turns.push({ question, answer, ...(typeof note === 'string' ? { note } : {}), ...(typeof raw === 'string' ? { raw } : {}), ...(typeof id === 'string' ? { id } : {}), ...(proposal ? { proposal } : {}), ...(typeof picked === 'string' ? { picked } : {}) });
  }
  return turns;
}
