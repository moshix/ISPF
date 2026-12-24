import type { VariablePools } from './isredit.ts';
import type { FunctionPool, TableServices } from './tableservices.ts';

/**
 * Option 7, DIALOG TEST: the point that every dialog service call passes, for the traces of option
 * 7.7 and the breakpoints of option 7.8. z/OS V2R1 ISPF User's Guide Volume II, pages 405-419.
 *
 * Each session of Dialog Test has one DialogTrace. Whoever runs a service calls `traced`, which costs
 * one comparison while nothing is defined. What happens around one call, in this order:
 *
 *   1. A call that is no service at all or has unpaired parentheses only runs, and gets its RC 20.
 *   2. The BEGIN record of the function trace.
 *   3. A breakpoint BEFORE the service.
 *   4. The service itself, which reports the variables that it uses to the VariableWatch.
 *   5. A breakpoint AFTER the service, or only for a return code (Rnn). The user can change that code.
 *   6. The END record, with the return code that the program gets.
 *
 * Definitions can change while a program waits at a breakpoint, so each step asks for them again.
 */

export type PoolLetter = 'F' | 'S' | 'P';
export type VariableOperation = 'GET' | 'PUT' | 'CHG';

/** A line of option 7.7.1. */
export interface FunctionTrace {
  /** In upper case; undefined for all functions. */
  readonly function?: string | undefined;
  readonly active: boolean;
  /** In upper case; none means all services of ISPEXEC. Edit requests are traced only when ISREDIT is one of them. */
  readonly services: readonly string[];
}
/** A line of option 7.7.2. What is undefined stands for all. */
export interface VariableTrace {
  readonly variable?: string | undefined;
  readonly pool?: PoolLetter | undefined;
  /** PUT is every stored value, CHG only one that differs from the value before it. */
  readonly operation?: VariableOperation | undefined;
  readonly function?: string | undefined;
  readonly active: boolean;
}
/** A line of option 7.8. */
export interface Breakpoint {
  readonly service: string;
  /** A number is Rnn: after the service, when it has this return code. */
  readonly when: 'BOTH' | 'BEFORE' | 'AFTER' | number;
  /** Undefined for all functions. */
  readonly function?: string | undefined;
  readonly active: boolean;
  /** Words that must all be in the call: see matchesQualification. */
  readonly qualification: readonly string[];
}

/**
 * The suspended function, for the options of Dialog Test at a breakpoint. It has the shape of
 * DialogEnvironment of the panels package.
 */
export interface SuspendedFunction {
  readonly variables: FunctionPool & {
    list(): Promise<ReadonlyMap<string, string>>;
    readonly defined?: ReadonlySet<string>;
  };
  readonly pools: VariablePools;
  readonly tables: TableServices;
  execute(text: string): Promise<{ readonly rc: number; readonly id?: string; readonly short?: string; readonly long?: string }>;
}

/** Where a call comes from, for the header of trace records. */
export interface TraceContext {
  readonly application: string;
  /** The name of the program, without folder and extension. */
  readonly program: string;
  /** The logical screen. */
  readonly screen: string;
}
export interface DialogCall extends TraceContext {
  readonly environment: 'ISPEXEC' | 'ISREDIT';
  /** The call without the name of its environment, with the values of variables in it. */
  readonly text: string;
  /** The call as it is in the program, for the log and the breakpoint panel. Not set: as in `text`. */
  readonly typed?: string;
  /** TEST: Dialog Test makes the call for the user. It is traced, but never stops. */
  readonly origin: 'DIALOG' | 'TEST';
  /** For a breakpoint. It is asked for only then. */
  readonly suspended?: () => SuspendedFunction;
}

/** To be called by a service for each variable that it reads or stores. */
export interface VariableWatch {
  read(pool: PoolLetter, name: string, value: string | undefined): void;
  /** `before` is the value until now; undefined when there was none. */
  stored(pool: PoolLetter, name: string, value: string, before: string | undefined): void;
}

/** A program waits at a breakpoint. */
export interface BreakpointStop {
  readonly when: 'BEFORE' | 'AFTER';
  readonly service: string;
  readonly call: DialogCall;
  /** Only AFTER. */
  readonly rc?: number;
  /** 1 for the first program that waits, 2 for one that was started while it waited. */
  readonly level: number;
}
export type StopAnswer = { readonly kind: 'go'; readonly rc?: number } | { readonly kind: 'cancel' };

/**
 * The user cancelled the program at a breakpoint. It is no CommandError, so that no return code is
 * made of it, and a program cannot trap it with SIGNAL ON or CONTROL ERRORS RETURN: it must go
 * through the interpreter, and through the callers of the program, up to Dialog Test.
 */
export class DialogCancelled extends Error {
  constructor() {
    super('The dialog was cancelled at a breakpoint');
  }
}

/** What the trace writes to: see IspfLog. */
export interface TraceLog {
  trace(context: TraceContext, records: readonly (readonly [summary: string, detail: string])[]): void;
}

/** The services that a trace or a breakpoint can name, also those that this editor does not have. */
export const DIALOG_SERVICES: ReadonlySet<string> = new Set([
  'ADDPOP', 'BROWSE', 'CONTROL', 'DISPLAY', 'DTINIT', 'DTTERM', 'EDIF', 'EDIREC', 'EDIT', 'EDREC', 'FILESTAT', 'FTCLOSE', 'FTERASE', 'FTINCL', 'FTOPEN',
  'GDDM', 'GETMSG', 'GRERROR', 'GRINIT', 'GRTERM', 'ISREDIT', 'KEYLIST', 'LIBDEF', 'LIST', 'LMCLOSE', 'LMCOMP', 'LMCOPY', 'LMDDISP', 'LMDFREE', 'LMDINIT', 'LMDLIST',
  'LMERASE', 'LMFREE', 'LMGET', 'LMINIT', 'LMMADD', 'LMMDEL', 'LMMDISP', 'LMMFIND', 'LMMLIST', 'LMMOVE', 'LMMREN', 'LMMREP', 'LMMSTATS', 'LMOPEN', 'LMPRINT',
  'LMPUT', 'LMQUERY', 'LMRENAME', 'LOG', 'MEMLIST', 'PQUERY', 'QBASELIB', 'QLIBDEF', 'QTABOPEN', 'QUERYENQ', 'REMPOP', 'SELECT', 'SETMSG', 'TBADD', 'TBBOTTOM',
  'TBCLOSE', 'TBCREATE', 'TBDELETE', 'TBDISPL', 'TBEND', 'TBERASE', 'TBEXIST', 'TBGET', 'TBMOD', 'TBOPEN', 'TBPUT', 'TBQUERY', 'TBSARG', 'TBSAVE', 'TBSCAN',
  'TBSKIP', 'TBSORT', 'TBSTATS', 'TBTOP', 'TBVCLEAR', 'TRANS', 'VCOPY', 'VDEFINE', 'VDELETE', 'VERASE', 'VGET', 'VIEW', 'VIIF', 'VMASK', 'VPUT', 'VREPLACE',
  'VRESET', 'VSYM', 'WSCON', 'WSDISCON',
]);

/** Control characters, and halves of characters, which can be neither shown nor typed. */
const HIDDEN = /[\p{Cc}\p{Cs}]/u;
const HEX = /^X'([^']*)'$/i;

/**
 * A value as Dialog Test shows it: as it is, or as X'hh...' with the bytes of its UTF-8 form when it
 * has characters that cannot be shown. A text that looks like that itself is shown the same way, so
 * that readValue always gives the same value again.
 */
export function showValue(value: string): string {
  return HIDDEN.test(value) || HEX.test(value) ? `X'${Buffer.from(value, 'utf8').toString('hex').toUpperCase()}'` : value;
}

/** More than the log or a line of the screen ever shows. */
const MOST_SHOWN = 4096;
/** The start of a text of any size, so that a value of many megabytes costs nothing. It does not end with half a character. */
export const startOf = (text: string): string => (text.length <= MOST_SHOWN ? text : text.slice(0, MOST_SHOWN).replace(/[\uD800-\uDBFF]$/, ''));

/** The value that the user typed, which can be X'hh...'. Undefined when that is not an even number of hex digits, or not UTF-8. */
export function readValue(typed: string): string | undefined {
  const digits = HEX.exec(typed)?.[1];
  if (digits === undefined) return typed;
  if (digits.length % 2 || !/^[0-9A-F]*$/i.test(digits)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(digits, 'hex'));
  } catch {
    return undefined;
  }
}

/** The words of a call, for the qualification of breakpoints. In upper case. */
interface CallWords {
  readonly service: string;
  /** It names a known service, and its parentheses are paired. The operands are checked by the service. */
  readonly valid: boolean;
  /** The service, all values, and all keywords. */
  readonly all: ReadonlySet<string>;
  /** Keywords with nothing in their parentheses, such as MSG(). */
  readonly empty: ReadonlySet<string>;
}

const SEPARATORS = /[\s,'()]+/;

function wordsOf({ environment, text }: DialogCall): CallWords {
  const upper = text.trim().toUpperCase();
  const service = environment === 'ISREDIT' ? 'ISREDIT' : /^\w+/.exec(upper)?.[0] ?? '';
  // Parentheses in quotes are data. A quote without its partner is one too, as in O'BRIEN.
  let depth = 0;
  let paired = true;
  for (const ch of upper.replace(/'[^']*'/g, '')) {
    if (ch === '(') depth++;
    if (ch === ')' && --depth < 0) paired = false;
  }
  return {
    service, valid: environment === 'ISREDIT' || (DIALOG_SERVICES.has(service) && paired && depth === 0),
    all: new Set([service, ...upper.split(SEPARATORS).filter(Boolean)]),
    empty: new Set([...upper.matchAll(/([A-Z0-9@#$]+)\s*\([\s,]*\)/g)].map((m) => m[1]!)),
  };
}

/**
 * All words of the qualification must be in the call, in any order and in any case: as a value, or as
 * a keyword. For services other than SELECT and ISREDIT a keyword counts only when it has a value, so
 * MSG means "called with a message", while DISPLAY PANEL(X) MSG() does not match.
 */
function matchesQualification(wanted: readonly string[], call: CallWords): boolean {
  const literal = call.service === 'SELECT' || call.service === 'ISREDIT';
  return wanted.every((word) => {
    const upper = word.toUpperCase();
    return call.all.has(upper) && (literal || !call.empty.has(upper));
  });
}

const MASK = '********';
/** Shorter hidden values are not looked for inside of a text. */
const LEAST_MASKED = 3;

const same = (wanted: string | undefined, name: string): boolean => wanted === undefined || wanted === name.toUpperCase();
/** A name in eight columns, filled with dots, as in the records of ISPF. */
const dotted = (name: string): string => name.slice(0, 8).padEnd(8, '.');

export class DialogTrace {
  private functions: readonly FunctionTrace[] = [{ active: false, services: [] }];
  private variables: readonly VariableTrace[] = [{ active: false }];
  private breakpoints: readonly Breakpoint[] = [];
  private stopper: ((stop: BreakpointStop) => Promise<StopAnswer>) | undefined;
  private isEnabled = false;
  /** The calls that wait at a breakpoint, the innermost one last. */
  private readonly waiting: DialogCall[] = [];
  /** The watches of the services that run now, the innermost one last. */
  private readonly watches: (VariableWatch | undefined)[] = [];
  /** Variables of fields that do not show what is typed. */
  private readonly secrets = new Set<string>();
  /** Their values, which a program can also give to other variables or use in the text of a call. */
  private readonly secretValues = new Set<string>();

  /** `own` is the context of Dialog Test itself, while no program waits. */
  constructor(private readonly log: TraceLog, private readonly own: TraceContext) {}

  /** Whether any definition is active. While it is false, nothing here needs to be called. */
  get enabled(): boolean {
    return this.isEnabled;
  }

  get functionTraces(): readonly FunctionTrace[] {
    return this.functions;
  }
  set functionTraces(traces: readonly FunctionTrace[]) {
    this.functions = traces;
    this.update();
  }

  get variableTraces(): readonly VariableTrace[] {
    return this.variables;
  }
  set variableTraces(traces: readonly VariableTrace[]) {
    this.variables = traces;
    this.update();
  }

  get breakpointList(): readonly Breakpoint[] {
    return this.breakpoints;
  }
  set breakpointList(breakpoints: readonly Breakpoint[]) {
    this.breakpoints = breakpoints;
    this.update();
  }

  /** Shows the breakpoint panel, and waits for the user. Without it breakpoints have no effect. */
  set onStop(stopper: ((stop: BreakpointStop) => Promise<StopAnswer>) | undefined) {
    this.stopper = stopper;
    this.update();
  }

  /** How many programs wait at breakpoints. */
  get level(): number {
    return this.waiting.length;
  }

  /** The function that Dialog Test works with: the innermost one that waits, or Dialog Test itself. */
  get context(): TraceContext {
    return this.waiting.at(-1) ?? this.own;
  }

  /**
   * The watch of the service that runs now. It is for the services that Dialog Test runs for the user:
   * the call passes `run` in the panels, and the variables are used later, in the context of the macro.
   */
  get watching(): VariableWatch | undefined {
    return this.watches.at(-1);
  }

  /**
   * For the fields of passwords, with INTENS(NON). From now on the log has asterisks for the values of
   * these variables, and for the values given here wherever they come up.
   */
  hide(names: Iterable<string>, values: Iterable<string | undefined> = []): void {
    for (const name of names) this.secrets.add(name.toUpperCase());
    for (const value of values) if (value?.trim()) this.secretValues.add(value.trim());
  }

  /**
   * The start of a text without hidden values. A CLIST folds its calls to upper case and quotes are
   * doubled in them, so both count too. A value of one or two characters is hidden only when it is all
   * of the text, else half of the log would be asterisks.
   */
  private masked(text: string): string {
    let shown = startOf(text);
    if (this.secretValues.has(shown.trim())) return MASK;
    // The longest one first, because another one can be a part of it.
    for (const value of [...this.secretValues].filter((v) => v.length >= LEAST_MASKED).sort((a, b) => b.length - a.length)) {
      for (const form of new Set([value.replaceAll("'", "''"), value])) shown = shown.replace(new RegExp(startOf(form).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'giu'), MASK);
    }
    return shown;
  }

  /** The end of Dialog Test: all definitions are gone. */
  clear(): void {
    this.functions = [];
    this.variables = [];
    this.breakpoints = [];
    this.stopper = undefined;
    this.secrets.clear();
    this.secretValues.clear();
    this.update();
  }

  private update(): void {
    this.isEnabled = [...this.functions, ...this.variables].some((t) => t.active) || (!!this.stopper && this.breakpoints.some((b) => b.active));
  }

  /**
   * Runs one service, with its records and breakpoints. The result has the return code that the
   * program must get. Throws DialogCancelled when the user cancels the program, and what `work` throws.
   */
  async run<R extends { readonly rc: number }>(call: DialogCall, work: (watch?: VariableWatch) => Promise<R>): Promise<R> {
    const words = wordsOf(call);
    const wanted = (): boolean => this.functions.some((t) => t.active && same(t.function, call.program) && (t.services.length ? t.services.includes(words.service) : words.service !== 'ISREDIT'));
    const record = (phase: string, second?: string): void => {
      const image = this.masked(showCall(call));
      const first = `${dotted(words.service)} ${dotted(phase)}${call.origin === 'TEST' ? ' TEST' : ''}`;
      this.log.trace(call, second === undefined ? [[first, image]] : [[first, image], [`  ..${second}`, '']]);
    };
    const begun = words.valid && wanted();
    if (begun) record('BEGIN');
    try {
      if (words.valid) await this.stop('BEFORE', call, words);
      let result = await this.perform(call, words.service, work);
      if (words.valid) {
        const rc = await this.stop('AFTER', call, words, result.rc);
        if (rc !== result.rc) result = { ...result, rc };
      }
      if (begun || (!words.valid && wanted())) record('END', `RETURN CODE (${result.rc})`);
      return result;
    } catch (e) {
      if (begun) record('END', e instanceof DialogCancelled ? 'CANCELED' : 'INTERRUPTED');
      throw e;
    }
  }

  private async perform<R>(call: DialogCall, service: string, work: (watch?: VariableWatch) => Promise<R>): Promise<R> {
    const watch = this.variables.some((t) => t.active) ? this.watch(call, service) : undefined;
    // The services of one screen are nested and never side by side, so a stack is enough.
    this.watches.push(watch);
    try {
      return await work(watch);
    } finally {
      this.watches.pop();
    }
  }

  /** Stops when a breakpoint matches. Gives the return code for the program. */
  private async stop(when: 'BEFORE' | 'AFTER', call: DialogCall, words: CallWords, rc = 0): Promise<number> {
    const { stopper } = this;
    // IBM ties breakpoints to the dialog under test. What the user does in Dialog Test itself never stops.
    if (!stopper || call.origin === 'TEST') return rc;
    const hit = this.breakpoints.some((b) => b.active && b.service === words.service && same(b.function, call.program)
      && (b.when === 'BOTH' || b.when === when || (when === 'AFTER' && b.when === rc)) && matchesQualification(b.qualification, words));
    if (!hit) return rc;
    this.waiting.push(call);
    try {
      const answer = await stopper({ when, service: words.service, call, level: this.waiting.length, ...(when === 'AFTER' && { rc }) });
      if (answer.kind === 'cancel') throw new DialogCancelled();
      return when === 'AFTER' ? answer.rc ?? rc : rc;
    } finally {
      this.waiting.splice(this.waiting.lastIndexOf(call), 1);
    }
  }

  private watch(call: DialogCall, service: string): VariableWatch {
    return {
      read: (pool, name, value) => this.event(call, call.origin === 'TEST', service, 'GET', pool, name, value),
      stored: (pool, name, value, before) => this.event(call, call.origin === 'TEST', service, value === before ? 'PUT' : 'CHG', pool, name, value),
    };
  }

  /** A variable that the user changed or deleted in option 7.3. */
  changed(pool: PoolLetter, name: string, value: string | undefined): void {
    this.event(this.context, true, undefined, 'CHG', pool, name, value);
  }

  /** Writes one pair of records for a use of a variable, also when more than one line of 7.7.2 matches. */
  private event(context: TraceContext, test: boolean, service: string | undefined, operation: VariableOperation, pool: PoolLetter, name: string, value: string | undefined): void {
    const upper = name.toUpperCase();
    const hit = this.variables.some((t) => t.active && same(t.variable, upper) && (t.pool ?? pool) === pool && same(t.function, context.program)
      && (t.operation === undefined || t.operation === operation || (t.operation === 'PUT' && operation === 'CHG')));
    if (!hit) return;
    const shown = this.secrets.has(upper) && value ? MASK : showValue(this.masked(value ?? ''));
    this.log.trace(context, [[`${dotted(upper)} POOL(${pool}) ${test ? 'TEST' : '....'}`, `VALUE(${shown})`], [`  ..${operation}${service === undefined ? '' : ` by ${service}`}`, '']]);
  }
}

/** The call as it is in the program. Those of Dialog Test are without ISPEXEC, as in ISPF. */
export function showCall(call: DialogCall): string {
  const text = (call.typed ?? call.text).trim();
  return call.origin === 'TEST' || /^(ISPEXEC|ISREDIT)\s/i.test(text) ? text : `${call.environment} ${text}`;
}

/** Runs a service through the trace of the screen, if there is one. `call` is made only when it is needed. */
export function traced<R extends { readonly rc: number }>(trace: DialogTrace | undefined, call: () => DialogCall, work: (watch?: VariableWatch) => Promise<R>): Promise<R> {
  return trace?.enabled ? trace.run(call(), work) : work();
}
