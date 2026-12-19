import { isUtf8 } from 'node:buffer';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { CommandError } from '@ispf/core';

// ---------------------------------------------------------------- settings

/** How SUBMIT reaches the host: the FTP JES interface, a Hercules socket card reader, or not at all. */
export type SubmitMethod = 'FTP' | 'READER' | 'NONE';

export interface FtpSettings {
  /** ZOS: z/OS FTP with SITE FILETYPE=JES. MVS: MVS 3.8 FTPD, which only writes to an internal reader DD. */
  system: 'ZOS' | 'MVS';
  host: string;
  port: number;
  user: string;
  /** NONE, TLS (explicit, AUTH TLS) or IMPLICIT (TLS from the start, usually port 990). */
  security: 'NONE' | 'TLS' | 'IMPLICIT';
  /** Accept any certificate: no check of its chain or host name, so a man in the middle can read the password. */
  untrusted: boolean;
  /** Seconds to wait for each reply. */
  timeout: number;
  wait: boolean;
  /** Seconds to wait for the job to end. */
  maxWait: number;
  /** Seconds between two looks at the job. */
  poll: number;
  jesLevel: 1 | 2;
  /** Folder of the listings. */
  output: string;
  deleteOutput: boolean;
  /** MVS 3.8 FTPD: the DD of the internal reader in its procedure, from DD= of FTPDPM00. */
  readerDd: string;
}

export interface ReaderSettings {
  host: string;
  port: number;
  lineEnd: 'LF' | 'CRLF';
  /** Hercules printer file that receives the job output, such as prt00e.txt; empty when not watched. */
  printer: string;
  wait: boolean;
  maxWait: number;
}

/** Option 0.6. The password is never part of it: it is asked once per session and kept in memory only. */
export interface SubmitSettings {
  method: SubmitMethod;
  ftp: FtpSettings;
  reader: ReaderSettings;
}

export function submitDefaults(folder: string): SubmitSettings {
  return {
    method: 'NONE',
    ftp: {
      system: 'ZOS', host: '', port: 21, user: '', security: 'NONE', untrusted: false, timeout: 30, wait: true, maxWait: 60, poll: 2,
      jesLevel: 2, output: join(folder, 'listings'), deleteOutput: false, readerDd: 'AAINTRDR',
    },
    reader: { host: 'localhost', port: 3505, lineEnd: 'LF', printer: '', wait: false, maxWait: 60 },
  };
}

/** Option 0.6 from settings.json, where anything can be missing or damaged by hand. */
export function readSubmit(raw: unknown, folder: string): SubmitSettings {
  const d = submitDefaults(folder);
  const own = record(raw);
  const ftp = record(own['ftp']);
  const reader = record(own['reader']);
  const pick = <T extends string | number>(value: unknown, allowed: readonly T[], fallback: T): T => allowed.find((a) => a === value) ?? fallback;
  const text = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);
  const number = (value: unknown, fallback: number, low: number, high: number): number => (typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high ? value : fallback);
  const flag = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
  // The same checks as the panels of option 0.6: these values go into FTP commands and connections.
  const word = (value: unknown, fallback: string): string => { const v = text(value, fallback); return /\s/.test(v) ? fallback : v; };
  const dd = text(ftp['readerDd'], '').toUpperCase();
  return {
    method: pick(own['method'], ['FTP', 'READER', 'NONE'], d.method),
    ftp: {
      system: pick(ftp['system'], ['ZOS', 'MVS'], d.ftp.system), host: word(ftp['host'], ''), port: number(ftp['port'], d.ftp.port, 1, 65535),
      user: word(ftp['user'], ''), security: pick(ftp['security'], ['NONE', 'TLS', 'IMPLICIT'], d.ftp.security), untrusted: flag(ftp['untrusted'], false),
      timeout: number(ftp['timeout'], d.ftp.timeout, 1, 600), wait: flag(ftp['wait'], d.ftp.wait), maxWait: number(ftp['maxWait'], d.ftp.maxWait, 1, 3600),
      poll: number(ftp['poll'], d.ftp.poll, 1, 60), jesLevel: pick(ftp['jesLevel'], [1, 2], d.ftp.jesLevel), output: text(ftp['output'], '') || d.ftp.output,
      deleteOutput: flag(ftp['deleteOutput'], false), readerDd: DD_NAME.test(dd) ? dd : d.ftp.readerDd,
    },
    reader: {
      host: word(reader['host'], '') || d.reader.host, port: number(reader['port'], d.reader.port, 1, 65535), lineEnd: pick(reader['lineEnd'], ['LF', 'CRLF'], d.reader.lineEnd),
      printer: text(reader['printer'], ''), wait: flag(reader['wait'], d.reader.wait), maxWait: number(reader['maxWait'], d.reader.maxWait, 1, 3600),
    },
  };
}

/** A JCL name: 1 to 8 letters, digits, @ # or $, not starting with a digit. */
const DD_NAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// --------------------------------------------------------------------- jobs

/** A line to submit, with its number in the file for messages. */
export interface JobLine {
  readonly text: string;
  readonly number: number;
}
export interface Job {
  /** From the JOB statement, in upper case. */
  readonly name: string;
  readonly lines: readonly string[];
}

/** JCL statements are 80-column cards. */
export const CARD_WIDTH = 80;

/**
 * Checks the lines before anything is sent: only printable ASCII (the hosts read neither UTF-8
 * nor tabs), at most 80 columns, and a JOB statement first. Leading blank lines and JES2
 * statements such as /*PRIORITY may stand in front of it; //* comments may not, as in JCL.
 */
export function checkJob(lines: readonly JobLine[]): Job {
  for (const { text, number } of lines) {
    const chars = [...text];
    const at = chars.findIndex((c) => !/^[\x20-\x7e]$/.test(c));
    if (at >= 0) {
      const c = chars[at]!;
      const what = c === '\t' ? 'a tab' : `"${/\p{Cc}/u.test(c) ? '?' : c}" (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`;
      throw new CommandError('Not an ASCII character', `Line ${number}, column ${at + 1} has ${what}. JCL for the host must be plain ASCII. Nothing was sent.`);
    }
    if (text.length > CARD_WIDTH) throw new CommandError('Line too long for JCL', `Line ${number} has ${text.length} columns; JCL cards have ${CARD_WIDTH}. Nothing was sent.`);
  }
  const first = lines.find((l) => l.text.trim() && !/^\/\*[A-Z]/.test(l.text));
  if (!first) throw new CommandError('Nothing to submit', 'The lines to submit are all blank');
  const card = /^\/\/([A-Za-z@#$][A-Za-z0-9@#$]{0,7})\s+JOB(\s|$)/i.exec(first.text);
  if (!card) throw new CommandError('No JOB statement', `Line ${first.number} must be a JOB statement such as //MYJOB JOB (ACCT),'NAME',CLASS=A,MSGCLASS=X. Nothing was sent.`);
  return { name: card[1]!.toUpperCase(), lines: lines.map((l) => l.text) };
}

/** What a job ended with, from the line of a job list or from its listing. */
export interface JobEnd {
  readonly text: string;
  readonly severity: 'info' | 'warning' | 'error';
}

/**
 * The completion of a job: RC=0000, ABEND=S0C4, JCL ERROR or CANCELED. The list line of
 * JESINTERFACELEVEL 2 says it; else the listing does, through $HASP395 (z/OS), IEF142I
 * condition codes and IEF450I or IEF472I abends (also MVS 3.8).
 */
export function jobEnd(listLine: string, listing: string): JobEnd | undefined {
  const rate = (text: string): JobEnd => {
    if (/ABEND|JCL ERROR|CANCEL/i.test(text)) return { text, severity: 'error' };
    const rc = Number(/\d+/.exec(text)?.[0] ?? 0);
    return { text, severity: rc > 4 ? 'error' : rc > 0 ? 'warning' : 'info' };
  };
  const fromList = /\b(RC=\d+|ABEND=\w+|ABENDU?\d+|\(?JCL error\)?|CC \d+|CANCELED)/i.exec(listLine)?.[1];
  if (fromList) return rate(fromList.replace(/[()]/g, '').toUpperCase());
  if (/\bJCL ERROR\b/i.test(listing)) return rate('JCL ERROR');
  const abend = /\bABEND[= ]([SU][0-9A-F]{3,4})\b/i.exec(listing) ?? /COMPLETION CODE\s*-\s*SYSTEM=([0-9A-F]{3})/i.exec(listing);
  if (abend) return rate(`ABEND=${/^[SU]/i.test(abend[1]!) ? '' : 'S'}${abend[1]!.toUpperCase()}`);
  const user = /COMPLETION CODE\s*-\s*SYSTEM=000\s+USER=(\d{4})/i.exec(listing);
  if (user && Number(user[1]) !== 0) return rate(`ABEND=U${user[1]}`);
  const ended = /\$HASP395 \S+\s+ENDED - RC=(\d+)/.exec(listing);
  if (ended) return rate(`RC=${ended[1]}`);
  // The highest condition code of the steps.
  const codes = [...listing.matchAll(/COND CODE (\d{4})/g)].map((m) => Number(m[1]));
  if (codes.length) return rate(`RC=${String(Math.max(...codes)).padStart(4, '0')}`);
  return undefined;
}

/** The forms of a JES job id. It goes into FTP commands and a file name, so nothing else is taken. */
const JOB_ID = /^(JOB\d{5}|J\d{7}|JOB\d{7}|[A-Z]{1,3}\d{5,7})$/;

/**
 * The JES job id in a reply such as "250-It is known to JES as JOB01234". Without that phrase the
 * whole text is searched for JOBnnnnn, Jnnnnnnn or JOBnnnnnnn.
 */
export function jesJobId(text: string): string | undefined {
  const valid = (id: string | undefined): string | undefined => {
    const v = id?.replace(/[.,]$/, '').toUpperCase();
    return v && JOB_ID.test(v) ? v : undefined;
  };
  // When the host names the job, only that name counts: a malformed one is not replaced by a guess from the rest of the text.
  const named = /known to JES as (\S+)/i.exec(text);
  if (named) return valid(named[1]);
  return valid(/\b(JOB\d{5}(?:\d\d)?|J\d{7})\b/.exec(text)?.[1]);
}

// ------------------------------------------------------------------ results

export interface SubmitResult {
  readonly short: string;
  readonly long: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly jobId?: string;
  /** The listing that was saved. */
  readonly listing?: string;
  /** New lines of the printer file. */
  readonly output?: readonly string[];
}

interface Run {
  readonly job: Job;
  readonly signal: AbortSignal;
  /** Says in a few words what is happening, for the short message. */
  progress(text: string): void;
}

/** The password was refused. The caller forgets it, so that the next SUBMIT asks again. */
export class LogonError extends CommandError {}

const stopped = (): CommandError => new CommandError('Submit stopped', 'Esc stopped it. The job may have reached the host already.');

/** Waits, but not past an Escape. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(stopped()); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', quit); };
    const quit = (): void => { done(); reject(stopped()); };
    const timer = setTimeout(() => { done(); resolve(); }, ms);
    signal.addEventListener('abort', quit, { once: true });
  });
}

/** The most that is kept of a listing or of the new part of a printer file. */
const MAX_OUTPUT = 64 * 1024 * 1024;
/** The most that is kept of the replies of the control connection that are not read yet. */
const MAX_REPLY = 4 * 1024 * 1024;

const tooLarge = (what: string): CommandError => new CommandError('Output too large', `${what} is larger than ${MAX_OUTPUT / 1024 / 1024} MB. Nothing more was read.`);

/**
 * Waits until a socket has connected (or finished its TLS handshake, for `secureConnect`).
 * Escape, an error, the socket closing and the time limit all end the wait, with the socket
 * destroyed. The error listener stays, so that a late error of the socket is never unhandled.
 */
function opened(socket: Socket | TLSSocket, event: 'connect' | 'secureConnect', signal: AbortSignal, timeoutMs: number, late: () => CommandError, failed: (e: unknown) => Error, where: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', quit);
      socket.off(event, ok);
      socket.off('close', shut);
    };
    const fail = (e: Error): void => { done(); socket.destroy(); reject(e); };
    const ok = (): void => { done(); resolve(); };
    const quit = (): void => fail(stopped());
    const shut = (): void => fail(signal.aborted ? stopped() : new CommandError('Connection closed', `${where} closed the connection`));
    const timer = setTimeout(() => fail(late()), timeoutMs);
    if (signal.aborted) { quit(); return; }
    socket.once(event, ok);
    socket.once('error', (e) => fail(failed(e)));
    socket.once('close', shut);
    signal.addEventListener('abort', quit, { once: true });
  });
}

/** Messages for what the network says, which name the setting to look at. */
function networkError(e: unknown, where: string, panel: string): Error {
  if (e instanceof CommandError) return e;
  const code = e && typeof e === 'object' && 'code' in e ? String(e.code) : '';
  const text = e instanceof Error ? e.message : String(e);
  if (code === 'ECONNREFUSED') return new CommandError('Connection refused', `${where} refused the connection. Check HOST and PORT in option ${panel}.`);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new CommandError('Host not found', `${where} is not known. Check HOST in option ${panel}.`);
  if (code === 'ECONNRESET' || code === 'EPIPE') return new CommandError('Connection lost', `${where} ended the connection (${code})`);
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT/.test(code)) {
    return new CommandError('Certificate not trusted', `The certificate of ${where} is not trusted (${code}). If you trust this host, set ACCEPT UNTRUSTED to Y in option 0.6.1. That turns off all certificate checks.`);
  }
  if (/SSL|TLS/i.test(code) || /SSL|TLS/.test(text)) return new CommandError('TLS failed', `TLS with ${where} failed: ${text}. Check SECURITY in option 0.6.1.`);
  return new CommandError('Network error', `${where}: ${text}`);
}

// --------------------------------------------------------------------- FTP

interface Reply {
  readonly code: number;
  readonly text: string;
}

/** The control connection of an FTP session: commands and their replies, which can have several lines. */
class Control {
  private socket: Socket | TLSSocket;
  private buffer = '';
  private readonly lines: string[] = [];
  /** Characters in `lines` that are not read yet. */
  private queued = 0;
  private failure: Error | undefined;
  private closed = false;
  private wake: (() => void) | undefined;
  /** When the reply that is awaited is late; data on a data connection moves it on. */
  private deadline = 0;

  constructor(socket: Socket | TLSSocket, private readonly where: string, private readonly timeoutMs: number, private readonly signal: AbortSignal) {
    this.socket = socket;
    this.attach(socket);
    // An Escape that came before this point has no 'abort' event any more.
    if (signal.aborted) this.destroy(stopped());
    else signal.addEventListener('abort', () => this.destroy(stopped()), { once: true });
  }

  get tls(): TLSSocket | undefined {
    return 'encrypted' in this.socket ? this.socket : undefined;
  }

  private attach(socket: Socket): void {
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      // Replies end with CRLF; some servers send LF alone.
      for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, end).replace(/\r$/, '');
        this.lines.push(line);
        this.queued += line.length;
        this.buffer = this.buffer.slice(end + 1);
      }
      // A server that talks without end must not fill the memory.
      if (this.queued + this.buffer.length > MAX_REPLY) this.destroy(new CommandError('Reply too long', `${this.where} sent more than ${MAX_REPLY / 1024 / 1024} MB of replies`));
      this.wake?.();
    });
    socket.on('error', (e) => { this.failure ??= networkError(e, this.where, '0.6.1'); this.wake?.(); });
    socket.on('close', () => { this.closed = true; this.wake?.(); });
  }

  destroy(error?: Error): void {
    if (error) this.failure ??= error;
    this.socket.destroy();
    this.wake?.();
  }

  /** The next line from the server, within the time limit. */
  private async line(): Promise<string> {
    this.deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const line = this.lines.shift();
      if (line !== undefined) { this.queued -= line.length; return line; }
      if (this.failure) throw this.failure;
      if (this.closed) throw new CommandError('Connection closed', `${this.where} closed the connection`);
      // The deadline can move while this waits (see alive), so it is read again after each wake.
      const left = this.deadline - Date.now();
      if (left <= 0) throw new CommandError('Host does not answer', `No reply from ${this.where} in ${Math.round(this.timeoutMs / 1000)} seconds. TIMEOUT is in option 0.6.1.`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { this.wake = undefined; resolve(); }, left);
        this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      });
    }
  }

  /** Data still comes on a data connection, so the host is busy: its reply may come later than TIMEOUT. */
  alive(): void {
    this.deadline = Date.now() + this.timeoutMs;
  }

  /** A whole reply: "250 text", or "250-first" ... "250 last" with any lines between them. */
  async reply(): Promise<Reply> {
    const first = await this.line();
    const m = /^(\d{3})([ -]?)/.exec(first);
    if (!m) throw new CommandError('Not an FTP server', `${this.where} sent "${first.slice(0, 60)}"`);
    const code = Number(m[1]);
    const texts = [first.slice(4)];
    let size = first.length;
    if (m[2] === '-') {
      for (;;) {
        const l = await this.line();
        size += l.length;
        if (size > MAX_REPLY) { this.destroy(); throw new CommandError('Reply too long', `${this.where} sent a reply of more than ${MAX_REPLY / 1024 / 1024} MB`); }
        if (l.startsWith(`${m[1]} `) || l === m[1]) { texts.push(l.slice(4)); break; }
        texts.push(l.startsWith(`${m[1]}-`) ? l.slice(4) : l);
      }
    }
    return { code, text: texts.join('\n') };
  }

  /** Sends a command and returns its reply, after any 1xx reply when `final`. */
  async send(command: string, final = true): Promise<Reply> {
    // A line end would start another command. The text is not shown: it can be the password.
    if (/[\r\n\0]/.test(command)) throw new CommandError('Invalid character', 'A value for the FTP host has a line end or NUL in it. Check option 0.6.1. Nothing was sent.');
    this.socket.write(`${command}\r\n`);
    let r = await this.reply();
    while (final && r.code < 200) r = await this.reply();
    return r;
  }

  /** After AUTH TLS: the same connection goes on encrypted. */
  async secure(options: ConnectionOptions): Promise<void> {
    // Text that came before TLS is not protected: it could be a reply that someone put in.
    if (this.lines.length || this.buffer) throw new CommandError('TLS failed', `${this.where} sent more after AUTH TLS than its reply`);
    this.lines.length = 0;
    this.buffer = '';
    this.queued = 0;
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('close');
    const secured = tlsConnect({ ...options, socket: plain });
    this.socket = secured;
    this.attach(secured);
    await secureConnected(secured, this.where, this.timeoutMs, this.signal);
  }
}

/** Fails like the control connection when TLS cannot start; Escape stops it. */
function secureConnected(socket: TLSSocket, where: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const late = (): CommandError => new CommandError('TLS failed', `No TLS handshake with ${where} in ${Math.round(timeoutMs / 1000)} seconds`);
  return opened(socket, 'secureConnect', signal, timeoutMs, late, (e) => networkError(e, where, '0.6.1'), where);
}

/** Waits for a connection; Escape stops it. */
function connected(socket: Socket, where: string, timeoutMs: number, panel: string, signal: AbortSignal): Promise<void> {
  const late = (): CommandError => new CommandError('Host does not answer', `No connection to ${where} in ${Math.round(timeoutMs / 1000)} seconds`);
  return opened(socket, 'connect', signal, timeoutMs, late, (e) => networkError(e, where, panel), where);
}

const refused = (what: string, r: Reply, hint = ''): CommandError => new CommandError(`${what} refused`, `${r.code} ${r.text.split('\n').join(' ').trim()}${hint}`);

export interface FtpRun extends Run {
  readonly settings: FtpSettings;
  readonly password: string;
  /** The password was accepted, so it may be kept for this session. */
  loggedOn(): void;
}

/** An FTP session for SUBMIT: logon, TLS and passive data connections. */
class FtpSession {
  private constructor(private readonly control: Control, private readonly run: FtpRun, private readonly tlsOptions: ConnectionOptions | undefined) {}

  static async open(run: FtpRun): Promise<FtpSession> {
    const s = run.settings;
    const where = `${s.host}:${s.port}`;
    const timeoutMs = s.timeout * 1000;
    if (run.signal.aborted) throw stopped();
    const tlsOptions: ConnectionOptions | undefined = s.security === 'NONE' ? undefined : {
      rejectUnauthorized: !s.untrusted, minVersion: 'TLSv1.2', ...(isIP(s.host) ? {} : { servername: s.host }),
    };
    run.progress(`Connecting to ${s.host}`);
    let socket: Socket | TLSSocket;
    if (s.security === 'IMPLICIT') {
      const secured = tlsConnect({ ...tlsOptions, host: s.host, port: s.port });
      socket = secured;
      await secureConnected(secured, where, timeoutMs, run.signal);
    } else {
      socket = netConnect({ host: s.host, port: s.port });
      await connected(socket, where, timeoutMs, '0.6.1', run.signal);
    }
    if (run.signal.aborted) { socket.destroy(); throw stopped(); }
    const control = new Control(socket, where, timeoutMs, run.signal);
    const session = new FtpSession(control, run, tlsOptions);
    try {
      await session.logon();
    } catch (e) {
      control.destroy();
      throw e;
    }
    return session;
  }

  private async logon(): Promise<void> {
    const { control, run } = this;
    const s = run.settings;
    let greeting = await control.reply();
    while (greeting.code < 200) greeting = await control.reply();
    if (greeting.code !== 220) throw refused('Connection', greeting);
    if (s.security === 'TLS') {
      const auth = await control.send('AUTH TLS');
      if (auth.code !== 234) throw refused('AUTH TLS', auth, '. Set SECURITY to NONE or IMPLICIT in option 0.6.1 if the host has no explicit TLS.');
      await control.secure(this.tlsOptions ?? {});
    }
    run.progress(`Logging on as ${s.user}`);
    const user = await control.send(`USER ${s.user}`);
    if (user.code === 331 || user.code === 332) {
      // The only place where the password goes: the encrypted or plain control connection, as FTP has it.
      const pass = await control.send(`PASS ${run.password}`);
      if (pass.code === 530) throw new LogonError('Logon failed', `${s.host} refused user ${s.user} with this password. SUBMIT asks for it again.`);
      if (pass.code !== 230 && pass.code !== 202) throw refused('Logon', pass);
    } else if (user.code === 530) {
      throw new LogonError('Logon failed', `${s.host} refused user ${s.user}`);
    } else if (user.code !== 230) {
      throw refused('Logon', user);
    }
    run.loggedOn();
    if (s.security !== 'NONE') {
      // Data connections are encrypted too.
      await this.expect('PBSZ 0', 200);
      await this.expect('PROT P', 200);
    }
  }

  async expect(command: string, code: number, hint = ''): Promise<Reply> {
    const r = await this.control.send(command);
    if (Math.floor(r.code / 100) !== Math.floor(code / 100)) throw refused(command.split(' ')[0]!, r, hint);
    return r;
  }

  async command(command: string): Promise<Reply> {
    return this.control.send(command);
  }

  /** A passive data connection to the host of the control connection; the address in the 227 reply is often a private one. */
  private async passive(): Promise<Socket> {
    const r = await this.control.send('PASV');
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
    if (r.code !== 227 || !m) throw refused('PASV', r);
    const port = Number(m[5]) * 256 + Number(m[6]);
    const s = this.run.settings;
    const socket = netConnect({ host: s.host, port });
    await connected(socket, `${s.host}:${port}`, s.timeout * 1000, '0.6.1', this.run.signal);
    return socket;
  }

  /**
   * Runs a command with a data connection: STOR sends `upload`, LIST and RETR return what came.
   * The replies of both connections are returned, because z/OS puts the job id in either one.
   */
  async transfer(command: string, upload?: Buffer): Promise<{ readonly replies: readonly Reply[]; readonly data: Buffer }> {
    const { signal } = this.run;
    const where = this.run.settings.host;
    let plain: Socket | undefined;
    let data: Socket | undefined;
    // Listening before the data connection exists: an Escape at any point closes what is open.
    const stop = (): void => { data?.destroy(); plain?.destroy(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) throw stopped();
      plain = await this.passive();
      const first = await this.control.send(command, false);
      if (first.code >= 300) return { replies: [first], data: Buffer.alloc(0) };
      data = plain;
      if (this.tlsOptions && first.code < 200) {
        const secured = tlsConnect({ ...this.tlsOptions, socket: plain, ...(this.control.tls ? { session: this.control.tls.getSession() } : {}) });
        data = secured;
        await secureConnected(secured, where, this.run.settings.timeout * 1000, signal);
      }
      const flow = data;
      const chunks: Buffer[] = [];
      let size = 0;
      const done = new Promise<void>((resolve, reject) => {
        flow.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_OUTPUT) { flow.destroy(); reject(tooLarge('The output of the job')); return; }
          chunks.push(c);
          // z/OS sends its final reply after the data: while data comes, the host is not silent.
          this.control.alive();
        });
        flow.once('error', (e) => reject(networkError(e, where, '0.6.1')));
        flow.once('close', () => resolve());
      });
      // It is awaited below; an error before that must not count as unhandled.
      done.catch(() => undefined);
      if (upload) flow.end(upload);
      const reply = first.code < 200 ? this.control.reply() : Promise.resolve(first);
      // It may be left behind by the race below; its failure then must not count as unhandled.
      reply.catch(() => undefined);
      // A failed data connection, or too much data, ends the transfer at once, not only after the reply.
      const final = await Promise.race([reply, done.then(() => reply)]);
      // The server may answer before the data connection has closed on this side.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { flow.destroy(); resolve(); }, this.run.settings.timeout * 1000);
        done.then(() => { clearTimeout(timer); resolve(); }, (e: unknown) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); });
      });
      if (signal.aborted) throw stopped();
      return { replies: [first, final], data: Buffer.concat(chunks) };
    } finally {
      signal.removeEventListener('abort', stop);
      // Also when the command or its reply failed: the data connection must not stay open.
      data?.destroy();
      plain?.destroy();
    }
  }

  async quit(): Promise<void> {
    try { await this.control.send('QUIT'); } catch { /* the job is done; a lost goodbye does not matter */ }
    this.control.destroy();
  }

  close(): void {
    this.control.destroy();
  }
}

/** Where a listing is saved: always a file in the folder, whatever the names hold. */
function listingPath(folder: string, name: string, jobId: string): string {
  const path = join(folder, `${DD_NAME.test(name) ? name : 'JOB'}.${JOB_ID.test(jobId) ? jobId : 'NOID'}.listing`);
  const inside = relative(resolve(folder), resolve(path));
  if (!inside || inside.startsWith('..') || isAbsolute(inside) || /[\\/]/.test(inside)) throw new CommandError('Invalid listing name', `${path} is not in OUTPUT FOLDER ${folder}`);
  return path;
}

const statusOf = (line: string): string | undefined => /\b(INPUT|HELD|ACTIVE|OUTPUT)\b/i.exec(line)?.[1]?.toUpperCase();

/** UTF-8 when it is, else each byte as one character; written as UTF-8 in any case. */
const decode = (data: Buffer): string => (isUtf8(data) ? data.toString('utf8') : data.toString('latin1')).replace(/\r\n?/g, '\n');

/**
 * Submits through FTP. z/OS: SITE FILETYPE=JES, STOR of the cards, the job id from the reply,
 * and with WAIT FOR OUTPUT a LIST of the job until it has output, RETR of all its spool files,
 * and DELE when asked. MVS 3.8 FTPD has no JES interface: STOR to the DD of its internal reader
 * submits, without a job id and without output.
 */
export async function submitFtp(run: FtpRun): Promise<SubmitResult> {
  const s = run.settings;
  const { job, signal } = run;
  const ftp = await FtpSession.open(run);
  try {
    const cards = Buffer.from(job.lines.map((l) => `${l}\r\n`).join(''), 'latin1');
    if (s.system === 'MVS') {
      await ftp.expect('TYPE A', 200);
      run.progress(`Sending ${job.name}`);
      const { replies } = await ftp.transfer(`STOR ${s.readerDd}`, cards);
      const last = replies.at(-1)!;
      if (last.code >= 300) throw refused('Submit', last, `. Is ${s.readerDd} the DD of the internal reader in the FTPD procedure? It is READER DD in option 0.6.1.`);
      await ftp.quit();
      return {
        short: `JOB ${job.name} SUBMITTED`,
        long: `JOB ${job.name} was sent to ${s.readerDd} on ${s.host}. MVS 3.8 FTPD tells no job number and cannot return output: look at the printer.`,
        severity: 'info',
      };
    }
    await ftp.expect('SITE FILETYPE=JES', 200, '. The user may not be allowed to submit jobs through FTP.');
    await ftp.expect(`SITE JESINTERFACELEVEL=${s.jesLevel}`, 200, '. Set JES INTERFACE LEVEL in option 0.6.1 to the level of the host.');
    await ftp.expect('TYPE A', 200);
    run.progress(`Submitting ${job.name}`);
    const { replies } = await ftp.transfer('STOR ISPF.JCL', cards);
    const last = replies.at(-1)!;
    if (last.code >= 300) throw refused('Submit', last);
    const jobId = jesJobId(replies.map((r) => r.text).join('\n'));
    const submitted = `JOB ${job.name}${jobId ? `(${jobId})` : ''} SUBMITTED`;
    if (!jobId) {
      await ftp.quit();
      return { short: submitted, long: `${submitted}, but the host gave no usable job number, so its output cannot be fetched`, severity: 'warning' };
    }
    if (!s.wait) {
      await ftp.quit();
      return { short: submitted, long: `${submitted} to ${s.host}`, severity: 'info', jobId };
    }
    // Level 2 lists the jobs of any name and owner by these filters; level 1 lists those of the user.
    if (s.jesLevel === 2) await ftp.expect('SITE JESJOBNAME=* JESOWNER=* JESSTATUS=ALL', 200);
    const started = Date.now();
    let line = '';
    let status = 'INPUT';
    for (;;) {
      const { replies: listed, data } = await ftp.transfer(s.jesLevel === 2 ? `LIST ${jobId}` : 'LIST');
      // 550 says no job was found, which can happen before JES has read it.
      line = decode(data).split('\n').find((l) => l.includes(jobId)) ?? (listed.at(-1)?.code === 550 ? '' : line);
      status = statusOf(line) ?? status;
      if (status === 'OUTPUT') break;
      const waited = Math.round((Date.now() - started) / 1000);
      if (waited >= s.maxWait) {
        await ftp.quit();
        return {
          short: `${jobId} not ended`, jobId, severity: 'warning',
          long: `${submitted}. After ${waited} seconds it is ${status}. MAX WAIT is in option 0.6.1; the output stays in the spool.`,
        };
      }
      run.progress(`${jobId} ${status} ${waited}s`);
      await pause(Math.min(s.poll * 1000, Math.max(0, s.maxWait * 1000 - (Date.now() - started))), signal);
    }
    run.progress(`Fetching ${jobId}`);
    const got = await ftp.transfer(`RETR ${s.jesLevel === 2 ? `${jobId}.x` : jobId}`);
    if (got.replies.at(-1)!.code >= 300) throw refused('RETR', got.replies.at(-1)!);
    const listing = decode(got.data);
    await mkdir(s.output, { recursive: true });
    const path = listingPath(s.output, job.name, jobId);
    await writeFile(path, listing.endsWith('\n') || !listing ? listing : `${listing}\n`);
    let deleted = '';
    if (s.deleteOutput) {
      const r = await ftp.command(`DELE ${jobId}`);
      deleted = r.code < 300 ? '; deleted from the spool' : `; not deleted from the spool (${r.code})`;
    }
    await ftp.quit();
    const end = jobEnd(line, listing);
    return {
      short: `${job.name}(${jobId}) ${end?.text ?? 'ENDED'}`, jobId, listing: path, severity: end?.severity ?? 'info',
      long: `${submitted} and ended${end ? ` with ${end.text}` : ''}. Output in ${path}${deleted}`,
    };
  } catch (e) {
    ftp.close();
    throw e;
  }
}

// --------------------------------------------------------------- card reader

export interface ReaderRun extends Run {
  readonly settings: ReaderSettings;
}

/**
 * Sends the cards to a Hercules socket card reader, as `ncat --send-only` does: connect, send,
 * close our side and wait until the reader closes too. With a PRINTER FILE and WAIT FOR OUTPUT,
 * the new text of that file is returned once it shows the end of the job.
 */
export async function submitReader(run: ReaderRun): Promise<SubmitResult> {
  const s = run.settings;
  const { job, signal } = run;
  const where = `${s.host}:${s.port}`;
  const eol = s.lineEnd === 'CRLF' ? '\r\n' : '\n';
  const watch = s.wait && s.printer ? s.printer : '';
  // Only what the printer writes after this point can belong to the job.
  const from = watch ? ((await stat(watch).catch(() => undefined))?.size ?? 0) : 0;
  if (signal.aborted) throw stopped();
  run.progress(`Sending ${job.name}`);
  const socket = netConnect({ host: s.host, port: s.port });
  const stop = (): void => { socket.destroy(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    await connected(socket, where, 10_000, '0.6.2', signal);
    await new Promise<void>((resolve, reject) => {
      // The reader closes its side when it has read the deck; -w1 of ncat waits a second for that.
      const timer = setTimeout(() => { socket.destroy(); resolve(); }, 1000);
      socket.once('error', (e) => { clearTimeout(timer); reject(networkError(e, where, '0.6.2')); });
      socket.once('close', () => { clearTimeout(timer); resolve(); });
      socket.on('data', () => undefined);
      socket.end(Buffer.from(job.lines.map((l) => `${l}${eol}`).join(''), 'latin1'));
    });
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) throw stopped();
  const submitted = `JOB ${job.name} SUBMITTED TO ${where}`;
  if (!watch) return { short: `JOB ${job.name} SUBMITTED`, long: submitted, severity: 'info' };
  const output = await watchPrinter(watch, from, job.name, s.maxWait, run);
  if (!output) {
    return { short: `JOB ${job.name} SUBMITTED`, severity: 'warning', long: `${submitted}. No output of it came to ${watch} in ${s.maxWait} seconds (MAX WAIT in option 0.6.2).` };
  }
  // A form feed in front of the job leaves blank lines that tell nothing.
  const lines = output.replace(/^\n+/, '').split('\n');
  const end = jobEnd('', output);
  return { short: `${job.name} ${end?.text ?? 'PRINTED'}`, long: `${submitted}. Its output is the new part of ${watch}.`, severity: end?.severity ?? 'info', output: lines };
}

/**
 * Waits until the printer file has the end of the job: JES2 of MVS 3.8 prints "END JOB nnnn
 * name" or "$HASP395 name ENDED" for it. Without those, a pause of the printer after the job
 * name has appeared also ends the wait. Returns the new text, or undefined when nothing came.
 */
async function watchPrinter(path: string, from: number, name: string, maxWait: number, run: Run): Promise<string | undefined> {
  const started = Date.now();
  // $ # @ are valid in a job name; $ means something in a RegExp.
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const end = new RegExp(`(END\\s+JOB\\s+\\d+\\s+${quoted}(?![A-Z0-9@#$])|\\$HASP395 ${quoted}\\s+ENDED)`);
  let text = '';
  let size = from;
  /** Bytes read so far, against MAX_OUTPUT. */
  let read = 0;
  let quiet = 0;
  while (Date.now() - started < maxWait * 1000) {
    await pause(1000, run.signal);
    const now = (await stat(path).catch(() => undefined))?.size ?? 0;
    // The printer file started again, as when Hercules was restarted.
    if (now < size) { size = 0; text = ''; }
    if (now > size) {
      read += now - size;
      if (read > MAX_OUTPUT) throw tooLarge(`The new part of ${path}`);
      const handle = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(now - size);
        await handle.read(buffer, 0, buffer.length, size);
        // Hercules writes form feeds between pages.
        text += decode(buffer).replace(/\f/g, '\n');
      } finally {
        await handle.close();
      }
      size = now;
      quiet = 0;
    } else quiet++;
    if (end.test(text)) return text.replace(/\n+$/, '');
    if (text.includes(name) && quiet >= 3) return text.replace(/\n+$/, '');
    run.progress(`Printing ${name} ${Math.round((Date.now() - started) / 1000)}s`);
  }
  return text.includes(name) ? text.replace(/\n+$/, '') : undefined;
}
