/** An error in a CLIST, found when it is loaded or while it runs. */
export class ClistError extends Error {
  /**
   * @param code the code for &LASTCC, or undefined for a mistake that IBM gives no code, which is found when the CLIST is loaded; errors at run time always have a code
   * @param line source line, from 1, or 0 when it is not known
   * @param reason one plain sentence, without the line
   */
  constructor(readonly code: number | undefined, readonly line: number, readonly reason: string) {
    super(line ? `Line ${line}: ${reason}` : reason);
  }

  /** The same error with its line, for code that knows only the text. An error that has a line keeps it. */
  at(line: number): ClistError {
    return this.line ? this : new ClistError(this.code, line, this.reason);
  }
}
