import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { decodeBytes } from '@ispf/core';
import { programEnvironment } from './environment.ts';
import type { MacroHost, MacroOutcome, MacroRequest, RexxEngine } from './engine.ts';

/** Usual places of the Regina library. A CLIST must not create a file in any of them, because the first one that exists is loaded. */
export function libraryCandidates(): string[] {
  if (platform() === 'darwin') return ['/usr/local/lib/libregina.dylib', '/opt/homebrew/lib/libregina.dylib', join(homedir(), 'lib/libregina.dylib')];
  if (platform() === 'win32') {
    const path = (process.env['PATH'] ?? '').split(delimiter).filter((p) => isAbsolute(p));
    const roots = [process.env['REGINA_HOME'], join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'rexx.org', 'Regina'), 'C:\\Regina', ...path];
    return roots.filter((r) => r !== undefined).map((r) => join(r, 'regina.dll'));
  }
  return ['/usr/lib/x86_64-linux-gnu/libregina.so.3', '/usr/lib/aarch64-linux-gnu/libregina.so.3', '/usr/lib64/libregina.so.3', '/usr/lib/libregina.so.3', '/usr/local/lib/libregina.so.3', '/usr/local/lib/libregina.so'];
}

/**
 * Full path of the Regina library, or undefined. A bare name is never used: the
 * system could then load a file with that name from the current folder.
 */
export function findRegina(configured: string): string | undefined {
  if (configured) return isAbsolute(configured) ? configured : undefined;
  return libraryCandidates().find((p) => existsSync(p));
}

/** Helpers that are running, so that none of them outlives a normal exit. */
const running = new Set<ChildProcess>();
process.on('exit', () => running.forEach(kill));

function frame(type: string, parts: readonly string[]): Buffer {
  const bodies = parts.map((p) => Buffer.from(p, 'utf8'));
  const size = 1 + bodies.reduce((n, b) => n + 4 + b.length, 0);
  const out = Buffer.alloc(4 + size);
  out.writeUInt32LE(size, 0);
  out.write(type, 4, 'latin1');
  let at = 5;
  for (const b of bodies) {
    out.writeUInt32LE(b.length, at);
    b.copy(out, at + 4);
    at += 4 + b.length;
  }
  return out;
}

function parts(body: Buffer): string[] {
  const out: string[] = [];
  for (let at = 1; at + 4 <= body.length; ) {
    const n = body.readUInt32LE(at);
    out.push(decodeBytes(body.subarray(at + 4, at + 4 + n)));
    at += 4 + n;
  }
  return out;
}

const HALT_GRACE_MS = 300;
/** An engine that reported an error may take this long to end. */
const ERROR_GRACE_MS = 500;
/** A longer message means that the program is not an engine, so its text is not a length. */
const MAX_MESSAGE = 64 * 1024 * 1024;
const NOT_AN_ENGINE = 'This program does not follow the messages of a REXX engine (docs/rexx-engines.md)';

/**
 * Runs each macro in a process of its own, so a macro can never take the editor down.
 * The program can be Regina's helper or any other one that speaks the same protocol,
 * which docs/rexx-engines.md describes.
 */
export class ProgramEngine implements RexxEngine {
  /** An engine that is not ours can promise anything, and one that ignores the wish would run the program with a shell. */
  readonly restricts: boolean = false;

  constructor(readonly id: string, private readonly program: string, private readonly library = '') {}

  /** First argument of the program. Throws a message for the user when the engine cannot run. */
  protected firstArgument(): string {
    return this.library;
  }

  run(request: MacroRequest, host: MacroHost, signal: AbortSignal): Promise<MacroOutcome> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { resolve({ kind: 'cancelled' }); return; }
      if (request.restricted && !this.restricts) {
        resolve({ kind: 'engineFailure', message: `The REXX engine ${this.id} cannot keep a program from using the system shell, so it does not run one that a CLIST calls` });
        return;
      }
      if (!existsSync(this.program)) {
        resolve({ kind: 'engineFailure', message: `The REXX engine is missing: ${this.program}` });
        return;
      }
      let library: string;
      try {
        library = this.firstArgument();
      } catch (e) {
        resolve({ kind: 'engineFailure', message: e instanceof Error ? e.message : String(e) });
        return;
      }
      // Its own process group lets a halt reach commands that the macro started.
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.program, [library, String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], detached: platform() !== 'win32', windowsHide: true, env: programEnvironment() });
      } catch (e) {
        // Some errors, such as a text file without #!, are thrown and not sent as an event.
        resolve({ kind: 'engineFailure', message: `The REXX engine could not start: ${e instanceof Error ? e.message : String(e)}` });
        return;
      }
      running.add(child);
      let done = false;
      let errors = '';
      let chunks: Buffer[] = [];
      let received = 0;
      let needed = 4;
      let executing = false;
      let failed: number | undefined;
      let variables: ((values: string[]) => void) | undefined;
      let listed: ((flat: string[]) => void) | undefined;
      let timer: NodeJS.Timeout | undefined;

      const send = (type: string, body: readonly string[]): void => { if (!done) child.stdin.write(frame(type, body)); };
      const finish = (act: () => void): void => {
        if (done) return;
        done = true;
        running.delete(child);
        clearTimeout(timer);
        signal.removeEventListener('abort', halt);
        kill(child);
        // No answer comes any more. Without one the command, and a CLIST that waits for it, would hang.
        variables?.([]);
        listed?.([]);
        act();
      };
      const halt = (): void => {
        // Ask first, so that SIGNAL ON HALT can clean up; then stop it for certain.
        if (platform() !== 'win32' && child.pid) try { process.kill(-child.pid, 'SIGINT'); } catch { /* already gone */ }
        timer = setTimeout(() => finish(() => resolve({ kind: 'cancelled' })), platform() === 'win32' ? 0 : HALT_GRACE_MS);
      };
      signal.addEventListener('abort', halt);

      /** Reports how the process ended when it did not send a normal D message. */
      const ended = (code: number | null, sig: string | null): void => finish(() => resolve(signal.aborted
        ? { kind: 'cancelled' }
        : failed !== undefined ? { kind: 'rexxError', code: failed, message: errors.trim() }
        : { kind: 'engineFailure', message: errors.trim() || `REXX ended unexpectedly (${sig ?? code})` }));
      const broken = (): void => finish(() => resolve({ kind: 'engineFailure', message: NOT_AN_ENGINE }));
      const onMessage = async (type: string, body: string[]): Promise<void> => {
        switch (type) {
          case 'C': {
            // The engine must wait for R before its next command.
            if (executing) { broken(); return; }
            executing = true;
            let over = false;
            let listing: Promise<ReadonlyMap<string, string>> | undefined;
            const list = (): Promise<ReadonlyMap<string, string>> => listing ??= new Promise((ok) => {
              // After R the engine runs the program again and cannot answer.
              if (done || over) { ok(new Map()); return; }
              listed = (flat) => {
                listed = listing = undefined;
                ok(new Map(Array.from({ length: flat.length >> 1 }, (_, i) => [flat[i * 2]!, flat[i * 2 + 1]!])));
              };
              send('N', []);
            });
            const result = await host.execute({
              environment: body[0] ?? '', text: body[1] ?? '',
              // An empty answer means no value for every name. A command can go on after the engine has ended.
              getVariables: (names) => new Promise((ok) => {
                if (done) { ok(names.map(() => undefined)); return; }
                variables = (flat) => ok(names.map((_n, i) => (flat[i * 2] === '1' ? flat[i * 2 + 1] : undefined)));
                send('G', names);
              }),
              // An engine that does not know N would end the program, so it must say that it does.
              ...(body[2]?.includes('N') && { listVariables: list }),
            });
            executing = false;
            over = true;
            send('R', [String(result.rc), ...[...(result.set ?? [])].flat()]);
            break;
          }
          case 'V': variables?.(body); break;
          case 'A': listed?.(body); break;
          case 'O': host.say(body[0] ?? ''); break;
          case 'T': host.trace(body[0] ?? ''); break;
          case 'P': send('L', [await host.pull()]); break;
          case 'E': finish(() => resolve({ kind: 'engineFailure', message: body[0] ?? '' })); break;
          case 'D': {
            const status = Number(body[0] || NaN);
            const rc = Number(body[1] || NaN);
            if (signal.aborted) finish(() => resolve({ kind: 'cancelled' }));
            // The error text goes to stderr and arrives before the process ends.
            else if (!Number.isInteger(status) || (status === 0 && !Number.isInteger(rc))) broken();
            else if (status !== 0) {
              failed = Math.abs(status);
              timer ??= setTimeout(ended, ERROR_GRACE_MS, null, null);
            } else finish(() => resolve({ kind: 'completed', rc, result: body[2] ?? '' }));
            break;
          }
          default: broken();
        }
      };
      child.stdout.on('data', (chunk: Buffer) => {
        if (done) return;
        chunks.push(chunk);
        received += chunk.length;
        // Join the pieces only when a whole message is there; large ones come in many pieces.
        if (received < needed) return;
        let pending = chunks.length > 1 ? Buffer.concat(chunks) : chunk;
        needed = 4;
        while (!done && pending.length >= 4) {
          const size = pending.readUInt32LE(0);
          if (size === 0 || size > MAX_MESSAGE) { broken(); return; }
          needed = 4 + size;
          if (pending.length < needed) break;
          const body = pending.subarray(4, needed);
          pending = pending.subarray(needed);
          needed = 4;
          onMessage(String.fromCharCode(body[0] ?? 0), parts(body)).catch((e: unknown) => finish(() => reject(e)));
        }
        chunks = [pending];
        received = pending.length;
      });
      child.stderr.on('data', (c: Buffer) => { errors = (errors + decodeBytes(c)).slice(-8000); });
      child.stdin.on('error', () => undefined);
      child.on('error', (e) => finish(() => resolve({ kind: 'engineFailure', message: e.message })));
      // 'close' would also wait for programs that the macro left running in the background.
      child.on('exit', (code, sig) => setTimeout(ended, 50, code, sig));

      // A message of its own, and not one more string in S: a helper that does not know it ends without running
      // the program, while an additional string would pass unnoticed.
      send(request.restricted ? 'X' : 'S', [request.name, request.source, request.args, request.defaultEnvironment, ...request.environments]);
    });
  }
}

/** Regina, through the helper program in native/regina-helper. */
export class ReginaEngine extends ProgramEngine {
  override readonly restricts = true;

  constructor(helper: string, private readonly configured = '') {
    super('regina', helper);
  }

  protected override firstArgument(): string {
    const library = findRegina(this.configured);
    if (!library) throw new Error('Regina REXX was not found. Install it, or set the full path of its library in option 0.7.');
    return library;
  }
}

/** The engine that the settings name: REGINA, or the path of an engine program. */
export function createEngine(engine: string, helper: string, library: string): RexxEngine {
  return /^(regina)?$/i.test(engine) ? new ReginaEngine(helper, library) : new ProgramEngine(engine, engine, library);
}

function kill(child: ChildProcess): void {
  if (child.pid && platform() !== 'win32') {
    // The whole group, so that commands started by the macro stop as well.
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  } else if (child.pid && child.exitCode === null) {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  }
}
