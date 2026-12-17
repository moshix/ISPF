import { CommandError, EditSession, defaultProfile, frameText, type EditHost, type SessionOptions } from '@ispf/core';

export interface FakeHost extends EditHost {
  readonly files: Map<string, string[]>;
  readonly clips: Map<string, readonly string[]>;
}

export function fakeHost(): FakeHost {
  const files = new Map<string, string[]>();
  const clips = new Map<string, readonly string[]>();
  return {
    files, clips,
    save: async (s) => void files.set(s.name, s.dataLines().map((l) => l.text)),
    readText: async (n) => { const f = files.get(n); if (!f) throw new CommandError('Not found'); return f; },
    writeText: async (n, lines, mode) => {
      if (mode === 'create' && files.has(n)) throw new CommandError('Already exists', 'x', 8);
      files.set(n, [...lines]);
    },
    clipboardWrite: async (n, l) => void clips.set(n, l),
    clipboardRead: async (n) => clips.get(n),
    clipboardList: () => [...clips.keys()],
    runMacro: async () => undefined,
    loadProfile: defaultProfile,
    saveProfile: () => undefined,
  };
}

export function open(lines: readonly string[], options?: SessionOptions, type = 'TXT'): EditSession & { host: FakeHost } {
  const s = new EditSession('TEST', type, lines.map((text) => ({ text })), fakeHost(), options);
  s.fillEmpty();
  return s as EditSession & { host: FakeHost };
}

export const texts = (s: EditSession): string[] => s.dataLines().map((l) => l.text);
export const screen = (s: EditSession): string[] => frameText(s.render());

/** Types a line command on data line `n` (1-based). */
export function lc(s: EditSession, n: number, command: string): void {
  const line = s.store.at(s.store.dataAt(n));
  if (!line) throw new Error(`no line ${n}`);
  s.lineCommands.set(line.id, command.padEnd(6, '\0').toUpperCase());
}

export async function cmd(s: EditSession, command: string): Promise<void> {
  s.command = command;
  await s.enter();
}
export async function type(s: EditSession, n: number, col: number, text: string): Promise<void> {
  const line = s.store.at(s.store.dataAt(n));
  s.cursor = { zone: 'text', id: line?.id ?? 0, col };
  await s.handle({ type: 'text', text });
}
