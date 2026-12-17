import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, MessageChannelMain, screen, shell, utilityProcess, type UtilityProcess } from 'electron';
import type { InputEvent } from '@ispf/core';
import { placeIn } from './geometry.ts';
import { isEngineNotice, isPixels, type EngineCommand, type EngineNotice, type Zoom } from './protocol.ts';
import { CLOSED, OPENED, type OpenRequest } from './request.ts';
import { CrashCounter, type Shown } from './shown.ts';

type Answer = Extract<EngineNotice, { type: 'answer' }>;
type Stopped = Extract<EngineNotice, { type: 'stopped' }>;

const ORIGIN = 'ispf://app';
/** An editor that is busy longer than this is treated as having unsaved changes. */
const ANSWER_MS = 1500;
const STOP_MS = 3000;

const sleep = (ms: number): Promise<undefined> => new Promise((resolve) => { setTimeout(() => resolve(undefined), ms); });

/** Where a new window goes: a step from the active one, or the middle of the main display. */
function firstBounds(): Electron.Rectangle {
  const near = BrowserWindow.getFocusedWindow()?.getBounds();
  const area = near ? screen.getDisplayMatching(near).workArea : screen.getPrimaryDisplay().workArea;
  const [width, height] = [1000, 760];
  return placeIn(area, near
    ? { x: near.x + 26, y: near.y + 26, width, height }
    : { x: area.x + (area.width - width) / 2, y: area.y + (area.height - height) / 2, width, height });
}

function helperPath(): string {
  const name = process.platform === 'win32' ? 'ispf-rexx.exe' : 'ispf-rexx';
  return app.isPackaged ? join(process.resourcesPath, 'native', name) : join(app.getAppPath(), '..', '..', 'dist', 'native', name);
}

/** One window with the editor process behind it. */
export class EditorWindow {
  readonly window: BrowserWindow;
  /** Settles when the editor process has ended. */
  readonly ended: Promise<void>;
  private readonly engine: UtilityProcess;
  private readonly waiters = new Set<Socket>();
  private readonly notices = new Set<(notice: EngineNotice) => void>();
  private closing: Promise<boolean> | undefined;
  private approved = false;
  /** A window that ended with an error must not report a normal close. */
  private broken = false;
  private readonly crashes = new CrashCounter();
  private nextId = 1;
  private stuck: AbortController | undefined;
  private state = { unsaved: false, busy: false };
  private shownNow: Shown;

  /** `path` is the file of the request, if it has one. */
  constructor(request: OpenRequest, path: string | undefined, onClosed: (closed: EditorWindow) => void) {
    // Until the editor reports, the window counts as showing what it was asked to open.
    this.shownNow = path === undefined ? { open: [] } : { current: { path, browse: request.browse }, open: request.browse ? [] : [path] };
    this.window = new BrowserWindow({
      ...firstBounds(), minWidth: 320, minHeight: 200, show: false, title: 'ISPF Editor', backgroundColor: '#000000',
      // macOS and Windows take the icon from the application itself.
      ...(process.platform === 'linux' ? { icon: join(app.getAppPath(), 'dist', 'icon.png') } : {}),
      webPreferences: {
        preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false, devTools: !app.isPackaged,
      },
    });
    this.engine = utilityProcess.fork(join(app.getAppPath(), 'dist', 'engine.mjs'), [], { serviceName: 'ISPF Editor', stdio: app.isPackaged ? 'ignore' : 'inherit' });
    this.ended = new Promise((resolve) => {
      this.engine.once('exit', () => {
        resolve();
        if (!this.approved) this.fail('The editor process ended unexpectedly.');
      });
    });
    this.engine.on('message', (data: unknown) => {
      if (!isEngineNotice(data)) return;
      this.receive(data);
      for (const listener of this.notices) listener(data);
    });
    this.command({ type: 'init', request, helper: helperPath() });

    const contents = this.window.webContents;
    contents.on('did-finish-load', () => this.attach());
    contents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit' || this.approved) return;
      // The text lives in the editor process, so a new page can simply take over.
      if (this.crashes.mayReload()) contents.reload();
      else void this.askAfterCrashes();
    });
    this.window.on('unresponsive', () => void this.askWhenStuck());
    contents.ipc.on('fit', (_event, width: unknown, height: unknown) => {
      if (isPixels(width) && isPixels(height)) this.fit(width, height);
    });
    this.window.once('ready-to-show', () => this.window.show());
    this.window.on('close', (event) => {
      if (this.approved) return;
      event.preventDefault();
      void this.requestClose();
    });
    this.window.once('closed', () => {
      for (const socket of this.waiters) {
        if (this.broken) socket.destroy();
        else socket.end(`${CLOSED}\n`);
      }
      onClosed(this);
    });
    void this.window.loadURL(`${ORIGIN}/index.html`);
    if (request.notify) this.addWaiter(request.notify);
  }

  input(event: InputEvent): void {
    this.command({ type: 'input', event });
  }

  zoom(zoom: Zoom): void {
    this.window.webContents.send('zoom', zoom);
  }

  goTo(line: number, col?: number): void {
    this.command({ type: 'goto', line, col });
  }

  get shown(): Shown {
    return this.shownNow;
  }

  /** The last known state; only an answer to a question is exact. */
  get hasWork(): boolean {
    return this.state.unsaved || this.state.busy;
  }

  focus(): void {
    if (this.window.isMinimized()) this.window.restore();
    this.window.show();
    this.window.focus();
    if (process.platform === 'darwin') app.focus({ steal: true });
  }

  /** Tells a waiting `ispf` command when this window closes. */
  addWaiter(address: string): void {
    const socket = connect(address, () => socket.write(`${OPENED}\n`));
    this.waiters.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => this.waiters.delete(socket));
  }

  /** Asks about unsaved changes when needed. False means the user wants to stay. */
  requestClose(): Promise<boolean> {
    this.closing ??= this.close().finally(() => { this.closing = undefined; });
    return this.closing;
  }

  /** Gives the page the size it needs, as far as the display allows, without leaving the display. */
  private fit(width: number, height: number): void {
    if (this.window.isMaximized() || this.window.isFullScreen()) return;
    const outer = this.window.getBounds();
    const inner = this.window.getContentBounds();
    this.window.setBounds(placeIn(screen.getDisplayMatching(outer).workArea, {
      x: outer.x, y: outer.y, width: width + outer.width - inner.width, height: height + outer.height - inner.height,
    }));
  }

  private command(command: EngineCommand): void {
    this.engine.postMessage(command);
  }

  /** Gives the page a direct line to the editor, so that frames do not pass through this process. */
  private attach(): void {
    const { port1, port2 } = new MessageChannelMain();
    this.engine.postMessage({ type: 'attach' } satisfies EngineCommand, [port1]);
    this.window.webContents.postMessage('port', null, [port2]);
  }

  private receive(notice: EngineNotice): void {
    switch (notice.type) {
      case 'status':
        if (this.window.isDestroyed()) return;
        this.window.setTitle(notice.title || 'ISPF Editor');
        this.window.setDocumentEdited(notice.unsaved);
        this.state = { unsaved: notice.unsaved, busy: notice.busy };
        // While a file is loading there is no current file yet.
        if (notice.shown.current || !notice.busy) this.shownNow = notice.shown;
        break;
      case 'beep': shell.beep(); break;
      case 'readClipboard': void this.readClipboard(notice.id); break;
      case 'writeClipboard': void Promise.resolve(clipboard.writeText(notice.text)).catch(() => undefined); break;
      case 'exit': void this.finish(); break;
      case 'failed': this.fail(notice.message); break;
      case 'answer': case 'stopped': break;
    }
  }

  private async readClipboard(id: number): Promise<void> {
    const text = await Promise.resolve(clipboard.readText()).catch(() => undefined);
    this.command({ type: 'clipboard', id, text });
  }

  /** The page keeps crashing. The editor itself still runs, so nothing is lost. */
  private async askAfterCrashes(): Promise<void> {
    this.command({ type: 'flush' });
    const { response } = await dialog.showMessageBox(this.window, {
      type: 'error', buttons: ['Reload', 'Close Window'], defaultId: 0, cancelId: 0, noLink: true,
      message: 'This window stopped working several times.',
      detail: 'Your text is still there. Reload shows it again. If RECOVERY is on, unsaved changes are also kept when you close the window.',
    });
    if (this.window.isDestroyed()) return;
    this.crashes.reset();
    if (response === 0) this.window.webContents.reload();
    else await this.finish();
  }

  private async askWhenStuck(): Promise<void> {
    if (this.stuck || this.approved) return;
    const stuck = new AbortController();
    this.stuck = stuck;
    // The question disappears when the page works again.
    const recovered = (): void => stuck.abort();
    this.window.once('responsive', recovered);
    this.command({ type: 'flush' });
    const { response } = await dialog.showMessageBox(this.window, {
      type: 'warning', buttons: ['Wait', 'Reload'], defaultId: 0, cancelId: 0, noLink: true, signal: stuck.signal,
      message: 'This window does not respond.', detail: 'Reload shows your text again; nothing is lost.',
    });
    this.stuck = undefined;
    if (this.window.isDestroyed()) return;
    this.window.off('responsive', recovered);
    // This ends the page, and the handler for a lost page loads it again.
    if (response === 1) this.window.webContents.forcefullyCrashRenderer();
  }

  /** Sends a command and waits for the notice that answers it. */
  private async ask<T extends EngineNotice>(command: EngineCommand, isAnswer: (notice: EngineNotice) => notice is T, ms: number): Promise<T | undefined> {
    let listener: ((notice: EngineNotice) => void) | undefined;
    const answer = new Promise<T>((resolve) => {
      listener = (notice) => { if (isAnswer(notice)) resolve(notice); };
      this.notices.add(listener);
    });
    this.command(command);
    const result = await Promise.race([answer, sleep(ms), this.ended.then(() => undefined)]);
    if (listener) this.notices.delete(listener);
    return result;
  }

  private async close(): Promise<boolean> {
    if (this.approved) return true;
    const id = this.nextId++;
    const answer = await this.ask({ type: 'query', id }, (n): n is Answer => n.type === 'answer' && n.id === id, ANSWER_MS);
    // The process can have ended with an error in the meantime.
    if (this.approved) return true;
    if (!answer || answer.unsaved || answer.busy) {
      this.focus();
      const { response } = await dialog.showMessageBox(this.window, {
        type: 'warning', buttons: ['Cancel', 'Close Without Saving'], defaultId: 0, cancelId: 0, noLink: true,
        message: answer?.unsaved ? 'This window has unsaved changes.' : 'The editor is busy and may have unsaved changes.',
        detail: 'If RECOVERY is on, the changes are kept and offered again when you next edit the file.',
      });
      if (response !== 1) return false;
    }
    await this.finish();
    return true;
  }

  /** Writes recovery data, then closes without a question. */
  async finish(): Promise<void> {
    if (this.approved) return;
    this.approved = true;
    const stopped = await this.ask({ type: 'stop' }, (n): n is Stopped => n.type === 'stopped', STOP_MS);
    if (!stopped) this.engine.kill();
    if (!this.window.isDestroyed()) this.window.destroy();
  }

  private fail(message: string): void {
    if (this.approved) return;
    this.approved = true;
    this.broken = true;
    this.command({ type: 'stop' });
    const close = (): void => { if (!this.window.isDestroyed()) this.window.destroy(); };
    dialog.showMessageBox(this.window, {
      type: 'error', buttons: ['Close Window'], message: 'This editor window has to close.',
      detail: `${message.slice(0, 2000)}\n\nIf RECOVERY is on, unsaved changes are offered again when you next edit the file.`,
    }).then(close, close);
  }
}

/** The request for a window that starts with the primary menu. */
export const menuRequest = (): OpenRequest => ({ cwd: homedir(), browse: false, newWindow: true });
