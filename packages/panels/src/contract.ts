import type { InputEvent, ScreenFrame, Theme } from '@ispf/core';
import type { StateStore } from '@ispf/files';

/** What a front end gives the application. */
export interface AppOptions {
  readonly state: StateStore;
  /** Folder that relative file names start from. */
  readonly cwd: string;
  /** Path of the native REXX helper program. */
  readonly helper: string;
  /** Shown as TERMINAL on the primary menu, for example WINDOW or TERMINAL. */
  readonly terminal: string;
  readonly clipboard: {
    /** Undefined when the system clipboard cannot be read. */
    read(): Promise<string | undefined>;
    write(text: string): Promise<void>;
  };
  /** The screen changed: call render() again. */
  onChange(): void;
  /** The user left the application. */
  onExit(): void;
}

export interface OpenOptions {
  readonly browse?: boolean;
  /** The name is an exact path from the system: blanks and quotes belong to it. */
  readonly exact?: boolean;
  /** 1-based position for --goto. */
  readonly line?: number;
  readonly col?: number;
}

/** What a front end may use. The App class in app.ts implements this. */
export interface AppPort {
  /** Shows the primary option menu. */
  start(): void;
  /** Edits a file directly; leaving the editor then ends the application. */
  openFile(name: string, options?: OpenOptions): Promise<void>;
  /** Window or terminal size. The frame can be smaller or larger when the user chose a fixed size. */
  resize(rows: number, cols: number): void;
  /** Queues one event. Never throws. Escape interrupts a running macro or command. */
  handle(event: InputEvent): void;
  render(): ScreenFrame;
  readonly theme: Theme;
  /** Text of the current selection, for the native copy command; empty when there is none. */
  selectedText(): string;
  hasUnsavedChanges(): boolean;
  /** True while a command runs or typed keys wait, so hasUnsavedChanges() may still change. */
  readonly busy: boolean;
  /** A system command of option 6 is still running; leaving the application would end it. */
  readonly commandRunning: boolean;
  /** Path and mode of the file on the visible panel; undefined on other panels. */
  readonly currentFile: { readonly path: string; readonly browse: boolean } | undefined;
  /** Files that can be saved from this application, also on panels below the visible one. */
  readonly openFiles: readonly string[];
  /** Moves the cursor of the visible file, for --goto on a file that is already open. */
  goTo(line: number, col?: number): void;
  /** Writes recovery data for unsaved files at once, for example before the process ends. */
  flushRecovery(): void;
}
