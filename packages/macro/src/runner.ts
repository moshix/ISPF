import { readFile, readdir } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { CommandError, type EditSession, type Message } from '@ispf/core';
import type { MacroHost, RexxEngine } from './engine.ts';
import { MacroAbort, MacroContext, type DialogHost, type VariablePools } from './isredit.ts';

export interface MacroTerminal {
  say(text: string): void;
  pull(): Promise<string>;
  /** Panels of ISPEXEC DISPLAY; without it the service is not available. */
  readonly dialog?: DialogHost;
}
const EXTENSIONS = ['', '.rexx', '.rex', '.rx', '.exec', '.cmd'];
const MAX_LEVEL = 255;

/**
 * Regina traces every command with a nonzero return code, even without TRACE. For
 * edit macros that is normal (4 means "not found"), so those lines are dropped,
 * unless the macro uses TRACE itself.
 */
function traceFilter(source: string, show: (text: string) => void): (text: string) => void {
  if (/\btrace\b/i.test(source)) return show;
  let clause: string | undefined;
  return (text) => {
    const held = clause;
    clause = undefined;
    if (/^\s*\d+ \*-\* /.test(text)) {
      if (held !== undefined) show(held);
      clause = text;
      return;
    }
    if (held !== undefined && /\+\+\+ RC=/.test(text)) return;
    if (held !== undefined) show(held);
    show(text);
  };
}

/** Finds and runs edit macros. */
export class MacroRunner {
  private abort: AbortController | undefined;
  private level = 0;

  constructor(
    private readonly engine: () => RexxEngine,
    private readonly folders: () => readonly string[],
    private readonly pools: VariablePools,
    private readonly terminal: MacroTerminal,
  ) {}

  get running(): boolean {
    return this.level > 0;
  }

  /** Halts the running macro and every macro that called it. */
  interrupt(): void {
    this.abort?.abort();
  }

  /** Macros are found only in the macro folders, never in the current folder. */
  async find(name: string): Promise<string | undefined> {
    if (!/^[\w@#$-]{1,64}$/.test(name)) return undefined;
    for (const folder of this.folders()) {
      const files = await readdir(folder).catch((): string[] => []);
      const hit = files.find((f) => EXTENSIONS.includes(parse(f).ext.toLowerCase()) && parse(f).name.toLowerCase() === name.toLowerCase());
      if (hit) return join(folder, hit);
    }
    return undefined;
  }

  async run(s: EditSession, name: string, args: string): Promise<number | undefined> {
    const path = await this.find(name);
    if (!path) return undefined;
    if (this.level >= MAX_LEVEL) throw new CommandError('Macro nesting too deep', 'Macros can be nested 255 levels deep', 24);
    // A shebang line lets a macro also run from the shell, but it is not REXX.
    const source = (await readFile(path, 'utf8')).replace(/^#!.*/, '').replace(/\r\n?/g, '\n');
    if (this.level === 0) this.abort = new AbortController();
    const signal = this.abort!.signal;
    const before = s.store.snapshot();
    const picked = s.picked.save();
    const savedLabels = new Map(s.macroLabels);
    const level = ++this.level;
    s.macroLevel = level;
    s.message = undefined;
    const context = new MacroContext(s, level, args, `${name} ${args}`.trim(), this.pools, this.terminal.dialog);
    const trace = traceFilter(source, (t) => this.terminal.say(t));
    const host: MacroHost = {
      execute: async (c) => {
        const result = await context.execute(c);
        // An inner macro was halted, so its callers must not go on.
        signal.throwIfAborted();
        return result;
      },
      say: (t) => this.terminal.say(t),
      trace,
      pull: () => this.terminal.pull(),
    };
    try {
      const outcome = await this.engine().run({ name: path, source, args, environments: ['TSO', 'ISREDIT', 'ISPEXEC'], defaultEnvironment: 'TSO' }, host, signal);
      switch (outcome.kind) {
        case 'completed': {
          const last = s.message as Message | undefined;
          const error = last?.severity === 'error' ? last : undefined;
          s.message = outcome.rc >= 12 && error ? error : undefined;
          if (context.message) {
            s.setMessage(context.message.short, context.message.long);
            s.alarm = context.message.alarm;
          } else if (outcome.rc >= 12 && !error) {
            s.setMessage(`Macro ${name} RC=${outcome.rc}`, `Macro ${name} ended with return code ${outcome.rc}`, 'error');
          }
          if (outcome.rc === 1) s.cursor = { zone: 'cmd', id: 0, col: 0 };
          return outcome.rc;
        }
        case 'cancelled':
          throw new CommandError('Macro interrupted');
        case 'rexxError':
          throw new CommandError(`Macro ${name} error`, outcome.message.split('\n').at(-1) || `REXX error ${outcome.code} in macro ${name}`, 20);
        case 'engineFailure':
          throw new CommandError('REXX not available', outcome.message.split('\n')[0] || 'The REXX interpreter could not run', 20);
      }
    } catch (e) {
      if (signal.aborted) {
        // The outermost macro undoes the work of all levels.
        if (level === 1) {
          s.store.restore(before);
          s.picked.restore(picked);
        }
        throw new CommandError('Macro interrupted', `Macro ${name} was stopped and its changes were undone`);
      }
      if (e instanceof MacroAbort) throw new CommandError(`Macro ${name} stopped`, e.message, 20);
      throw e;
    } finally {
      context.finish();
      this.level--;
      s.macroLevel = this.level;
      s.macroLabels.clear();
      for (const [k, v] of savedLabels) s.macroLabels.set(k, v);
      if (s.cursor.id > 0 && s.store.indexOf(s.cursor.id) < 0) s.cursor = { zone: 'cmd', id: 0, col: 0 };
      s.clampTop();
    }
  }
}
