import {
  CommandError, builtInCommand, clusterEnd, clusterStart, commandText, destinationIndex, executePrimary, numberFormat, overlay, resolveLine, ruler,
  type EditLine, type EditSession, type LineKind,
} from '@ispf/core';
import type { HostCommand, HostResult } from './engine.ts';
import { readFile } from 'node:fs/promises';
import { findDialogFile, findMessage, showMessage, substitute, variableNames, type DialogMessage, type ShownMessage } from './messages.ts';
import type { DialogTrace, SuspendedFunction, TraceContext, VariableWatch } from './dialogtrace.ts';
import { DialogVariables, PanelError, PanelRun, parsePanel, type TableView } from './panel.ts';
import type { MacroRun } from './runner.ts';
import { TableDisplays } from './tabledisplay.ts';
import { isTableService, type DialogTable, type FunctionPool, type SaveConflict, type TableLibraries, type TableServiceResult, type TableServices } from './tableservices.ts';

/** Variables shared between macros (VPUT) and kept between sessions (VPUT ... PROFILE). */
export interface VariablePools {
  readonly shared: Map<string, string>;
  readonly profile: Map<string, string>;
  saveProfile(): void;
}

/** Where ADDPOP puts the pop-up windows of the following displays: offsets from the default place. */
export interface PopupPlace {
  readonly row: number;
  readonly col: number;
}
export interface DialogResult {
  /** 0 after Enter, 8 after END, 20 after an error in the panel. */
  readonly rc: number;
  readonly error?: string;
}
/** What the application gives macros for ISPEXEC DISPLAY. */
export interface DialogHost {
  /** Folders with panel definitions; each one's msgs folder has the message definitions. */
  panelFolders(): readonly string[];
  /** A panel, or the message with this id, that belongs to the editor. It is used when no panel folder has one. */
  builtInPanel?(name: string): { readonly text: string } | undefined;
  builtInMessage?(id: string): DialogMessage | undefined;
  /** A system variable for a program that runs in `session`. The menus and Dialog Test use the same ones. */
  systemVariable?(name: string, session: EditSession): string | undefined;
  /** Shows a panel of a macro that runs in `session`, until the user is done with it. */
  display(run: PanelRun, popup: PopupPlace | undefined, session: EditSession): Promise<DialogResult>;
  /** The same for the table of TBDISPL. */
  displayTable?(view: TableView, popup: PopupPlace | undefined, session: EditSession): Promise<DialogResult>;
  /**
   * Asks whether a table replaces a file that is not the one it was read from. Without it the answer
   * is no, and so it is for a run that was stopped. With `ending` the program is over and the user
   * chose to save its tables: then it is always asked, and after a no the table gets another name.
   */
  replaceTable?(conflict: SaveConflict, run: MacroRun | undefined, ending?: boolean): Promise<boolean>;
  /** Asks whether to save the tables that a run left open with changes, also when it was stopped. Without it the answer is no. */
  saveTables?(tables: readonly DialogTable[], run: MacroRun): Promise<boolean>;
}
/** The table services of the dialog to which the macro belongs. */
export interface TableHost {
  readonly services: TableServices;
  /** Asked for each service, because the user can change the settings. */
  libraries(): TableLibraries;
}
/** The traces and breakpoints of Dialog Test on the screen of a program. */
export interface ContextTrace {
  readonly trace: DialogTrace;
  readonly context: TraceContext;
  /** The services are those that the user calls in Dialog Test. They are traced there already, but for their variables. */
  readonly test?: boolean;
}
/** What a service gave, before CONTROL ERRORS counts. */
interface Outcome {
  readonly rc: number;
  readonly set: Map<string, string>;
  /** The message, for a severe error. */
  readonly failure?: string | undefined;
}
export interface ContextOptions {
  /** Undefined, as nearly always, without Dialog Test on this screen. */
  trace?(): ContextTrace | undefined;
  /** For the service LOG. Without it that is not available. */
  log?(short: string, long: string): void;
  /** The run of the macro, for questions to the user. */
  readonly run?: MacroRun;
  /** The macro is a CLIST, or a CLIST called it: it must not leave a macro behind that later runs without this. */
  readonly restricted?: boolean;
  /** The &NAMEs in the text of the commands were replaced already, as a CLIST does itself. */
  readonly substituted?: boolean;
  /** Without it the table services are not available. */
  tables?(): TableHost | undefined;
}
const PANEL_EXTENSIONS = ['', '.pnl', '.panel', '.txt'];

/** Stops a macro after a severe error, as ISPF does unless CONTROL ERRORS RETURN is set. */
export class MacroAbort extends Error {}

type Values = readonly (string | undefined)[];
const pad = (n: number, width = 6): string => String(n).padStart(width, '0');
const onOff = (b: boolean): string => (b ? 'ON' : 'OFF');
const KINDS: Readonly<Record<string, LineKind>> = { DATALINE: 'data', NOTELINE: 'note', MSGLINE: 'msg', INFOLINE: 'info' };
/** Settings that a macro may assign with the syntax KEY = value, by running the command KEY value. */
const COMMAND_KEYS = new Set(['CAPS', 'HEX', 'NULLS', 'TABS', 'RECOVERY', 'AUTOSAVE', 'BOUNDS', 'HILITE', 'SHOWBLOCKS', 'PROFILE', 'IMACRO', 'NUMBER', 'AUTONUM']);
const FIXED: Readonly<Record<string, Values>> = {
  STATS: ['OFF'], PACK: ['OFF'], AUTOLIST: ['OFF', 'NOPRINT'], NOTES: ['ON'],
  RMACRO: ['NONE'], SETUNDO: ['STORAGE'], VERSION: ['01'], LEVEL: ['00'], SCAN: ['ON'], SAVE_LENGTH: ['0'], BLKSIZE: ['00000'],
};

/** KEY(value) operands of a service, with their keys in upper case. */
function keywordsOf(text: string): Map<string, string> {
  return new Map([...text.matchAll(/(\w+)\s*\(\s*([^)]*?)\s*\)/g)].map((m) => [m[1]!.toUpperCase(), m[2] ?? '']));
}

/** One running macro: interprets its ISREDIT and ISPEXEC commands against the session. */
export class MacroContext {
  private started = false;
  private processed = false;
  private returnErrors = false;
  private rangeCommand = '';
  private flowCount = 0;
  /** The panel of the last DISPLAY, which DISPLAY without PANEL shows again. */
  private lastPanel = '';
  /** Pop-up windows of ADDPOP; the last one is used. */
  private readonly popups: PopupPlace[] = [];
  /** CONTROL NONDISPL: the next display is not shown, and ENTER or END is taken as the answer. */
  private nondisplay: 'ENTER' | 'END' | undefined;
  private finished = false;
  /** The variables that the program gave to or got from services while it was traced: for an engine that cannot list them all. */
  private readonly seen = new Set<string>();
  /** Of the service that runs now, when variables are traced. */
  private watch: VariableWatch | undefined;
  /** Set by SETMSG, and shown on the next panel, or when the macro ends. */
  message: { short: string; long: string; alarm: boolean } | undefined;

  constructor(
    private readonly s: EditSession,
    private readonly level: number,
    private readonly args: string,
    private readonly typedCommand: string,
    private readonly pools: VariablePools,
    private readonly dialog?: DialogHost,
    private readonly options: ContextOptions = {},
  ) {}

  async execute(c: HostCommand): Promise<HostResult> {
    // An engine that was stopped can be late. The text was perhaps restored by now.
    if (this.finished) throw new MacroAbort('The macro has ended');
    let env = c.environment.toUpperCase();
    let text = c.text.trim();
    // "ISREDIT ..." also works as a command of the default environment and of ISPEXEC.
    const prefix = /^(ISREDIT|ISPEXEC)\s+/i.exec(text);
    if (prefix && env !== 'ISREDIT') {
      env = prefix[1]!.toUpperCase();
      text = text.slice(prefix[0].length);
    }
    // For PROCESS, 12 only says that no range and no destination were typed.
    const processing = env === 'ISREDIT' && /^PROCESS\b/i.test(text);
    const own = this.options.trace?.();
    const { rc, set, failure } = own?.trace.enabled ? await this.trace(own, env, text, c) : await this.perform(env, text, c);
    if (rc >= 12 && !this.returnErrors && !(processing && rc === 12)) throw new MacroAbort(`${failure || 'Severe error'} (RC ${rc} from "${text.slice(0, 60)}")`);
    return { rc, set };
  }

  /** Runs a command. `replaced`: the variables in its text are replaced already. */
  private async perform(env: string, text: string, c: HostCommand, replaced = this.options.substituted): Promise<Outcome> {
    const set = new Map<string, string>();
    let rc: number;
    /** A table service, which has set the error variables itself. */
    let service: TableServiceResult | undefined;
    try {
      if (env === 'ISREDIT') rc = await this.isredit(text, c, set);
      else if (env === 'ISPEXEC') {
        const result = await this.ispexec(text, c, set, replaced);
        if (typeof result === 'object') service = result;
        rc = typeof result === 'object' ? result.rc : result;
      } else rc = -3;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      rc = e.rc;
      this.s.setMessage(e.short, e.long, 'error');
    }
    if (rc >= 8 && !service) {
      set.set('ZERRSM', this.s.message?.short ?? '');
      set.set('ZERRLM', this.s.message?.long ?? '');
    }
    return { rc, set, failure: (service ?? this.s.message)?.long || (service ?? this.s.message)?.short };
  }

  // --------------------------------------------------------- Dialog Test

  /**
   * Runs a command with the traces and breakpoints of Dialog Test around it. The program gets all
   * changed variables with the result, so a change that the user makes at a breakpoint waits in
   * `pending`, and every later reader sees it there first.
   */
  private async trace({ trace, context: outer, test }: ContextTrace, environment: string, written: string, c: HostCommand): Promise<Outcome> {
    if (environment !== 'ISPEXEC' && environment !== 'ISREDIT') return this.perform(environment, written, c);
    const pending = new Map<string, string>();
    const own: HostCommand = { ...c, getVariables: async (names) => {
      const missing = names.filter((n) => !pending.has(n));
      const values = missing.length ? await c.getVariables(missing) : [];
      const got = new Map(missing.map((n, i) => [n, values[i]] as const));
      return names.map((n) => pending.get(n) ?? got.get(n));
    } };
    if (test) return this.watched(environment, written, own, trace.watching, pending);
    // A program that a CLIST calls runs in the context of that one, but has a name of its own.
    const context = c.program === undefined ? outer : { ...outer, program: c.program.toUpperCase() };
    const isService = environment === 'ISPEXEC';
    // The values count that the variables have now, and not after a breakpoint.
    const text = isService && !this.options.substituted ? await this.replaceNames(written, own) : written;
    const { rc, failure } = await trace.run(
      { ...context, environment, text, typed: written, origin: 'DIALOG', suspended: () => this.suspended(trace, own, pending) },
      (watch) => this.watched(environment, text, own, watch, pending, isService),
    );
    return { rc, set: pending, failure };
  }

  /** Runs a command, tells `watcher` which variables of the program it uses, and adds the new values to `pending`. */
  private async watched(environment: string, text: string, c: HostCommand, watcher: VariableWatch | undefined, pending: Map<string, string>, replaced?: boolean): Promise<Outcome> {
    // The log gets them only at the end: a panel tells which of its fields are hidden after its variables were read.
    const uses: (() => void)[] = [];
    const watch: VariableWatch | undefined = watcher && {
      read: (...use) => { uses.push(() => watcher.read(...use)); },
      stored: (...use) => { uses.push(() => watcher.stored(...use)); },
    };
    const own: HostCommand = { ...c, getVariables: async (names) => {
      const values = await c.getVariables(names);
      names.forEach((n, i) => { this.seen.add(n); if (values[i] !== undefined) watch?.read('F', n, values[i]); });
      return values;
    } };
    const outer = this.watch;
    this.watch = watch;
    try {
      const { rc, set, failure } = await this.perform(environment, text, own, replaced);
      const names = [...set.keys()];
      const before = watch && names.length ? await c.getVariables(names) : [];
      names.forEach((n, i) => { this.seen.add(n); watch?.stored('F', n, set.get(n) ?? '', before[i]); });
      for (const [n, value] of set) pending.set(n, value);
      return { rc, set: pending, failure };
    } finally {
      for (const use of uses) use();
      this.watch = outer;
    }
  }

  /**
   * What is in a hidden field, such as a password, must not get into the log of Dialog Test. To be
   * called before the display, for a value that the program gives, and after it, for a typed one.
   */
  private hideFields(run: PanelRun): void {
    const trace = this.options.trace?.()?.trace;
    if (!trace) return;
    const names = [...run.layout(80).fields, ...run.layoutModel(80).fields].filter((f) => f.attr.intens === 'NON').map((f) => f.name);
    trace.hide(names, names.map((n) => run.vars.get(n)));
  }

  /** This program, for the options of Dialog Test while it waits at a breakpoint. */
  private suspended(trace: DialogTrace, c: HostCommand, pending: Map<string, string>): SuspendedFunction {
    return {
      variables: {
        ...this.pool(c, pending),
        list: async () => {
          const all = await c.listVariables?.();
          // Only names that ISPF can use, so no compound variables of REXX.
          if (all) return new Map([...[...all].filter(([n]) => /^[A-Z@#$][A-Z0-9@#$]{0,7}$/.test(n)), ...pending]);
          // The engine cannot list them. These are at least those that services have used.
          const names = [...new Set([...this.seen, ...pending.keys()])].sort();
          const values = names.length ? await c.getVariables(names) : [];
          return new Map(names.flatMap((n, i) => { const value = values[i]; return value === undefined ? [] : [[n, value] as const]; }));
        },
      },
      pools: this.pools, tables: this.tables.services,
      execute: (text) => this.serviceForUser(trace, text, c, pending),
    };
  }

  /** A service that the user calls at a breakpoint. It must not use up or change what the program has set for its next panel. */
  private async serviceForUser(trace: DialogTrace, text: string, c: HostCommand, pending: Map<string, string>): Promise<{ rc: number; short?: string; long?: string }> {
    const { message, nondisplay, lastPanel, returnErrors } = this;
    const popups = [...this.popups];
    const last = this.s.message;
    const changes = new Map<string, string>();
    // Rows that the user selected and the program has not handled yet are still to come.
    const { tables } = this.options;
    const restore = tables?.() && TableDisplays.of(this.tables.services).keep();
    try {
      if (!/^SETMSG\b/i.test(text)) this.message = undefined;
      this.nondisplay = undefined;
      const { rc } = await this.watched('ISPEXEC', text, c, trace.watching, changes, true);
      const [short = '', long = ''] = [changes.get('ZERRSM'), changes.get('ZERRLM')];
      // The error is for the user, and not for the program.
      if (rc >= 8) for (const name of [...changes.keys()]) if (/^ZERR/.test(name)) changes.delete(name);
      for (const [name, value] of changes) pending.set(name, value);
      return rc >= 8 ? { rc, short, long } : { rc };
    } finally {
      restore?.();
      if (!/^SETMSG\b/i.test(text)) this.message = message;
      Object.assign(this, { nondisplay, lastPanel, returnErrors });
      this.popups.splice(0, Infinity, ...popups);
      this.s.message = last;
    }
  }

  // ------------------------------------------------------------- ISREDIT

  private async isredit(text: string, c: HostCommand, set: Map<string, string>): Promise<number> {
    const verb = /^\w+/.exec(text)?.[0].toUpperCase() ?? '';
    const rest = text.slice(verb.length).trim();
    if (verb === 'MACRO') return this.macro(rest, set);
    if (!this.started) throw new CommandError('Missing MACRO command', 'ISREDIT MACRO must be the first edit command of a macro', 28);
    if (verb === 'PROCESS') return this.process(rest);

    const query = /^\(\s*(\w*)\s*(?:,\s*(\w*)\s*)?\)\s*=\s*(\w+)\s*([^]*)$/.exec(text);
    if (query) {
      const { values, rc } = this.query(query[3]!.toUpperCase(), query[4]!.trim());
      [query[1], query[2]].forEach((name, i) => { if (name) set.set(name.toUpperCase(), values[i] ?? ''); });
      return rc;
    }
    const assign = /^(\w+)\s*([.\w]*)\s*=\s*([^]*)$/.exec(text);
    if (assign && (COMMAND_KEYS.has(verb) || verb in FIXED || ['LINE', 'LINE_AFTER', 'LINE_BEFORE', 'CURSOR', 'LABEL', 'XSTATUS', 'MASKLINE', 'TABSLINE', 'USER_STATE', 'DATA_CHANGED', 'DISPLAY_COLS'].includes(verb))) {
      return this.assign(verb, assign[2] ?? '', assign[3] ?? '', c);
    }
    // Line commands that the user typed are for the lines on the screen, so they run before the first change.
    if (['INSERT', 'SHIFT', 'TFLOW', 'TSPLIT'].includes(verb)) this.needProcess();
    switch (verb) {
      case 'INSERT': {
        const [ref = '', count = '1'] = rest.split(/\s+/);
        const i = this.line(ref);
        this.s.store.splice(i + 1, 0, Array.from({ length: Number(count) || 1 }, () => this.s.store.make(this.s.profile.maskLine, 'insert')));
        this.s.insertedLines = true;
        return 0;
      }
      case 'SHIFT': {
        const m = /^([()<>])\s*(\S+)(?:\s+(\d+))?$/.exec(rest);
        if (!m) throw new CommandError('Invalid SHIFT', 'Use SHIFT ( ) < or > with a line and an optional number of columns', 20);
        const n = Number(m[3] ?? 2) * (m[1] === '(' || m[1] === '<' ? -1 : 1);
        const i = this.line(m[2]!);
        if (m[1] === '(' || m[1] === ')') { this.s.shiftColumns(i, n); return 0; }
        return this.s.shiftData(i, n) ? 0 : 8;
      }
      case 'TFLOW': {
        const [ref = '', col] = rest.split(/\s+/);
        this.flowCount = this.s.textFlow(this.line(ref), col ? Number(col) : undefined);
        return 0;
      }
      case 'TSPLIT': {
        const [ref, col] = rest ? rest.split(/\s+/) : [];
        this.s.textSplit(ref ? this.line(ref) : this.line('.ZCSR'), col ? Number(col) - 1 : this.s.cursor.zone === 'text' ? this.s.cursor.col : 0, 0);
        return 0;
      }
      case 'MEND': return 0;
    }
    this.needProcess();
    return this.command(text);
  }

  /**
   * Runs a primary command. A CLIST and the macros that it calls have no way to the system shell, and
   * must not get one by a macro that they leave behind: later the user, or the next file, would run
   * that one without the restriction. A jump such as =6 can start a program of a menu.
   */
  private command(text: string): Promise<number> {
    const command = this.options.restricted ? builtInCommand(this.s, text) : undefined;
    if (command) {
      const [first = '', second = ''] = command.args.trim().toUpperCase().split(/\s+/);
      const refused = command.name === 'IMACRO' ? !['', 'NONE'].includes(first)
        : command.name === 'DEFINE' ? ['MACRO', 'ALIAS'].includes(second)
        : command.name.startsWith('=') && `${command.name}${first}` !== '=X';
      if (refused) throw this.notRestricted(`${command.name} ${command.args}`.trim());
    }
    return executePrimary(this.s, text);
  }

  private notRestricted(what: string): CommandError {
    return new CommandError('Not allowed in a CLIST', `${what.slice(0, 60)} is not possible in a CLIST or in a macro that a CLIST calls, because it could start a program later that uses the system shell`);
  }

  private macro(rest: string, set: Map<string, string>): number {
    if (this.started) throw new CommandError('Duplicate MACRO command', 'MACRO can be used only once in a macro', 28);
    this.started = true;
    const m = /^(?:\(([^)]*)\))?\s*(\w*)$/.exec(rest);
    const option = m?.[2]?.toUpperCase() ?? '';
    if (!m || !['', 'PROCESS', 'NOPROCESS'].includes(option)) throw new CommandError('Invalid MACRO command', 'Use MACRO (variables) PROCESS or NOPROCESS', 28);
    if (option !== 'NOPROCESS') this.needProcess();
    const names = (m[1] ?? '').split(/[\s,]+/).filter(Boolean);
    set.set('ZEDITCMD', this.typedCommand);
    let left = this.args.trim();
    if (!names.length && left) {
      this.s.setMessage('Invalid parameters', 'This macro does not accept parameters', 'error');
      return 8;
    }
    names.forEach((name, i) => {
      if (i === names.length - 1) { set.set(name.toUpperCase(), left); return; }
      const word = /^(?:'([^']*)'|"([^"]*)"|([^\s,]+))[\s,]*/.exec(left);
      set.set(name.toUpperCase(), word?.[1] ?? word?.[2] ?? word?.[3] ?? '');
      left = left.slice(word?.[0].length ?? 0);
    });
    return 0;
  }

  /** Runs the line commands that the user typed, once, before the macro works with the data. */
  private needProcess(): void {
    if (this.processed) return;
    this.processed = true;
    this.s.processTyped();
  }

  /** PROCESS DEST RANGE: turns the line commands the user typed into labels. */
  private process(rest: string): number {
    const words = rest.toUpperCase().split(/\s+/).filter(Boolean);
    const { s } = this;
    let missing = 0;
    const entries = [...s.lineCommands].map(([id, raw]) => {
      const m = /^(\D+)(\d*)$/.exec(commandText(raw));
      return { id, name: m?.[1] ?? '', n: m?.[2] ? Number(m[2]) : 1, index: id < 0 ? (id === -1 ? -1 : s.store.length) : s.store.indexOf(id) };
    }).sort((a, b) => a.index - b.index);
    const take = (id: number): void => { s.lineCommands.delete(id); s.marks = {}; };

    if (words.includes('DEST')) {
      const d = entries.find((e) => e.name === 'A' || e.name === 'B');
      // .ZDEST is the line before the insertion point; it is line 0 at the top.
      const before = d ? destinationIndex(s, d.id, d.name === 'A') - 1 : s.store.length - 1;
      s.macroLabels.set('.ZDEST', s.store.at(before)?.id ?? 0);
      if (d) take(d.id);
      else missing += 8;
    }
    const r = words.indexOf('RANGE');
    if (r >= 0) {
      const wanted = words.slice(r + 1, r + 3).filter((w) => w !== 'DEST');
      const doubled = (w: string): string => w + w.slice(-1);
      const hit = entries.filter((e) => wanted.some((w) => e.name === w || e.name === doubled(w)));
      const first = hit[0];
      if (!first) {
        this.rangeCommand = '';
        s.macroLabels.set('.ZFRANGE', s.store.at(s.store.dataAt(1))?.id ?? 0);
        s.macroLabels.set('.ZLRANGE', s.store.at(s.store.dataAt(s.store.dataCount))?.id ?? 0);
        missing += 4;
      } else {
        this.rangeCommand = wanted.find((w) => first.name === w || first.name === doubled(w)) ?? '';
        const block = first.name !== this.rangeCommand;
        const last = hit[1];
        if (hit.length > (block ? 2 : 1) || (block && last?.name !== first.name)) throw new CommandError('Incomplete line command', 'The line commands for this macro are incomplete or conflict', 16);
        const start = first.index;
        const line = s.store.at(start);
        let end = block ? last!.index : start + first.n - 1;
        if (s.store.at(end)?.excluded && (block || (line?.excluded && first.n === 1))) end = s.excludedRun(end)[1];
        end = Math.min(end, s.store.length - 1);
        s.macroLabels.set('.ZFRANGE', line?.id ?? 0);
        s.macroLabels.set('.ZLRANGE', s.store.at(end)?.id ?? 0);
        for (const h of hit) take(h.id);
      }
    }
    // The remaining line commands run now; the labels above follow their lines.
    this.needProcess();
    return missing;
  }

  private line(ref: string): number {
    const i = resolveLine(this.s, ref);
    if (i < 0) throw new CommandError('Invalid line', `Line or label ${ref || '(none)'} does not exist`, 12);
    return i;
  }

  private numberOf(index: number): number {
    return index < 0 ? 0 : this.s.store.numberAt(index);
  }

  private query(key: string, operand: string): { values: Values; rc: number } {
    const { s } = this;
    const p = s.profile;
    const ok = (...values: (string | undefined)[]): { values: Values; rc: number } => ({ values, rc: 0 });
    const counts = (c: readonly [number, number]): { values: Values; rc: number } => ok(pad(c[0], 8), pad(c[1], 8));
    const fixed = FIXED[key];
    if (fixed) return ok(...fixed);
    switch (key) {
      case 'LINE': return ok(s.store.at(this.line(operand))?.text ?? '');
      case 'LINENUM': { const i = resolveLine(s, operand); return i < 0 ? { values: [pad(0)], rc: 8 } : ok(pad(this.numberOf(i))); }
      case 'CURSOR': {
        const at = s.cursorIndex();
        const i = at >= 0 ? at : s.firstDisplayedData();
        return ok(pad(this.numberOf(i)), pad(s.cursor.zone === 'text' ? s.cursor.col + 1 : 0, 3));
      }
      case 'LABEL': { const l = s.labelOf(s.store.at(this.line(operand))); return l ? ok(l.name, pad(l.level, 3)) : { values: ['', '000'], rc: 4 }; }
      case 'XSTATUS': return ok(s.store.at(this.line(operand))?.excluded ? 'X' : 'NX');
      case 'LINE_STATUS': {
        // Position 1 is an original line; position 8 says that the data was changed.
        const l = s.store.at(this.line(operand));
        const flags = new Array<string>(32).fill('0');
        if (l?.eol !== undefined) flags[0] = '1';
        if (l?.flag === 'CHG') flags[7] = '1';
        return ok(flags.join(''));
      }
      case 'FIND_COUNTS': return counts(s.findCounts);
      case 'CHANGE_COUNTS': return counts(s.changeCounts);
      case 'EXCLUDE_COUNTS': return counts(s.excludeCounts);
      case 'SEEK_COUNTS': return counts(s.seekCounts);
      case 'FLOW_COUNTS': return ok(pad(this.flowCount, 8), pad(this.flowCount, 8));
      case 'DATASET': return ok(s.name.replace(/\(.*\)$/, ''));
      case 'MEMBER': return ok(/\((.*)\)$/.exec(s.name)?.[1] ?? '');
      case 'DATA_CHANGED': return ok(s.isDirty() ? 'YES' : 'NO');
      case 'DATA_WIDTH': case 'LRECL': return ok(pad(p.lrecl || Math.max(255, s.store.lines.reduce((m, l) => Math.max(m, l.text.length), 0)), 3));
      case 'RECFM': return ok(p.lrecl ? 'F' : 'V');
      case 'DISPLAY_COLS': return ok(pad(s.left + 1, 3), pad(s.left + s.textWidth, 3));
      case 'DISPLAY_LINES': {
        const first = s.firstDisplayedData();
        let last = first;
        for (let i = 0, at = Math.max(0, s.top); i < s.dataRows && at < s.store.length; i++, at = s.step(at, 1)) last = at;
        return ok(pad(this.numberOf(first)), pad(this.numberOf(last)));
      }
      case 'MACRO_LEVEL': return ok(pad(this.level, 3));
      case 'SESSION': return ok(s.readOnly ? 'VIEW' : 'EDIT', '');
      case 'RANGE_CMD': return this.rangeCommand ? ok(this.rangeCommand) : { values: [''], rc: 4 };
      case 'CAPS': case 'HEX': case 'NULLS': case 'TABS': case 'RECOVERY':
        return ok(onOff(p[key.toLowerCase() as 'caps' | 'hex' | 'nulls' | 'tabs' | 'recovery']), key === 'NULLS' || key === 'TABS' ? 'STD' : '');
      case 'AUTOSAVE': return ok(onOff(p.autosave), p.autosavePrompt ? 'PROMPT' : 'NOPROMPT');
      case 'BOUNDS': return ok(pad(p.left, 3), pad(p.right || p.lrecl || 255, 3));
      case 'IMACRO': return ok(p.imacro || 'NONE');
      case 'HILITE': return ok(onOff(p.hilite !== 'OFF'), s.language);
      case 'SHOWBLOCKS': return ok(onOff(p.showBlocks));
      // The second value tells the fields also while number mode is off, so that a macro can restore it.
      case 'NUMBER': {
        const format = p.numberFormat ?? numberFormat(s);
        return ok(onOff(p.number), `${format.includes('STD') ? 'STD' : 'NOSTD'} ${format.includes('COBOL') ? 'COBOL' : 'NOCOBOL'} ${p.numberDisplay ? 'DISPLAY' : 'NODISPL'}`);
      }
      case 'AUTONUM': return ok(onOff(p.autonum));
      case 'PROFILE': return ok(p.name, p.locked ? 'LOCK' : 'UNLOCK');
      case 'MASKLINE': return ok(p.maskLine);
      case 'TABSLINE': return ok(p.tabsLine);
      case 'USER_STATE': return ok(JSON.stringify({ profile: p, find: s.find, cursor: s.cursor, top: s.store.at(s.top)?.id ?? s.top, left: s.left }));
      default: throw new CommandError('Invalid keyword', `${key} is not an edit assignment keyword`, 20);
    }
  }

  private async assign(key: string, ref: string, raw: string, c: HostCommand): Promise<number> {
    const { s } = this;
    this.needProcess();
    if (key in FIXED) return 0;
    if (COMMAND_KEYS.has(key)) return this.command(`${key} ${await this.scalar(raw, c)}`);
    switch (key) {
      case 'LINE': {
        if (s.readOnly) throw new CommandError('Read only', 'Data cannot be changed in browse', 12);
        const i = this.line(ref);
        const value = await this.data(raw, c);
        const { lrecl } = s.profile;
        s.store.update(i, { text: lrecl ? value.slice(0, clusterStart(value, lrecl)) : value, kind: 'data', flag: 'CHG' });
        return lrecl && value.trimEnd().length > lrecl ? 4 : 0;
      }
      case 'LINE_AFTER': case 'LINE_BEFORE': {
        const m = /^(DATALINE|NOTELINE|MSGLINE|INFOLINE)\b\s*([^]*)$/i.exec(raw);
        const kind = KINDS[m?.[1]?.toUpperCase() ?? 'DATALINE'] ?? 'data';
        if (kind === 'data' && s.readOnly) throw new CommandError('Read only', 'Data cannot be changed in browse', 12);
        const top = key === 'LINE_AFTER' && (ref === '0' || ref === '000000' || (ref.toUpperCase() === '.ZDEST' && resolveLine(s, ref) < 0) || (!s.store.dataCount && /^\.ZL(AST)?$/i.test(ref)));
        const i = top ? -1 : this.line(ref);
        const value = await this.data(m ? m[2]! : raw, c);
        // Insert lines that the user has not typed on are not data.
        s.store.splice(key === 'LINE_AFTER' ? i + 1 : i, 0, [s.store.make(kind === 'data' ? value : value.slice(0, kind === 'info' ? undefined : clusterStart(value, 72)), kind)]);
        return 0;
      }
      case 'CURSOR': {
        const [l = '', col = '0'] = (await this.scalar(raw, c)).split(/[\s,]+/);
        const i = this.line(l);
        const n = Number(col);
        const line = s.store.at(i);
        if (n > 0) s.show(i, n - 1);
        else if (line) { if (!s.isVisible(i)) s.show(i, 0); s.cursor = { zone: 'lc', id: line.id, col: 0 }; }
        return 0;
      }
      case 'LABEL': {
        const [name = '', level = String(this.level)] = (await this.scalar(raw, c)).toUpperCase().split(/\s+/);
        if (!name) {
          const here = s.labelOf(s.store.at(this.line(ref)));
          if (here) s.removeLabel(here.name, here.level);
          return 0;
        }
        if (!/^\.[A-Z]{1,8}$/.test(name) || name.startsWith('.Z')) throw new CommandError('Invalid label', `${name} is not a valid label`, 12);
        const i = this.line(ref);
        const at = Math.min(this.level, Number(level) || 0);
        const old = s.store.lines.findIndex((l) => l.labels?.some((x) => x.name === name && x.level === at));
        s.setLabel(i, name, at);
        return old >= 0 && old !== i ? 8 : 0;
      }
      case 'XSTATUS': s.store.update(this.line(ref), { excluded: (await this.scalar(raw, c)).toUpperCase() === 'X' }); return 0;
      case 'MASKLINE': s.profile.maskLine = (await this.data(raw, c)).trimEnd(); return 0;
      case 'TABSLINE': s.profile.tabsLine = (await this.data(raw, c)).trimEnd(); return 0;
      case 'USER_STATE': this.restoreState(await this.scalar(raw, c)); return 0;
      case 'DISPLAY_COLS': s.left = Math.max(0, Number((await this.scalar(raw, c)).split(/\s+/)[0]) - 1 || 0); return 0;
      default: return 0;
    }
  }

  private restoreState(json: string): void {
    const { s } = this;
    try {
      const state = JSON.parse(json) as { profile: EditSession['profile']; find?: EditSession['find']; cursor: EditSession['cursor']; top: number; left: number };
      if (this.options.restricted) {
        // Only the initial macro that the profile has anyway.
        const { name, imacro } = state.profile;
        const own = name === s.profile.name ? s.profile.imacro : s.host.loadProfile(name).imacro;
        if (imacro !== own) throw this.notRestricted(`USER_STATE with the initial macro ${imacro}`);
      }
      s.profile = state.profile;
      // JSON has no Infinity: an open column end was stored as null.
      const columns = state.find?.columns;
      s.find = state.find && columns ? { ...state.find, columns: { ...columns, end: (columns.end as number | null) ?? Infinity } } : state.find;
      s.cursor = state.cursor;
      s.left = state.left;
      s.top = state.top > 0 ? Math.max(-1, s.store.indexOf(state.top)) : state.top;
    } catch (e) {
      if (e instanceof CommandError) throw e;
      throw new CommandError('Invalid USER_STATE', 'The value was not saved by (variable) = USER_STATE', 20);
    }
  }

  private async variable(name: string, c: HostCommand): Promise<string> {
    const [value] = await c.getVariables([name.toUpperCase()]);
    if (value === undefined) throw new CommandError('Variable not found', `Variable ${name} has no value`, 8);
    return value;
  }

  private async scalar(raw: string, c: HostCommand): Promise<string> {
    const text = raw.trim();
    // One or two variables: CURSOR = (ROW,COL) or CURSOR = (ROW) (COL).
    const m = /^\(([^)]*)\)(?:\s*\(([^)]*)\))?$/.exec(text);
    if (!m) return text.replace(/^(['"])([^]*)\1$/, '$2');
    const names = `${m[1]} ${m[2] ?? ''}`.split(/[\s,]+/).filter(Boolean);
    return (await Promise.all([this.sequence(names, c)]))[0]!.join(' ');
  }

  private async sequence(names: readonly string[], c: HostCommand): Promise<string[]> {
    const out: string[] = [];
    for (const n of names) out.push(/^[\d.]/.test(n) ? n : (await this.variable(n, c)).trim());
    return out;
  }

  /**
   * Evaluates the right side of LINE = ...: a literal, a (variable), LINE n, MASKLINE,
   * TABSLINE, a <column 'text'> template, or two of these joined by +, where the
   * second one shows through the blanks of the first.
   */
  private async data(raw: string, c: HostCommand): Promise<string> {
    let rest = raw.trim();
    let out: string | undefined;
    while (rest) {
      let value: string;
      let used: number;
      const open = /^(['"])/.exec(rest)?.[1];
      const m = /^\((\w+)\)|^LINE\s+(\S+)|^(MASKLINE|TABSLINE)\b|^<([^>]*)>/i.exec(rest);
      if (open) {
        // Quotes inside the text are fine: the string ends at a quote before + or the end.
        let end = 1;
        while (end < rest.length && !(rest.charAt(end) === open && /^\s*(\+\s|$)/.test(rest.slice(end + 1)))) end++;
        if (end >= rest.length) throw new CommandError('Unmatched quote', 'The text has no closing quote', 20);
        value = rest.slice(1, end);
        used = end + 1;
      } else if (m && /^\s*(\+\s|$)/.test(rest.slice(m[0].length))) {
        used = m[0].length;
        if (m[1]) value = await this.variable(m[1], c);
        else if (m[2]) value = this.s.store.at(this.line(m[2]))?.text ?? '';
        else if (m[3]) value = m[3].toUpperCase() === 'MASKLINE' ? this.s.profile.maskLine : this.s.profile.tabsLine;
        else value = await this.template(m[4] ?? '', c);
      } else {
        value = rest;
        used = rest.length;
      }
      out = out === undefined ? value : overlay(value, out, { left: 0, right: Infinity });
      rest = rest.slice(used).trim().replace(/^\+\s*/, '');
    }
    return out ?? '';
  }

  private async template(body: string, c: HostCommand): Promise<string> {
    let out = '';
    const re = /\s*(?:(\d+)|\((\w+)\))[\s,]+(?:(['"])(.*?)\3(?=[\s,]|$)|\((\w+)\)|([^\s,]+))[\s,]*/gy;
    let at = 0;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      at = re.lastIndex;
      const col = Number(m[1] ?? (await this.variable(m[2]!, c))) - 1;
      const text = m[5] ? await this.variable(m[5], c) : m[4] ?? m[6] ?? '';
      if (!(col >= 0)) break;
      // A character that the new text covers only in part becomes blanks.
      const end = col + text.length;
      const next = clusterEnd(out, end);
      out = out.slice(0, clusterStart(out, col)).padEnd(col) + text + ' '.repeat(out.length > end ? next - end : 0) + out.slice(next);
    }
    if (at < body.length) throw new CommandError('Invalid template', `Cannot read the template <${body}>`, 20);
    return out;
  }

  // ------------------------------------------------------------- ISPEXEC

  private async ispexec(written: string, c: HostCommand, set: Map<string, string>, replaced: boolean | undefined): Promise<number | TableServiceResult> {
    const text = replaced ? written : await this.replaceNames(written, c);
    const m = /^(\w+)\s*([^]*)$/.exec(text);
    const verb = m?.[1]?.toUpperCase() ?? '';
    const rest = m?.[2]?.trim() ?? '';
    if (isTableService(verb)) return this.tableService(verb, rest, c, set);
    if (verb === 'TBDISPL') return this.displayTable(rest, c, set);
    switch (verb) {
      case 'CONTROL': {
        const words = rest.toUpperCase().split(/\s+/);
        if (words[0] === 'ERRORS') this.returnErrors = words[1] === 'RETURN';
        if (words[0] === 'NONDISPL') this.nondisplay = words[1] === 'END' ? 'END' : 'ENTER';
        // SAVE and RESTORE keep the selected rows of TBDISPL. LOCK and REFRESH have nothing to do: every display is drawn in full.
        const tables = words[0] === 'DISPLAY' ? this.options.tables?.() : undefined;
        if (tables && words[1] === 'SAVE') TableDisplays.of(tables.services).save();
        if (tables && words[1] === 'RESTORE') TableDisplays.of(tables.services).restore();
        return 0;
      }
      case 'VGET': case 'VPUT': {
        const v = /^(?:\(([^)]*)\)|(\w+))\s*(\w*)$/.exec(rest);
        if (!v) throw new CommandError('Invalid service', `Use ${verb} (names) SHARED or PROFILE`, 20);
        const names = (v[1] ?? v[2] ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean);
        const pool = v[3]?.toUpperCase() ?? '';
        if (verb === 'VPUT') {
          const values = await c.getVariables(names);
          const to = pool === 'PROFILE' ? this.pools.profile : this.pools.shared;
          values.forEach((value, i) => {
            if (value === undefined) return;
            this.watch?.stored(pool === 'PROFILE' ? 'P' : 'S', names[i]!, value, to.get(names[i]!));
            to.set(names[i]!, value);
          });
          if (pool === 'PROFILE') this.pools.saveProfile();
          return values.includes(undefined) ? 8 : 0;
        }
        let rc = 0;
        for (const n of names) {
          const value = this.system(n)
            ?? (pool === 'PROFILE' ? undefined : this.pools.shared.get(n))
            ?? (pool === 'SHARED' ? undefined : this.pools.profile.get(n));
          set.set(n, value ?? '');
          if (value === undefined) rc = 8;
          else if (this.watch && this.system(n) === undefined) this.watch.read(pool !== 'PROFILE' && this.pools.shared.has(n) ? 'S' : 'P', n, value);
        }
        return rc;
      }
      case 'SETMSG': {
        const id = /MSG\(\s*(\w+)\s*\)/i.exec(rest)?.[1]?.toUpperCase() ?? '';
        if (!/^ISRZ00[0-2]$/.test(id)) {
          // A message of the msgs folders, with the variables of the macro in it.
          const found = await this.findMessage(id);
          if (!found) throw new CommandError('Message not found', `Message ${id} is not in the msgs folder of a panel folder`, 12);
          const names = [...new Set([...variableNames(found.short), ...variableNames(found.long)])];
          const values = new Map(names.map((n, i) => [n, i] as const));
          const got = await c.getVariables(names);
          const shown = showMessage(found, (n) => { const i = values.get(n); return (i === undefined ? undefined : got[i]) ?? this.system(n) ?? this.pools.shared.get(n) ?? this.pools.profile.get(n); });
          this.message = { short: shown.short, long: shown.long, alarm: shown.alarm };
          return 0;
        }
        const names = id === 'ISRZ002' ? ['ZERRSM', 'ZERRLM', 'ZERRALRM'] : ['ZEDSMSG', 'ZEDLMSG', 'ZEDALRM'];
        const [short = '', long = '', alarm = ''] = await c.getVariables(names);
        this.message = { short, long: long || short, alarm: id === 'ISRZ001' || alarm.toUpperCase() === 'YES' };
        return 0;
      }
      case 'LOG': {
        const { log } = this.options;
        if (!log) throw new CommandError('Service not available', 'There is no ISPF log here', 20);
        const id = /^MSG\(\s*([\w@#$]+)\s*\)$/i.exec(rest)?.[1]?.toUpperCase();
        if (!id) throw new CommandError('Invalid service', 'Use LOG MSG(message id)', 20);
        const found = await this.findMessage(id);
        if (!found) throw new CommandError('Message not found', `Message ${id} is not in the msgs folder of a panel folder`, 12);
        const names = [...new Set([...variableNames(found.short), ...variableNames(found.long)])];
        const values = await this.pool(c, set).read(names);
        const { short, long } = showMessage(found, (n) => values[names.indexOf(n)]);
        log(short, long);
        return 0;
      }
      case 'DISPLAY': return this.display(rest, c, set);
      case 'ADDPOP': {
        const k = keywordsOf(rest);
        this.popups.push({ row: Number(k.get('ROW') ?? 0) || 0, col: Number(k.get('COLUMN') ?? 0) || 0 });
        return 0;
      }
      case 'REMPOP': {
        if (!this.popups.length) return 16;
        if (/^ALL$/i.test(rest)) this.popups.length = 0;
        else this.popups.pop();
        return 0;
      }
      default: throw new CommandError('Service not available', `ISPEXEC ${verb} is not available in this release`, 20);
    }
  }

  /** The variables of the macro as a function pool. Changes reach the macro with the result of the command. */
  private pool(c: HostCommand, set: Map<string, string>): FunctionPool {
    return {
      read: async (names) => (await c.getVariables(names)).map((value, i) => value ?? this.system(names[i]!) ?? this.pools.shared.get(names[i]!) ?? this.pools.profile.get(names[i]!)),
      write: (values) => { for (const [name, value] of values) set.set(name, value); },
      clear: (names) => { for (const name of names) set.set(name, ''); },
    };
  }

  /** ISPF replaces &NAME in the text of a service by its value, once: an ampersand in a value is only data. */
  private async replaceNames(text: string, c: HostCommand): Promise<string> {
    if (!text.includes('&')) return text;
    const names = variableNames(text);
    const values = names.length ? await this.pool(c, new Map()).read(names) : [];
    const known = new Map(names.map((name, i) => [name, values[i]] as const));
    return substitute(text, (name) => known.get(name));
  }

  private get tables(): TableHost {
    const tables = this.options.tables?.();
    if (!tables) throw new CommandError('Service not available', 'Tables can be used only in the editor', 20);
    return tables;
  }

  private async tableService(service: string, text: string, c: HostCommand, set: Map<string, string>): Promise<TableServiceResult> {
    const { tables } = this;
    const pool = this.pool(c, set);
    const result = await tables.services.execute(service, text, pool, tables.libraries());
    if (!result.conflict || !(await this.dialog?.replaceTable?.(result.conflict, this.options.run))) return result;
    // The variables of the first try say that it failed.
    set.clear();
    return tables.services.execute(service, text, pool, tables.libraries(), { replace: true });
  }

  /** TBDISPL. Its panel belongs to the dialog, so another program of the dialog can go on with it. */
  private displayTable(text: string, c: HostCommand, set: Map<string, string>): Promise<TableServiceResult> {
    const { dialog, tables } = this;
    if (!dialog?.displayTable) throw new CommandError('Service not available', 'Panels can be displayed only in the editor', 20);
    return TableDisplays.of(tables.services).execute(text, {
      pool: this.pool(c, set), pools: this.pools,
      system: (name) => this.system(name),
      panelFolders: () => dialog.panelFolders(),
      builtInPanel: (name) => dialog.builtInPanel?.(name),
      builtInMessage: (id) => dialog.builtInMessage?.(id),
      show: async (view) => {
        this.hideFields(view.run);
        const result = await dialog.displayTable?.(view, this.popups.at(-1), this.s);
        this.hideFields(view.run);
        return result ?? { rc: 8 };
      },
      takeMessage: () => this.takeMessage(),
      takeAnswer: () => {
        const answer = this.nondisplay;
        this.nondisplay = undefined;
        return answer;
      },
    });
  }

  /** A message of the user, or one that belongs to the editor. */
  private async findMessage(id: string): Promise<DialogMessage | undefined> {
    return (await findMessage(this.dialog?.panelFolders() ?? [], id)) ?? this.dialog?.builtInMessage?.(id);
  }

  /** The message of SETMSG for a panel that is shown now. It is shown only once. */
  private takeMessage(): ShownMessage | undefined {
    const { message } = this;
    this.message = undefined;
    return message && { ...message, severity: message.alarm ? 'error' : 'info' };
  }

  /**
   * DISPLAY PANEL(name) MSG(id) CURSOR(field) CSRPOS(n): the panel works with the variables of
   * the macro, which are read before and set after it. 0 after Enter, 8 after END or RETURN.
   */
  private async display(rest: string, c: HostCommand, set: Map<string, string>): Promise<number> {
    const { dialog } = this;
    if (!dialog) throw new CommandError('Service not available', 'Panels can be displayed only in the editor', 20);
    const k = keywordsOf(rest);
    for (const key of k.keys()) if (!['PANEL', 'MSG', 'CURSOR', 'CSRPOS', 'MSGLOC'].includes(key)) throw new CommandError('Invalid service', `DISPLAY ${key}() is not supported`, 20);
    const name = (k.get('PANEL') ?? this.lastPanel).toUpperCase();
    if (!name) throw new CommandError('No panel to display', 'DISPLAY without PANEL shows the panel of an earlier DISPLAY of this macro again', 20);
    const folders = dialog.panelFolders();
    const path = await findDialogFile(folders, name, PANEL_EXTENSIONS);
    const builtIn = path === undefined ? dialog.builtInPanel?.(name) : undefined;
    if (path === undefined && !builtIn) throw new CommandError('Panel not found', `Panel ${name} is not in the panel folders: ${folders.join(', ')}`, 12);
    const vars = new DialogVariables((n) => this.system(n) ?? this.pools.shared.get(n) ?? this.pools.profile.get(n));
    const load = async (names: readonly string[]): Promise<void> => { if (names.length) vars.load(names, await c.getVariables(names)); };
    const severe = (e: unknown): never => {
      if (e instanceof PanelError) throw new CommandError(`Panel ${name} error`, e.message, 20);
      throw e;
    };
    let run: PanelRun;
    try {
      const def = parsePanel(name, path === undefined ? builtIn?.text ?? '' : await readFile(path, 'utf8'));
      await load([...def.names]);
      run = new PanelRun(def, vars, { message: (id) => this.findMessage(id), load, pools: this.pools });
      this.hideFields(run);
      // The message of SETMSG comes before that of MSG. A panel that is not shown leaves it for the next one.
      await run.start((this.nondisplay ? undefined : this.takeMessage()) ?? k.get('MSG'), k.get('CURSOR'), !k.get('PANEL') && name === this.lastPanel);
    } catch (e) {
      return severe(e);
    }
    // )INIT can have given names to Z fields, and values to all.
    this.hideFields(run);
    const cursor = k.get('CURSOR');
    if (cursor && !run.hasField(cursor)) throw new CommandError('Cursor field not found', `Panel ${name} has no field ${cursor.toUpperCase()}`, 12);
    this.lastPanel = name;
    let result: { rc: number; error?: string } | undefined;
    const how = this.nondisplay;
    this.nondisplay = undefined;
    if (how) {
      // CONTROL NONDISPL: Enter or END as if the user had pressed it; a message shows the panel after all.
      const layout = run.layout(80);
      const rc = await run.submit(layout, new Map(layout.fields.map((f) => [f.index, run.initialValue(f)])), new Set(), how === 'END').catch(severe);
      if (rc !== undefined) result = { rc };
    }
    result ??= await dialog.display(run, this.popups.at(-1), this.s);
    this.hideFields(run);
    if (result.error) throw new CommandError(`Panel ${name} error`, result.error, 20);
    for (const n of vars.changed) set.set(n, vars.get(n) ?? '');
    return result.rc;
  }

  private system(name: string): string | undefined {
    const shared = this.dialog?.systemVariable?.(name, this.s);
    if (shared !== undefined) return shared;
    const now = new Date();
    switch (name) {
      case 'ZUSER': return (process.env['USER'] ?? process.env['USERNAME'] ?? '').toUpperCase();
      case 'ZTIME': return now.toTimeString().slice(0, 5);
      case 'ZDATE': return `${now.getFullYear() % 100}/${pad(now.getMonth() + 1, 2)}/${pad(now.getDate(), 2)}`;
      case 'ZSCREEND': return String(this.s.rows);
      case 'ZSCREENW': return String(this.s.cols);
      case 'ZCOLS': return ruler(0, 72);
      default: return undefined;
    }
  }

  /** Labels set at this level disappear when the macro ends. */
  finish(): void {
    this.finished = true;
    const { store } = this.s;
    store.lines.forEach((l: EditLine, i: number) => { if (l.labels) this.s.dropLabels(i, (x) => x.level >= this.level); });
  }
}
