import { mkdirSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, powerMonitor, protocol, session, systemPreferences } from 'electron';
import { resolveTarget, stateFolder, StateStore } from '@ispf/files';
import { EditorWindow, menuRequest } from './editor-window.ts';
import { contextMenu, installMenu, type MenuActions } from './menu.ts';
import { findRequest, isOpenRequest, isRecord, type OpenRequest } from './request.ts';
import { findFile } from './shown.ts';

const windows = new Set<EditorWindow>();
/** Editor processes can outlive their window for a moment. */
const running = new Set<Promise<void>>();
/** Files from the Finder that arrive before the application is ready. */
let early: OpenRequest[] | undefined = [];
let mayQuit = false;
let quitRunning = false;
/** The user logs out or the computer shuts down. */
let sessionEnds = false;

const fileRequest = (path: string): OpenRequest => ({ file: path, exact: true, cwd: dirname(path), browse: false, newWindow: false });

/** Linux file managers pass file:// addresses instead of paths. */
function localName(arg: string): string {
  try {
    return arg.startsWith('file://') ? fileURLToPath(arg) : arg;
  } catch {
    return arg;
  }
}

/** Requests from the `ispf` command, or plain file names from a file manager. */
function requestsFrom(argv: readonly string[], cwd: string): OpenRequest[] {
  const own = findRequest(argv);
  if (own) return [own];
  // In a checkout Electron gets the application folder as an argument too, after any switches.
  return argv.slice(1).filter((a) => a && !a.startsWith('-')).map((a) => resolve(cwd, localName(a)))
    .filter((path) => app.isPackaged || path !== resolve(app.getAppPath())).map(fileRequest);
}

const current = (): EditorWindow | undefined => {
  const focused = BrowserWindow.getFocusedWindow();
  return [...windows].find((w) => w.window === focused);
};

const realPath = (path: string): Promise<string> => realpath(path).catch(() => path);

/** The path behind the name in a request, which can be a data set name. */
async function pathOf(request: OpenRequest): Promise<string | undefined> {
  if (request.file === undefined) return undefined;
  if (request.exact) return realPath(request.file);
  const { libraryRoot: root, extensions } = new StateStore().settings;
  // The editor reports a wrong name itself.
  const target = await resolveTarget(request.file, { root, extensions }, request.cwd).catch(() => undefined);
  return realPath(target?.path ?? request.file);
}

async function openNow(request: OpenRequest): Promise<void> {
  const path = await pathOf(request);
  if (!request.newWindow) {
    const found = path === undefined ? current() ?? [...windows].at(-1) : await windowWith(path, request);
    if (found) {
      if (request.notify) found.addWaiter(request.notify);
      found.focus();
      return;
    }
  }
  const created = new EditorWindow(request, path, (closed) => windows.delete(closed));
  windows.add(created);
  running.add(created.ended);
  void created.ended.then(() => running.delete(created.ended));
  if (process.platform === 'darwin') app.focus({ steal: true });
}

/** A window that has the file already; its cursor moves to the wanted line. */
async function windowWith(path: string, request: OpenRequest): Promise<EditorWindow | undefined> {
  for (const w of [...windows]) {
    const { current, open } = w.shown;
    const real = new Map(await Promise.all([...open, ...(current ? [current.path] : [])].map(async (p) => [p, await realPath(p)] as const)));
    const found = findFile(w.shown, path, request.browse, (a, b) => (real.get(a) ?? a) === b);
    if (!found || w.window.isDestroyed()) continue;
    if (found === 'visible' && request.line !== undefined) w.goTo(request.line, request.col);
    return w;
  }
  return undefined;
}

/** One request after the other, so that two for the same file find each other. */
let queue = Promise.resolve();
function enqueue(job: () => Promise<void> | void): void {
  queue = queue.then(job).catch((e: unknown) => dialog.showErrorBox('The window could not be opened', e instanceof Error ? e.message : String(e)));
}
const open = (request: OpenRequest): void => enqueue(() => openNow(request));

async function openDialog(): Promise<void> {
  const options: Electron.OpenDialogOptions = { properties: ['openFile', 'multiSelections', 'showHiddenFiles'] };
  const parent = BrowserWindow.getFocusedWindow();
  const { filePaths } = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  for (const path of filePaths) open(fileRequest(path));
}

/** Every window gets its question before the application ends; one "Cancel" keeps it running. */
async function quit(): Promise<void> {
  if (quitRunning) return;
  quitRunning = true;
  try {
    for (const w of [...windows]) if (!(await w.requestClose())) return;
    await Promise.race([Promise.all(running), new Promise((done) => { setTimeout(done, 2000); })]);
    mayQuit = true;
    app.quit();
  } finally {
    quitRunning = false;
  }
}

/**
 * The system waits only a few seconds here, so nothing is asked: recovery data is
 * written and the application ends. Without unsaved work the system just continues.
 */
function endSession(event?: { preventDefault(): void }): void {
  sessionEnds = true;
  if (![...windows].some((w) => w.hasWork)) return;
  event?.preventDefault();
  void Promise.race([Promise.all([...windows].map((w) => w.finish())), new Promise((done) => { setTimeout(done, 2000); })]).then(() => {
    mayQuit = true;
    app.quit();
  });
}

const PAGE: Readonly<Record<string, string>> = { '/index.html': 'text/html', '/style.css': 'text/css', '/renderer.js': 'text/javascript' };
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The page comes from a private scheme that serves exactly three files. */
function servePage(): void {
  protocol.handle('ispf', async (request) => {
    const url = new URL(request.url);
    const type = url.host === 'app' && Object.hasOwn(PAGE, url.pathname) ? PAGE[url.pathname] : undefined;
    if (!type) return new Response('Not found', { status: 404 });
    const body = await readFile(join(app.getAppPath(), 'dist', url.pathname.slice(1)));
    return new Response(new Uint8Array(body), { headers: { 'content-type': `${type}; charset=utf-8`, 'content-security-policy': POLICY, 'x-content-type-options': 'nosniff' } });
  });
}

function start(): void {
  servePage();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  // Without this, holding a letter key on macOS opens the accent menu instead of repeating the letter.
  if (process.platform === 'darwin') systemPreferences.setUserDefault('ApplePressAndHoldEnabled', 'boolean', false);

  const actions: MenuActions = {
    newWindow: () => open(menuRequest()),
    openFile: () => void openDialog(),
    input: (event) => current()?.input(event),
    zoom: (how) => current()?.zoom(how),
  };
  installMenu(actions);
  if (process.platform === 'darwin') app.dock?.setMenu(Menu.buildFromTemplate([{ label: 'New Window', click: () => actions.newWindow() }]));
  app.on('web-contents-created', (_event, contents) => {
    contents.on('context-menu', (_e, params) => { if (params.menuSourceType === 'mouse') contextMenu(actions).popup(); });
  });
  app.on('activate', () => enqueue(() => (windows.size ? undefined : openNow(menuRequest()))));
  // The type of this event leaves out its argument.
  powerMonitor.on('shutdown', endSession);
  app.on('browser-window-created', (_event, window) => window.on('query-session-end', endSession));

  const requests = [...(early ?? []), ...requestsFrom(process.argv, process.cwd())];
  early = undefined;
  for (const request of requests.length ? requests : [menuRequest()]) open(request);
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
});
app.on('open-file', (event, path) => {
  event.preventDefault();
  if (early) early.push(fileRequest(path));
  else open(fileRequest(path));
});
app.on('before-quit', (event) => {
  if (mayQuit || (!windows.size && !running.size)) return;
  // Stopping here would cancel a logout, which is not needed when nothing can be lost.
  if (sessionEnds && ![...windows].some((w) => w.hasWork)) {
    for (const w of windows) void w.finish();
    return;
  }
  event.preventDefault();
  void quit();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !quitRunning) app.quit(); });

// The browser's own data goes next to the editor's. The single-instance lock depends on this
// folder, so a separate ISPF_HOME also gives a separate application.
const userData = join(stateFolder(), 'desktop');
mkdirSync(userData, { recursive: true, mode: 0o700 });
app.setPath('userData', userData);
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: 'ispf', privileges: { standard: true, secure: true } }]);

if (app.requestSingleInstanceLock({ requests: requestsFrom(process.argv, process.cwd()) })) {
  app.on('second-instance', (_event, _argv, _cwd, data) => {
    const found = isRecord(data) && Array.isArray(data['requests']) ? data['requests'].filter(isOpenRequest) : [];
    const requests = found.length ? found : [menuRequest()];
    if (early) early.push(...requests);
    else requests.forEach(open);
  });
  void app.whenReady().then(start);
} else {
  app.exit(0);
}
