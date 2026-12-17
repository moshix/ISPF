import { spawn } from 'node:child_process';
import { join } from 'node:path';

export interface Tool {
  readonly command: string;
  readonly args: readonly string[];
  /** PowerShell's own encodings depend on the system, so its text travels as base64. */
  readonly base64?: boolean;
  readonly utf16?: boolean;
}

export interface Tools {
  readonly read: readonly Tool[];
  readonly write: readonly Tool[];
}

/** Limit for one read or write, over all the programs tried. */
const LIMIT_MS = 2000;
/** PowerShell alone can need more than two seconds to start. Escape ends the wait. */
const POWERSHELL_LIMIT_MS = 6000;
/** Quiet time after the end of a program whose output something else still holds open. */
const AFTER_EXIT_MS = 200;
/** Terminals ignore or cut longer OSC 52 sequences. */
const OSC52_LIMIT = 100_000;

const PS_READ = '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))';
const PS_WRITE = 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))';

/** The clipboard programs to try, best first. */
export function clipboardTools(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Tools {
  const windows = (shell: string, clip: string): Tools => {
    const args = ['-NoProfile', '-NonInteractive', '-Command'];
    return {
      read: [{ command: shell, args: [...args, PS_READ], base64: true }],
      write: [{ command: shell, args: [...args, PS_WRITE], base64: true }, { command: clip, args: [], utf16: true }],
    };
  };
  if (platform === 'darwin') return { read: [{ command: '/usr/bin/pbpaste', args: [] }], write: [{ command: '/usr/bin/pbcopy', args: [] }] };
  if (platform === 'win32') {
    // Full paths: Windows would otherwise look in the current folder first.
    const system = join(env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    return windows(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), join(system, 'clip.exe'));
  }
  const read: Tool[] = [];
  const write: Tool[] = [];
  if (env['WAYLAND_DISPLAY']) {
    read.push({ command: 'wl-paste', args: ['--no-newline', '--type', 'text'] });
    write.push({ command: 'wl-copy', args: ['--type', 'text/plain;charset=utf-8'] });
  }
  if (env['DISPLAY']) {
    read.push({ command: 'xclip', args: ['-selection', 'clipboard', '-out'] }, { command: 'xsel', args: ['--clipboard', '--output'] });
    write.push({ command: 'xclip', args: ['-selection', 'clipboard', '-in'] }, { command: 'xsel', args: ['--clipboard', '--input'] });
  }
  if (env['WSL_DISTRO_NAME']) {
    const wsl = windows('powershell.exe', 'clip.exe');
    read.push(...wsl.read);
    write.push(...wsl.write);
  }
  return { read, write };
}

/**
 * Runs a program without a shell. Resolves to its output, or undefined when it
 * fails or `signal` ends the wait. spawn's own timeout is not enough: a process
 * started by the program can keep the output open long after the program is dead.
 */
function run(tool: Tool, env: NodeJS.ProcessEnv, signal: AbortSignal, input?: Buffer): Promise<Buffer | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const output: Buffer[] = [];
    const writing = input !== undefined;
    const child = spawn(tool.command, tool.args, {
      // pbcopy and pbpaste use the locale's encoding, which is not UTF-8 in every environment.
      env: tool.command.startsWith('/usr/bin/pb') ? { ...env, LC_ALL: 'en_US.UTF-8' } : env,
      stdio: ['pipe', writing ? 'ignore' : 'pipe', 'ignore'],
      windowsHide: true,
    });
    let quiet: NodeJS.Timeout | undefined;
    let exitCode: number | null | undefined;
    const finish = (result: Buffer | undefined): void => {
      clearTimeout(quiet);
      signal.removeEventListener('abort', abort);
      child.stdin?.destroy();
      child.stdout?.destroy();
      resolve(result);
    };
    const abort = (): void => {
      child.kill('SIGKILL');
      finish(undefined);
    };
    const complete = (): void => finish(exitCode === 0 ? Buffer.concat(output) : undefined);
    const waitForQuiet = (): void => {
      clearTimeout(quiet);
      quiet = setTimeout(complete, AFTER_EXIT_MS);
    };
    signal.addEventListener('abort', abort);
    child.on('error', () => finish(undefined));
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('data', (part: Buffer) => {
      output.push(part);
      if (exitCode !== undefined) waitForQuiet();
    });
    child.on('exit', (code) => {
      exitCode = code;
      // xclip and wl-copy leave a process behind that serves the clipboard, so
      // after writing only the exit of the first process counts.
      if (writing) complete();
      else waitForQuiet();
    });
    child.on('close', complete);
    child.stdin?.end(input);
  });
}

function encode(tool: Tool, text: string): Buffer {
  if (tool.utf16) return Buffer.from(text, 'utf16le');
  return tool.base64 ? Buffer.from(Buffer.from(text, 'utf8').toString('base64'), 'latin1') : Buffer.from(text, 'utf8');
}

/** Asks the terminal to set the clipboard of the computer it runs on; empty when the text is too long. */
export function osc52(text: string): string {
  const data = Buffer.from(text, 'utf8').toString('base64');
  return data.length > OSC52_LIMIT ? '' : `\x1b]52;c;${data}\x07`;
}

export class SystemClipboard {
  private readonly tools: Tools;
  private readonly running = new Set<AbortController>();
  /** The last text written, for systems without a clipboard that can be read. */
  private last: string | undefined;

  /** `send` writes to the terminal; undefined when the terminal has no clipboard. */
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
    private readonly send: ((sequence: string) => void) | undefined,
  ) {
    this.tools = clipboardTools(env, platform);
  }

  /** Ends the wait for clipboard programs. Returns false when none is running. */
  cancel(): boolean {
    for (const controller of this.running) controller.abort();
    return this.running.size > 0;
  }

  async read(): Promise<string | undefined> {
    return this.limited(this.tools.read, async (signal) => {
      for (const tool of this.tools.read) {
        const output = await run(tool, this.env, signal);
        if (!output) continue;
        const text = tool.base64 ? Buffer.from(output.toString('latin1'), 'base64').toString('utf8') : output.toString('utf8');
        return text || undefined;
      }
      // After a timeout the clipboard may hold something newer, so the old text would be wrong.
      return signal.aborted ? undefined : this.last;
    });
  }

  /** Rejects when the text did not reach the system clipboard. It can still be pasted in the editor. */
  async write(text: string): Promise<void> {
    this.last = text;
    const done = await this.limited(this.tools.write, async (signal) => {
      for (const tool of this.tools.write) {
        if (await run(tool, this.env, signal, encode(tool, text))) return true;
      }
      return false;
    });
    // Over SSH the programs above set the clipboard of the remote computer, not the user's.
    if (done && !this.env['SSH_CONNECTION'] && !this.env['SSH_TTY']) return;
    if (!this.send) return;
    const sequence = osc52(text);
    if (!sequence) throw new Error('Text too long for the clipboard of the terminal');
    this.send(sequence);
  }

  private async limited<T>(tools: readonly Tool[], work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), tools.some((t) => t.base64) ? POWERSHELL_LIMIT_MS : LIMIT_MS);
    this.running.add(controller);
    try {
      return await work(controller.signal);
    } finally {
      clearTimeout(timer);
      this.running.delete(controller);
    }
  }
}
