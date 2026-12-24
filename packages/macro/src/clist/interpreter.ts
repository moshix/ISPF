/**
 * Runs a parsed CLIST: z/OS TSO/E CLISTs (SA32-0978), chapters 3 and 6 to 13. The header of
 * parser.ts has the rules for the order of the statements; this file follows them.
 *
 * The interpreter is a counter and a list of calls, so neither blocks nor subprocedures use the
 * stack of JavaScript. A call is a run of a procedure, the main one included. It has its variables,
 * the loops that are active in it, and the ERROR and ATTN routines that run in it now.
 *
 * Everything outside the program goes through ClistHost. Commands are given to the host as text:
 * nothing here can start a program or a shell.
 *
 * What happens when a statement fails:
 *
 * - A ClistError, from here, from the modules below or from the host, is an error of the statement:
 *   its code goes to &LASTCC and &MAXCC, and the ERROR routine runs. Without one the CLIST ends.
 * - A command with another return code than 0 also runs the ERROR routine, but without one the
 *   CLIST goes on.
 * - In an ERROR routine, an error of a statement ends the CLIST with code 908. The return code of a
 *   command changes only &MAXCC there, because &LASTCC keeps the code that the routine is about.
 * - Any other exception of the host stops the CLIST, and `run` rejects with it.
 *
 * After an ATTN routine the CLIST goes on only under CONTROL MAIN; without it, RETURN, a null line
 * and the end of the routine end the CLIST. A GOTO out of the routine goes on in both cases [N].
 *
 * Case: under CONTROL CAPS a text is folded after its substitution and before it is evaluated. It
 * is never folded before, because &SYSDSN needs a file name as it was written.
 */

import type { HostCommand, HostResult } from '../engine.ts';
import { ClistError } from './errors.ts';
import { evaluateCondition, evaluateNumber, evaluateSet, evaluateTest, matchesWhen } from './expression.ts';
import { callFunction, type SysdsnResult } from './functions.ts';
import { bindParameters, splitInput, splitValues } from './parameters.ts';
import {
  contains, lineOf, resolveGoto, resumeAfter, STATEMENT_NAMES,
  type ClistProgram, type ControlOptions, type Operand, type Statement, type StatementOf,
} from './parser.ts';
import { FlaggedText, MAX_TEXT, substituteSymbols, type SubstitutionHost } from './text.ts';
import { changeOptions, ControlVariables, describeOptions, Scope, Variables, type GlobalVariables, type SystemInformation, type VariableStorage } from './variables.ts';

/** CLISTs that call each other. */
export const MAX_LEVEL = 255;
/** Subprocedures that call each other, or themselves. */
export const MAX_CALLS = 1000;
/** How long the program can run before other work of the application gets its turn, in milliseconds. */
const TIME_SLICE = 8;
/** How long an aborted run waits for its files to be closed, in milliseconds. */
const CLOSE_TIME = 2000;
/** How much of a statement an error message shows. */
const MAX_SHOWN = 500;

/** A command for the host. It has all that an edit macro command has, so the same code can run it. */
export interface ClistCommand extends HostCommand {
  /** The first word in uppercase, such as ISPEXEC, ISREDIT, EXEC or %NAME. */
  readonly name: string;
  /** False under CONTROL NOMSG: the command shows no informational messages. Errors are always shown. */
  readonly messages: boolean;
  /** Whether the command can ask the user for input (CONTROL PROMPT). */
  readonly prompt: boolean;
  /**
   * When it is there (&SYSOUTTRAP), every line that the command would show goes here instead, also
   * the lines of a CLIST that the command runs.
   */
  readonly output: ((line: string) => void) | undefined;
  /** For `ClistRequest.globals` of a CLIST that this command runs. Undefined for ISPEXEC and ISREDIT, which start a new chain. */
  readonly globals: GlobalVariables | undefined;
  /** For `ClistRequest.level` of that CLIST; it is already one more than that of this one. */
  readonly level: number;
}

export interface ClistCommandResult extends HostResult {
  /** The host does not know the command. The interpreter then shows a message, and `rc` does not count. */
  readonly unknown?: boolean;
  /** The command ran a CLIST that ended with EXIT QUIT, see `ClistOutcome`. */
  readonly quit?: boolean;
  /**
   * The command ran a CLIST that ended as `interrupted`. That counts as the attention key here: the
   * ATTN routine runs, or this CLIST ends too. An ERROR routine does not run for it.
   */
  readonly interrupted?: boolean;
  /**
   * The command only looked at the return code before it, as WHEN does. &LASTCC, &MAXCC and
   * &SYSCMDRC stay as they are, no ERROR routine runs, and `rc` does not count.
   */
  readonly keepsCode?: boolean;
}

/**
 * The files of OPENFILE, one object for one run. Names are in uppercase and have 1 to 8 characters.
 * Mistakes are ClistErrors without a line, with the codes of IBM: 336, 348, 352, 360, 368, 372,
 * 400 (end of file), 404, 408, 412 and 416.
 *
 * After an abort `closeAll` can be called while another call has not finished. It must also cover
 * that one: a file whose `open` is still pending must not stay open afterwards.
 */
export interface ClistFiles {
  open(file: string, mode: 'INPUT' | 'OUTPUT' | 'UPDATE'): Promise<void>;
  get(file: string): Promise<string>;
  put(file: string, record: string): Promise<void>;
  close(file: string): Promise<void>;
  /**
   * Called once when the CLIST ends, however it ends. Closes what is open and keeps what was
   * written. After an abort `run` waits for it only a short time, so it can still be busy then.
   * `failed` says that the CLIST did not come to a good end: an error that no ERROR routine handled,
   * the attention key, or an exception of the host. A file that is only half written must not
   * replace a good one then. A ClistError tells where the new records are, and is shown.
   */
  closeAll(failed?: boolean): Promise<void>;
}

/**
 * What a CLIST needs from outside.
 *
 * An abort does not wait for the host: `run` leaves the pending call and returns, while the work
 * of that call can still go on. So the host must keep track of the commands that it runs. It must
 * stop them itself with the same signal, and wait until they and the runs of nested CLISTs have
 * ended, before it tells its own caller that the outer CLIST has ended. Else they could change
 * the data after the changes of the CLIST were undone. The result of such a call is not used.
 */
export interface ClistHost {
  readonly system: SystemInformation;
  readonly files: ClistFiles;
  /** Output of WRITE and of prompts. Without `lineEnd` (WRITENR) the next output or input goes on in the same line. */
  write(text: string, lineEnd: boolean): void;
  /** A question for a missing parameter, a whole line. The user must see it, also when the output is saved for &SYSOUTTRAP. Without it `write` gets it. */
  prompt?(text: string): void;
  /** A line about the program: an error, or a statement under SYMLIST, LIST and CONLIST. */
  trace(text: string): void;
  /** One line from the user, or undefined when the user cancels, which counts as the attention key. */
  read(): Promise<string | undefined>;
  /** Runs a command. A command that the host does not know must never go to a system shell. */
  execute(command: ClistCommand): Promise<ClistCommandResult>;
  /** Whether a data set exists, for &SYSDSN. Synchronous, because substitution is. The name is as written, never empty. */
  sysdsn(name: string): SysdsnResult;
  /** LISTDSI with its operands after substitution, in their original case. The variables are in `set`. */
  listdsi(operands: string): Promise<HostResult>;
}

export interface ClistRequest {
  /** For messages. */
  readonly name: string;
  readonly program: ClistProgram;
  /** The parameters as typed. Those of an edit macro are for ISREDIT MACRO, and the host has them. */
  readonly args: string;
  /** Whether it runs in an edit session, where ISREDIT MACRO takes the parameters and not PROC. */
  readonly editMacro?: boolean;
  /** The name when it was called without EXEC, for &SYSICMD. */
  readonly implicitName?: string;
  /** 1 for a CLIST that was not called by another CLIST. */
  readonly level?: number;
  readonly globals?: GlobalVariables | undefined;
  /** Without `globals`: where its memory counts, together with that of other CLISTs. */
  readonly storage?: VariableStorage;
  /** Options from the EXEC command: LIST, and PROMPT with LIST. */
  readonly options?: ControlOptions;
}

export type ClistOutcome =
  /** `quit`: EXIT QUIT, which also ends the callers up to one with CONTROL MAIN or NOFLUSH; pass it on in the result of the command. */
  | { readonly kind: 'completed'; readonly rc: number; readonly quit: boolean }
  /** An error that no ERROR routine handled. It was shown with `trace` already; `message` is the first line of that. */
  | { readonly kind: 'failed'; readonly code: number; readonly line: number; readonly message: string }
  /** The attention key ended it. */
  | { readonly kind: 'interrupted' }
  /** The AbortSignal stopped it. */
  | { readonly kind: 'cancelled' };

/** Leaves everything when the AbortSignal fires. */
class Cancelled extends Error {}

/** A DO that repeats and that was entered through the DO. */
interface ActiveLoop {
  readonly statement: StatementOf<'do'>;
  readonly counter: { readonly name: string; readonly to: number; readonly by: number } | undefined;
}

/** What ERROR or ATTN has set. A routine belongs to the call that set it; calls below inherit it. */
interface RoutineSetting {
  readonly statement: StatementOf<'error' | 'attn'>;
  readonly owner: Call;
}

/** A routine that runs now, in the call that was interrupted. */
interface ActiveRoutine extends RoutineSetting {
  /** Where RETURN goes. */
  readonly resume: number;
  /** Where a null line in an ATTN routine goes: the interrupted statement again. */
  readonly retry: number;
  /** How many loops were active before it. They wait until it ends, wherever the routine stands. */
  readonly loops: number;
}

/** What a subprocedure gets from its caller, and what the caller gets back unchanged. */
interface Inherited {
  readonly options: ControlVariables['options'];
  readonly error: RoutineSetting | 'show' | undefined;
  readonly attention: RoutineSetting | undefined;
}

interface Call {
  /** Undefined for the main procedure, unless SYSCALL called it. */
  readonly proc: StatementOf<'proc'> | undefined;
  readonly scope: Scope;
  readonly returnTo: number;
  readonly saved: Inherited;
  /** Whether a call before this one is in an ERROR routine, or in an ATTN routine. */
  readonly inError: boolean;
  readonly inAttention: boolean;
  /** The innermost last. */
  readonly loops: ActiveLoop[];
  readonly routines: ActiveRoutine[];
}

/** Statements after which &LASTCC stays as it is, or that set it themselves. All others make it 0 when they succeed. */
const KEEPS_CODE: ReadonlySet<Statement['kind']> = new Set<Statement['kind']>([
  'if', 'else', 'do', 'select', 'when', 'otherwise', 'end', 'proc', 'goto', 'data', 'enddata', 'command', 'syscall', 'return', 'exit', 'listdsi',
]);

const clip = (text: string): string => (text.length > MAX_SHOWN ? `${Array.from(text.slice(0, MAX_SHOWN)).slice(0, -1).join('')}...` : text);

/** One run of one CLIST. */
export class ClistRun {
  private readonly controls: ControlVariables;
  private readonly variables: Variables;
  private readonly statements: readonly Statement[];
  private readonly level: number;
  private readonly substitution: SubstitutionHost;
  /** The main procedure and the subprocedures that are active; the last one runs. */
  private readonly calls: Call[] = [];
  /** `show` is ERROR without operands. */
  private error: Inherited['error'];
  private attention: RoutineSetting | undefined;
  /** The next statement. */
  private index = 0;
  private outcome: ClistOutcome | undefined;
  private started = false;
  private interrupted = false;
  /** The GLOBAL statements that ran, with their names. */
  private readonly declared = new Set<string>();
  private sliceStart = 0;

  /** The statement that runs now. */
  private current: Statement | undefined;
  /** The statement that has the operands which are substituted now: at the END of a loop that is the DO. */
  private subject: Statement | undefined;
  /** The operands of `subject` that were substituted, for CONLIST and for error messages. */
  private substituted: { readonly at: number; readonly length: number; readonly text: FlaggedText | string }[] = [];
  private listed = false;

  constructor(private readonly request: ClistRequest, private readonly host: ClistHost, private readonly signal: AbortSignal) {
    this.level = request.level ?? 1;
    this.statements = request.program.statements;
    const controls = new ControlVariables(host.system, {
      nested: this.level > 1, implicitName: request.implicitName ?? '', editMacro: request.editMacro ?? false,
    }, () => this.inErrorRoutine);
    controls.options = changeOptions(controls.options, request.options ?? {});
    this.controls = controls;
    this.variables = new Variables(request.program, controls, request.globals, request.storage);
    this.calls.push({
      proc: undefined, scope: new Scope(), returnTo: 0, saved: this.inherited(), inError: false, inAttention: false, loops: [], routines: [],
    });
    const services = {
      // A getter, because CONTROL can change it at any time.
      get caps(): boolean { return controls.options.caps; },
      sysdsn: (name: string) => host.sysdsn(name),
    };
    this.substitution = {
      variable: (name) => this.variables.get(this.call.scope, name),
      call: (call) => callFunction(call, services),
    };
  }

  /**
   * The attention key. The ATTN routine runs before the next statement; without one the CLIST ends
   * there. A command that is running is not stopped: that is for the AbortSignal.
   */
  interrupt(): void {
    this.interrupted = true;
  }

  /** Runs the CLIST to its end. Rejects only with an exception of the host that is no ClistError. */
  async run(): Promise<ClistOutcome> {
    if (this.started) throw new Error('A ClistRun can run only once');
    this.started = true;
    this.sliceStart = performance.now();
    try {
      await this.attempt(() => this.start());
      while (!this.outcome) {
        const pause = this.pause();
        if (pause) await pause;
        const step = this.next();
        // Most statements need no waiting, and an await for each of them would cost more than the statement.
        if (step) await step;
      }
    } catch (error) {
      await this.closeAll(true).catch((problem: unknown) => {
        // It tells where the records are that were written, so the user must see it, also when the
        // output is saved for &SYSOUTTRAP. The first exception is more important than any other one.
        if (!(problem instanceof ClistError)) return;
        if (this.host.prompt) this.host.prompt(problem.message);
        else this.host.trace(problem.message);
      });
      // The host may throw an error of its own when it sees the signal first.
      if (error instanceof Cancelled || this.signal.aborted) return { kind: 'cancelled' };
      throw error;
    } finally {
      this.variables.end();
    }
    return this.closeFiles(this.outcome);
  }

  /** Closes the files after a normal end or an error, and gives the outcome, which this can change. */
  private async closeFiles(outcome: ClistOutcome): Promise<ClistOutcome> {
    let problem: unknown;
    try {
      await this.closeAll(outcome.kind !== 'completed');
    } catch (error) {
      problem = error;
    }
    // Whatever closing gave: the caller undoes the work of an aborted CLIST, so it must not look finished.
    if (this.signal.aborted) return { kind: 'cancelled' };
    if (problem === undefined) return outcome;
    if (!(problem instanceof ClistError)) throw problem;
    // Data can be lost, so this must not look like success. An earlier error is more important.
    if (outcome.kind === 'completed') return this.report(problem);
    this.host.trace(problem.message);
    return outcome;
  }

  /**
   * Closes the files, however long that takes, because data could be lost. Only after an abort, also
   * one that comes while it waits, the time is limited.
   */
  private async closeAll(failed: boolean): Promise<void> {
    const { signal } = this;
    let timer: NodeJS.Timeout | undefined;
    let limit = (): void => undefined;
    const late = new Promise<void>((resolve) => {
      limit = () => { timer = setTimeout(resolve, CLOSE_TIME); };
    });
    if (signal.aborted) limit();
    else signal.addEventListener('abort', limit, { once: true });
    try {
      await Promise.race([this.host.files.closeAll(failed), late]);
    } finally {
      signal.removeEventListener('abort', limit);
      clearTimeout(timer);
    }
  }

  private get call(): Call {
    const call = this.calls.at(-1);
    if (!call) throw new Error('Internal error: no procedure is active');
    return call;
  }

  /** Stops the program after an abort, and lets the application do other work when it is time. */
  private pause(): Promise<void> | undefined {
    if (this.signal.aborted) throw new Cancelled();
    if (performance.now() - this.sliceStart < TIME_SLICE) return undefined;
    // Not a promise that is ready at once: only a new turn of the event loop lets keys and timers through.
    return new Promise<void>((resolve) => setImmediate(() => {
      this.sliceStart = performance.now();
      resolve();
    })).then(() => { if (this.signal.aborted) throw new Cancelled(); });
  }

  /** Waits for the host, but not longer than until the abort. */
  private outside<T>(act: () => Promise<T>): Promise<T> {
    if (this.signal.aborted) throw new Cancelled();
    return new Promise<T>((resolve, reject) => {
      const stop = (): void => reject(new Cancelled());
      this.signal.addEventListener('abort', stop, { once: true });
      const done = (): void => this.signal.removeEventListener('abort', stop);
      // The listener is removed each time; a program can make millions of calls.
      try {
        act().then(resolve, reject).finally(done);
      } catch (error) {
        done();
        reject(error);
      }
    });
  }

  // ------------------------------------------------------------- Order of the statements

  /** Does one thing: ends a routine or a procedure, handles the attention key, or runs a statement. */
  private next(): Promise<void> | undefined {
    const { call } = this;
    const routine = call.routines.at(-1);
    // GOTO ends a routine that it leaves, so here the routine came to its end by itself. IBM does
    // not say what that does; it is taken as RETURN.
    if (routine && this.index === routine.statement.after) { this.endRoutine('0'); return undefined; }
    if (this.interrupted) {
      this.interrupted = false;
      this.takeAttention(this.index, this.index);
      return undefined;
    }
    if (this.index >= this.statements.length && call.proc) { this.leave('0'); return undefined; }
    return this.attempt(() => this.step());
  }

  /** Runs something, and handles a ClistError as an error of the current statement. Waits only if it must. */
  private attempt(act: () => Promise<void> | undefined): Promise<void> | undefined {
    try {
      return act()?.catch((error: unknown) => this.failed(error));
    } catch (error) {
      this.failed(error);
      return undefined;
    }
  }

  private step(): Promise<void> | undefined {
    const statement = this.statements[this.index];
    if (!statement) { this.finish(this.controls.lastcc); return undefined; }
    this.begin(statement);
    if (this.controls.options.symlist && statement.kind !== 'global' && statement.kind !== 'nglobal' && statement.source.at <= statement.logical.body) {
      this.host.trace(statement.logical.raw);
    }
    this.controls.lastccAssigned = false;
    this.index++;
    const waiting = this.perform(statement);
    if (waiting) return waiting.then(() => this.succeeded(statement));
    this.succeeded(statement);
    return undefined;
  }

  private succeeded(statement: Statement): void {
    this.conlist();
    if (!KEEPS_CODE.has(statement.kind) && !this.controls.lastccAssigned) this.setLastcc('0');
  }

  private perform(s: Statement): Promise<void> | undefined {
    switch (s.kind) {
      case 'if': this.index = evaluateCondition(this.text(s.condition)) ? s.index + 1 : s.otherwise; return undefined;
      case 'else': this.index = s.after; return undefined;
      case 'do': this.enterLoop(s); return undefined;
      case 'select': return this.select(s);
      case 'when': case 'otherwise': {
        const select = this.statements[s.select];
        if (select?.kind === 'select') this.index = select.end;
        return undefined;
      }
      case 'end': this.end(s); return undefined;
      case 'error': case 'attn': this.setRoutine(s); return undefined;
      // The main PROC did its work at the start.
      case 'proc': if (!s.main) this.index = s.end + 1; return undefined;
      case 'data': case 'enddata': return undefined;
      case 'dataprompt': throw new ClistError(968, 0, 'The command before DATA PROMPT did not ask for the input that follows it');
      case 'set': {
        const name = this.target(s.name);
        this.assign(name, evaluateSet(this.text(s.value)));
        return undefined;
      }
      case 'write': case 'writenr': this.write(s); return undefined;
      case 'read': return this.read(s, s.names);
      case 'readdval': {
        const names = s.names.map((name) => this.target(name));
        this.distribute(names, splitInput(this.fold(this.controls.sysdval)));
        return undefined;
      }
      case 'global': this.declareGlobals(s, s.names); return undefined;
      case 'nglobal': for (const name of s.names) this.variables.shareByName(this.call.scope, this.name(name)); return undefined;
      case 'sysref':
        for (const name of s.names) this.variables.refer(this.call.scope, this.call.proc && this.calls.at(-2)?.scope, this.name(name));
        return undefined;
      case 'syscall': this.enterProcedure(s); return undefined;
      case 'openfile': case 'getfile': case 'putfile': case 'closfile': return this.file(s);
      case 'goto': this.goTo(s); return undefined;
      case 'exit': {
        const rc = s.code ? evaluateNumber(this.text(s.code), 308) : 0;
        this.outcome = { kind: 'completed', rc, quit: s.quit };
        return undefined;
      }
      case 'return': this.returns(s); return undefined;
      case 'control':
        if (s.options) this.controls.options = changeOptions(this.controls.options, s.options);
        else this.host.write(describeOptions(this.controls.options), true);
        return undefined;
      case 'listdsi': return this.listdsi(s.operands);
      case 'termin': case 'terming':
        this.stop(12, lineOf(s), `${s.kind.toUpperCase()} is not available under ISPF; the CLIST has ended. Use READ or a panel.`);
        return undefined;
      case 'command': return this.command(s);
      case 'invalid': throw new ClistError(s.code, 0, s.reason);
    }
  }

  /** Sets the counter, and ends the loops that do not contain that place. Loops outside an active routine wait for its end. */
  private moveTo(index: number): void {
    const { loops, routines } = this.call;
    const kept = routines.at(-1)?.loops ?? 0;
    for (let last = loops.at(-1); last && loops.length > kept && !contains(last.statement, index); last = loops.at(-1)) loops.pop();
    this.index = index;
  }

  /** The program ends without EXIT, or with the END command. */
  private finish(code: string): void {
    const text = code.trim();
    if (text && !/^[+-]?\d+$/.test(text)) {
      // Not thrown: after the end there is no place where an ERROR routine could go on.
      this.report(new ClistError(964, 0, `The CLIST cannot end with the return code "${text.slice(0, 60)}", which is not a number`));
      return;
    }
    this.outcome = { kind: 'completed', rc: Number(text) + 0, quit: false };
  }

  // ------------------------------------------------------------- Substitution

  private begin(statement: Statement): void {
    this.current = statement;
    this.subject = statement;
    this.substituted = [];
    this.listed = false;
  }

  private substitute(text: string): FlaggedText {
    return substituteSymbols(text, this.substitution, { sysscan: this.controls.sysscan });
  }

  private fold(text: string): string {
    return this.controls.options.caps ? text.toUpperCase() : text;
  }

  private note(operand: Operand, text: FlaggedText | string): void {
    this.substituted.push({ at: operand.at, length: operand.text.length, text });
  }

  /** An operand after substitution and folding, ready to be evaluated. This is the only place that folds what will be evaluated. */
  private text(operand: Operand): FlaggedText {
    const text = this.substitute(operand.text);
    const folded = this.controls.options.caps ? text.toUpperCase() : text;
    this.note(operand, folded);
    return folded;
  }

  /** An operand that is a name or a file: substituted, but in its original case. */
  private plain(operand: Operand): string {
    const text = this.substitute(operand.text).trim();
    this.note(operand, text);
    return text.toString();
  }

  /**
   * The name of a variable that a statement changes. It can be compound (EMPLOYEE&I), and the first
   * ampersand is optional, so &&FILEID is the variable that &FILEID names.
   */
  private name(operand: Operand): string {
    const name = this.substitute(operand.text.replace(/^&/, '')).trim().toString();
    this.note(operand, name);
    return name;
  }

  /** The same, checked before the statement does anything else. */
  private target(operand: Operand): string {
    return this.variables.target(this.name(operand));
  }

  private assign(name: string, value: string): void {
    this.variables.set(this.call.scope, name, value);
  }

  private distribute(names: readonly string[], values: readonly string[]): void {
    names.forEach((name, i) => this.assign(name, values[i] ?? ''));
  }

  /** The statement with its operands after substitution. */
  private afterSubstitution(statement: Statement): string {
    const { text, at: start } = statement.source;
    let result = '';
    let at = 0;
    for (const part of this.substituted.toSorted((a, b) => a.at - b.at)) {
      const from = part.at - start;
      if (from < at || from > text.length) continue;
      result += text.slice(at, from) + part.text.toString();
      at = from + part.length;
    }
    return result + text.slice(at);
  }

  /** CONTROL CONLIST. A statement with output calls it before that, so that the lines are in order. */
  private conlist(): void {
    const { subject } = this;
    if (this.listed || !this.controls.options.conlist || !subject) return;
    this.listed = true;
    if (subject.kind !== 'command' && subject.kind !== 'global' && subject.kind !== 'nglobal') this.host.trace(this.afterSubstitution(subject));
  }

  // ------------------------------------------------------------- Errors, ERROR and ATTN

  private get inErrorRoutine(): boolean {
    const { call } = this;
    return call.inError || call.routines.some((routine) => routine.statement.kind === 'error');
  }

  private get inAttentionRoutine(): boolean {
    const { call } = this;
    return call.inAttention || call.routines.some((routine) => routine.statement.kind === 'attn');
  }

  /** Sets &LASTCC, except in an ERROR routine, where it stays the code of the error. */
  private setLastcc(code: string): void {
    if (!this.inErrorRoutine) this.controls.lastcc = code;
  }

  /** Handles an exception of the current statement. Those that are no ClistError go on to `run`. */
  private failed(error: unknown): void {
    if (!(error instanceof ClistError)) throw error;
    const { current } = this;
    const code = error.code ?? 999;
    this.controls.raiseMaximum(code);
    if (this.inErrorRoutine) {
      this.report(new ClistError(908, error.line, `An error in an ERROR routine ends the CLIST. ${error.reason} (code ${code})`));
      return;
    }
    this.controls.lastcc = String(code);
    if (!current || !this.handle(current)) this.report(error);
  }

  /** Starts the ERROR routine for a statement or a command that failed. False when there is none. */
  private handle(statement: Statement): boolean {
    const { error } = this;
    if (!error) return false;
    const resume = resumeAfter(this.request.program, statement);
    if (error === 'show') {
      // IBM: ERROR without operands does nothing when LIST is on.
      if (this.controls.options.list) return false;
      this.host.trace(clip(statement.source.text));
      this.controls.lastcc = '0';
      this.moveTo(resume);
      return true;
    }
    this.startRoutine(error, resume, resume);
    return true;
  }

  /** Shows an error and ends the CLIST. */
  private report(error: ClistError): ClistOutcome {
    const line = error.line || (this.current ? lineOf(this.current) : 0);
    const code = error.code ?? 999;
    const outcome = this.stop(code, line, `${error.reason.replace(/\.$/, '')} (code ${code})`);
    const { subject } = this;
    if (!subject) return outcome;
    const written = subject.source.text;
    const after = this.afterSubstitution(subject);
    this.host.trace(`  ${clip(written)}`);
    if (after !== written) this.host.trace(`  ${clip(after)}`);
    return outcome;
  }

  private stop(code: number, line: number, reason: string): ClistOutcome {
    const message = `CLIST ${this.request.name}${line ? `, line ${line}` : ''}: ${reason}`;
    this.host.trace(message);
    const outcome: ClistOutcome = { kind: 'failed', code, line, message };
    this.outcome = outcome;
    return outcome;
  }

  private setRoutine(s: StatementOf<'error' | 'attn'>): void {
    const { call } = this;
    if (s.setting === 'routine' && call.routines.length && s.procedure !== undefined) {
      throw new ClistError(s.kind === 'error' ? 580 : 584, 0, `${s.kind.toUpperCase()} cannot be set in an ERROR or ATTN routine of a subprocedure`);
    }
    // In a routine that was inherited the statement belongs to the procedure that has the routine, and so does its GOTO.
    const setting = s.setting === 'routine' ? { statement: s, owner: call.routines.at(-1)?.owner ?? call } : undefined;
    if (s.kind === 'attn') this.attention = setting;
    else this.error = s.setting === 'none' ? 'show' : setting;
    this.index = s.after;
  }

  private startRoutine(setting: RoutineSetting, resume: number, retry: number): void {
    const { call } = this;
    call.routines.push({ ...setting, resume, retry, loops: call.loops.length });
    this.index = setting.statement.index + 1;
  }

  /** RETURN from the routine that runs in this call, or with `retry` a null line in an ATTN routine. */
  private endRoutine(code: string | undefined, retry = false): void {
    const { call } = this;
    const routine = call.routines.pop();
    if (!routine) return;
    call.loops.length = routine.loops;
    if (routine.statement.kind === 'attn' && !this.controls.options.main) {
      this.outcome = { kind: 'interrupted' };
      return;
    }
    if (code !== undefined) this.setLastcc(code);
    this.moveTo(retry ? routine.retry : routine.resume);
  }

  /** Handles the attention key. In an ATTN routine it does nothing. */
  private takeAttention(resume: number, retry: number, at = this.statements[retry]): void {
    if (this.inAttentionRoutine) return;
    if (this.attention) { this.startRoutine(this.attention, resume, retry); return; }
    this.host.trace(`CLIST ${this.request.name} was interrupted${at ? ` at line ${lineOf(at)}` : ''}`);
    this.outcome = { kind: 'interrupted' };
  }

  // ------------------------------------------------------------- Control flow

  private enterLoop(s: StatementOf<'do'>): void {
    const { iteration } = s;
    if (!iteration && !s.while && !s.until) return;
    let counter: ActiveLoop['counter'];
    let runs = true;
    if (iteration) {
      const name = this.target(iteration.variable);
      const from = evaluateNumber(this.text(iteration.from), 502);
      const to = evaluateNumber(this.text(iteration.to), 500);
      const by = iteration.by ? evaluateNumber(this.text(iteration.by), 504) : 1;
      counter = { name, to, by };
      this.assign(name, String(from));
      runs = by < 0 ? from >= to : from <= to;
    }
    runs &&= !s.while || evaluateCondition(this.text(s.while));
    if (runs) this.call.loops.push({ statement: s, counter });
    this.index = runs ? s.index + 1 : s.end + 1;
  }

  private end(s: StatementOf<'end'>): void {
    const block = this.statements[s.block];
    if (block?.kind === 'proc') { this.leave('0'); return; }
    const { loops, routines } = this.call;
    const loop = loops.at(-1);
    // A loop from before the active routine is not the one that this END closes, see `moveTo`.
    if (loop?.statement !== block || !loop || loops.length <= (routines.at(-1)?.loops ?? 0)) return;
    this.subject = loop.statement;
    if (this.repeats(loop)) {
      this.index = loop.statement.index + 1;
    } else {
      loops.pop();
      this.index = s.index + 1;
    }
  }

  /** The end of a pass: UNTIL, then the next value of the variable, then WHILE. */
  private repeats({ statement, counter }: ActiveLoop): boolean {
    if (statement.until && evaluateCondition(this.text(statement.until))) return false;
    if (counter) {
      const { name, to, by } = counter;
      // The CLIST can change the variable in the loop, so it can be anything now.
      const value = evaluateNumber(FlaggedText.literal(this.variables.get(this.call.scope, name) ?? ''), 852);
      const next = evaluateNumber(FlaggedText.source(`${value}+${by}`), 999);
      this.assign(name, String(next));
      if (by < 0 ? next < to : next > to) return false;
    }
    return !statement.while || evaluateCondition(this.text(statement.while));
  }

  private select(s: StatementOf<'select'>): Promise<void> | undefined {
    const test = s.test && evaluateTest(this.text(s.test));
    this.conlist();
    this.index = s.end;
    return this.choose(s.clauses, 0, test);
  }

  /**
   * Finds the clause of a SELECT that runs, from clause number `from` on. There can be very many, so
   * it also gives other work its turn between them; it waits only when it is time for that.
   */
  private choose(clauses: readonly number[], from: number, test: string | undefined): Promise<void> | undefined {
    for (let i = from; i < clauses.length; i++) {
      const pause = this.pause();
      if (pause) return pause.then(() => this.choose(clauses, i, test));
      const index = clauses[i] ?? 0;
      const clause = this.statements[index];
      if (clause?.kind === 'when') {
        // An error in the condition is an error of this WHEN, with its line.
        this.begin(clause);
        const condition = this.text(clause.condition);
        const chosen = test === undefined ? evaluateCondition(condition) : matchesWhen(test, condition);
        this.conlist();
        if (!chosen) continue;
      }
      this.index = index + 1;
      return undefined;
    }
    return undefined;
  }

  private goTo(s: StatementOf<'goto'>): void {
    const target = resolveGoto(this.request.program, s, this.plain(s.label));
    const leaves = (routine: ActiveRoutine | undefined): routine is ActiveRoutine => !!routine && !contains(routine.statement, target);
    const routine = this.call.routines.at(-1);
    if (leaves(routine)) {
      // The label is in the procedure that has the routine, so the calls that inherited it end first.
      while (this.call !== routine.owner) this.dropCall();
      const { routines, loops } = this.call;
      for (let last = routines.at(-1); leaves(last); last = routines.at(-1)) {
        loops.length = last.loops;
        routines.pop();
      }
    }
    this.moveTo(target);
  }

  /**
   * GLOBAL. In a loop, or in a subprocedure that is called again, the statement has declared its
   * names already, and that is no mistake. With other names than before (GLOBAL X&I) it is a new one.
   */
  private declareGlobals(s: Statement, operands: readonly Operand[]): void {
    const names = operands.map((name) => this.name(name));
    const key = `${s.index} ${names.join(' ').toUpperCase()}`;
    if (this.declared.has(key)) return;
    for (const name of names) this.variables.shareByPosition(this.call.scope, name);
    this.declared.add(key);
  }

  private inherited(): Inherited {
    return { options: this.controls.options, error: this.error, attention: this.attention };
  }

  private enterProcedure(s: StatementOf<'syscall'>): void {
    const name = this.plain(s.name).toUpperCase();
    const label = this.request.program.labels.get(name);
    const proc = label === undefined ? undefined : this.statements[label];
    if (proc?.kind !== 'proc') throw new ClistError(508, 0, name ? `SYSCALL cannot find the subprocedure ${name}` : 'SYSCALL has no subprocedure name');
    if (this.calls.length > MAX_CALLS) throw new ClistError(999, 0, `Subprocedures are called more than ${MAX_CALLS} levels deep`);
    // The parameters are evaluated with the variables of the caller. PROC does not prompt here: what is missing is null.
    const { values } = bindParameters(proc, splitValues(this.text(s.parameters), true));
    const parameters = [...values].map(([parameter, value]) => [parameter, evaluateSet(value)] as const);
    const scope = new Scope();
    // Before the call starts, so that an error here is an error of the SYSCALL.
    try {
      for (const [parameter, value] of parameters) this.variables.setParameter(scope, parameter, value);
    } catch (error) {
      this.variables.release(scope);
      throw error;
    }
    this.calls.push({
      proc, scope, returnTo: s.index + 1, saved: this.inherited(),
      inError: this.inErrorRoutine, inAttention: this.inAttentionRoutine, loops: [], routines: [],
    });
    this.conlist();
    this.index = proc.index + 1;
  }

  /** Ends the last call. Its options and routines are undone. */
  private dropCall(): Call {
    const { call } = this;
    this.calls.pop();
    this.variables.release(call.scope);
    this.controls.options = call.saved.options;
    this.error = call.saved.error;
    this.attention = call.saved.attention;
    return call;
  }

  /** Returns from a subprocedure. Its code is only for &LASTCC: it runs no ERROR routine. */
  private leave(code: string): void {
    this.index = this.dropCall().returnTo;
    this.setLastcc(code);
  }

  private returns(s: StatementOf<'return'>): void {
    const { call } = this;
    // In the main procedure, outside a routine, RETURN does nothing.
    if (!call.routines.length && !call.proc) return;
    let code = '0';
    if (s.code) {
      const text = this.text(s.code);
      code = text.trim().length ? String(evaluateNumber(text, 512)) : '';
    }
    this.conlist();
    if (call.routines.length) this.endRoutine(code);
    else this.leave(code);
  }

  // ------------------------------------------------------------- Terminal, files and commands

  private write(s: StatementOf<'write' | 'writenr'>): void {
    const name = s.kind.length;
    const text = this.text({ text: s.text, at: s.source.at + name });
    // The operand has the comments of the line, so its length is not the length in `source`.
    this.substituted = [{ at: s.source.at + name, length: s.source.text.length - name, text: ` ${text.toString()}` }];
    this.conlist();
    this.host.write(text.toString(), s.kind === 'write');
  }

  /** One line of input, with the lines that continue it, or undefined when the user cancels. */
  private async input(): Promise<string | undefined> {
    if (!this.host.system.foreground) throw new ClistError(976, 0, 'There is no user who can answer');
    let text = '';
    // After a plus sign the blanks at the start of the next line are dropped, after a minus sign they stay.
    let sign = '';
    while (true) {
      await this.pause();
      const line = await this.outside(() => this.host.read());
      if (line === undefined) return undefined;
      const part = sign === '+' ? line.replace(/^[ \t]+/, '') : line;
      const end = part.trimEnd().length;
      sign = part.charAt(end - 1);
      const continued = sign === '+' || sign === '-';
      text += continued ? part.slice(0, end - 1) : part;
      if (text.length > 2 * MAX_TEXT) throw new ClistError(980, 0, `The input is longer than ${MAX_TEXT} characters`);
      if (!continued) return text;
    }
  }

  private async read(s: Statement, operands: readonly Operand[]): Promise<void> {
    const names = operands.map((name) => this.target(name));
    this.conlist();
    let line = await this.input();
    if (line === undefined) {
      if (!this.inAttentionRoutine) { this.takeAttention(resumeAfter(this.request.program, s), s.index); return; }
      // In an ATTN routine the key does nothing, so the READ gets nothing.
      line = '';
    }
    const folded = this.fold(line);
    if (names.length) this.distribute(names, splitInput(folded));
    else this.assign('SYSDVAL', folded);
  }

  private async file(s: StatementOf<'openfile' | 'getfile' | 'putfile' | 'closfile'>): Promise<void> {
    const { files } = this.host;
    // Unlike the names in SET, &FILE is here the variable that holds the file name.
    const written = this.plain(s.file);
    if (!/^[A-Za-z#$@][A-Za-z0-9#$@]{0,7}$/.test(written)) {
      throw new ClistError(332, 0, written ? `"${written.slice(0, 60)}" is not a file name of 1 to 8 letters and digits` : `${s.kind.toUpperCase()} has no file name`);
    }
    const file = written.toUpperCase();
    switch (s.kind) {
      case 'openfile': {
        const mode = this.plain(s.mode).toUpperCase() || 'INPUT';
        if (mode !== 'INPUT' && mode !== 'OUTPUT' && mode !== 'UPDATE') {
          throw new ClistError(/^[A-Z]+$/.test(mode) ? 344 : 340, 0, `OPENFILE needs INPUT, OUTPUT or UPDATE after the file name, not "${mode.slice(0, 60)}"`);
        }
        // Checked first, so that a name that cannot be a variable leaves no open file.
        this.variables.target(file);
        this.conlist();
        await this.outside(() => files.open(file, mode));
        this.assign(file, '');
        return;
      }
      case 'getfile': {
        this.variables.target(file);
        this.conlist();
        // The record is stored as it is. It is folded, like all data, only when a statement uses it.
        this.assign(file, await this.outside(() => files.get(file)));
        return;
      }
      case 'putfile': {
        const record = this.variables.get(this.call.scope, file) ?? '';
        this.conlist();
        await this.outside(() => files.put(file, record));
        return;
      }
      case 'closfile':
        this.conlist();
        await this.outside(() => files.close(file));
    }
  }

  private async listdsi(operand: Operand): Promise<void> {
    const operands = this.plain(operand);
    this.conlist();
    const { rc, set } = await this.outside(() => this.host.listdsi(operands));
    for (const [name, value] of set ?? []) this.assign(name, value);
    this.controls.raiseMaximum(rc);
    // It never runs the ERROR routine.
    this.setLastcc(String(rc));
  }

  private async command(s: StatementOf<'command'>): Promise<void> {
    const text = this.substitute(s.source.text).trim();
    const written = text.toString();
    if (!written) {
      // A null line is no command. In an ATTN routine it goes back to the interrupted statement.
      if (this.call.routines.at(-1)?.statement.kind === 'attn') this.endRoutine(undefined, true);
      return;
    }
    const word = /^[^ \t(]*/.exec(written)?.[0] ?? '';
    const name = word.toUpperCase();
    // The services of ISPF and the editor get everything in uppercase. Other commands can have file names in them.
    const forIspf = name === 'ISPEXEC' || name === 'ISREDIT';
    const folded = forIspf ? this.fold(written) : written;
    this.note(s.source, folded);
    if (this.controls.options.list) this.host.trace(folded);
    if (name === 'END') { this.finish(this.controls.commandCode); return; }

    this.controls.noteCommand(name);
    const { options } = this.controls;
    const { scope } = this.call;
    const trap = this.controls.outputTrap > 0 && !forIspf ? new OutputTrap(this.variables) : undefined;
    const command: ClistCommand = {
      environment: 'TSO', text: folded, name, messages: options.msg, prompt: options.prompt,
      output: trap && ((line) => trap.add(line)),
      globals: forIspf ? undefined : this.variables.shared,
      level: this.level + 1,
      getVariables: (names) => Promise.resolve(names.map((variable) => this.variables.get(scope, variable.toUpperCase()))),
      listVariables: () => Promise.resolve(this.variables.list(scope)),
    };
    let result: ClistCommandResult;
    try {
      result = await this.outside(() => this.host.execute(command));
    } finally {
      trap?.close();
    }
    trap?.check();

    let { rc } = result;
    if (result.unknown) {
      rc = 12;
      const hint = STATEMENT_NAMES.has(name) && word !== name ? ' CLIST statement names must be uppercase.' : '';
      this.host.trace(`COMMAND ${clip(name)} IS NOT AVAILABLE OUTSIDE TSO/E.${hint}`);
    }
    if (!Number.isInteger(rc)) throw new ClistError(999, 0, `Internal error: the command ${clip(name)} gave no return code`);
    for (const [variable, value] of result.set ?? []) this.assign(variable, value);
    if (result.keepsCode) return;
    this.controls.commandCode = String(rc);
    this.controls.raiseMaximum(rc);
    this.setLastcc(String(rc));
    if (result.interrupted && !this.inAttentionRoutine) {
      // A null line also goes on after the command. It ran partly, so running it again could do things twice.
      this.takeAttention(s.index + 1, s.index + 1, s);
      return;
    }
    if (result.quit && options.flush) {
      this.outcome = { kind: 'completed', rc, quit: true };
      return;
    }
    // In an ATTN routine the interruption is ignored, but it is no error there either.
    if (rc !== 0 && !result.interrupted && !this.inErrorRoutine) this.handle(s);
  }

  // ------------------------------------------------------------- Parameters

  /** Gives the parameters to the main PROC, and asks the user for those that are missing. */
  private async start(): Promise<void> {
    const { request, variables } = this;
    if (this.level > MAX_LEVEL) throw new ClistError(999, 0, `CLISTs are nested more than ${MAX_LEVEL} levels deep`);
    const proc = this.statements[0];
    if (proc?.kind !== 'proc') {
      if (request.args.trim() && !request.editMacro) this.host.trace(`CLIST ${request.name} has no PROC statement, so its parameters are ignored`);
      return;
    }
    this.begin(proc);
    if (request.editMacro && proc.positional.length) {
      throw new ClistError(560, 0, 'An edit macro gets its parameters with ISREDIT MACRO (names), so its PROC must be PROC 0');
    }
    // EXEC converts all parameters to uppercase, whatever CONTROL says. They are not substituted.
    const bound = bindParameters(proc, request.editMacro ? [] : splitValues(FlaggedText.source(request.args.toUpperCase()), true));
    const values = new Map([...bound.values].map(([name, value]) => [name, value.toString()]));
    for (const name of [...bound.missing, ...bound.withoutValue]) {
      const positional = bound.missing.includes(name);
      const answer = await this.ask(positional ? `ENTER POSITIONAL PARAMETER ${name} -` : `ENTER VALUE FOR KEYWORD ${name} -`, positional);
      if (answer === undefined) { this.takeAttention(0, 0); return; }
      values.set(name, answer);
    }
    for (const [name, value] of values) variables.setParameter(this.call.scope, name, value);
    this.index = 1;
  }

  /** Asks until there is an answer. A positional parameter is one value and keeps its quotes. */
  private async ask(question: string, positional: boolean): Promise<string | undefined> {
    while (true) {
      if (this.host.prompt) this.host.prompt(question);
      else this.host.write(question, true);
      const line = await this.input();
      if (line === undefined) return undefined;
      const upper = line.toUpperCase();
      const [first] = splitValues(FlaggedText.source(upper), positional);
      const answer = positional ? first?.text.toString() : first?.quoted ? splitInput(upper)[0] : upper.trim();
      if (answer) return answer;
    }
  }
}

/** Collects the output of one command for &SYSOUTLINE. */
class OutputTrap {
  private open = true;
  private problem: unknown;

  constructor(private readonly variables: Variables) {
    variables.clearOutput();
  }

  /** The host calls this, so an error is kept for the interpreter and not thrown into the host. */
  add(line: string): void {
    if (!this.open || this.problem) return;
    try {
      this.variables.saveOutput(line);
    } catch (error) {
      this.problem = error;
    }
  }

  /** The command has ended, one way or another. */
  close(): void {
    this.open = false;
  }

  /** Throws what went wrong. Apart from `close`, so that it cannot hide an exception of the command. */
  check(): void {
    if (this.problem) throw this.problem;
  }
}

/** Runs a CLIST. Use ClistRun itself to pass on the attention key. */
export function runClist(request: ClistRequest, host: ClistHost, signal: AbortSignal): Promise<ClistOutcome> {
  return new ClistRun(request, host, signal).run();
}
