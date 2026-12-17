/** What any REXX implementation must provide. Regina is the first one. */
export interface HostCommand {
  /** The ADDRESS environment, for example ISREDIT. */
  readonly environment: string;
  readonly text: string;
  /** Reads variables of the running macro; undefined for a variable without a value. */
  getVariables(names: readonly string[]): Promise<(string | undefined)[]>;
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
}
export type MacroOutcome =
  | { readonly kind: 'completed'; readonly rc: number; readonly result: string }
  | { readonly kind: 'rexxError'; readonly code: number; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'engineFailure'; readonly message: string };

export interface RexxEngine {
  readonly id: string;
  run(request: MacroRequest, host: MacroHost, signal: AbortSignal): Promise<MacroOutcome>;
}
