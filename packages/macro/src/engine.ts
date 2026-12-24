/** What any REXX implementation must provide. Regina is the first one. */
export interface HostCommand {
  /** The ADDRESS environment, for example ISREDIT. */
  readonly environment: string;
  readonly text: string;
  /** Reads variables of the running macro; undefined for a variable without a value. */
  getVariables(names: readonly string[]): Promise<(string | undefined)[]>;
  /** All variables of the program that have a value, for Dialog Test, until the command ends. An engine that cannot tell leaves it out. */
  listVariables?(): Promise<ReadonlyMap<string, string>>;
  /** The program that gives the command, when that is another one than the request names: one that a CLIST has called. */
  readonly program?: string;
}
export interface HostResult {
  readonly rc: number;
  readonly set?: ReadonlyMap<string, string>;
}
export interface MacroHost {
  /** Throwing stops the macro; `run` then rejects with the same error. */
  execute(command: HostCommand): Promise<HostResult>;
  say(text: string): void;
  trace(text: string): void;
  pull(): Promise<string>;
}
export interface MacroRequest {
  readonly name: string;
  readonly source: string;
  readonly args: string;
  readonly environments: readonly string[];
  readonly defaultEnvironment: string;
  /**
   * The program must not be able to use the system shell or start a program. For every REXX program
   * that a CLIST started, directly or through other macros. An engine that cannot make sure of that
   * must not run the program; it answers `engineFailure`.
   */
  readonly restricted?: boolean;
}
export type MacroOutcome =
  | { readonly kind: 'completed'; readonly rc: number; readonly result: string }
  | { readonly kind: 'rexxError'; readonly code: number; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'engineFailure'; readonly message: string };

export interface RexxEngine {
  readonly id: string;
  /** Whether it can run a `restricted` request. Without it the engine is never used for one. */
  readonly restricts?: boolean;
  run(request: MacroRequest, host: MacroHost, signal: AbortSignal): Promise<MacroOutcome>;
}
