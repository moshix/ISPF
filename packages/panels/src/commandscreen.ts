import type { InputEvent, Message, Position, ScreenFrame } from '@ispf/core';
import { note, type FormScreen, type Navigator, type Screen } from './screen.ts';
import { ShellScreen, type ShellOptions } from './shellscreen.ts';

/** In a lower window, or a part of one, only the input rows are kept above the output. */
const LOW_SCREEN = 16;
/** The title, the command line and the field for the command, and the output rows that stay free with them. */
const LEAST_FORM = 3;
const LEAST_OUTPUT = 3;
/** Rows of the form in a low window when there is room for them. */
const LOW_FORM = 6;

/**
 * Option 6: the command entry panel with the output of the last command below it.
 * While a command runs, the keys go to it. A shell or a full-screen program, such as an
 * editor, gets the whole panel until it ends.
 */
export class CommandScreen implements Screen {
  readonly topic = 'COMMAND';
  private output: ShellScreen | undefined;
  /** Commands for RETRIEVE, the newest first, and the one shown last. */
  private readonly history: string[] = [];
  private shown = -1;
  /** First output row of the last screen. */
  private outputRow = 0;
  /** Only the first rows of the form are drawn above the output, so the form cannot scroll. */
  private squeezed = false;
  /** The mouse button went down in the output, so dragging belongs to it. */
  private selecting = false;

  constructor(private readonly form: FormScreen, private readonly nav: Navigator) {}

  get heading(): string {
    return this.running ? `COMMAND - ${this.output?.heading ?? ''}` : this.form.heading;
  }

  get message(): Message | undefined {
    return this.form.message;
  }
  set message(message: Message | undefined) {
    this.form.message = message;
  }

  get running(): boolean {
    return this.output?.running ?? false;
  }

  get ownsKeys(): boolean {
    return this.running;
  }

  /** The keys and the cursor belong to a running command. */
  get spot(): string | undefined {
    return this.running ? undefined : this.form.spot;
  }

  nudge(rows: number, from: number): boolean {
    return this.form.nudge(rows, from, !this.squeezed);
  }

  tabFrom(at: Position, back: boolean): boolean {
    return this.form.tabFrom(at, back);
  }

  selectedText(): string {
    return this.output?.selectedText() ?? '';
  }

  stop(): void {
    this.output?.stop();
  }

  remember(command: string): void {
    if (this.history[0] !== command) this.history.unshift(command);
    this.history.length = Math.min(this.history.length, 50);
    this.shown = -1;
    this.form.set('line', '');
  }

  run(options: Omit<ShellOptions, 'onExit'>): void {
    const shell = ShellScreen.start({
      ...options,
      onExit: ({ status }) => {
        // Something else may be shown by now.
        if (this.output !== shell) return;
        const failed = !/Return code 0$/.test(status);
        this.message = note(status.replace(/^\*+ */, ''), `${options.command}: ${status}`, failed ? 'warning' : 'info');
        options.onChange();
      },
    }, this.nav);
    this.output = shell;
  }

  /** Shows lines that do not come from a system command, such as SAY of a REXX program. */
  show(lines: readonly string[], options: Pick<ShellOptions, 'onCopy' | 'onChange'>): void {
    this.output = ShellScreen.text(lines, options, this.nav);
  }

  render(rows: number, cols: number): ScreenFrame {
    const { output } = this;
    if (output?.running && output.wholeScreen) {
      this.outputRow = 0;
      return output.render(rows, cols);
    }
    const whole = this.form.render(rows, cols);
    this.outputRow = rows;
    this.squeezed = false;
    if (!output) return whole;
    // In a narrow window the text of the form needs more rows, and the output starts below them.
    const full = this.form.height + 1;
    const low = rows < LOW_SCREEN || full > rows / 2;
    this.squeezed = low;
    this.outputRow = low ? Math.max(LEAST_FORM, Math.min(LOW_FORM, rows - LEAST_OUTPUT)) : full;
    const frame = low ? this.form.render(this.outputRow, cols, false) : whole;
    const below = output.render(rows - this.outputRow, cols);
    const top = frame.lines.slice(0, this.outputRow);
    if (!low && output.more) {
      // The row above the output is empty; it tells where more lines are.
      top[this.outputRow - 1] = [{ text: `MORE: ${output.more} `.padStart(cols), fg: 'white', input: false, reverse: false }];
    }
    const lines = [...top, ...below.lines];
    if (!output.running) return { ...frame, rows, lines };
    return { ...below, rows, lines, title: frame.title, cursor: { row: below.cursor.row + this.outputRow, col: below.cursor.col } };
  }

  async handle(event: InputEvent): Promise<void> {
    const { output, form } = this;
    if (!output) { await this.handleForm(event); return; }
    if (event.type === 'mouse') {
      if (event.action === 'down') this.selecting = event.at.row >= this.outputRow;
      if (this.selecting) await output.handle({ ...event, at: { row: Math.max(0, event.at.row - this.outputRow), col: event.at.col } });
      else if (!output.running) await form.handle(event);
      return;
    }
    const copies = event.type === 'edit' && event.action === 'copy' && output.selectedText() !== '';
    if (output.running || event.type === 'wheel' || copies) { await output.handle(event); return; }
    const page = Math.max(1, output.height - 1);
    const command = event.type === 'function' ? this.nav.keyCommand(event.number) : '';
    if (command.startsWith('UP') || (event.type === 'key' && event.key === 'PageUp')) output.scroll(-page);
    else if (command.startsWith('DOWN') || (event.type === 'key' && event.key === 'PageDown')) output.scroll(page);
    else await this.handleForm(event);
  }

  private async handleForm(event: InputEvent): Promise<void> {
    if (event.type === 'function' && this.nav.keyCommand(event.number) === 'RETRIEVE' && this.history.length) {
      this.shown = (this.shown + 1) % this.history.length;
      this.form.set('line', this.history[this.shown] ?? '');
      this.form.focus('line');
      return;
    }
    await this.form.handle(event);
  }
}
