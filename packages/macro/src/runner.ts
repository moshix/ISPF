import { CommandError, type EditSession, type Message } from '@ispf/core';
import type { LibraryConfig } from '@ispf/files';
import {
  ClistEngine, Pending, abortLimit, systemInformation, userName, type ClistHostResult, type ClistMacroHost, type ClistMacroOutcome, type FoundProgram, type ProgramLanguage,
} from './clist/engine.ts';
import { Allocations, DataSets, type DeleteQuestion, type FileHost } from './clist/files.ts';
import { DialogCancelled, type DialogTrace } from './dialogtrace.ts';
import type { HostCommand, MacroRequest, RexxEngine } from './engine.ts';
import { MacroAbort, MacroContext, type DialogHost, type TableHost, type VariablePools } from './isredit.ts';
import { ProgramLibrary, type BuiltInProgram } from './programs.ts';
import { TableFiles } from './tablefiles.ts';
import { TableServices, type FunctionPool, type TableLibraries, type TableServiceResult } from './tableservices.ts';
import { traceFilter } from './trace.ts';

/**
 * Finds and runs macros and programs, in REXX and as CLISTs.
 *
 * A program that the user starts, with everything that it calls, is one run. Each run has its own
 * AbortController, level count, CLIST engine and table services, so a dialog that waits in one split
 * screen has nothing to do with a macro in another one. A macro that the user starts in a file which
 * the EDIT of another macro opened is a new run too.
 *
 * A CLIST must never reach the system shell. The programs that it calls directly are run by its engine.
 * Those that it calls through ISREDIT come here, so here they are made `restricted`, and with them all
 * that they call, and the initial macros of the files that they open. MacroContext refuses what would
 * leave a macro behind that runs later without that.
 */

/** `run` is the one that writes or asks, because several can be there at the same time. */
export interface MacroTerminal {
  say(text: string, run: MacroRun): void;
  pull(run: MacroRun): Promise<string>;
  /** Like `pull`, but undefined when the user cancels. For READ of a CLIST that is the attention key. */
  read?(run: MacroRun): Promise<string | undefined>;
  /** Panels of ISPEXEC DISPLAY; without it the service is not available. */
  readonly dialog?: DialogHost;
}

/** What CLISTs need from the application besides that. The rest of FileHost comes from the runner. */
export interface ClistApplication extends Pick<FileHost, 'busy'> {
  /** See FileHost. */
  confirm(question: DeleteQuestion, run: MacroRun): ReturnType<FileHost['confirm']>;
  /** Where relative names start: the folder of the file of this session, or the working directory. */
  cwd(session: EditSession): string;
  library(): LibraryConfig;
  /** See FileHost. */
  protectedPaths(): readonly string[];
  screenSize(): { readonly lines: number; readonly columns: number };
}

/** What a runner can do without: then there are no CLISTs, no table services, or no programs of the editor. */
export interface RunnerOptions {
  readonly clist?: ClistApplication;
  clistFolders?(): readonly string[];
  /** A program that belongs to the editor, for a name that is in no folder. */
  builtInProgram?(name: string): BuiltInProgram | undefined;
  /** The split screen of a session. The files of ALLOCATE belong to it. Without it there is only one. */
  screen?(session: EditSession): object;
  tableLibraries?(): TableLibraries;
  /** The traces and breakpoints of Dialog Test on a split screen, and the number of that screen. */
  trace?(screen: object): { readonly trace: DialogTrace; readonly screen: string } | undefined;
  /** The service LOG. */
  log?(short: string, long: string): void;
}

/** A program that the user started, with everything that it calls. */
export interface MacroRun {
  readonly screen: object;
  /** Where the user started it. */
  readonly session: EditSession;
  /** Of the program that the user started. */
  readonly language: ProgramLanguage;
  /** The user has stopped it, but it may still be ending. */
  readonly stopped: boolean;
}

/** For a program that Dialog Test starts: it goes on with these variables and open tables, and leaves them open. */
export interface ProgramDialog {
  readonly pools: VariablePools;
  readonly tables: TableServices;
}

/** The macro that opened a file with ISREDIT EDIT, for the initial macro of that file. */
export interface MacroOrigin {
  readonly restricted: boolean;
}

const MAX_LEVEL = 255;
/** The runner waits a little longer after an abort than the program in it, which can wait itself. */
const RUNNER_LEAD = 50;
/** How many other names a table can get that cannot be saved under its own. */
const MAX_COPIES = 99;

/** The attention key ended a macro. That is no CommandError, because the macros that called it must not go on as if it had only failed. */
class MacroInterrupted extends Error {}

class Run implements MacroRun {
  private readonly controller = new AbortController();
  /** The macros that run, the innermost last. */
  readonly levels: Level[] = [];
  stoppedAt = 0;
  /** The user cancelled it at a breakpoint, so nobody is asked whether to save its tables. */
  cancelled = false;
  clist: ClistEngine | undefined;
  tables: TableServices | undefined;

  constructor(readonly screen: object, readonly session: EditSession, readonly language: ProgramLanguage, readonly dialog?: ProgramDialog) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get stopped(): boolean {
    return this.signal.aborted;
  }

  stop(): void {
    if (this.stopped) return;
    this.stoppedAt = performance.now();
    this.controller.abort();
  }
}

/** One macro that runs. */
class Level implements MacroOrigin {
  /** The commands that the macro gave and that have not ended. */
  readonly calls = new Pending();
  /** The attention key for a REXX program. */
  readonly attention = new AbortController();

  /** `restricted` is for this macro and for all that it calls: a CLIST is always restricted. */
  constructor(readonly run: Run, readonly number: number, readonly session: EditSession, readonly language: ProgramLanguage, readonly restricted: boolean, readonly request: MacroRequest) {}

  /** How many macros run inside this one. */
  get inside(): number {
    return this.run.levels.length - 1 - this.run.levels.indexOf(this);
  }
}

/** The end of a dialog has no program any more whose variables a table service could use. */
const NO_VARIABLES: FunctionPool = { read: async (names) => names.map(() => undefined), write: () => undefined, clear: () => undefined };

/** The name of a program for traces: without folder and extension, in upper case. */
const programName = (name: string): string => (name.split(/[/\\]/).at(-1) ?? name).replace(/(?<=.)\.[^.]*$/, '').toUpperCase();

export class MacroRunner {
  private readonly active: Run[] = [];
  /** The innermost macro of each session. */
  private readonly current = new WeakMap<EditSession, Level>();
  private readonly programs: ProgramLibrary;
  /** One for the application, because a table can be open in several dialogs. */
  private readonly tableFiles = new TableFiles();
  private readonly allocations = new WeakMap<object, Allocations>();

  constructor(
    private readonly engine: () => RexxEngine,
    folders: () => readonly string[],
    private readonly pools: VariablePools,
    private readonly terminal: MacroTerminal,
    private readonly options: RunnerOptions = {},
  ) {
    this.programs = new ProgramLibrary({
      rexxFolders: folders, clistFolders: () => options.clistFolders?.() ?? [], builtIn: (name) => options.builtInProgram?.(name),
    });
  }

  get running(): boolean {
    return this.active.length > 0;
  }

  /** The runs that have not ended, the last one that was started at the end. */
  get runs(): readonly MacroRun[] {
    return this.active;
  }

  /** The run that has a macro in this session. */
  runOf(session: EditSession): MacroRun | undefined {
    return this.current.get(session)?.run;
  }

  /** For `run`, when a macro in this session opens another file. */
  originOf(session: EditSession): MacroOrigin | undefined {
    return this.current.get(session);
  }

  /** Stops a run with all its macros, or the last run. Their changes are undone. */
  interrupt(run: MacroRun | undefined = this.active.at(-1)): void {
    this.active.find((r) => r === run)?.stop();
  }

  /**
   * CANCEL at a breakpoint of Dialog Test, for a run that waits elsewhere: from now on none of its
   * commands is run, and it ends as if it had stopped at the breakpoint itself. Its changes stay.
   */
  cancel(run: MacroRun): void {
    const own = this.active.find((r) => r === run);
    if (own) own.cancelled = true;
  }

  /**
   * The attention key, for the innermost program of a run, or of the last one. A CLIST can handle it
   * with ATTN. Else the program ends, and so do the REXX macros that called it; its changes stay. False
   * when nothing runs that can get it.
   */
  attention(run: MacroRun | undefined = this.active.at(-1)): boolean {
    const own = this.active.find((r) => r === run);
    const level = own?.levels.at(-1);
    if (!own || !level || own.stopped) return false;
    if (level.language === 'CLIST') return own.clist?.attention(level.request) ?? false;
    level.attention.abort();
    return true;
  }

  /** The file of a macro. Macros are found only in the macro folders, never in the current folder. */
  find(name: string): Promise<string | undefined> {
    return this.programs.path(name);
  }

  /** Runs a macro. Undefined when there is none with this name. `origin` is for an initial macro, see `originOf`. */
  async run(s: EditSession, name: string, args: string, origin?: MacroOrigin, dialog?: ProgramDialog): Promise<number | undefined> {
    // After the macro that opened the file has ended, only its restriction counts.
    const caller = this.current.get(s) ?? (origin instanceof Level && origin.run.levels.includes(origin) ? origin : undefined);
    const restricted = (caller ?? origin)?.restricted ?? false;
    let program: FoundProgram | undefined;
    try {
      program = await this.programs.find(name, caller?.run.signal);
    } catch (e) {
      caller?.run.signal.throwIfAborted();
      throw new CommandError('Macro cannot be read', e instanceof CommandError ? e.long : e instanceof Error ? e.message : String(e), 20);
    }
    caller?.run.signal.throwIfAborted();
    if (!program) return undefined;
    if (caller) {
      if (caller.number >= MAX_LEVEL) throw new CommandError('Macro nesting too deep', 'Macros can be nested 255 levels deep', 24);
      return this.runLevel(s, name, args, program, caller.run, caller, restricted);
    }
    const run = new Run(this.options.screen?.(s) ?? this, s, program.language, dialog);
    this.active.push(run);
    try {
      return await this.runLevel(s, name, args, program, run, undefined, restricted);
    } finally {
      // The run still counts meanwhile, so that Escape can end a question about its tables.
      try { await this.endDialog(run); } finally { this.active.splice(this.active.indexOf(run), 1); }
    }
  }

  private async runLevel(s: EditSession, name: string, args: string, program: FoundProgram, run: Run, caller: Level | undefined, restricted: boolean): Promise<number> {
    const { signal } = run;
    const { path, source, language } = program;
    const before = s.store.snapshot();
    const picked = s.picked.save();
    const savedLabels = new Map(s.macroLabels);
    const outer = { level: this.current.get(s), number: s.macroLevel };
    const level = new Level(run, (caller?.number ?? 0) + 1, s, language, restricted || language === 'CLIST', {
      name: path, source, args, environments: ['TSO', 'ISREDIT', 'ISPEXEC'], defaultEnvironment: 'TSO', ...(restricted && { restricted }),
    });
    run.levels.push(level);
    this.current.set(s, level);
    s.macroLevel = level.number;
    s.message = undefined;
    const context = new MacroContext(s, level.number, args, `${name} ${args}`.trim(), run.dialog?.pools ?? this.pools, this.terminal.dialog, {
      run, restricted: level.restricted, substituted: language === 'CLIST', tables: () => this.tablesOf(run),
      ...(this.options.log && { log: (short: string, long: string) => this.options.log?.(short, long) }),
      trace: () => {
        const own = this.options.trace?.(run.screen);
        return own && { trace: own.trace, context: { application: 'ISR', program: programName(name), screen: own.screen } };
      },
    });
    try {
      const outcome = await this.perform(level, context);
      // Escape can come at the very end. The changes are undone then too.
      signal.throwIfAborted();
      return this.returnCode(s, name, outcome, context);
    } catch (e) {
      if (signal.aborted) {
        // The outermost macro of the file undoes the work of all levels.
        if (caller?.session !== s) {
          s.store.restore(before);
          s.picked.restore(picked);
        }
        throw new CommandError('Macro interrupted', `Macro ${name} was stopped and its changes were undone`);
      }
      // A macro of the same file must know it. For an initial macro only its own file does.
      if (e instanceof MacroInterrupted && caller?.session !== s) throw new CommandError('Macro interrupted', e.message);
      if (e instanceof DialogCancelled) run.cancelled = true;
      if (e instanceof MacroAbort) throw new CommandError(`Macro ${name} stopped`, e.message, 20);
      throw e;
    } finally {
      context.finish();
      run.levels.splice(run.levels.indexOf(level), 1);
      if (outer.level) this.current.set(s, outer.level);
      else this.current.delete(s);
      s.macroLevel = outer.number;
      s.macroLabels.clear();
      for (const [k, v] of savedLabels) s.macroLabels.set(k, v);
      if (s.cursor.id > 0 && s.store.indexOf(s.cursor.id) < 0) s.cursor = { zone: 'cmd', id: 0, col: 0 };
      s.clampTop();
    }
  }

  /** The return code of a macro that came to its end, with its message for the user. Every other outcome is an exception. */
  private returnCode(s: EditSession, name: string, outcome: ClistMacroOutcome, context: MacroContext): number {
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
        throw new MacroInterrupted(`Macro ${name} was interrupted`);
      case 'rexxError':
        throw new CommandError(`Macro ${name} error`, outcome.message.split('\n').at(-1) || `Error ${outcome.code} in macro ${name}`, 20);
      case 'engineFailure':
        throw new CommandError('REXX not available', outcome.message.split('\n')[0] || 'The REXX interpreter could not run', 20);
    }
  }

  /**
   * Runs the program, and waits until its last command has ended too. An engine does not wait for that
   * after an abort, but else an inner macro, or an EDIT that opens a file, could still change the text
   * after it was restored.
   */
  private async perform(level: Level, context: MacroContext): Promise<ClistMacroOutcome> {
    const { run, calls } = level;
    try {
      return await (level.language === 'CLIST' ? this.runClist(level, context) : this.runRexx(level, context));
    } finally {
      // Also after the attention key or a failure of the engine: a panel can still be open.
      await calls.endedOrAborted(run.signal);
      if (run.stopped) await calls.settle(run.stoppedAt + abortLimit(level.inside) + RUNNER_LEAD - performance.now());
    }
  }

  private async runRexx(level: Level, context: MacroContext): Promise<ClistMacroOutcome> {
    const { terminal } = this;
    const engine = this.engine();
    // The engine must refuse such a request itself. This is for one that does not know the word at all.
    if (level.restricted && !engine.restricts) {
      throw new CommandError('REXX not started', `The REXX engine ${engine.id} cannot keep a program from using the system shell, so it does not run one that a CLIST calls`, 20);
    }
    const trace = traceFilter(level.request.source, (line) => terminal.say(line, level.run));
    try {
      return await engine.run(level.request, {
        execute: (c) => this.execute(level, context, c), say: (text) => terminal.say(text, level.run), trace, pull: () => terminal.pull(level.run),
      }, AbortSignal.any([level.run.signal, level.attention.signal]));
    } finally {
      trace.flush();
    }
  }

  private runClist(level: Level, context: MacroContext): Promise<ClistMacroOutcome> {
    const { terminal } = this;
    const { run } = level;
    const host: ClistMacroHost = {
      // No trace filter: that is about what Regina shows, and the engine has one for its REXX programs.
      execute: (c) => this.execute(level, context, c), say: (text) => terminal.say(text, run), trace: (line) => terminal.say(line, run), pull: () => terminal.pull(run),
      ...(terminal.read && { read: () => terminal.read?.(run) ?? terminal.pull(run) }),
    };
    return this.clistEngine(run).run(level.request, host, run.signal);
  }

  /** A command of a macro. */
  private execute(level: Level, context: MacroContext, command: HostCommand): Promise<ClistHostResult> {
    const { signal } = level.run;
    // Also after a command: a session makes a message of the error of an initial macro, and an EDIT that waited returns.
    const checkCancelled = (): void => { if (level.run.cancelled) throw new DialogCancelled(); };
    const act = async (): Promise<ClistHostResult> => {
      try {
        checkCancelled();
        const result = await context.execute(command);
        // An inner macro was halted, so its callers must not go on.
        signal.throwIfAborted();
        checkCancelled();
        return result;
      } catch (e) {
        if (!signal.aborted) checkCancelled();
        // A CLIST gets the attention key then, and can handle it. A REXX program ends too.
        if (e instanceof MacroInterrupted && level.language === 'CLIST' && !signal.aborted) return { rc: 12, interrupted: true };
        throw e;
      }
    };
    return level.calls.track(act());
  }

  /** One engine for each run, so that it knows for which session it finds programs and files. */
  private clistEngine(run: Run): ClistEngine {
    const { clist: app } = this.options;
    if (!app) throw new CommandError('CLIST not available', 'CLISTs can run only in the editor', 20);
    // The engine asks only for the innermost macro: all others wait for that one.
    const cwd = (): string => {
      const level = run.levels.at(-1);
      return level ? app.cwd(level.session) : process.cwd();
    };
    return run.clist ??= new ClistEngine({
      system: systemInformation({ foreground: true, ispf: this.terminal.dialog !== undefined, screen: () => app.screenSize() }),
      files: (signal) => new DataSets(this.allocationsOf(run.screen), {
        cwd: cwd(), library: app.library(), signal, protectedPaths: app.protectedPaths(),
        ...(app.busy && { busy: (path: string, id: string) => app.busy?.(path, id) }), confirm: (question) => app.confirm(question, run),
      }),
      find: (reference) => this.programs.refer(reference, { cwd: cwd(), library: app.library() }, run.signal),
      rexx: this.engine,
    });
  }

  private allocationsOf(screen: object): Allocations {
    let own = this.allocations.get(screen);
    if (!own) this.allocations.set(screen, own = new Allocations());
    return own;
  }

  // ------------------------------------------------------------- Tables

  private tablesOf(run: Run): TableHost | undefined {
    const libraries = this.options.tableLibraries;
    if (!libraries) return undefined;
    return { services: run.dialog?.tables ?? (run.tables ??= this.newTables()), libraries };
  }

  /** Table services for a dialog without a program. Whoever asks for them must call `endDialog` of them. */
  newTables(): TableServices {
    return new TableServices(this.tableFiles, { user: userName() });
  }

  /** Closes the tables that the programs of a run left open, however it ended. What was not saved is lost, unless the user wants to keep it. */
  private async endDialog(run: Run): Promise<void> {
    const { tables } = run;
    if (!tables) return;
    try {
      await tables.settled();
      const unsaved = tables.openTables().filter((t) => t.unsaved);
      if (!unsaved.length || run.cancelled) return;
      const keep = await this.terminal.dialog?.saveTables?.(unsaved, run) ?? false;
      for (const { name } of unsaved) {
        const text = keep ? await this.saveAtEnd(run, tables, name) : `The changes of table ${name} were not saved`;
        if (text) this.terminal.say(text, run);
      }
    } finally {
      await tables.endDialog();
    }
  }

  /**
   * Saves a table that a program left open. The user wants to keep it, so it gets another name when its
   * own file cannot or must not be written. Returns what the user has to know about it.
   */
  private async saveAtEnd(run: Run, tables: TableServices, name: string): Promise<string | undefined> {
    const libraries = this.options.tableLibraries?.() ?? { input: [] };
    const save = (operands: string, replace = false): Promise<TableServiceResult> => tables.execute('TBSAVE', operands, NO_VARIABLES, libraries, { replace });
    const why = (result: TableServiceResult): string => result.long ?? result.short ?? `return code ${result.rc}`;
    let result = await save(name);
    // Somebody can change the file once more while the question is on the screen, so it can come again.
    while (result.conflict && await this.terminal.dialog?.replaceTable?.(result.conflict, run, true)) result = await save(name, true);
    if (result.rc === 0) return undefined;
    const { output } = libraries;
    for (let n = 1; output !== undefined && n <= MAX_COPIES; n++) {
      const free = `${name.slice(0, 8 - String(n).length)}${n}`;
      // TBSAVE with NAME replaces a table without a question, so the name must really be free.
      if (free === name || (await this.tableFiles.exists(free, { input: [output] })).rc !== 8) continue;
      const copy = await save(`${name} NAME(${free})`);
      // The text of a conflict says that nothing was saved, which is no longer true.
      if (copy.rc === 0) return `Table ${name} was saved as ${free}, and not under its own name: ${result.conflict ? 'another program changed its file' : why(result)}`;
      // Only a name that somebody else has just taken is worth another try.
      if (copy.rc !== 12) break;
    }
    return `The changes of table ${name} were not saved: ${why(result)}`;
  }
}
