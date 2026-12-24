/**
 * Connects the CLIST interpreter to the application. ClistEngine has the interface of the REXX
 * engines, so that the caller can choose one by the file; `readProgram` tells which one.
 *
 * What happens with a command of a CLIST, z/OS TSO/E CLISTs (SA32-0978) and the EXEC and WHEN
 * commands of the TSO/E Command Reference:
 *
 * - ISPEXEC and ISREDIT go to the macro host, which runs those of REXX macros too.
 * - EXEC, %NAME and a bare name run another program. The caller finds it, this file runs it.
 * - ALLOCATE, FREE, DELETE, RENAME and LISTDS go to a ClistFileService.
 * - WHEN SYSRC is done here, because it needs only the return code.
 * - Everything else is unknown: return code 12 and a message.
 *
 * NOTHING THAT A CLIST DOES REACHES THE SYSTEM SHELL, and nothing may be added here that does. A
 * REXX program that it calls runs `restricted`, see MacroRequest, and an engine that cannot do that
 * is not used. For the rest the caller of `run` must see to it:
 *
 * - It starts the macros that a CLIST calls with ISREDIT, so it must make their requests `restricted`
 *   too, however deep they are. That includes the initial macros of files that ISREDIT EDIT opens.
 * - A CLIST or a restricted program must not leave a macro behind that runs later without the
 *   restriction: with IMACRO, as a command or an assignment, with DEFINE name MACRO or ALIAS, or with
 *   an `imacro` in USER_STATE.
 *
 * What stays possible: a CLIST can write files, also into a macro folder, and a file that it wrote can
 * be run later by the user or by another program, then without the restriction.
 *
 * A CLIST and all programs that it calls are one `ProgramTree`. They share the output, so a WRITENR
 * of one is continued by a WRITE of another, and the AbortSignal, which ends all of them. A macro
 * that is called with ISREDIT is not in the tree: the macro host starts it as a new one. What such a
 * macro writes comes before a line that WRITENR left open, because that is shown when it is complete.
 *
 * Escape is the AbortSignal, as for a REXX macro. A READ or a prompt that the user cancels is the
 * attention key, which only the CLIST that asked gets, so that its ATTN routine can run. When it
 * ends by that, its caller is told with `interrupted`; a caller outside the tree gets that word in
 * the outcome, and can give it to a CLIST in the result of the ISREDIT command.
 */

import { isUtf8 } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import { hostname, release, type, userInfo } from 'node:os';
import { basename, dirname, parse, resolve } from 'node:path';
import type { HostCommand, HostResult, MacroHost, MacroOutcome, MacroRequest, RexxEngine } from '../engine.ts';
import { traceFilter } from '../trace.ts';
import { ClistError } from './errors.ts';
import type { ClistRunFiles } from './files.ts';
import type { SysdsnResult } from './functions.ts';
import {
  ClistRun, type ClistCommand, type ClistCommandResult, type ClistFiles, type ClistHost, type ClistOutcome, type ClistRequest,
} from './interpreter.ts';
import { parseClist, type ClistProgram, type ControlOptions } from './parser.ts';
import { readClist } from './reader.ts';
import { MAX_TEXT } from './text.ts';
import { VariableStorage, type SystemInformation } from './variables.ts';

// ------------------------------------------------------------- What files.ts must provide

export type ClistFileCommandName = 'ALLOCATE' | 'FREE' | 'DELETE' | 'RENAME' | 'LISTDS';

export interface ClistFileCommand {
  /** Without abbreviations: ALLOC comes as ALLOCATE. */
  readonly name: ClistFileCommandName;
  /** What follows the name, after substitution, in its original case. */
  readonly operands: string;
  /** False under CONTROL NOMSG: show no informational messages. Errors are always shown. */
  readonly messages: boolean;
  /** Whether the command can ask the user (CONTROL PROMPT). */
  readonly prompt: boolean;
  /** Shows a line of output, or saves it for &SYSOUTTRAP. */
  show(line: string): void;
  /** Shows a question and gives the answer, or undefined when the user cancels. */
  ask(question: string): Promise<string | undefined>;
}

/**
 * The files of the CLISTs of one tree. The table of ALLOCATE is behind it, and it can live longer.
 * Methods that wait must be async functions: they reject and never throw at once.
 */
export interface ClistFileService {
  /**
   * The OPENFILE files for one CLIST. OPENFILE and CLOSFILE of a file must be in the same CLIST.
   * `closeAll` can be called more than once, and after an abort while another call is going on.
   */
  files(): ClistRunFiles;
  /** &SYSDSN. The name is as written and never empty. */
  sysdsn(name: string): SysdsnResult;
  /** LISTDSI; the variables are in `set`. */
  listdsi(operands: string): Promise<HostResult>;
  /** Gives the return code. A ClistError is shown as a message, with return code 12. */
  command(command: ClistFileCommand): Promise<number>;
}

// ------------------------------------------------------------- What the caller must provide

export type ProgramLanguage = 'CLIST' | 'REXX';

/** The program that a CLIST wants to run. */
export interface ProgramReference {
  /** A member name, or in EXEC also a file with its folder. In its original case, without quotes. */
  readonly name: string;
  /** The library in EXEC LIBRARY(MEMBER); undefined means the macro folders. */
  readonly library: string | undefined;
  /** From EXEC, and not from %NAME or a bare name, which can only name a member of the macro folders. */
  readonly explicit: boolean;
}

export interface FoundProgram {
  readonly path: string;
  readonly source: string;
  readonly language: ProgramLanguage;
  /** False when the file was not UTF-8, so that `source` has other characters. A CLIST with that does not run. */
  readonly utf8?: boolean;
}

export interface ClistEngineOptions {
  readonly system: SystemInformation;
  /**
   * Called once for each CLIST that the application starts, so that relative names can follow the
   * file that is edited now. After `signal` no file may be replaced by one that is only half written.
   */
  files(signal: AbortSignal): ClistFileService;
  /** Finds a program for EXEC, %NAME or a bare name; undefined when there is none. `readProgram` reads one. */
  find(reference: ProgramReference): Promise<FoundProgram | undefined>;
  /** The engine for REXX programs that a CLIST calls. It is used only when it `restricts`. */
  rexx(): RexxEngine;
}

export interface ClistHostResult extends HostResult {
  /** ISREDIT called a macro that the attention key ended, see ClistMacroOutcome. The CLIST gets the key then. */
  readonly interrupted?: boolean;
}

/** An ordinary MacroHost is enough; what it does not have, cannot happen. */
export interface ClistMacroHost extends MacroHost {
  execute(command: HostCommand): Promise<ClistHostResult>;
  /** Like `pull`, but undefined when the user cancels, which is the attention key. With only `pull` nobody can cancel. */
  read?(): Promise<string | undefined>;
}

export interface ClistMacroRequest extends MacroRequest {
  /**
   * Whether ISREDIT MACRO takes the parameters, and not PROC. When it is not given, the CLIST is an
   * edit macro if it has the command ISREDIT MACRO.
   */
  readonly editMacro?: boolean;
}

/** `interrupted`: the attention key ended the CLIST, and not an abort. Its changes stay. */
export type ClistMacroOutcome = MacroOutcome | { readonly kind: 'cancelled'; readonly interrupted: true };

// ------------------------------------------------------------- CLIST or REXX

const REXX_EXTENSIONS: ReadonlySet<string> = new Set(['.rexx', '.rex', '.rx', '.exec', '.cmd']);

/**
 * The language of a program file, in this order:
 *
 * 1. a first line that starts with a comment and has the word REXX in one makes it REXX, as on z/OS;
 * 2. the extension decides;
 * 3. a file directly in one of the CLIST folders is a CLIST;
 * 4. a file that starts with PROC, CONTROL, ISPEXEC or ISREDIT is a CLIST;
 * 5. everything else is REXX.
 */
export function detectLanguage(path: string, source: string, clistFolders: readonly string[] = []): ProgramLanguage {
  // A line with #! stands before the first line of the program. An empty line is a line of the program.
  const text = source.replace(/^\uFEFF/, '').replace(/^#!.*(?:\r\n|\n|\r)?/, '');
  // The word must be inside a comment. Only other comments can stand before that one.
  if (/^[ \t]*(?:\/\*(?:(?!\*\/).)*\*\/[ \t]*)*\/\*(?:(?!\*\/).)*rexx/i.test(text)) return 'REXX';
  const extension = parse(path).ext.toLowerCase();
  if (extension === '.clist') return 'CLIST';
  if (REXX_EXTENSIONS.has(extension)) return 'REXX';
  const folder = resolve(dirname(path));
  if (clistFolders.some((f) => resolve(f) === folder)) return 'CLIST';
  // The names of statements must be in uppercase, those of commands need not. PROC = 1 is an assignment of REXX.
  return /^(?:(?:PROC|CONTROL)|[Ii][Ss][Pp][Ee][Xx][Ee][Cc]|[Ii][Ss][Rr][Ee][Dd][Ii][Tt])(?=\s|$)(?!\s*=)/.test(withoutLeadingComments(text)) ? 'CLIST' : 'REXX';
}

/** The text from its first word on; empty when it starts with a comment that only REXX can have. */
function withoutLeadingComments(source: string): string {
  let at = 0;
  while (true) {
    while (at < source.length && /\s/.test(source.charAt(at))) at++;
    if (!source.startsWith('/*', at)) return source.slice(at);
    const close = source.indexOf('*/', at + 2);
    const lineEnd = source.slice(at).search(/[\r\n]/);
    const nextLine = lineEnd < 0 ? source.length : at + lineEnd;
    if (close >= 0 && close < nextLine) { at = close + 2; continue; }
    // In a CLIST a comment without an end stops at the end of its line. In REXX it goes on, and then
    // its end comes before another comment starts.
    const next = source.indexOf('/*', nextLine);
    if (close >= 0 && (next < 0 || close < next)) return '';
    at = nextLine;
  }
}

/** The largest program file, in bytes. A larger one is something else, and it would fill the memory. */
const MAX_PROGRAM = 10_000_000;

const notUtf8 = (path: string): string => `${path} is not UTF-8 text`;

/** Reads a program file for `ClistEngineOptions.find`. Throws an Error with a readable message for a file that cannot be a program. */
export async function readProgram(path: string, clistFolders: readonly string[] = [], signal?: AbortSignal): Promise<FoundProgram> {
  // Before it is opened, because opening a pipe waits until another program writes into it.
  const stats = await stat(path);
  signal?.throwIfAborted();
  if (!stats.isFile()) throw new Error(`${path} is not an ordinary file`);
  if (stats.size > MAX_PROGRAM) throw new Error(`${path} is larger than ${MAX_PROGRAM / 1_000_000} MB, so it is not taken for a program`);
  const bytes = await readFile(path, signal && { signal });
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // Before the line with #! is gone, because the language depends on the line after it.
  const language = detectLanguage(path, text, clistFolders);
  // That line lets a program also run from a shell; it stays as an empty line, so that the line numbers are right.
  const source = text.replace(/^#!.*/, '');
  const utf8 = isUtf8(bytes);
  if (language === 'CLIST' && !utf8) throw new Error(notUtf8(path));
  return utf8 ? { path, source, language } : { path, source, language, utf8 };
}

/** The name of a program in messages: the file name in uppercase, without the extension of a program. */
function memberName(path: string): string {
  const { name, ext } = parse(path);
  const extension = ext.toLowerCase();
  return (extension === '.clist' || REXX_EXTENSIONS.has(extension) ? name : basename(path)).toUpperCase();
}

export function userName(): string {
  const user = process.env['USER'] ?? process.env['USERNAME'] ?? '';
  // It throws for a user ID without an entry, as in some containers.
  if (!user) try { return userInfo().username; } catch { /* no name */ }
  return user;
}

/** The control variables about this computer. The caller knows only the screen and whether a user is there. */
export function systemInformation(own: Pick<SystemInformation, 'screen' | 'foreground' | 'ispf'> & Partial<SystemInformation>): SystemInformation {
  return {
    user: userName(), application: 'ISPF', operatingSystem: `${type()} ${release()}`, computer: hostname(),
    now: () => new Date(),
    cpuSeconds: () => { const used = process.cpuUsage(); return (used.user + used.system) / 1_000_000; },
    ...own,
  };
}

// ------------------------------------------------------------- Output and waiting

/** Joins the parts of WRITENR into lines. */
class Output {
  private open = '';

  constructor(private readonly say: (line: string) => void, private readonly note: (line: string) => void) {}

  write(text: string, lineEnd: boolean): void {
    this.open += text;
    // A loop with WRITENR must not fill the memory with one line.
    if (!lineEnd && this.open.length <= MAX_TEXT) return;
    const line = this.open;
    this.open = '';
    this.say(line);
  }

  /** A line about the program. It starts a new line, after what was written before it. */
  trace(line: string): void {
    this.flush();
    this.note(line);
  }

  /** Ends the line that WRITENR left open. */
  flush(): void {
    if (this.open) this.write('', true);
  }
}

/**
 * How long a tree waits after an abort for work that is still going on, in milliseconds from the
 * abort. Only work that hangs takes all of it: a REXX engine needs up to half a second, and the
 * interpreter gives up closing files after two. A tree that waits for others inside it, through
 * ISREDIT, waits a little longer for each of them, so that the innermost always gives up first. Else
 * the caller would restore the state of the outer macro before that of the inner one.
 */
const ABORT_LIMIT = 2500;
const ABORT_LIMIT_STEP = 100;

/** That time for a tree, or another run of a macro, with so many others inside it. */
export const abortLimit = (inside: number): number => ABORT_LIMIT + inside * ABORT_LIMIT_STEP;

/** Work that was started and has not ended. After an abort the interpreter does not wait for it, but the tree and the caller of `run` must. */
export class Pending {
  private readonly work = new Set<Promise<unknown>>();

  track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    const done = (): void => { this.work.delete(work); };
    // Both cases, so that this branch never rejects.
    work.then(done, done);
    return work;
  }

  /** Waits until all of it has ended, also what it starts meanwhile, however long that takes. */
  async ended(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  /** The same, but not longer than so many milliseconds. */
  async settle(limit: number): Promise<void> {
    if (!this.work.size) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((done) => { timer = setTimeout(done, Math.max(0, limit)); });
    await Promise.race([this.ended(), deadline]);
    clearTimeout(timer);
  }

  /** The same, but not longer than until the abort. */
  async endedOrAborted(signal: AbortSignal): Promise<void> {
    if (!this.work.size || signal.aborted) return;
    let stop = (): void => undefined;
    const aborted = new Promise<void>((done) => { stop = done; });
    signal.addEventListener('abort', stop, { once: true });
    await Promise.race([this.ended(), aborted]);
    signal.removeEventListener('abort', stop);
  }
}

// ------------------------------------------------------------- Commands

/** A command that cannot run. The message is shown and the return code is 12; the CLIST goes on. */
class CommandMistake extends Error {}

/** WHEN SYSRC ends the CLIST from inside a command. It is thrown through the interpreter, whatever CONTROL says. */
class EndOfClist extends Error {
  constructor(readonly rc: number, /** To run after the end. */ readonly next: ClistCommand | undefined) {
    super('WHEN ended the CLIST');
  }
}

const FAILED = 12;
/** What a REXX program that fails with an error gives, as in the editor. */
const REXX_FAILED = 20;
/** ISREDIT MACRO in a program that is no macro. */
const NO_MACRO = 28;

const FILE_COMMANDS: ReadonlyMap<string, ClistFileCommandName> = new Map([
  ['ALLOCATE', 'ALLOCATE'], ['ALLOC', 'ALLOCATE'], ['FREE', 'FREE'], ['UNALLOC', 'FREE'],
  ['DELETE', 'DELETE'], ['DEL', 'DELETE'], ['RENAME', 'RENAME'], ['REN', 'RENAME'], ['LISTDS', 'LISTDS'], ['LISTD', 'LISTDS'],
]);

const NAME = /^[\w@#$-]{1,64}$/;
/** The first word of a command, as the interpreter finds it. */
const wordOf = (text: string): string => /^[^ \t(]*/.exec(text)?.[0] ?? '';
const cut = (text: string): string => (text.length > 60 ? `${Array.from(text).slice(0, 60).join('')}...` : text);
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface ExecOperands {
  readonly reference: ProgramReference;
  readonly args: string;
  readonly language: ProgramLanguage | undefined;
  readonly options: ControlOptions;
}

/**
 * The operands of EXEC: a program, its parameters in one quoted string, and options.
 *
 *   EXEC MEMBER   EXEC (MEMBER)   EXEC LIBRARY(MEMBER) 'A B(''C'')' LIST   EXEC 'folder/my file.clist'
 */
function readExec(operands: string): ExecOperands {
  const quoted = /^'([^']*(?:''[^']*)*)'/.exec(operands);
  // Without quotes the name ends at a blank outside parentheses, or after the member in parentheses.
  const plain = quoted ? undefined : /^[^\s(']*(?:\([^)]*\))?/.exec(operands);
  const written = quoted ? (quoted[1] ?? '').replaceAll("''", "'") : plain?.[0] ?? '';
  let rest = operands.slice((quoted ?? plain)?.[0].length ?? 0);
  if (!written.trim()) throw new CommandMistake('EXEC needs the name of a CLIST or REXX program');
  if (rest && !/^[\s']/.test(rest)) throw new CommandMistake(`EXEC cannot read ${cut(operands)}. Write a name with blanks or quotes in it between single quotes`);

  const member = /^(.*)\(([^()]+)\)$/.exec(written.trim());
  const reference: ProgramReference = {
    name: (member?.[2] ?? written).trim(), library: member?.[1]?.trim() || undefined, explicit: true,
  };

  rest = rest.trim();
  let args = '';
  if (rest.startsWith("'")) {
    const parameters = /^'([^']*(?:''[^']*)*)'(?=\s|$)/.exec(rest);
    if (!parameters) throw new CommandMistake('The parameters of EXEC have no closing quote. Write two quotes for each one inside them');
    args = (parameters[1] ?? '').replaceAll("''", "'");
    rest = rest.slice(parameters[0].length).trim();
  }
  let language: ProgramLanguage | undefined;
  let options: ControlOptions = {};
  for (const word of rest.split(/\s+/).filter(Boolean)) {
    switch (word.toUpperCase()) {
      case 'CLIST': language = 'CLIST'; break;
      case 'EXEC': language = 'REXX'; break;
      case 'LIST': options = { ...options, list: true }; break;
      case 'NOLIST': options = { ...options, list: false }; break;
      case 'PROMPT': options = { list: true, ...options, prompt: true }; break;
      case 'NOPROMPT': options = { ...options, prompt: false }; break;
      default: throw new CommandMistake(`EXEC does not know ${cut(word)}. Parameters for the program must be one string between single quotes`);
    }
  }
  return { reference, args, language, options };
}

const COMPARISONS: ReadonlyMap<string, (a: number, b: number) => boolean> = new Map([
  ...['EQ', '='].map((o) => [o, (a: number, b: number) => a === b] as const),
  ...['NE', '¬=', '^='].map((o) => [o, (a: number, b: number) => a !== b] as const),
  ...['GT', '>'].map((o) => [o, (a: number, b: number) => a > b] as const),
  ...['LT', '<'].map((o) => [o, (a: number, b: number) => a < b] as const),
  ...['GE', '>=', 'NL', '¬<', '^<'].map((o) => [o, (a: number, b: number) => a >= b] as const),
  ...['LE', '<=', 'NG', '¬>', '^>'].map((o) => [o, (a: number, b: number) => a <= b] as const),
]);

/** Whether a program is an edit macro: it has the command ISREDIT MACRO somewhere. */
const isEditMacro = (program: ClistProgram): boolean =>
  program.statements.some((s) => s.kind === 'command' && /^ISREDIT\s+MACRO\b/i.test(s.source.text));

/** Something that runs and that can get the attention key. */
interface Running {
  attention(): void;
}

/** What a command must know about the CLIST that has it. */
interface Caller {
  readonly name: string;
  readonly output: Output;
  readonly files: ClistFiles;
}

/** One CLIST that the application started, with everything that it calls. */
class ProgramTree {
  /** What the user sees. A called program has another output when that is saved for &SYSOUTTRAP. */
  private readonly output: Output;
  private readonly pending = new Pending();
  private readonly service: ClistFileService;
  /** The programs that run now, the innermost last. */
  private readonly running: Running[] = [];
  /** CLISTs that were parsed, by their path. One that is called in a loop is parsed, and its warnings shown, only once. */
  private readonly programs = new Map<string, { readonly source: string; readonly program: ClistProgram }>();

  constructor(
    private readonly options: ClistEngineOptions,
    readonly request: ClistMacroRequest,
    private readonly host: ClistMacroHost,
    private readonly signal: AbortSignal,
    /** How many trees are inside this one now. */
    private readonly inside: (tree: ProgramTree) => number,
    private readonly storage: VariableStorage,
  ) {
    this.output = new Output((line) => host.say(line), (line) => host.trace(line));
    this.service = options.files(signal);
  }

  /** The attention key. False when nothing runs that can get it. */
  attention(): boolean {
    const innermost = this.signal.aborted ? undefined : this.running.at(-1);
    innermost?.attention();
    return innermost !== undefined;
  }

  async run(): Promise<ClistMacroOutcome> {
    const { request, output, signal } = this;
    const name = memberName(request.name);
    let abortedAt: number | undefined;
    const note = (): void => { abortedAt = performance.now(); };
    signal.addEventListener('abort', note, { once: true });
    try {
      const program = this.load(request.name, request.source, output, true);
      if (program instanceof ClistError) return { kind: 'rexxError', code: program.code ?? FAILED, message: loadMessage(name, program) };
      const outcome = await this.runClist({
        name, program, args: request.args, editMacro: request.editMacro ?? isEditMacro(program), implicitName: name, storage: this.storage,
      }, output);
      if (outcome.kind === 'completed') return { kind: 'completed', rc: outcome.rc, result: '' };
      if (outcome.kind === 'failed') return { kind: 'rexxError', code: outcome.code, message: outcome.message };
      return outcome.kind === 'interrupted' ? { kind: 'cancelled', interrupted: true } : { kind: 'cancelled' };
    } finally {
      signal.removeEventListener('abort', note);
      // The caller restores the text after an abort, so nothing may change it any more by then.
      if (signal.aborted) {
        const now = performance.now();
        await this.pending.settle((abortedAt ?? now) + abortLimit(this.inside(this)) - now);
      }
      output.flush();
    }
  }

  // ------------------------------------------------------------- Running a program

  /** Parses a CLIST. An error is shown and given back. */
  private load(path: string, written: string, output: Output, messages: boolean): ClistProgram | ClistError {
    // An empty line keeps the line numbers right.
    const source = written.replace(/^#!.*/, '');
    const known = this.programs.get(path);
    if (known?.source === source) return known.program;
    const name = memberName(path);
    try {
      const program = parseClist(readClist(source));
      if (messages) for (const { line, reason } of program.warnings) output.trace(`CLIST ${name}, line ${line}: Warning: ${reason}`);
      this.programs.set(path, { source, program });
      return program;
    } catch (error) {
      if (!(error instanceof ClistError)) throw error;
      output.trace(loadMessage(name, error));
      const line = source.split(/\r\n|\n|\r/)[error.line - 1]?.trim();
      if (line) output.trace(`  ${line.length > 500 ? `${line.slice(0, 500).toWellFormed()}...` : line}`);
      return error;
    }
  }

  private async runClist(request: ClistRequest, output: Output): Promise<ClistOutcome> {
    const { service, signal, pending } = this;
    const own = service.files();
    const files: ClistFiles = {
      open: (file, mode) => own.open(file, mode),
      get: (file) => own.get(file),
      put: (file, record) => own.put(file, record),
      close: (file) => own.close(file),
      // The last call, which waits for the others. After an abort the interpreter leaves it when it takes long.
      closeAll: (failed) => pending.track(own.closeAll(failed)),
    };
    const caller: Caller = { name: request.name, output, files };
    const host: ClistHost = {
      system: this.options.system,
      files,
      write: (text, lineEnd) => output.write(text, lineEnd),
      prompt: (text) => this.output.write(text, true),
      trace: (line) => output.trace(line),
      read: () => this.read(output),
      execute: (command) => pending.track(this.execute(command, caller)),
      sysdsn: (name) => service.sysdsn(name),
      listdsi: (operands) => pending.track(service.listdsi(operands)),
    };
    const run = new ClistRun(request, host, signal);
    let end: EndOfClist;
    try {
      return await this.whileRunning({ attention: () => run.interrupt() }, () => run.run());
    } catch (error) {
      // Always the one of this run, because a nested run catches its own here.
      if (!(error instanceof EndOfClist)) throw error;
      end = error;
    }
    if (!end.next) return { kind: 'completed', rc: end.rc, quit: false };
    if (signal.aborted) return { kind: 'cancelled' };
    const result = await pending.track(this.execute(end.next, caller));
    if (signal.aborted) return { kind: 'cancelled' };
    if (result.interrupted) return { kind: 'interrupted' };
    if (result.unknown) output.trace(`COMMAND ${cut(end.next.name)} IS NOT AVAILABLE OUTSIDE TSO/E.`);
    return { kind: 'completed', rc: result.unknown ? FAILED : result.rc, quit: result.quit ?? false };
  }

  private async whileRunning<T>(program: Running, act: () => Promise<T>): Promise<T> {
    this.running.push(program);
    try {
      return await act();
    } finally {
      // Not simply the last one: after an abort an outer program can end first.
      const at = this.running.lastIndexOf(program);
      if (at >= 0) this.running.splice(at, 1);
    }
  }

  /** The application shows the lines of the output when it asks the user, so a prompt of WRITENR must be complete. */
  private flush(output: Output): void {
    output.flush();
    // It can be another one, when `output` is saved for &SYSOUTTRAP.
    this.output.flush();
  }

  /** A line from the user. */
  private read(output: Output): Promise<string | undefined> {
    this.flush(output);
    return this.host.read ? this.host.read() : this.host.pull();
  }

  private async runRexx(path: string, source: string, args: string, output: Output): Promise<ClistCommandResult> {
    const { host, request, signal } = this;
    const name = memberName(path);
    const engine = this.options.rexx();
    if (!engine.restricts) {
      output.trace(`REXX program ${name} was not started: the REXX engine ${engine.id} cannot keep it from using the system shell, which a CLIST must not reach`);
      return { rc: REXX_FAILED };
    }
    // The attention key stops only this program; Escape stops everything.
    const own = new AbortController();
    // What the host does for this program. After the attention key the engine does not wait for it.
    const calls = new Pending();
    const outside = <T>(call: Promise<T>): Promise<T> => calls.track(this.pending.track(call));
    // With the source of this program: whether that uses TRACE decides what is shown.
    const trace = traceFilter(source, (line) => output.trace(line));
    const outcome = await this.whileRunning({ attention: () => own.abort() }, () => engine.run(
      { name: path, source, args, environments: request.environments, defaultEnvironment: request.defaultEnvironment, restricted: true },
      {
        // Not refused after an abort, because the program may still clean up in SIGNAL ON HALT.
        execute: (command) => outside(host.execute({ ...command, program: name })),
        say: (text) => output.write(text, true),
        trace,
        pull: () => { this.flush(output); return outside(host.pull()); },
      },
      AbortSignal.any([signal, own.signal]),
    ));
    trace.flush();
    // The CLIST must not go on next to a command that still changes the text, or a panel that would take its keys.
    await calls.endedOrAborted(signal);
    switch (outcome.kind) {
      case 'completed': return { rc: outcome.rc };
      case 'cancelled':
        signal.throwIfAborted();
        output.trace(`REXX program ${name} was interrupted`);
        return { rc: FAILED, interrupted: true };
      case 'rexxError': case 'engineFailure': {
        const lines = outcome.message.split('\n').map((line) => line.trimEnd()).filter(Boolean);
        output.trace(`REXX program ${name} failed${lines.length ? '' : outcome.kind === 'rexxError' ? ` with error ${outcome.code}` : ''}`);
        for (const line of lines) output.trace(`  ${line}`);
        return { rc: REXX_FAILED };
      }
    }
  }

  // ------------------------------------------------------------- Commands

  /** Runs one command. Its output goes to &SYSOUTLINE when that is wanted, else to the output of the CLIST. */
  private async execute(command: ClistCommand, caller: Caller): Promise<ClistCommandResult> {
    this.signal.throwIfAborted();
    const output = command.output ? new Output(command.output, command.output) : caller.output;
    try {
      return await this.dispatch(command, output, caller);
    } catch (error) {
      if (!(error instanceof CommandMistake)) throw error;
      output.trace(error.message);
      return { rc: FAILED };
    } finally {
      if (output !== caller.output) output.flush();
    }
  }

  private async dispatch(command: ClistCommand, output: Output, caller: Caller): Promise<ClistCommandResult> {
    // `command.name` is in uppercase, which can have another length.
    const word = wordOf(command.text);
    const operands = command.text.slice(word.length).trim();
    const name = word.toUpperCase();
    if (name === 'ISPEXEC' || name === 'ISREDIT') {
      // As an environment, and not as the first word, so that ISREDIT(V) = LINE 1 without a blank works too.
      if (name === 'ISREDIT' && command.level > 2 && /^MACRO(?!\w)/i.test(operands)) {
        // An error of the statement, because the rest of a macro cannot work without its parameters.
        throw new ClistError(NO_MACRO, 0, `${caller.name} is an edit macro, so a CLIST must call it with ISREDIT ${caller.name}, not with EXEC or %${caller.name}`);
      }
      // Every return code is that of the service or the macro, also -3. The host never means "unknown" here.
      return this.host.execute({ ...command, environment: name, text: operands, program: caller.name });
    }
    if (name === 'WHEN') return this.when(command, operands, caller.files);
    const fileCommand = FILE_COMMANDS.get(name);
    if (fileCommand) return this.fileCommand(fileCommand, command, operands, output);

    if (name === 'EXEC' || name === 'EX') {
      const { reference, args, language, options } = readExec(operands);
      const found = await this.find(reference);
      if (!found) throw new CommandMistake(`${reference.library ? `${reference.library}(${reference.name})` : reference.name} is not a program that EXEC can find`);
      if (language === 'CLIST' && found.utf8 === false) throw new CommandMistake(notUtf8(found.path));
      return this.start({ ...found, language: language ?? found.language }, args, command, output, undefined, options);
    }
    const explicit = word.startsWith('%');
    const member = explicit ? word.slice(1) : word;
    const found = NAME.test(member) ? await this.find({ name: member, library: undefined, explicit: false }) : undefined;
    if (found) return this.start(found, operands, command, output, member);
    if (explicit) throw new CommandMistake(`${cut(member) || '%'} is not in the macro folders`);
    if (name === 'ALTLIB') throw new CommandMistake('ALTLIB is not supported; add the folder to the macro folders instead');
    return { rc: FAILED, unknown: true };
  }

  private async find(reference: ProgramReference): Promise<FoundProgram | undefined> {
    try {
      return await this.options.find(reference);
    } catch (error) {
      this.signal.throwIfAborted();
      throw new CommandMistake(`${cut(reference.name)} cannot be read: ${reasonOf(error)}`);
    }
  }

  /** Runs a program for EXEC, %NAME or a bare name. `implicitName` is for the last two. */
  private async start(
    found: FoundProgram, args: string, command: ClistCommand, output: Output, implicitName?: string, options: ControlOptions = {},
  ): Promise<ClistCommandResult> {
    this.signal.throwIfAborted();
    if (found.language === 'REXX') return this.runRexx(found.path, found.source, args, output);
    const program = this.load(found.path, found.source, output, command.messages);
    if (program instanceof ClistError) return { rc: program.code ?? FAILED };
    // Its parameters come from PROC, never from ISREDIT MACRO: that command can be used only once, by the macro itself.
    const outcome = await this.runClist({
      name: memberName(found.path), program, args, editMacro: false, implicitName: implicitName ?? '',
      level: command.level, globals: command.globals, options,
    }, output);
    switch (outcome.kind) {
      case 'completed': return { rc: outcome.rc, quit: outcome.quit };
      case 'failed': return { rc: outcome.code };
      case 'interrupted': return { rc: FAILED, interrupted: true };
      case 'cancelled':
        this.signal.throwIfAborted();
        return { rc: FAILED };
    }
  }

  private async fileCommand(name: ClistFileCommandName, command: ClistCommand, operands: string, output: Output): Promise<ClistCommandResult> {
    try {
      const rc = await this.service.command({
        name, operands, messages: command.messages, prompt: command.prompt,
        show: (line) => output.write(line, true),
        ask: (question) => { this.output.write(question, true); return this.read(output); },
      });
      return { rc };
    } catch (error) {
      // An error of a command does not end the CLIST, unlike one of a statement.
      if (error instanceof ClistError) throw new CommandMistake(`${name}: ${error.reason}`);
      throw error;
    }
  }

  /**
   * WHEN SYSRC(operator number) [END | command] tests the return code of the command before it. If it
   * is true the CLIST ends, and then the command runs. Without a command it only ends. If it is false
   * the return code stays, so that several WHENs can test the same command.
   */
  private async when(command: ClistCommand, operands: string, files: ClistFiles): Promise<ClistCommandResult> {
    const m = /^SYSRC\s*\(\s*([A-Z]{2}|[¬^]?[<>=]=?)\s*(\d+)\s*\)\s*([^]*)$/i.exec(operands);
    const compare = COMPARISONS.get(m?.[1]?.toUpperCase() ?? '');
    if (!m || !compare) throw new CommandMistake('WHEN needs SYSRC(operator number), such as WHEN SYSRC(GT 4) END');
    const written = (m[3] ?? '').trim();
    const name = wordOf(written).toUpperCase();
    if (name === 'WHEN') throw new CommandMistake('WHEN cannot run another WHEN');
    // &SYSCMDRC is the return code of the last command, whatever statements came after it.
    const [last = '0', asis] = await command.getVariables(['SYSCMDRC', 'SYSASIS']);
    const rc = Number(last) || 0;
    if (!compare(rc, Number(m[2]))) return { rc, keepsCode: true };
    // Here and not only at the end of the run: after an exception the interpreter would hide that data was lost.
    await files.closeAll();
    if (!name || name === 'END') throw new EndOfClist(rc, undefined);
    // The interpreter folds what goes to ISPF and the editor, but it saw only a WHEN.
    const text = (name === 'ISPEXEC' || name === 'ISREDIT') && asis !== 'ON' ? written.toUpperCase() : written;
    // The CLIST is gone, and with it its &SYSOUTLINE.
    throw new EndOfClist(rc, { ...command, name, text, output: undefined });
  }
}

const loadMessage = (name: string, error: ClistError): string =>
  `CLIST ${name}${error.line ? `, line ${error.line}` : ''}: ${error.reason}${error.code === undefined ? '' : ` (code ${error.code})`}`;

/**
 * Runs CLISTs behind the interface of the REXX engines. The outcomes: `completed` with the return
 * code; `rexxError` for an error in the CLIST, which was already shown with `trace`, with its first
 * line as the message; `cancelled` after an abort, and with `interrupted` after the attention key. An
 * exception of the host, such as MacroAbort, rejects `run`.
 *
 * One object can serve the application all the time, also when macros call each other or run at the
 * same time. Runs with the same signal are taken as inside each other, in the order of their start.
 */
export class ClistEngine implements RexxEngine {
  readonly id = 'clist';
  /** A CLIST has no way to a shell, and its REXX programs run restricted. */
  readonly restricts = true;
  /** The trees that run, by their signal, the innermost last. */
  private readonly trees = new Map<AbortSignal, ProgramTree[]>();
  /** For all of them together, because macros can call each other through ISREDIT 255 levels deep. */
  private readonly storage = new VariableStorage();

  constructor(private readonly options: ClistEngineOptions) {}

  async run(request: ClistMacroRequest, host: ClistMacroHost, signal: AbortSignal): Promise<ClistMacroOutcome> {
    if (signal.aborted) return { kind: 'cancelled' };
    const nested = this.trees.get(signal) ?? [];
    const tree = new ProgramTree(this.options, request, host, signal, (outer) => nested.length - 1 - nested.indexOf(outer), this.storage);
    nested.push(tree);
    this.trees.set(signal, nested);
    try {
      return await tree.run();
    } finally {
      nested.splice(nested.indexOf(tree), 1);
      if (!nested.length) this.trees.delete(signal);
    }
  }

  /**
   * The attention key, for the run with this request, the same object that `run` got. It goes to the
   * innermost program there, also when that is in a run that was started from this one. A CLIST runs
   * its ATTN routine before its next statement, or ends there; a REXX program stops. False when
   * nothing runs that can get it, also after an abort.
   */
  attention(request: MacroRequest): boolean {
    for (const nested of this.trees.values()) {
      if (nested.some((tree) => tree.request === request)) return nested.at(-1)?.attention() ?? false;
    }
    return false;
  }
}
