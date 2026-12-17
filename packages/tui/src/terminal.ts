import { writeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppOptions, AppPort } from '@ispf/panels';
import { SystemClipboard } from './clipboard.ts';
import { detectColor } from './color.ts';
import { KeyDecoder, detectFlavor, type DecodedEvent } from './decoder.ts';
import { Renderer, cleanText } from './renderer.ts';

/** The part of AppOptions that the terminal provides. */
export type TerminalHost = Pick<AppOptions, 'clipboard' | 'onChange' | 'onExit' | 'terminal'>;

export interface TerminalStreams {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream & { readonly fd: number };
}

/** Exit codes follow the shell rule of 128 plus the signal number. */
const SIGNALS: readonly (readonly [NodeJS.Signals, number])[] = [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131]];
const TERMINAL_GONE = 129;

/** Limit for the terminal's answer when the session ends; longer than most SSH round trips. */
const DRAIN_MS = 300;
/** Limit for saying goodbye to a terminal that may no longer exist. */
const DIE_MS = 1000;

/** Alternate screen, normal cursor and keypad keys, no automatic wrap, mouse, bracketed paste. */
const ENTER = '\x1b[?1049h\x1b[?1l\x1b>\x1b[?7l\x1b[?1002h\x1b[?1006h\x1b[?2004h';
const LEAVE = '\x1b[0m\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?7h\x1b[?25h';
/**
 * GNU screen and some terminals have no alternate screen, so the last panel stays. The
 * shell prompt then goes on a new line below it. Elsewhere this has no effect, because
 * leaving the alternate screen brings back the old text and cursor. Terminals limit the
 * row to their last one.
 */
const BELOW = '\x1b[999;1H\r\n';
const SAVE_TITLE = '\x1b[22;2t';
const RESTORE_TITLE = '\x1b[23;2t';
const KITTY_QUERY = '\x1b[?u';
/** Unambiguous keys (1), with the key of a US keyboard for shortcuts on other layouts (4). */
const KITTY_ON = '\x1b[>5u';
const KITTY_OFF = '\x1b[<u';
const STATUS_QUERY = '\x1b[5n';
const STATUS_ANSWER = '\x1b[0n';

class TerminalSession {
  private readonly app: AppPort;
  private readonly decoder: KeyDecoder;
  private readonly renderer: Renderer;
  private readonly clipboard: SystemClipboard;
  private readonly linuxConsole: boolean;
  private readonly ended = Promise.withResolvers<void>();
  private active = false;
  private dying = false;
  /** The terminal does not exist any more, so it will not answer. */
  private gone = false;
  /** Between SIGTSTP and SIGCONT the terminal belongs to the shell. */
  private suspended = false;
  private kitty = false;
  private scheduled = false;
  /** One beep for each event that ends with an alarm. */
  private mayBeep = true;
  private inputTimer: NodeJS.Timeout | undefined;
  /** Input that arrived while the clipboard was being read; it must come after the paste. */
  private held: DecodedEvent[] | undefined;

  constructor(create: (host: TerminalHost) => AppPort, private readonly streams: TerminalStreams) {
    const { env, platform } = process;
    this.linuxConsole = env['TERM'] === 'linux';
    this.decoder = new KeyDecoder(detectFlavor(env, platform));
    this.renderer = new Renderer({ color: detectColor(env, platform), linuxConsole: this.linuxConsole });
    this.clipboard = new SystemClipboard(env, platform, this.linuxConsole ? undefined : (sequence) => {
      if (this.active) this.streams.output.write(sequence);
    });
    this.app = create({
      terminal: 'TTY',
      clipboard: this.clipboard,
      onChange: () => this.schedule(),
      onExit: () => this.ended.resolve(),
    });
  }

  async run(begin: (app: AppPort) => void | Promise<void>): Promise<void> {
    this.enter();
    try {
      this.onResize();
      const ended = this.ended.promise;
      const begun = Promise.resolve(begin(this.app));
      await Promise.race([ended, begun.then(() => ended)]);
    } finally {
      await this.leave();
      this.unlisten();
    }
  }

  // ------------------------------------------------------- terminal state

  private enter(): void {
    const { input, output } = this.streams;
    this.active = true;
    // Node opens stderr on first use, and closing any terminal stream is such a use.
    // Once the terminal is gone, macOS blocks for ever in that open, so it happens now.
    void process.stderr;
    for (const [signal] of SIGNALS) process.on(signal, this.onSignal);
    process.on('SIGTSTP', this.onStop);
    process.on('SIGCONT', this.onContinue);
    process.on('uncaughtException', this.onFatal);
    process.on('unhandledRejection', this.onFatal);
    process.on('exit', this.onProcessExit);
    output.on('error', this.onGone);
    output.on('resize', this.onResize);
    input.on('error', this.onGone);
    input.on('end', this.onGone);
    input.on('close', this.onGone);
    input.on('data', this.onData);
    input.setRawMode(true);
    input.resume();
    output.write(this.enterSequence() + (this.linuxConsole ? '' : KITTY_QUERY));
  }

  private enterSequence(): string {
    return this.linuxConsole ? ENTER : SAVE_TITLE + ENTER + (this.kitty ? KITTY_ON : '');
  }

  private leaveSequence(): string {
    // Kitty keeps its keyboard modes per screen, so they go before the alternate screen.
    const keyboard = this.kitty ? KITTY_OFF : '';
    return this.linuxConsole
      ? `${LEAVE}\x1b[?0c${BELOW}\x1b[?1049l`
      : `${keyboard}${LEAVE}\x1b[0 q${BELOW}\x1b[?1049l${RESTORE_TITLE}`;
  }

  private async leave(): Promise<void> {
    if (!this.active) return;
    const { input, output } = this.streams;
    this.active = false;
    clearTimeout(this.inputTimer);
    this.clipboard.cancel();
    // Mouse and key reports that are still on their way would show up at the shell
    // prompt. The terminal answers in order, so after its answer there are no more.
    if (!this.suspended) {
      const answered = this.statusAnswer();
      await new Promise<void>((resolve) => output.write(this.leaveSequence() + STATUS_QUERY, () => resolve()));
      if (!this.gone) await Promise.race([answered, delay(DRAIN_MS)]);
    }
    input.setRawMode(false);
    input.pause();
  }

  private statusAnswer(): Promise<void> {
    return new Promise((resolve) => {
      let seen = '';
      this.streams.input.on('data', (chunk: Buffer) => {
        seen = (seen + chunk.toString('latin1')).slice(-2000);
        if (seen.includes(STATUS_ANSWER)) resolve();
      });
    });
  }

  private unlisten(): void {
    const { input, output } = this.streams;
    for (const [signal] of SIGNALS) process.off(signal, this.onSignal);
    process.off('SIGTSTP', this.onStop);
    process.off('SIGCONT', this.onContinue);
    process.off('uncaughtException', this.onFatal);
    process.off('unhandledRejection', this.onFatal);
    process.off('exit', this.onProcessExit);
    output.off('resize', this.onResize);
    input.off('end', this.onGone);
    input.off('close', this.onGone);
    input.off('data', this.onData);
  }

  /** Ends the process: unsaved work first, then the terminal, then the message. */
  private die(code: number, error?: unknown): void {
    if (this.dying) return;
    this.dying = true;
    try {
      this.app.flushRecovery();
    } catch (failure) {
      error ??= failure;
    }
    const exit = (): never => process.exit(code);
    setTimeout(exit, DIE_MS);
    void this.leave().catch(() => undefined).then(() => {
      if (error === undefined) return exit();
      const text = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`ispf: internal error, unsaved files were kept for recovery\n${cleanText(text, true)}\n`, exit);
    });
  }

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    this.die(SIGNALS.find(([name]) => name === signal)?.[1] ?? 1);
  };

  private readonly onFatal = (error: unknown): void => this.die(1, error ?? 'unknown error');

  private readonly onGone = (): void => {
    this.gone = true;
    if (this.active) this.die(TERMINAL_GONE);
  };

  /** The last chance when something else ended the process; only synchronous work is possible. */
  private readonly onProcessExit = (): void => {
    if (!this.active || this.suspended) return;
    this.active = false;
    try {
      writeSync(this.streams.output.fd, this.leaveSequence());
      this.streams.input.setRawMode(false);
    } catch {
      // The terminal is gone, so there is nothing to restore.
    }
  };

  /** A stop requested from outside: hand the terminal back to the shell first. */
  private readonly onStop = (): void => {
    if (!this.active || this.suspended) return;
    this.suspended = true;
    this.streams.output.write(this.leaveSequence(), () => {
      this.streams.input.setRawMode(false);
      process.kill(process.pid, 'SIGSTOP');
    });
  };

  private readonly onContinue = (): void => {
    if (!this.active) return;
    const { input, output } = this.streams;
    // SIGSTOP gives no chance to leave, so the old modes are undone now.
    if (!this.suspended) output.write(this.leaveSequence());
    this.suspended = false;
    // The shell may have changed the modes behind Node's back, so both calls are needed.
    input.setRawMode(false);
    input.setRawMode(true);
    output.write(this.enterSequence());
    this.onResize();
    // A stopped program gets no signal when the window changes; this makes Node look again.
    process.kill(process.pid, 'SIGWINCH');
  };

  // --------------------------------------------------------------- output

  private size(): { rows: number; cols: number } {
    // Some pseudo terminals report a size of 0 at first.
    return { rows: this.streams.output.rows || 24, cols: this.streams.output.columns || 80 };
  }

  private readonly onResize = (): void => {
    if (!this.active) return;
    const { rows, cols } = this.size();
    this.app.resize(rows, cols);
    this.renderer.invalidate();
    this.schedule();
  };

  /** Many changes in one turn of the event loop become one render. */
  private schedule(): void {
    if (!this.active || this.suspended || this.scheduled) return;
    this.scheduled = true;
    setImmediate(this.draw);
  }

  private readonly draw = (): void => {
    const { output } = this.streams;
    if (this.active && output.writableNeedDrain) {
      // A slow line: skip the screens in between instead of queueing them.
      output.once('drain', this.draw);
      return;
    }
    this.scheduled = false;
    if (!this.active || this.suspended) return;
    const frame = this.app.render();
    this.decoder.raw = frame.rawKeys ?? false;
    const { rows, cols } = this.size();
    let text = this.renderer.render(frame, this.app.theme, rows, cols);
    if (frame.alarm && this.mayBeep) text += '\x07';
    this.mayBeep = !frame.alarm;
    if (text) output.write(text);
  };

  // ---------------------------------------------------------------- input

  private readonly onData = (chunk: Buffer): void => {
    if (!this.active) return;
    this.accept(this.decoder.push(chunk));
  };

  private accept(events: readonly DecodedEvent[]): void {
    for (const event of events) this.dispatch(event);
    clearTimeout(this.inputTimer);
    const wait = this.decoder.waitMs;
    if (wait === undefined || !this.active) return;
    const timer = setTimeout(() => {
      // When the event loop was busy, the timer runs before input that has long
      // arrived. Reading comes before setImmediate and replaces the timer.
      setImmediate(() => {
        if (this.active && this.inputTimer === timer) this.accept(this.decoder.expire());
      });
    }, wait);
    this.inputTimer = timer;
  }

  private dispatch(event: DecodedEvent): void {
    if (event.type === 'kittySupported') {
      if (!this.kitty) this.streams.output.write(KITTY_ON);
      this.kitty = true;
      return;
    }
    const escape = event.type === 'key' && event.key === 'Escape';
    if (escape && this.clipboard.cancel() && this.held) return;
    if (this.held) {
      this.held.push(event);
      return;
    }
    switch (event.type) {
      case 'redraw':
        this.renderer.invalidate();
        this.schedule();
        break;
      case 'pasteClipboard':
        void this.pasteClipboard();
        break;
      case 'mouse': {
        const at = this.renderer.framePosition(event.at);
        if (at) this.forward({ ...event, at });
        break;
      }
      default:
        this.forward(event);
    }
  }

  private forward(event: Parameters<AppPort['handle']>[0]): void {
    this.mayBeep = true;
    this.app.handle(event);
  }

  private async pasteClipboard(): Promise<void> {
    this.held = [];
    const text = await this.clipboard.read().catch(() => undefined);
    const held = this.held;
    this.held = undefined;
    if (!this.active) return;
    if (text) this.forward({ type: 'paste', text: text.replace(/\r\n?/g, '\n') });
    else this.streams.output.write('\x07');
    for (const event of held) this.dispatch(event);
  }
}

/**
 * Runs the application in the terminal until the user leaves it. `begin` opens
 * the first screen. The terminal is restored on every way out.
 */
export function runTerminal(
  create: (host: TerminalHost) => AppPort,
  begin: (app: AppPort) => void | Promise<void>,
  streams: TerminalStreams = { input: process.stdin, output: process.stdout },
): Promise<void> {
  return new TerminalSession(create, streams).run(begin);
}
