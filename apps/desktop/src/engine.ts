/** The editor of one window. It runs in its own process, so a long command never freezes the window. */
import type { MessagePortMain } from 'electron';
import type { InputEvent } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App, type AppPort } from '@ispf/panels';
import { isEngineCommand, isInputEvent, type EngineNotice, type FrameMessage } from './protocol.ts';
import type { OpenRequest } from './request.ts';

const parent = process.parentPort;
const notify = (notice: EngineNotice): void => parent.postMessage(notice);

const state = new StateStore();
let app: AppPort | undefined;
let port: MessagePortMain | undefined;
let size: { rows: number; cols: number } | undefined;
let scheduled = false;
let lastStatus = '';
/** Set by an action of the user, so that one alarm sounds once and not on every redraw. */
let mayBeep = true;
let nextId = 1;
const clipboardReads = new Map<number, (text: string | undefined) => void>();

function status(app: AppPort, title: string): void {
  const notice: EngineNotice = {
    type: 'status', title, unsaved: app.hasUnsavedChanges(), busy: app.busy, shown: { current: app.currentFile, open: app.openFiles },
  };
  const key = JSON.stringify(notice);
  if (key !== lastStatus) notify(notice);
  lastStatus = key;
}

/** Keys that were just typed get a moment to take effect before the editor calls itself busy. */
function answer(id: number, tries = 20): void {
  if (app?.busy && tries > 0) setTimeout(() => answer(id, tries - 1), 50);
  else notify({ type: 'answer', id, unsaved: app?.hasUnsavedChanges() ?? false, busy: app?.busy ?? false, running: app?.commandRunning ?? false });
}

/** Many changes in one turn of the event loop give one frame. */
function changed(): void {
  if (scheduled) return;
  scheduled = true;
  setImmediate(draw);
}

function draw(): void {
  scheduled = false;
  // Before the first resize the window does not know its size yet.
  if (!app || !size) return;
  const frame = app.render();
  const message: FrameMessage = { frame, theme: app.theme, fixed: app.fixedSize };
  port?.postMessage(message);
  if (frame.alarm && mayBeep) {
    mayBeep = false;
    notify({ type: 'beep' });
  }
  status(app, frame.title);
}

function input(event: InputEvent): void {
  if (!app) return;
  if (event.type === 'resize') {
    size = { rows: event.rows, cols: event.cols };
    app.resize(event.rows, event.cols);
    changed();
    return;
  }
  if (['key', 'function', 'text', 'paste', 'pasteClipboard'].includes(event.type)) mayBeep = true;
  app.handle(event);
}

function start(request: OpenRequest, helper: string): void {
  app = new App({
    state, cwd: request.cwd, helper, terminal: 'WINDOW',
    clipboard: {
      read: () => new Promise((resolve) => {
        const id = nextId++;
        clipboardReads.set(id, resolve);
        notify({ type: 'readClipboard', id });
      }),
      write: async (text) => notify({ type: 'writeClipboard', id: nextId++, text }),
    },
    onChange: changed,
    onExit: () => notify({ type: 'exit' }),
  });
  if (request.file === undefined) app.start();
  else {
    app.openFile(request.file, { browse: request.browse, exact: request.exact, line: request.line, col: request.col })
      .catch((e: unknown) => notify({ type: 'failed', message: e instanceof Error ? e.message : String(e) }));
  }
  changed();
}

function attach(next: MessagePortMain): void {
  port?.close();
  port = next;
  next.on('message', ({ data }) => { if (isInputEvent(data)) input(data); });
  next.start();
  changed();
}

function stop(): void {
  app?.flushRecovery();
  notify({ type: 'stopped' });
  // Escape halts a running macro. The delay lets its helper process end too, instead of staying behind.
  app?.handle({ type: 'key', key: 'Escape' });
  setTimeout(() => process.exit(0), 500);
}

parent.on('message', ({ data, ports }) => {
  const command: unknown = data;
  if (!isEngineCommand(command)) return;
  switch (command.type) {
    case 'init': start(command.request, command.helper); break;
    case 'attach': if (ports[0]) attach(ports[0]); break;
    case 'input': input(command.event); break;
    case 'clipboard':
      clipboardReads.get(command.id)?.(command.text);
      clipboardReads.delete(command.id);
      break;
    case 'goto': app?.goTo(command.line, command.col); break;
    case 'query': answer(command.id); break;
    case 'flush': app?.flushRecovery(); break;
    case 'stop': stop(); break;
  }
});

// The system ends this process directly when the user logs out.
process.on('SIGTERM', () => {
  app?.flushRecovery();
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  try { app?.flushRecovery(); } catch { /* the first error matters more */ }
  notify({ type: 'failed', message: error.stack ?? error.message });
  setTimeout(() => process.exit(1), 200);
});
