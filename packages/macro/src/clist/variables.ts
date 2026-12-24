/**
 * The variables of a running CLIST: z/OS TSO/E CLISTs (SA32-0978), chapter 6 "Control variables"
 * and the parts of chapter 7 and 8 on sharing variables. It knows where a name is stored and what
 * can be assigned to it; the interpreter decides when. All names here are in uppercase.
 *
 * A name is looked up in this order:
 *
 * 1. a SYSREF parameter stands for a variable of the caller, so the search goes on there;
 * 2. a control variable, such as &LASTCC, is the same everywhere;
 * 3. a name on the PROC statement is local, also when another procedure shares that name;
 * 4. a GLOBAL variable, shared with other CLISTs by its position;
 * 5. an NGLOBAL variable, shared between the subprocedures by its name;
 * 6. everything else is local to the procedure.
 */

import { ClistError } from './errors.ts';
import { MAX_NUMBER } from './expression.ts';
import type { ClistProgram, ControlOptions } from './parser.ts';
import { DEFAULT_SYSSCAN, isBuiltinFunction, isVariableName, MAX_TEXT } from './text.ts';

/** What the control variables tell about the user and the computer. */
export interface SystemInformation {
  readonly user: string;
  /** The data set prefix; the user when it is not given. */
  readonly prefix?: string | undefined;
  readonly application: string;
  /** Name and version. */
  readonly operatingSystem: string;
  readonly computer: string;
  /** Whether a user is there who can answer. */
  readonly foreground: boolean;
  /** Whether ISPEXEC is available. */
  readonly ispf: boolean;
  /** The size now, because a window can change while the CLIST runs. */
  screen(): { readonly lines: number; readonly columns: number };
  now(): Date;
  cpuSeconds(): number;
}

/** The CONTROL options in effect. The object is never changed, only replaced, so that a call can keep the old one. */
export type CurrentOptions = Readonly<Required<Omit<ControlOptions, 'main'>>> & { readonly main: boolean };

const DEFAULT_OPTIONS: CurrentOptions = {
  prompt: false, symlist: false, list: false, conlist: false, caps: true, msg: true, flush: true, main: false, end: 'END',
};

/** A main CLIST stays main, and it cannot be flushed; FLUSH is then ignored. */
export function changeOptions(current: CurrentOptions, changes: ControlOptions): CurrentOptions {
  const next = { ...current, ...changes };
  return next.main ? { ...next, flush: false } : next;
}

/** The options as the operands of CONTROL. */
export function describeOptions(o: CurrentOptions): string {
  const names = (['prompt', 'symlist', 'list', 'conlist', 'caps', 'msg', 'flush'] as const).map((name) => (o[name] ? '' : 'NO') + name.toUpperCase());
  return [...names, ...(o.main ? ['MAIN'] : []), `END(${o.end})`].join(' ');
}

/** The options that also have a control variable with ON or OFF. &SYSASIS is apart, because it is the opposite of CAPS. */
const SWITCHES: ReadonlyMap<string, 'prompt' | 'symlist' | 'conlist' | 'list' | 'msg' | 'flush'> = new Map([
  ['SYSPROMPT', 'prompt'], ['SYSSYMLIST', 'symlist'], ['SYSCONLIST', 'conlist'], ['SYSLIST', 'list'], ['SYSMSG', 'msg'], ['SYSFLUSH', 'flush'],
]);

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

function dayOfYear(date: Date): string {
  // Both are dates of UTC with the local day, so that a change to summer time does not count.
  const days = (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / 86_400_000;
  return pad(days + 1, 3);
}

type Reader = (controls: ControlVariables, system: SystemInformation) => string;
const dated = (format: (date: Date, year: string, monthAndDay: readonly [string, string]) => string): Reader => (_, system) => {
  const date = system.now();
  return format(date, pad(date.getFullYear(), 4), [pad(date.getMonth() + 1), pad(date.getDate())]);
};
const nothing: Reader = () => '';

/** The variables that a CLIST can only read. Those of facilities that do not exist here have the value that IBM documents for that. */
const READ_ONLY: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ['SYSDATE', dated((_, year, [month, day]) => `${month}/${day}/${year.slice(-2)}`)],
  ['SYSSDATE', dated((_, year, [month, day]) => `${year.slice(-2)}/${month}/${day}`)],
  ['SYSJDATE', dated((date, year) => `${year.slice(-2)}.${dayOfYear(date)}`)],
  ['SYS4DATE', dated((_, year, [month, day]) => `${month}/${day}/${year}`)],
  ['SYS4SDATE', dated((_, year, [month, day]) => `${year}/${month}/${day}`)],
  ['SYS4JDATE', dated((date, year) => `${year}.${dayOfYear(date)}`)],
  ['SYSTIME', dated((date) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`)],
  ['SYSSTIME', dated((date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`)],
  ['SYSUID', (_, system) => system.user.toUpperCase()],
  ['SYSPREF', (_, system) => (system.prefix ?? system.user).toUpperCase()],
  ['SYSPROC', (_, system) => system.application.toUpperCase()],
  ['SYSLTERM', (_, system) => String(system.screen().lines)],
  ['SYSWTERM', (_, system) => String(system.screen().columns)],
  ['SYSENV', (_, system) => (system.foreground ? 'FORE' : 'BACK')],
  ['SYSISPF', (_, system) => (system.ispf ? 'ACTIVE' : 'NOT ACTIVE')],
  ['SYSNEST', (controls) => (controls.start.nested ? 'YES' : 'NO')],
  ['SYSICMD', (controls) => controls.start.implicitName.toUpperCase()],
  ['SYSPCMD', (controls) => controls.primaryCommand],
  ['SYSSCMD', (controls) => controls.subcommand],
  ['SYSCPU', (_, system) => system.cpuSeconds().toFixed(2)],
  ['SYSSRV', () => '0'],
  ['SYSOPSYS', (_, system) => system.operatingSystem],
  ['SYSNAME', (_, system) => system.computer],
  ['SYSRACF', () => 'NOT INSTALLED'],
  ['SYSSMS', () => 'INACTIVE'],
  ['SYSJES', () => '-INACTIVE-'],
  ['SYSNODE', () => '-INACTIVE-'],
  ...['SYSTERMID', 'SYSDLM', 'SYSLRACF', 'SYSHSM', 'SYSDFP', 'SYSMVS', 'SYSPLEX', 'SYSCLONE', 'SYSSMFID', 'SYSSECLAB', 'SYSAPPCLU', 'SYSTSOE']
    .map((name): [string, Reader] => [name, nothing]),
]);

const MODIFIABLE: ReadonlySet<string> = new Set([
  'LASTCC', 'MAXCC', 'SYSDVAL', 'SYSSCAN', 'SYSOUTTRAP', 'SYSOUTLINE', 'SYSASIS', 'SYSABNCD', 'SYSABNRC', 'SYSCMDRC', ...SWITCHES.keys(),
]);

/** IBM names no code for a wrong value of these variables, except for &SYSSCAN. */
const BAD_VALUE = 848;

function wholeNumber(name: string, value: string, code: number): number {
  if (!/^\d+$/.test(value) || Number(value) > MAX_NUMBER) throw new ClistError(code, 0, `&${name} must be a number from 0 to ${MAX_NUMBER}`);
  return Number(value);
}

/** How the CLIST was started. */
export interface ClistStart {
  /** Whether another CLIST called it. */
  readonly nested: boolean;
  /** The name when it was called without EXEC, else empty. */
  readonly implicitName: string;
  readonly editMacro: boolean;
}

/** The control variables, and the CONTROL options because some of them are the same thing. */
export class ControlVariables {
  options: CurrentOptions = DEFAULT_OPTIONS;
  /** Text, because RETURN CODE() makes it null and a CLIST can assign anything. */
  lastcc = '0';
  /** Whether the CLIST itself assigned &LASTCC in this statement, which must then not reset it. */
  lastccAssigned = false;
  maxcc = '0';
  sysdval = '';
  sysscan = DEFAULT_SYSSCAN;
  /** How many output lines of a command are saved; 0 saves none. */
  outputTrap = 0;
  outputLines = 0;
  /** The code of the last command, whatever came after it. */
  commandCode = '0';
  primaryCommand: string;
  subcommand: string;
  private abendCode = '0';
  private abendReason = '0';

  /** `lastccFrozen` tells whether an ERROR routine runs. Assigning &LASTCC then has no effect: only RETURN changes it. */
  constructor(private readonly system: SystemInformation, readonly start: ClistStart, private readonly lastccFrozen: () => boolean) {
    this.primaryCommand = start.editMacro ? 'EDIT' : 'EXEC';
    this.subcommand = start.editMacro ? 'EXEC' : '';
  }

  has(name: string): boolean {
    return MODIFIABLE.has(name) || READ_ONLY.has(name);
  }

  isReadOnly(name: string): boolean {
    return READ_ONLY.has(name);
  }

  /** Notes a command that is about to run. In an edit macro all commands are subcommands of EDIT. */
  noteCommand(name: string): void {
    if (this.start.editMacro) this.subcommand = name;
    else this.primaryCommand = name;
  }

  raiseMaximum(code: number): void {
    if (code > (Number(this.maxcc) || 0)) this.maxcc = String(code);
  }

  /** The value of a control variable, or undefined for any other name. */
  get(name: string): string | undefined {
    switch (name) {
      case 'LASTCC': return this.lastcc;
      case 'MAXCC': return this.maxcc;
      case 'SYSDVAL': return this.sysdval;
      case 'SYSSCAN': return String(this.sysscan);
      case 'SYSOUTTRAP': return String(this.outputTrap);
      case 'SYSOUTLINE': return String(this.outputLines);
      case 'SYSASIS': return this.options.caps ? 'OFF' : 'ON';
      case 'SYSABNCD': return this.abendCode;
      case 'SYSABNRC': return this.abendReason;
      case 'SYSCMDRC': return this.commandCode;
    }
    const option = SWITCHES.get(name);
    if (option) return this.options[option] ? 'ON' : 'OFF';
    return READ_ONLY.get(name)?.(this, this.system);
  }

  /** Assigns a control variable that is not read-only. */
  set(name: string, value: string): void {
    switch (name) {
      case 'LASTCC':
        if (this.lastccFrozen()) return;
        this.lastcc = value;
        this.lastccAssigned = true;
        return;
      case 'MAXCC': this.maxcc = value; return;
      case 'SYSDVAL': this.sysdval = value; return;
      case 'SYSSCAN': this.sysscan = wholeNumber(name, value, 960); return;
      case 'SYSOUTTRAP': this.outputTrap = wholeNumber(name, value, BAD_VALUE); return;
      case 'SYSOUTLINE': this.outputLines = wholeNumber(name, value, BAD_VALUE); return;
      case 'SYSABNCD': this.abendCode = value; return;
      case 'SYSABNRC': this.abendReason = value; return;
      case 'SYSCMDRC': this.commandCode = value; return;
    }
    const wanted = value.toUpperCase();
    if (wanted !== 'ON' && wanted !== 'OFF') throw new ClistError(BAD_VALUE, 0, `&${name} can only be ON or OFF`);
    const on = wanted === 'ON';
    const option = SWITCHES.get(name);
    this.options = changeOptions(this.options, option ? { [option]: on } : { caps: !on });
  }
}

/** All variables of a CLIST and the CLISTs that it calls together, in UTF-16 units, only to protect the memory. */
const MAX_STORAGE = 100_000_000;
/** What a variable costs besides its value, so that very many tiny ones reach the limit too. */
const VARIABLE_COST = 100;
/** How many GLOBAL variables there can be. */
export const MAX_GLOBALS = 10_000;

const outOfStorage = (): ClistError => new ClistError(980, 0, 'The variables of the CLIST take too much memory');

/**
 * Counts the memory of all CLISTs that call each other, also through ISREDIT: with a limit for each
 * one, 255 levels could fill the computer.
 */
export class VariableStorage {
  private used = 0;

  /** Takes memory, or gives it back when `size` is negative. */
  take(size: number): void {
    if (size > 0 && this.used + size > MAX_STORAGE) throw outOfStorage();
    this.used += size;
  }
}

/**
 * The GLOBAL variables of a CLIST and the CLISTs that it calls. They have no names here: the third
 * name in one CLIST is the third in another. The CLIST at the top decides how many there are.
 * All these CLISTs share one object, so it also counts the memory for all their variables.
 */
export class GlobalVariables {
  private readonly values: string[] = [];

  /** @internal */
  constructor(readonly storage = new VariableStorage()) {}

  /** How many are declared. */
  get size(): number {
    return this.values.length;
  }

  /** Adds one more, with the null value. */
  declare(): void {
    if (this.values.length >= MAX_GLOBALS) throw new ClistError(312, 0, `There are more than ${MAX_GLOBALS} GLOBAL variables`);
    this.values.push('');
  }

  get(position: number): string | undefined {
    return this.values[position];
  }

  set(position: number, value: string): void {
    this.storage.take(value.length - (this.values[position]?.length ?? 0));
    this.values[position] = value;
  }
}

/** The variables of one call of a procedure. */
export class Scope {
  /** @internal */
  readonly values = new Map<string, string>();
  /** The names on the PROC statement. */
  readonly parameters = new Set<string>();
  /** @internal The variables of callers that the SYSREF parameters stand for. */
  readonly references = new Map<string, { readonly scope: Scope; readonly name: string }>();
}

/** The saved lines of command output. They belong to the CLIST and not to a procedure. */
const OUTPUT_LINE = /^SYSOUTLINE\d+$/;

export class Variables {
  private readonly named = new Map<string, string>();
  private readonly positions = new Map<string, number>();
  private readonly output = new Map<string, string>();
  /** What this CLIST has of the storage. */
  private used = 0;
  private readonly globals: GlobalVariables;
  private readonly top: boolean;

  /** `inherited` are the GLOBAL variables of the CLIST that called this one. A CLIST without them counts its memory in `storage`. */
  constructor(private readonly program: ClistProgram, readonly controls: ControlVariables, inherited: GlobalVariables | undefined, storage?: VariableStorage) {
    this.globals = inherited ?? new GlobalVariables(storage);
    this.top = !inherited;
  }

  /** What a CLIST that this one calls must get. */
  get shared(): GlobalVariables {
    return this.globals;
  }

  /**
   * Checks a name, after substitution, that something is assigned to, and gives it in uppercase.
   * Every assignment goes through here, whatever statement or service makes it.
   */
  target(written: string): string {
    // The test comes before the conversion to uppercase, which could make letters of other characters.
    if (!isVariableName(written)) {
      throw new ClistError(940, 0, written ? `"${written.slice(0, 60)}" cannot be the name of a variable` : 'The name of a variable is missing');
    }
    const name = written.toUpperCase();
    if (isBuiltinFunction(name)) throw new ClistError(940, 0, `${name} is a built-in function and cannot be a variable`);
    if (this.controls.isReadOnly(name)) throw new ClistError(300, 0, `The control variable &${name} cannot be changed`);
    const label = this.program.labels.get(name);
    if (label !== undefined) {
      if (this.program.statements[label]?.kind === 'proc') throw new ClistError(516, 0, `${name} is the name of a subprocedure and cannot be a variable`);
      throw new ClistError(944, 0, `${name} is a label and cannot be a variable`);
    }
    return name;
  }

  /** The value, or undefined when nothing was assigned. */
  get(scope: Scope, name: string): string | undefined {
    const place = scope.references.get(name);
    if (place) return this.get(place.scope, place.name);
    if (this.controls.has(name)) return this.controls.get(name);
    const position = this.position(scope, name);
    return position === undefined ? this.store(scope, name).get(name) : this.globals.get(position);
  }

  /** The variables that this procedure can use, without control variables and the saved output of commands. */
  list(scope: Scope): Map<string, string> {
    // A name in more than one place has the value that `get` finds.
    const names = new Set([...scope.references.keys(), ...scope.values.keys(), ...this.named.keys(), ...this.positions.keys()]);
    return new Map([...names].flatMap((name) => {
      const value = this.get(scope, name);
      return value === undefined ? [] : [[name, value] as const];
    }));
  }

  set(scope: Scope, written: string, value: string): void {
    const name = this.target(written);
    const place = scope.references.get(name);
    if (place) { this.set(place.scope, place.name, value); return; }
    // A character has at most two code units, so this is exact only when it has to be.
    if (value.length > MAX_TEXT && (value.length > 2 * MAX_TEXT || Array.from(value).length > MAX_TEXT)) {
      throw new ClistError(980, 0, `The value of &${name} is longer than ${MAX_TEXT} characters`);
    }
    if (this.controls.has(name)) { this.controls.set(name, value); return; }
    const position = this.position(scope, name);
    if (position === undefined) this.put(this.store(scope, name), name, value);
    else this.globals.set(position, value);
  }

  /** Assigns the parameters of a procedure, which are local whatever is shared. */
  setParameter(scope: Scope, name: string, value: string): void {
    scope.parameters.add(name);
    this.set(scope, name, value);
  }

  /** SYSREF: from now on the parameter stands for the variable of the caller that it names. */
  refer(scope: Scope, caller: Scope | undefined, written: string): void {
    const name = this.target(written);
    if (!caller || !scope.parameters.has(name)) throw new ClistError(576, 0, `${name} in SYSREF is not on the PROC statement of this subprocedure`);
    // The statement can run twice in one call; the parameter then has the value of the other variable already.
    if (scope.references.has(name)) return;
    const passed = (this.get(scope, name) ?? '').trim().replace(/^&/, '');
    if (!passed) throw new ClistError(572, 0, `No variable name was passed for ${name}, which SYSREF needs`);
    if (!isVariableName(passed)) throw new ClistError(940, 0, `${name} in SYSREF must hold the name of a variable, but it is "${passed.slice(0, 60)}"`);
    const upper = passed.toUpperCase();
    // When the caller has it from its own caller, go there directly, so that there is never a chain.
    scope.references.set(name, caller.references.get(upper) ?? { scope: caller, name: upper });
  }

  /** NGLOBAL: shares a variable between the subprocedures. A value that it has already stays. */
  shareByName(scope: Scope, written: string): void {
    const name = this.target(written);
    if (scope.parameters.has(name) || this.controls.has(name)) throw new ClistError(312, 0, `${name} cannot be shared with NGLOBAL, because it is a parameter or a control variable`);
    // A subprocedure that is called again declares its names again.
    if (this.named.has(name) || this.positions.has(name)) return;
    const value = scope.values.get(name) ?? '';
    this.remove(scope.values, name);
    this.put(this.named, name, value);
  }

  /** GLOBAL: gives the next variable that CLISTs share a name in this one. */
  shareByPosition(scope: Scope, written: string): void {
    const name = this.target(written);
    if (scope.parameters.has(name) || scope.values.has(name) || this.named.has(name) || this.positions.has(name) || this.controls.has(name)) {
      throw new ClistError(312, 0, `${name} is already used in this CLIST, so it cannot be declared with GLOBAL`);
    }
    const position = this.positions.size;
    if (position >= this.globals.size) {
      if (!this.top) throw new ClistError(312, 0, `The first CLIST declares only ${this.globals.size} GLOBAL variables, so there is none for ${name}`);
      this.globals.declare();
    }
    this.positions.set(name, position);
  }

  /** Forgets the output of the command before. */
  clearOutput(): void {
    this.forget(this.output);
    this.controls.outputLines = 0;
  }

  /** Counts an output line of a command, and saves it as long as there are not more than &SYSOUTTRAP. */
  saveOutput(line: string): void {
    const number = ++this.controls.outputLines;
    if (number <= this.controls.outputTrap) this.put(this.output, `SYSOUTLINE${number}`, line);
  }

  /** Frees the variables of a call that has ended. */
  release(scope: Scope): void {
    this.forget(scope.values);
  }

  /** The CLIST has ended, so others can have its storage. The variables can still be read. */
  end(): void {
    this.count(-this.used);
  }

  private position(scope: Scope, name: string): number | undefined {
    return scope.parameters.has(name) ? undefined : this.positions.get(name);
  }

  private store(scope: Scope, name: string): Map<string, string> {
    if (scope.parameters.has(name)) return scope.values;
    if (OUTPUT_LINE.test(name)) return this.output;
    return this.named.has(name) ? this.named : scope.values;
  }

  private put(store: Map<string, string>, name: string, value: string): void {
    const old = store.get(name);
    this.count(value.length - (old === undefined ? -VARIABLE_COST : old.length));
    store.set(name, value);
  }

  private remove(store: Map<string, string>, name: string): void {
    const old = store.get(name);
    if (old === undefined) return;
    this.count(-old.length - VARIABLE_COST);
    store.delete(name);
  }

  private count(size: number): void {
    this.globals.storage.take(size);
    this.used += size;
  }

  private forget(store: Map<string, string>): void {
    for (const name of [...store.keys()]) this.remove(store, name);
  }
}
