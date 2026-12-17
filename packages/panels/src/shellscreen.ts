import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Terminal, type IBufferCell, type IMarker, type IUnicodeVersionProvider } from '@xterm/headless';
import { Grid, codePointWidth, glyph, keepStart, textColumns, type Color, type InputEvent, type Message, type NamedKey, type ScreenFrame, type Style } from '@ispf/core';
import type { Navigator, Screen } from './screen.ts';

export interface ShellResult {
  /** For example `*** Return code 0`. */
  readonly status: string;
  /** Everything that was shown, also what has scrolled away, without colors. */
  readonly text: string[];
  /** The program used the whole screen, as an editor does, so `text` is of little use. */
  readonly fullScreen: boolean;
  /** It was a shell to type in, not a command. */
  readonly interactive: boolean;
}

export interface ShellOptions {
  /** A command for the user's shell. The name of a shell alone starts it for typing. */
  readonly command: string;
  readonly cwd: string;
  /** Path of the REXX helper (AppOptions.helper); the terminal helper is in the same folder. */
  readonly helper: string;
  readonly env: NodeJS.ProcessEnv;
  /** Puts selected text on the clipboard. */
  onCopy?(text: string): void;
  /** The screen changed. Called at most about 60 times a second. */
  onChange(): void;
  /** The program has ended. Called exactly once, also after stop(). */
  onExit(result: ShellResult): void;
}

const SCROLLBACK = 20_000;
const REDRAW_MS = 16;
/** Without a first render, for example in a hidden screen, the program starts with this size. */
const START_MS = 100;
/** A helper that does not answer to stop() is killed. It needs about a second itself. */
const STOP_MS = 3000;
/** More output than this waiting for the emulator stops the program until there is room again. */
const MAX_PENDING = 256 * 1024;
const MAX_MESSAGE = 64 * 1024 * 1024;

const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'fish', 'tcsh', 'csh', 'ash']);
/** They describe the terminal outside, not the one in this panel. LINES and COLUMNS would stop resizing. */
const OUTER_VARIABLES = [
  'LINES', 'COLUMNS', 'COLORTERM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID', 'TMUX', 'TMUX_PANE', 'STY', 'WINDOW', 'WT_SESSION',
  'KITTY_WINDOW_ID', 'ITERM_SESSION_ID', 'LC_TERMINAL', 'LC_TERMINAL_VERSION', 'VTE_VERSION',
];

const CURSOR_KEYS: Partial<Record<NamedKey, string>> = { Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F' };
const TILDE_KEYS: Partial<Record<NamedKey, number>> = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6 };
const PLAIN_KEYS: Partial<Record<NamedKey, string>> = {
  Enter: '\r', Tab: '\t', BackTab: '\x1b[Z', Escape: '\x1b', Backspace: '\x7f', EraseEof: '\x05',
};
const FUNCTION_CODES = [15, 17, 18, 19, 20, 21, 23, 24];

/** The bytes that xterm sends for F1 to F24; F13 and up are the keys with Shift. */
function functionKey(number: number): string {
  const shift = number > 12;
  const n = shift ? number - 12 : number;
  if (n <= 4) return `${shift ? '\x1b[1;2' : '\x1bO'}${'PQRS'.charAt(n - 1)}`;
  return `\x1b[${FUNCTION_CODES[n - 5]}${shift ? ';2' : ''}~`;
}

function namedKey(key: NamedKey, shift: boolean, applicationCursor: boolean): string {
  const letter = CURSOR_KEYS[key];
  if (letter) return shift ? `\x1b[1;2${letter}` : `${applicationCursor ? '\x1bO' : '\x1b['}${letter}`;
  const code = TILDE_KEYS[key];
  if (code) return `\x1b[${code}${shift ? ';2' : ''}~`;
  return PLAIN_KEYS[key] ?? '';
}

// ------------------------------------------------------------------- colors

/** ANSI black would be invisible and gray is for less important text: both become ISPF's blue. */
const ANSI: readonly Color[] = ['blue', 'red', 'green', 'yellow', 'blue', 'pink', 'turquoise', 'white'];

type Rgb = readonly [number, number, number];

function paletteRgb(index: number): Rgb {
  if (index >= 232) return [8 + (index - 232) * 10, 8 + (index - 232) * 10, 8 + (index - 232) * 10];
  const level = (n: number): number => (n ? 55 + n * 40 : 0);
  const i = index - 16;
  return [level(Math.floor(i / 36)), level(Math.floor(i / 6) % 6), level(i % 6)];
}

/** The named color with about the same hue; without a clear hue white or, when dark, blue. */
export function nearestColor([r, g, b]: Rgb): Color {
  const max = Math.max(r, g, b);
  const range = max - Math.min(r, g, b);
  if (range < 0.2 * max || max < 40) return max >= 150 ? 'white' : 'blue';
  const sixth = max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range;
  const hue = (sixth * 60 + 360) % 360;
  if (hue < 20 || hue >= 345) return 'red';
  if (hue < 75) return 'yellow';
  if (hue < 165) return 'green';
  if (hue < 200) return 'turquoise';
  return hue < 265 ? 'blue' : 'pink';
}

const rgbOf = (value: number, palette: boolean): Rgb => (palette ? paletteRgb(value) : [value >> 16, (value >> 8) & 255, value & 255]);

function foreground(cell: IBufferCell): Color {
  if (cell.isFgDefault()) return 'white';
  const value = cell.getFgColor();
  if (cell.isFgPalette() && value < 16) return ANSI[value % 8] ?? 'white';
  return nearestColor(rgbOf(value, cell.isFgPalette()));
}

/** The color of a background that stands out, or undefined for a dark one such as a marked line. */
function background(cell: IBufferCell): Color | undefined {
  if (cell.isBgDefault()) return undefined;
  const value = cell.getBgColor();
  if (cell.isBgPalette() && value < 16) return value % 8 === 0 ? undefined : ANSI[value % 8];
  const color = rgbOf(value, cell.isBgPalette());
  return Math.max(...color) < 100 ? undefined : nearestColor(color);
}

const COLORS: readonly Color[] = ['white', 'blue', 'green', 'red', 'yellow', 'pink', 'turquoise'];
/** Shared, so that neighbouring cells compare quickly. */
const STYLES = new Map(COLORS.flatMap((fg) => [false, true].map((reverse): [string, Style] => [`${fg}${reverse}`, { fg, reverse }])));

/**
 * The content of a cell in the width that the emulator gave it. Programs count columns
 * by that width, so a character that the grid would draw wider must not be used as it is.
 */
function cellGlyph(text: string, width: 1 | 2): { text: string; width: 1 | 2 } {
  const shown = glyph(text);
  if (shown.width === width) return shown;
  // A narrow symbol with the wish for a colored picture: without the wish it is narrow again.
  const simple = glyph(text.replaceAll('\ufe0f', ''));
  if (simple.width === width) return simple;
  return { text: '▯', width };
}

/**
 * Width of characters by the same table as the rest of the screen. The emulator's own one
 * is older than most emoji. As in other terminals every code point counts by itself, because
 * that is how programs such as editors count; so an emoji family is shown as its members.
 */
const UNICODE: IUnicodeVersionProvider = {
  version: 'ispf',
  wcwidth: (code) => codePointWidth(code),
  // One number as the emulator packs it: bit 0 joins the cell before, bits 1 and 2 are the width.
  charProperties(code, preceding) {
    const width = codePointWidth(code);
    const before = preceding & 6;
    return width === 0 && before ? before | 1 : width << 1;
  },
};

/**
 * A frame has one color for each cell, and reversed text takes it as background. So a
 * cell with a background of its own is shown reversed in that color.
 */
function cellStyle(cell: IBufferCell, selected: boolean): Style {
  const own = cell.isInverse() ? undefined : background(cell);
  const reverse = cell.isInverse() !== 0 || own !== undefined;
  return STYLES.get(`${own ?? foreground(cell)}${reverse !== selected}`) ?? { fg: 'white' };
}

// ------------------------------------------------------------------ program

function message(type: string, body: Buffer | string = ''): Buffer {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const head = Buffer.alloc(5);
  head.writeUInt32LE(bytes.length + 1);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, bytes]);
}

function strings(values: readonly string[]): Buffer {
  return Buffer.concat(values.flatMap((value) => {
    const bytes = Buffer.from(value.replaceAll('\0', ''), 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return [length, bytes];
  }));
}

const WINDOWS_SHELL = /^[\w.\\/:-]*(cmd|powershell|pwsh|bash|wsl)(\.exe)?$/i;

/** True when the command is only the name of a shell. */
export function isShell(command: string, system = platform()): boolean {
  const text = command.trim();
  return system === 'win32' ? WINDOWS_SHELL.test(text) : /^[\w./+-]+$/.test(text) && SHELLS.has(basename(text));
}

/** Program and arguments; on Windows one command line. */
export function shellCommand(command: string, env: NodeJS.ProcessEnv, system = platform()): string[] {
  const text = command.trim();
  if (system === 'win32') {
    const shell = env['ComSpec'] || env['COMSPEC'] || 'cmd.exe';
    // With /s cmd removes exactly the outer quotes and leaves the rest as it was typed.
    return [isShell(text, system) ? text : `"${shell}" /d /s /c "${text}"`];
  }
  // A login shell reads the profile with the user's PATH, which a program started from an icon lacks.
  if (isShell(text, system)) return [text, '-l'];
  return [env['SHELL'] || '/bin/sh', '-c', text];
}

function terminalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own: NodeJS.ProcessEnv = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: 'ispf' };
  for (const name of OUTER_VARIABLES) delete own[name];
  // Applications opened from an icon have no locale, and then no accents and box lines.
  if (platform() !== 'win32' && !own['LC_ALL'] && !own['LC_CTYPE'] && !own['LANG']) own['LC_CTYPE'] = platform() === 'darwin' ? 'UTF-8' : 'C.UTF-8';
  return own;
}

/** One end of a selection. */
interface Anchor {
  /** Keeps its line when older ones drop out of the scrollback. The alternate screen has none. */
  readonly marker: IMarker | undefined;
  readonly line: number;
  readonly col: number;
}
/** Current line of an anchor; -1 when the line no longer exists. */
const lineOf = (a: Anchor): number => (a.marker ? a.marker.line : a.line);

const signalName = (number: number): string => Object.entries(constants.signals).find(([, n]) => n === number)?.[0] ?? `signal ${number}`;

/** A live terminal as a panel: a program in a pseudo terminal, drawn through an emulator. */
export class ShellScreen implements Screen {
  readonly topic = 'COMMAND';
  readonly heading: string;
  message: Message | undefined;
  /** Its log goes to the console, where it would damage the screen of the terminal version. */
  private readonly terminal = new Terminal({ rows: 24, cols: 80, scrollback: SCROLLBACK, allowProposedApi: true, logLevel: 'off' });
  private child: ChildProcessWithoutNullStreams | undefined;
  private begun = false;
  private ended = false;
  private fullScreen = false;
  /** Why the program ended, as soon as the helper has told it. */
  private status: string | undefined;
  private unread: Buffer[] = [];
  private unreadSize = 0;
  /** Bytes given to the emulator that it has not processed yet. */
  private pending = 0;
  private redraw: NodeJS.Timeout | undefined;
  private stopTimer: NodeJS.Timeout | undefined;
  private selection: { readonly from: Anchor; readonly to: Anchor; readonly dragged: boolean } | undefined;

  private constructor(private readonly options: ShellOptions, private readonly nav: Navigator, lines?: readonly string[]) {
    this.heading = options.command.trim();
    const { terminal } = this;
    terminal.unicode.register(UNICODE);
    terminal.unicode.activeVersion = UNICODE.version;
    // Answers to questions of the program, such as the cursor position.
    terminal.onData((data) => this.send('I', data));
    terminal.buffer.onBufferChange((buffer) => {
      if (buffer.type === 'alternate') this.fullScreen = true;
      this.clearSelection();
    });
    if (lines) {
      this.ended = true;
      const clean = lines.map((l) => l.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, ' '));
      terminal.write(clean.join('\r\n'), () => options.onChange());
      return;
    }
    this.launch();
    setTimeout(() => this.begin(), START_MS);
  }

  static start(options: ShellOptions, nav: Navigator): ShellScreen {
    return new ShellScreen(options, nav);
  }

  /** Lines without a program, to scroll through and copy from. */
  static text(lines: readonly string[], options: Pick<ShellOptions, 'onCopy' | 'onChange'>, nav: Navigator): ShellScreen {
    return new ShellScreen({ ...options, command: '', cwd: '', helper: '', env: {}, onExit: () => undefined }, nav, lines);
  }

  get running(): boolean {
    return !this.ended;
  }

  /** A shell to type in, or a program that has used the whole screen. */
  get wholeScreen(): boolean {
    return this.fullScreen || isShell(this.options.command);
  }

  get height(): number {
    return this.terminal.rows;
  }

  scroll(lines: number): void {
    this.terminal.scrollLines(lines);
  }

  /** `-` when there are lines above the visible ones, `+` when there are some below. */
  get more(): string {
    const { viewportY, baseY } = this.terminal.buffer.active;
    return `${viewportY > 0 ? '-' : ''}${viewportY < baseY ? '+' : ''}`;
  }

  // ---------------------------------------------------------------- program

  private launch(): void {
    const name = platform() === 'win32' ? 'ispf-pty.exe' : 'ispf-pty';
    const program = process.env['ISPF_PTY_HELPER'] || join(dirname(this.options.helper), name);
    // The caller gets this object before the first callback, so failures are reported later.
    if (!existsSync(program)) {
      setImmediate(() => this.finish(`*** The terminal helper is missing: ${program}`));
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      // Its own session keeps signals for the editor away from it.
      child = spawn(program, [String(process.pid)], {
        cwd: this.options.cwd, env: terminalEnvironment(this.options.env), stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform() !== 'win32', windowsHide: true,
      });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      setImmediate(() => this.finish(`*** The command could not run: ${reason}`));
      return;
    }
    this.child = child;
    child.on('error', (e) => this.finish(`*** The command could not run: ${e.message}`));
    child.stdin.on('error', () => undefined);
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
    child.on('close', (code, signal) => this.finish(this.status ?? `*** The terminal helper ended unexpectedly (${signal ?? code})`));
  }

  /** The program starts with the first render, because only that tells the real size. */
  private begin(): void {
    if (this.begun) return;
    this.begun = true;
    const { rows, cols } = this.terminal;
    this.send('S', strings([String(rows), String(cols), ...shellCommand(this.options.command, this.options.env)]));
  }

  private send(type: string, body?: Buffer | string): void {
    if (this.ended || !this.child) return;
    if (type !== 'S') this.begin();
    this.child.stdin.write(message(type, body));
  }

  private receive(chunk: Buffer): void {
    this.unread.push(chunk);
    this.unreadSize += chunk.length;
    if (this.unreadSize < 5) return;
    let data = this.unread.length > 1 ? Buffer.concat(this.unread) : chunk;
    while (data.length >= 5) {
      const length = data.readUInt32LE(0);
      if (length < 1 || length > MAX_MESSAGE) {
        this.child?.kill('SIGKILL');
        return;
      }
      if (data.length < length + 4) break;
      this.accept(String.fromCharCode(data[4] ?? 0), data.subarray(5, length + 4));
      data = data.subarray(length + 4);
    }
    this.unread = data.length ? [data] : [];
    this.unreadSize = data.length;
  }

  private accept(type: string, body: Buffer): void {
    switch (type) {
      case 'O': this.output(body); break;
      case 'E': this.status = `*** Return code ${body.toString('latin1')}`; break;
      case 'K': this.status = `*** Stopped (${signalName(Number(body.toString('latin1')))})`; break;
      case 'F': this.status = `*** The command could not run: ${body.toString('utf8')}`; break;
      default: break;
    }
  }

  /**
   * The emulator works in short slices between other events. When output comes faster
   * than that, reading stops; the helper then stops reading too, and the program waits.
   */
  private output(body: Buffer): void {
    this.pending += body.length;
    if (this.pending > MAX_PENDING) this.child?.stdout.pause();
    this.terminal.write(body, () => {
      this.pending -= body.length;
      if (this.pending <= MAX_PENDING / 2) this.child?.stdout.resume();
      this.changed();
    });
  }

  private changed(): void {
    if (this.redraw || this.ended) return;
    this.redraw = setTimeout(() => {
      this.redraw = undefined;
      this.options.onChange();
    }, REDRAW_MS);
  }

  private finish(status: string): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.stopTimer);
    // An empty write is processed after all output before it.
    this.terminal.write('', () => {
      clearTimeout(this.redraw);
      const result = { status, text: this.lines(), fullScreen: this.fullScreen, interactive: isShell(this.options.command) };
      this.options.onChange();
      this.options.onExit(result);
    });
  }

  /** Hangs up, as closing a terminal window does, and kills what is left a second later. */
  stop(): void {
    if (this.ended || this.stopTimer) return;
    const { child } = this;
    this.send('X');
    // Paused output would keep the helper's last message away.
    child?.stdout.resume();
    this.stopTimer = setTimeout(() => child?.kill('SIGKILL'), STOP_MS);
  }

  /** The normal screen with its scrollback. Lines that were wrapped are joined again. */
  private lines(): string[] {
    const buffer = this.terminal.buffer.normal;
    const result: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      const text = line?.translateToString(!buffer.getLine(i + 1)?.isWrapped) ?? '';
      if (line?.isWrapped && result.length) result[result.length - 1] += text;
      else result.push(text);
    }
    while (result.length && !result.at(-1)?.trim()) result.pop();
    if (buffer.length >= SCROLLBACK + this.terminal.rows) result.unshift('*** Earlier output was dropped');
    return result;
  }

  // ----------------------------------------------------------------- screen

  private resize(rows: number, cols: number): void {
    const { terminal } = this;
    if (rows === terminal.rows && cols === terminal.cols) return;
    terminal.resize(Math.max(2, cols), Math.max(1, rows));
    this.clearSelection();
    if (!this.begun) return;
    const size = Buffer.alloc(4);
    size.writeUInt16LE(terminal.rows, 0);
    size.writeUInt16LE(terminal.cols, 2);
    this.send('R', size);
  }

  render(rows: number, cols: number): ScreenFrame {
    this.resize(rows, cols);
    this.begin();
    const g = new Grid(rows, cols);
    const buffer = this.terminal.buffer.active;
    const marked = this.selectedCells();
    let cell: IBufferCell | undefined;
    for (let row = 0; row < rows; row++) {
      const index = buffer.viewportY + row;
      const line = buffer.getLine(index);
      for (let col = 0; line && col < cols; col++) {
        cell = line.getCell(col, cell);
        if (!cell) break;
        const at = index * cols + col;
        const width = cell.getWidth();
        // The second half of a wide character was drawn together with the first one.
        if (width === 0 && col > 0) continue;
        const selected = marked !== undefined && at + Math.max(0, width - 1) >= marked.from && at <= marked.to;
        const text = cell.isInvisible() ? ' ' : cell.getChars() || ' ';
        g.cell(row, col, cellGlyph(text, width === 2 ? 2 : 1), cellStyle(cell, selected));
      }
    }
    if (this.message) {
      const text = ` ${keepStart(this.message.short, Math.min(36, cols - 2))} `;
      g.put(0, cols - textColumns(text), text, { fg: 'white', reverse: true });
    }
    const cursor = { row: buffer.baseY + buffer.cursorY - buffer.viewportY, col: buffer.cursorX };
    return { ...g.frame(cursor, `${this.heading} - ISPF`, { insertMode: false, alarm: this.message?.severity === 'error' }), rawKeys: this.running };
  }

  // -------------------------------------------------------------- selection

  private clearSelection(): void {
    this.selection?.from.marker?.dispose();
    this.selection?.to.marker?.dispose();
    this.selection = undefined;
  }

  /** `line` counts from the start of the scrollback. */
  private anchor(line: number, col: number): Anchor {
    const buffer = this.terminal.buffer.active;
    return { marker: this.terminal.registerMarker(line - buffer.baseY - buffer.cursorY), line, col };
  }

  private mouse(action: 'down' | 'drag', row: number, col: number): void {
    const line = this.terminal.buffer.active.viewportY + row;
    if (action === 'down') {
      this.clearSelection();
      this.selection = { from: this.anchor(line, col), to: this.anchor(line, col), dragged: false };
      return;
    }
    if (!this.selection) return;
    this.selection.to.marker?.dispose();
    this.selection = { ...this.selection, to: this.anchor(line, col), dragged: true };
  }

  /** First and last selected cell, counted through all lines. */
  private selectedCells(): { from: number; to: number } | undefined {
    const s = this.selection;
    if (!s?.dragged || lineOf(s.from) < 0 || lineOf(s.to) < 0) return undefined;
    const { cols } = this.terminal;
    const a = lineOf(s.from) * cols + s.from.col;
    const b = lineOf(s.to) * cols + s.to.col;
    return { from: Math.min(a, b), to: Math.max(a, b) };
  }

  selectedText(): string {
    const cells = this.selectedCells();
    if (!cells) return '';
    const { cols, buffer } = this.terminal;
    let text = '';
    const last = Math.floor(cells.to / cols);
    for (let i = Math.floor(cells.from / cols); i <= last; i++) {
      const wrapped = i < last && buffer.active.getLine(i + 1)?.isWrapped;
      let start = Math.max(0, cells.from - i * cols);
      // A selection that starts on the second half of a wide character includes all of it.
      if (start > 0 && buffer.active.getLine(i)?.getCell(start)?.getWidth() === 0) start--;
      const part = buffer.active.getLine(i)?.translateToString(false, start, Math.min(cols, cells.to - i * cols + 1)) ?? '';
      text += wrapped ? part : `${part.trimEnd()}${i < last ? '\n' : ''}`;
    }
    return text;
  }

  private copy(): boolean {
    const text = this.selectedText();
    if (text) this.options.onCopy?.(text);
    this.clearSelection();
    return text !== '';
  }

  // ------------------------------------------------------------------ input

  async handle(event: InputEvent): Promise<void> {
    this.message = undefined;
    switch (event.type) {
      case 'mouse': this.mouse(event.action, event.at.row, event.at.col); return;
      case 'wheel': this.wheel(event.lines); return;
      case 'edit':
        if (event.action === 'copy' || event.action === 'cut') this.copy();
        else if (event.action === 'selectAll') this.selectAll();
        return;
      case 'resize': return;
      case 'function':
        // Not through keyCommand: these two must work even when all other keys belong to the program.
        if (event.number === 2) { await this.nav.command('SPLIT'); return; }
        if (event.number === 9) { await this.nav.command('SWAP'); return; }
        if (this.ended) await this.nav.command(this.nav.keyCommand(event.number));
        else this.type(functionKey(event.number));
        return;
      case 'control':
        // As in other terminal windows, Ctrl+C copies when something is selected.
        if (event.letter === 'c' && this.options.onCopy && this.copy()) return;
        this.type(String.fromCharCode(event.letter.toUpperCase().charCodeAt(0) & 0x1f));
        return;
      case 'text': this.type(event.text); return;
      case 'paste': this.paste(event.text); return;
      case 'key': this.key(event.key, event.shift ?? false);
    }
  }

  /** Typing shows the end of the output again. */
  private type(bytes: string): void {
    this.clearSelection();
    this.terminal.scrollToBottom();
    if (bytes) this.send('I', bytes);
  }

  private key(key: NamedKey, shift: boolean): void {
    if (this.ended) {
      if (key === 'Enter' || key === 'Escape') this.nav.back();
      return;
    }
    if (shift && (key === 'PageUp' || key === 'PageDown') && this.terminal.buffer.active.type === 'normal') {
      this.terminal.scrollLines((this.terminal.rows - 1) * (key === 'PageUp' ? -1 : 1));
      return;
    }
    this.type(namedKey(key, shift, this.terminal.modes.applicationCursorKeysMode));
  }

  private wheel(lines: number): void {
    if (this.terminal.buffer.active.type === 'normal') {
      this.terminal.scrollLines(lines);
      return;
    }
    // Programs with the whole screen have no scrollback here; they get arrow keys instead.
    const arrow = namedKey(lines < 0 ? 'Up' : 'Down', false, this.terminal.modes.applicationCursorKeysMode);
    this.type(arrow.repeat(Math.min(Math.abs(lines), this.terminal.rows)));
  }

  private selectAll(): void {
    const buffer = this.terminal.buffer.active;
    this.clearSelection();
    this.selection = { from: this.anchor(0, 0), to: this.anchor(buffer.baseY + this.terminal.rows - 1, this.terminal.cols - 1), dragged: true };
  }

  private paste(text: string): void {
    // Control characters could end the bracket early or act as keys.
    const clean = text.replace(/\r\n?|\n/g, '\r').replace(/[\x00-\x08\x0a-\x0c\x0e-\x1f\x7f]/g, '');
    this.type(this.terminal.modes.bracketedPasteMode ? `\x1b[200~${clean}\x1b[201~` : clean);
  }
}
