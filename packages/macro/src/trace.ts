/** Takes trace lines, and shows those that are wanted. */
export interface TraceFilter {
  (text: string): void;
  /** Shows a line that is still held. Call it when the program has ended. */
  flush(): void;
}

/**
 * Regina traces every command with a nonzero return code, even without TRACE. For
 * edit macros that is normal (4 means "not found"), so those lines are dropped,
 * unless the program uses TRACE itself. The source must be that of the program
 * that is traced, not of one that called it.
 */
export function traceFilter(source: string, show: (text: string) => void): TraceFilter {
  if (/\btrace\b/i.test(source)) return Object.assign((text: string): void => show(text), { flush: () => undefined });
  // The line with the command, until the next one tells whether it is only about a return code.
  let clause: string | undefined;
  const flush = (): void => {
    const held = clause;
    clause = undefined;
    if (held !== undefined) show(held);
  };
  return Object.assign((text: string): void => {
    if (/^\s*\d+ \*-\* /.test(text)) {
      flush();
      clause = text;
    } else if (clause !== undefined && /\+\+\+ RC=/.test(text)) {
      clause = undefined;
    } else {
      flush();
      show(text);
    }
  }, { flush });
}
