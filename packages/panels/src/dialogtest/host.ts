import type { Message } from '@ispf/core';
import type { MacroContext, VariablePools } from '@ispf/macro';
import type { ExecuteOptions, FunctionPool, SaveConflict, TableLibraries, TableServices } from '../../../macro/src/tableservices.ts';
import type { MenuFunction } from '../primarymenu.ts';
import type { FormScreen, FormSpec, Navigator, Screen } from '../screen.ts';

/**
 * What the parts of option 7, DIALOG TEST, share. Only types are here.
 *
 * - DialogTestPort is what the application gives: app.ts implements it.
 * - DialogTestHost is what every option of the menu gets. DialogTestSession in session.ts makes it out
 *   of the port. It lives from the moment that option 7 is entered until it is left, and so do its
 *   function pool, its shared pool, its open tables and all that is stored with `keep`.
 *
 * An option exports one function of the type DialogTestOption, which pushes its first panel:
 * openTables in tables.ts, openLog in log.ts, openTraces in traces.ts, openBreakpoints in
 * breakpoints.ts. The list with line commands I, D and R, for 7.3, 7.4.3, 7.4.4, 7.7 and 7.8, is
 * EditList in editlist.ts.
 */

/** Opens an option. `rest` is what follows in a jump: 1 for =7.7.1, else empty. Throws CommandError for an option that does not exist. */
export type DialogTestOption = (host: DialogTestHost, rest: string) => Promise<void>;

export interface ServiceResult {
  readonly rc: number;
  readonly id?: string;
  /** Always there for a return code of 12 and more of the service itself. Not there for the return code of a program that SELECT has run. */
  readonly short?: string;
  readonly long?: string;
  /** What a program left with SETMSG for the next panel. */
  readonly message?: Message;
  /** Of TBSAVE and TBCLOSE: ask the user, and then give the same service again with `replace`. */
  readonly conflict?: SaveConflict;
}

/** The variables of a dialog function. */
export interface FunctionVariables extends FunctionPool {
  /**
   * All that can be listed, by name in upper case. `defined` names those of VDEFINE, which a REXX
   * program or a CLIST never has.
   */
  list(): Promise<ReadonlyMap<string, string>>;
  readonly defined?: ReadonlySet<string>;
}

/**
 * The dialog function whose variables, tables and panels the options work with: that of Dialog Test
 * itself at its menu, or the suspended one at a breakpoint.
 */
export interface DialogEnvironment {
  readonly variables: FunctionVariables;
  readonly pools: VariablePools;
  readonly tables: TableServices;
  /**
   * Runs one ISPEXEC service other than SELECT, CONTROL and those of tables, in upper or lower case and without the word
   * ISPEXEC. A severe error is a return code here and never an exception.
   */
  execute(text: string): Promise<ServiceResult>;
}

/** A service call that Dialog Test makes for the user, which traces mark with TEST. */
export interface TestCall {
  /** In upper case. */
  readonly service: string;
  /** The whole call as it was typed, without the word ISPEXEC. */
  readonly text: string;
}
/** A variable that Dialog Test itself changed for the user, in 7.3. */
export interface TestChange {
  readonly pool: 'F' | 'S' | 'P';
  readonly name: string;
  /** Undefined when it was deleted. */
  readonly value: string | undefined;
}
/** Set by the traces. Without them nothing is done. */
export interface TestHooks {
  /** Around every service that Dialog Test runs for the user. It must call `run` exactly once and give its result. */
  call?: (call: TestCall, run: () => Promise<ServiceResult>) => Promise<ServiceResult>;
  changed?: (change: TestChange) => void;
}

/** SELECT without its keywords. Exactly one of `panel`, `command` and `program` is there. */
export interface SelectRequest {
  readonly panel?: string;
  /** The first option for `panel`. */
  readonly option?: string;
  /** CMD: the name of a REXX program or a CLIST, with or without %, and its parameters. Never a system command. */
  readonly command?: string;
  /** PGM and PARM. Here a program is a REXX program or a CLIST too. */
  readonly program?: string;
  readonly parameters?: string;
  /** NEWAPPL or NEWPOOL: a new shared pool, and the old one again afterwards. */
  readonly newPool?: boolean;
}

/** What every option of Dialog Test gets. */
export interface DialogTestHost {
  /**
   * Give this one, and not that of the application, to every panel of Dialog Test: RETURN goes to the
   * menu of option 7, a jump to 7.n stays in this session, and changed tables are not lost unasked.
   */
  readonly nav: Navigator;
  /** Makes a panel with `nav` and the pad character of the settings. */
  form(spec: Omit<FormSpec, 'pad'>): FormScreen;
  push(screen: Screen): void;
  /** Closes the panel on top; the message is for the one below. */
  back(message?: Message): void;
  isTop(screen: Screen): boolean;
  pad(): string;

  /** The function that is tested, with its pools and tables. Ask for it each time: it is another one after a program has ended. */
  readonly environment: DialogEnvironment;
  /** The folders of the settings. Ask for them each time. */
  tableLibraries(): TableLibraries;
  panelFolders(): readonly string[];
  /** System variables, such as ZUSER, which nobody can change. */
  readonly systemVariables: ReadonlyMap<string, string>;

  /**
   * Runs one service for the user, with or without the word ISPEXEC, and with &NAME replaced. SELECT
   * and the table services are possible; CONTROL and ISREDIT are not (RC 20). Never throws for a mistake
   * in the text.
   */
  service(text: string, options?: ExecuteOptions): Promise<ServiceResult>;
  /** SELECT. For a panel it returns as soon as the panel is shown. Throws CommandError when nothing could be started. */
  select(request: SelectRequest): Promise<ServiceResult>;
  /** Runs a REXX program or CLIST of the macro folders. Throws CommandError when there is none with this name. */
  run(name: string, parameters: string): Promise<ServiceResult>;
  /** DISPLAY of a panel, until the user presses Enter or END there. For more operands use `service`. */
  display(panel: string): Promise<ServiceResult>;
  /** The severe error panel for a return code of 12 and more. Enter and END go back to the panel below. */
  showError(call: string, result: ServiceResult): void;

  /** Something that lasts as long as option 7, such as trace definitions or the fields of a panel. `make` is called the first time only. */
  keep<T extends object>(key: symbol | string, make: () => T): T;
  /** Runs when option 7 is left, in whatever way. */
  onEnd(work: () => Promise<void> | void): void;
  readonly hooks: TestHooks;

  /** Lines in Browse, with all its commands. */
  browse(title: string, lines: readonly string[]): void;
  /** The folder of the editor for its own files, such as the log. */
  readonly dataFolder: string;
  /** Opens the tutorial at a topic. */
  tutorial(topic: string): void;
  /** Opens an option of the menu, such as 3, 7.1 or T. False when there is none. X, G and C belong to the menus themselves. */
  open(path: string): Promise<boolean>;
  /** Tells which panel is the menu: RETURN and jumps to an option close all panels above it. A breakpoint calls it for its own menu. */
  setHome(menu: Screen): void;

  /** The same session with the variables, pools and tables of a dialog that waits at a breakpoint. */
  at(environment: DialogEnvironment): DialogTestHost;
}

/** What a program gets from the dialog that starts it. */
export interface ProgramDialog {
  readonly pools: VariablePools;
  readonly tables: TableServices;
}

/** What the application gives. */
export interface DialogTestPort {
  readonly nav: Navigator;
  pad(): string;
  panelFolders(): readonly string[];
  tableLibraries(): TableLibraries;
  readonly dataFolder: string;
  /** The profile pool of the application. Dialog Test has a shared pool of its own. */
  readonly profile: Pick<VariablePools, 'profile' | 'saveProfile'>;
  /** The same function as for the programs, so that 7.3 and VGET always agree. */
  systemVariable(name: string): string | undefined;
  /** New table services with the same TableFiles as all others of the application. */
  newTables(): TableServices;
  /**
   * A context for services without a program, with an empty read-only session of its own. All &NAME in
   * its texts were replaced before, so it must not do that again (ContextOptions.substituted).
   */
  newContext(pools: VariablePools, tables: TableServices): MacroContext;
  /**
   * Runs a program of the macro folders with these pools and tables. The tables stay open after it.
   * Undefined when there is none. A name must never be taken as a system command.
   */
  runProgram(name: string, parameters: string, dialog: ProgramDialog): Promise<{ readonly rc: number; readonly message?: Message } | undefined>;
  /**
   * Closes the panels above this one on the active screen, each one as END does. `kept`: one of them
   * must stay, for example a list with a wrong value, and says why; those above it are closed.
   * `absent`: the screen is not there, and nothing closes.
   */
  closeAbove(screen: Screen): Promise<'closed' | 'kept' | 'absent'>;
  /** For a menu under test that selects a part of the editor, such as PGM(EDIT). */
  menuFunction(name: MenuFunction, rest: string): Promise<void>;
  browse(title: string, lines: readonly string[]): void;
  tutorial(topic: string): void;
  /**
   * What the primary menu makes of a jump such as 7.3: the part after Dialog Test, here 3, or empty for
   * its menu. Undefined when it leads elsewhere. Users can give option 7 another name.
   */
  testOption(path: string): Promise<string | undefined>;
}
