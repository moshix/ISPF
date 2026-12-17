import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseDataSet, pathTarget } from '@ispf/files';
import { CLOSED, OPENED, requestArgument, type OpenRequest } from '../../../apps/desktop/src/request.ts';

export interface WindowRequest {
  readonly file?: string;
  readonly cwd: string;
  readonly browse: boolean;
  readonly line?: number;
  readonly col?: number;
  readonly wait: boolean;
  readonly newWindow: boolean;
}

interface Program {
  readonly command: string;
  readonly args: readonly string[];
}

/** The first start after an installation is slow: the system checks or translates the whole program. */
const START_MS = 90_000;

/** The program inside a macOS bundle, or the path itself for other systems. */
function executable(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  if (!path.endsWith('.app')) return statSync(path).isFile() ? path : undefined;
  const folder = join(path, 'Contents', 'MacOS');
  const name = existsSync(folder) ? readdirSync(folder)[0] : undefined;
  return name && join(folder, name);
}

function installedPlaces(): string[] {
  switch (platform()) {
    case 'darwin': return ['/Applications/ISPF Editor.app', join(homedir(), 'Applications', 'ISPF Editor.app')];
    case 'win32': {
      const folders = [
        join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'Programs'),
        process.env['ProgramFiles'] ?? 'C:\\Program Files',
      ];
      return folders.flatMap((f) => [join(f, 'ISPF Editor', 'ISPF Editor.exe'), join(f, 'ispf-editor', 'ISPF Editor.exe')]);
    }
    default: return ['/opt/ISPF Editor/ispf-editor', '/usr/bin/ispf-editor', '/usr/local/bin/ispf-editor'];
  }
}

function checkout(): Program | undefined {
  for (let folder = import.meta.dirname; folder !== dirname(folder); folder = dirname(folder)) {
    const desktop = join(folder, 'apps', 'desktop');
    if (!existsSync(join(desktop, 'dist', 'main.mjs'))) continue;
    try {
      // Outside Electron this package exports the path of its program.
      const path: unknown = createRequire(join(desktop, 'package.json'))('electron');
      return typeof path === 'string' ? { command: path, args: [desktop] } : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findProgram(): Program {
  const chosen = process.env['ISPF_APP'];
  if (chosen) {
    // The program starts in another folder, so a relative path must be resolved here.
    const command = executable(resolve(chosen));
    if (!command) throw new Error(`ISPF_APP does not name a program: ${chosen}`);
    return { command, args: [] };
  }
  // A checkout comes before an installed copy, so that developers see their own changes.
  const local = checkout();
  if (local) return local;
  for (const place of installedPlaces()) {
    const command = executable(place);
    if (command) return { command, args: [] };
  }
  throw new Error('The desktop application was not found. Install it, or set ISPF_APP to its path.');
}

/**
 * A data set name stays as it is. The shell has already handled quotes, so the name
 * of an existing file and an absolute path are taken literally, blanks included.
 */
export function namedFile(file: string | undefined, cwd: string): { file?: string; exact?: boolean } {
  if (file === undefined) return {};
  if (isAbsolute(file)) return { file, exact: true };
  if (parseDataSet(file)) return { file };
  const literal = resolve(cwd, file);
  return { file: existsSync(literal) ? literal : pathTarget(file, cwd).path, exact: true };
}

/** A private address: a socket in a folder only this user can open, or a pipe with a random name. */
function privateAddress(): { address: string; remove: () => void } {
  if (platform() === 'win32') return { address: `\\\\.\\pipe\\ispf-${randomBytes(16).toString('hex')}`, remove: () => undefined };
  // Socket paths are limited to about 100 bytes, which a long TMPDIR can exceed.
  const base = tmpdir().length < 70 ? tmpdir() : '/tmp';
  const folder = mkdtempSync(join(base, 'ispf-'));
  return { address: join(folder, 'wait'), remove: () => rmSync(folder, { recursive: true, force: true }) };
}

function listen(server: Server, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
}

/**
 * Settles when the window is open, or with `wait` when it has closed. The process
 * that is started may end at once, because it passes the request to a running
 * application. Only the connection shows what really happened to the window.
 */
async function follow(server: Server, child: ChildProcess, wait: boolean): Promise<number> {
  const sockets = new Set<Socket>();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<number>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The desktop application did not answer')), START_MS);
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code !== 0) reject(new Error(`The desktop application could not start (${signal ?? `exit code ${code}`})`));
      });
      server.on('connection', (socket) => {
        sockets.add(socket);
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          text = (text + chunk).slice(-100);
          const lines = text.split('\n');
          if (lines.includes(OPENED)) {
            clearTimeout(timer);
            if (!wait) resolve(0);
          }
          if (lines.includes(CLOSED)) resolve(0);
        });
        socket.on('error', () => undefined);
        // Without the closing line the window was lost, for example in a crash.
        socket.on('close', () => resolve(1));
      });
    });
  } finally {
    clearTimeout(timer);
    // An open connection would keep this process alive.
    for (const socket of sockets) socket.destroy();
  }
}

/** Opens the desktop window and returns the exit code for the shell. */
export async function openWindow(request: WindowRequest): Promise<number> {
  const program = findProgram();
  const { address, remove } = privateAddress();
  const server = createServer();
  const interrupted = (): void => { remove(); process.exit(130); };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    await listen(server, address);
    const message: OpenRequest = {
      ...namedFile(request.file, request.cwd), cwd: request.cwd, browse: request.browse, line: request.line, col: request.col, newWindow: request.newWindow, notify: address,
    };
    const env = { ...process.env };
    // Set by terminals inside other Electron programs; it would start ours as plain Node.
    delete env['ELECTRON_RUN_AS_NODE'];
    if (env['ISPF_HOME']) env['ISPF_HOME'] = resolve(env['ISPF_HOME']);
    const child = spawn(program.command, [...program.args, requestArgument(message)], { detached: true, stdio: 'ignore', env, cwd: homedir() });
    child.unref();
    return await follow(server, child, request.wait);
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    server.close();
    remove();
  }
}
