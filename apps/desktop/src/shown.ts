/** What a window has open, as its editor reports it. */
export interface Shown {
  /** The file on the visible panel. */
  readonly current?: { readonly path: string; readonly browse: boolean };
  /** Files that can be saved from this window, also below the visible panel. */
  readonly open: readonly string[];
}

/**
 * Decides whether a window already has a file, in the wanted mode:
 * `visible` when the user sees it, `hidden` when it is being edited below another
 * panel. A second editor for a hidden file would let two windows save over each other.
 */
export function findFile(shown: Shown, path: string, browse: boolean, same: (a: string, b: string) => boolean): 'visible' | 'hidden' | undefined {
  if (shown.current && shown.current.browse === browse && same(shown.current.path, path)) return 'visible';
  return !browse && shown.open.some((p) => same(p, path)) ? 'hidden' : undefined;
}

/** Counts crashes; the third one within a minute means that reloading does not help. */
export class CrashCounter {
  private times: number[] = [];
  constructor(private readonly limit = 3, private readonly windowMs = 60_000) {}

  /** Records a crash and returns false when it is time to ask the user. */
  mayReload(now = Date.now()): boolean {
    this.times = [...this.times.filter((t) => now - t < this.windowMs), now];
    return this.times.length < this.limit;
  }

  reset(): void {
    this.times = [];
  }
}

/** What an editor reports before its window closes. */
export interface Work {
  readonly unsaved: boolean;
  readonly busy: boolean;
  /** A system command of option 6 still runs; it ends with the window. */
  readonly running: boolean;
}
export interface Question {
  readonly message: string;
  readonly detail: string;
  /** The button that closes the window. */
  readonly button: string;
}

/** The question before a window closes, or undefined when nothing can be lost. No answer counts as busy. */
export function closeQuestion(work: Work | undefined): Question | undefined {
  const kept = 'If RECOVERY is on, changes in files are kept and offered again when you next edit the file. Changes in ISPF tables that are not saved are lost.';
  const also = work?.running ? ' A command is still running in this window, and closing ends it.' : '';
  if (work?.unsaved) return { message: 'This window has unsaved changes.', detail: kept + also, button: 'Close Without Saving' };
  if (!work || work.busy) return { message: 'The editor is busy and may have unsaved changes.', detail: kept + also, button: 'Close Without Saving' };
  if (work.running) return { message: 'A command is still running in this window.', detail: 'Closing the window ends the command.', button: 'End Command and Close' };
  return undefined;
}
