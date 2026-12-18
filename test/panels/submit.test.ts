import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PICK, frameText, type InputEvent } from '@ispf/core';
import { StateStore } from '@ispf/files';
import { App } from '@ispf/panels';
import { JOB_ID, fakeFtp, fakeReader } from '../files/fakehosts.ts';

const helper = resolve(`dist/native/ispf-rexx${process.platform === 'win32' ? '.exe' : ''}`);
const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });

const PASSWORD = 'SECRET99';
const JCL = "//IEFBR14  JOB (ACCT),'TEST',CLASS=A,MSGCLASS=X\n//STEP1    EXEC PGM=IEFBR14\n";

class Driver {
  readonly dir = mkdtempSync(join(tmpdir(), 'ispf-submit-'));
  readonly state = new StateStore(join(this.dir, 'state'));
  private changed = 0;
  readonly app: App;
  /** Every screen that was drawn, to look for the password in them. */
  readonly drawn: string[] = [];
  constructor(rows = 24, cols = 80) {
    folders.push(this.dir);
    this.state.settings.libraryRoot = join(this.dir, 'lib');
    this.app = new App({
      state: this.state, cwd: this.dir, helper, terminal: 'TEST',
      clipboard: { read: async () => '', write: async () => undefined },
      onChange: () => { this.changed++; this.drawn.push(frameText(this.app.render()).join('\n')); }, onExit: () => undefined,
    });
    this.app.resize(rows, cols);
    this.app.start();
  }
  async settle(): Promise<void> {
    for (let last = -1, quiet = 0; quiet < (this.app.busy ? 40 : 1); ) {
      quiet = last === this.changed ? quiet + 1 : 0;
      last = this.changed;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  get screen(): string {
    return frameText(this.app.render()).join('\n');
  }
  /** Types into the command line and presses Enter. */
  async enter(text: string): Promise<string> {
    return this.send({ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, { type: 'key', key: 'EraseEof' }, { type: 'text', text }, { type: 'key', key: 'Enter' });
  }
  /** Types where the cursor is, and presses Enter. */
  async answer(text: string): Promise<string> {
    return this.send({ type: 'key', key: 'EraseEof' }, { type: 'text', text }, { type: 'key', key: 'Enter' });
  }
  async send(...events: InputEvent[]): Promise<string> {
    for (const e of events) this.app.handle(e);
    await this.settle();
    return this.screen;
  }
  /** Fills in the fields of a panel by tabbing from the first one. */
  async fill(values: readonly string[]): Promise<string> {
    // From the command line, Tab goes to the first field.
    const events: InputEvent[] = [{ type: 'mouse', action: 'down', at: { row: 1, col: 20 } }, { type: 'key', key: 'Tab' }];
    for (const v of values) events.push({ type: 'key', key: 'EraseEof' }, { type: 'text', text: v }, { type: 'key', key: 'Tab' });
    return this.send(...events, { type: 'key', key: 'Enter' });
  }
  /** Every file that the editor wrote into its state folder, as text. */
  stateFiles(): string {
    const all: string[] = [];
    const walk = (d: string): void => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else all.push(readFileSync(p, 'latin1'));
      }
    };
    if (existsSync(this.state.folder)) walk(this.state.folder);
    return all.join('\n');
  }
}

describe('option 0.6 SUBMIT', () => {
  it('has a menu with FTP and CARD READER, reached with =0.6, =0.6.1 and =0.6.2', async () => {
    const d = new Driver();
    let s = await d.enter('=0');
    expect(s).toMatch(/6 +SUBMIT +- Specify submit options/);
    s = await d.enter('=0.6');
    expect(s).toContain('SUBMIT OPTIONS');
    expect(s).toMatch(/SUBMIT METHOD +===> NONE/);
    expect(await d.enter('1')).toContain('SUBMIT OPTIONS - FTP');
    expect(await d.enter('=0.6.2')).toContain('SUBMIT OPTIONS - CARD READER');
    expect(await d.enter('=0.6.9')).toContain('INVALID OPTION');
  });

  it('checks and saves the FTP fields, and refuses METHOD FTP before they are filled in', async () => {
    const d = new Driver();
    await d.enter('=0.6');
    // The focus is on the command line; the METHOD field comes after it.
    let s = await d.send({ type: 'key', key: 'Tab' }, { type: 'key', key: 'EraseEof' }, { type: 'text', text: 'FTP' }, { type: 'key', key: 'Enter' });
    expect(s).toContain('FTP NOT SET UP');
    await d.enter('=0.6.1');
    s = await d.fill(['ZOS', 'zos.example.com', 'x21']);
    expect(s).toContain('INVALID PORT');
    s = await d.fill(['ZOS', 'zos.example.com', '21', 'IBMUSER', 'TLS', 'maybe']);
    expect(s).toContain('ENTER Y OR N');
    s = await d.fill(['ZOS', 'zos.example.com', '2121', 'IBMUSER', 'TLS', 'Y', '20', '2', 'Y', '90', '3', 'N', join(d.dir, 'out'), 'INTRDR']);
    expect(s).toContain('SETTINGS SAVED');
    const saved = JSON.parse(readFileSync(join(d.state.folder, 'settings.json'), 'utf8')) as { submit: { ftp: Record<string, unknown>; method: string } };
    expect(saved.submit.ftp).toMatchObject({ host: 'zos.example.com', port: 2121, user: 'IBMUSER', security: 'TLS', untrusted: true, timeout: 20, maxWait: 90, poll: 3, output: join(d.dir, 'out'), readerDd: 'INTRDR' });
    expect(saved.submit.method).toBe('NONE');
    await d.enter('=0.6');
    s = await d.send({ type: 'key', key: 'Tab' }, { type: 'key', key: 'EraseEof' }, { type: 'text', text: 'ftp' }, { type: 'key', key: 'Enter' });
    expect(s).toContain('SETTINGS SAVED');
    expect(d.state.settings.submit.method).toBe('FTP');
  });

  it('checks and saves the card reader fields', async () => {
    const d = new Driver();
    await d.enter('=0.6.2');
    let s = await d.fill(['localhost', '3505', 'CR']);
    expect(s).toContain('ENTER LF OR CRLF');
    s = await d.fill(['localhost', '3505', 'CRLF', '', 'Y']);
    expect(s).toContain('ENTER A PRINTER FILE');
    s = await d.fill(['localhost', '3506', 'CRLF', 'prt00e.txt', 'Y', '30']);
    expect(s).toContain('SETTINGS SAVED');
    expect(d.state.settings.submit.reader).toEqual({ host: 'localhost', port: 3506, lineEnd: 'CRLF', printer: join(d.dir, 'prt00e.txt'), wait: true, maxWait: 30 });
  });

  it('fits the panels into any window size', async () => {
    for (const [rows, cols] of [[4, 20], [24, 40], [24, 80], [60, 200], [10, 50]] as const) {
      const d = new Driver(rows, cols);
      for (const panel of ['=0.6', '=0.6.1', '=0.6.2']) {
        const s = await d.enter(panel);
        const lines = s.split('\n');
        expect(lines.length, `${panel} ${rows}x${cols}`).toBeLessThanOrEqual(Math.max(rows, 4));
        for (const l of lines) expect(l.length, `${panel} ${rows}x${cols}: ${l}`).toBeLessThanOrEqual(Math.max(cols, 20));
        expect(s).toContain('SUBMIT');
      }
      // A window that changes size later as well.
      d.app.resize(30, 100);
      expect(d.screen).toContain('SUBMIT OPTIONS - CARD READER');
    }
  });
});

describe('SUBMIT in the editor', () => {
  async function ftpSetup(d: Driver, port: number, more: Record<string, unknown> = {}): Promise<void> {
    Object.assign(d.state.settings.submit, { method: 'FTP' });
    Object.assign(d.state.settings.submit.ftp, { host: '127.0.0.1', port, user: 'IBMUSER', poll: 1, timeout: 5, output: join(d.dir, 'listings'), ...more });
    writeFileSync(join(d.dir, 'job.jcl'), JCL);
    await d.app.openFile(join(d.dir, 'job.jcl'));
    await d.settle();
  }

  it('says that SUBMIT is not set up, and where to set it up', async () => {
    const d = new Driver();
    writeFileSync(join(d.dir, 'job.jcl'), JCL);
    await d.app.openFile(join(d.dir, 'job.jcl'));
    expect(await d.enter('SUBMIT')).toContain('SUBMIT NOT SET UP');
    expect(await d.send({ type: 'function', number: 1 })).toContain('option 0.6 SUBMIT');
  });

  it('asks for the password once a session, never saves or shows it, and browses the listing', async () => {
    const host = await fakeFtp({ statuses: ['ACTIVE', 'OUTPUT'] });
    try {
      const d = new Driver();
      await ftpSetup(d, host.port);
      let s = await d.enter('SUB');
      expect(s).toContain('FTP LOGON');
      expect(s).toContain('USER ID: IBMUSER');
      s = await d.answer(PASSWORD);
      expect(s).toMatch(new RegExp(`^ BROWSE .*/listings/IEFBR14\\.${JOB_ID}\\.listing`));
      expect(s).toContain(`IEFBR14(${JOB_ID}) RC=0000`);
      expect(s).toContain('$HASP395 IEFBR14  ENDED - RC=0000');
      // F3 goes back to the file; the second SUBMIT does not ask again.
      await d.send({ type: 'function', number: 3 });
      s = await d.enter('SUBMIT');
      expect(s).not.toContain('FTP LOGON');
      expect(s).toContain(`IEFBR14(${JOB_ID}) RC=0000`);
      expect(host.commands.filter((c) => c.startsWith('PASS'))).toEqual([`PASS ${PASSWORD}`, `PASS ${PASSWORD}`]);
      // The unsaved text is sent, not the file.
      await d.send({ type: 'function', number: 3 });
      await d.enter(`C 'PGM=IEFBR14' 'PGM=IEFBR15'`);
      await d.enter('SUBMIT');
      expect(host.stored.at(-1)!.toString('latin1')).toContain('PGM=IEFBR15');
      expect(readFileSync(join(d.dir, 'job.jcl'), 'utf8')).toBe(JCL);
      d.app.flushRecovery();
      expect(d.stateFiles()).not.toContain(PASSWORD);
      expect(d.drawn.join('\n')).not.toContain(PASSWORD);
    } finally {
      await host.close();
    }
  });

  it('asks again after a wrong password', async () => {
    const host = await fakeFtp();
    try {
      const d = new Driver();
      await ftpSetup(d, host.port, { wait: false });
      await d.enter('SUBMIT');
      let s = await d.answer('WRONG123');
      expect(s).toContain('LOGON FAILED');
      expect(s).toContain('EDIT');
      s = await d.enter('SUBMIT');
      expect(s).toContain('FTP LOGON');
      s = await d.answer(PASSWORD);
      expect(s).toContain(`JOB IEFBR14(${JOB_ID}) SUBMITTED`);
      expect(d.drawn.join('\n')).not.toContain('WRONG123');
      expect(d.stateFiles()).not.toContain('WRONG123');
    } finally {
      await host.close();
    }
  });

  it('submits only the picked lines, and refuses JCL that is not right before anything is sent', async () => {
    const host = await fakeFtp();
    try {
      const d = new Driver();
      await ftpSetup(d, host.port, { wait: false });
      await d.enter('SUBMIT');
      await d.answer(PASSWORD);
      expect(host.stored).toHaveLength(1);
      // Line 2 alone has no JOB statement.
      await d.enter('LOCATE 2');
      await d.send({ type: 'mouse', action: 'down', at: { row: 2, col: 2 } }, { type: 'text', text: PICK.line }, { type: 'key', key: 'Enter' });
      expect(await d.enter('SUBMIT')).toContain('NO JOB STATEMENT');
      expect(await d.send({ type: 'function', number: 1 })).toContain('Line 2 must be a JOB statement');
      // Files with a long line, and with a character that is not ASCII.
      writeFileSync(join(d.dir, 'long.jcl'), `${JCL}//* ${'x'.repeat(77)}\n`);
      writeFileSync(join(d.dir, 'utf.jcl'), `${JCL}//* Grüße\n`);
      await d.app.openFile(join(d.dir, 'long.jcl'));
      expect(await d.enter('SUBMIT')).toContain('LINE TOO LONG FOR JCL');
      expect(await d.send({ type: 'function', number: 1 })).toContain('Line 3 has 81 columns');
      await d.app.openFile(join(d.dir, 'utf.jcl'));
      expect(await d.enter('SUBMIT')).toContain('NOT AN ASCII CHARACTER');
      expect(host.stored).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it('submits to a card reader and browses the new printer output', async () => {
    const d = new Driver();
    const printer = join(d.dir, 'prt00e.txt');
    writeFileSync(printer, '');
    const reader = await fakeReader(() => setTimeout(() => writeFileSync(printer, '****A  START  JOB  7  IEFBR14\n$HASP395 IEFBR14  ENDED\n'), 200));
    try {
      Object.assign(d.state.settings.submit, { method: 'READER' });
      Object.assign(d.state.settings.submit.reader, { host: '127.0.0.1', port: reader.port, printer, wait: true, maxWait: 10 });
      writeFileSync(join(d.dir, 'job.jcl'), JCL);
      await d.app.openFile(join(d.dir, 'job.jcl'));
      const s = await d.enter('SUBMIT');
      expect(reader.decks[0]!.toString('latin1')).toBe(JCL);
      expect(s).toContain('IEFBR14 OUTPUT');
      expect(s).toContain('START  JOB  7  IEFBR14');
      await d.send({ type: 'function', number: 3 });
      d.state.settings.submit.reader.wait = false;
      expect(await d.enter('SUBMIT')).toContain('JOB IEFBR14 SUBMITTED');
    } finally {
      await reader.close();
    }
  });

  it('submits a file with J in the list of a folder', async () => {
    const d = new Driver();
    const reader = await fakeReader();
    try {
      Object.assign(d.state.settings.submit, { method: 'READER' });
      Object.assign(d.state.settings.submit.reader, { host: '127.0.0.1', port: reader.port });
      mkdirSync(join(d.dir, 'jcl'));
      writeFileSync(join(d.dir, 'jcl', 'job.jcl'), JCL);
      await d.enter('=3.4');
      let s = await d.answer(join(d.dir, 'jcl'));
      expect(s).toContain('job.jcl');
      // The cursor goes to the line command field of the second row: .. is first.
      s = await d.send({ type: 'key', key: 'Tab' }, { type: 'key', key: 'Tab' }, { type: 'text', text: 'j' }, { type: 'key', key: 'Enter' });
      expect(s).toContain('JOB IEFBR14 SUBMITTED');
      expect(reader.decks[0]!.toString('latin1')).toBe(JCL);
      s = await d.send({ type: 'key', key: 'Home' }, { type: 'key', key: 'Tab' }, { type: 'text', text: 'j' }, { type: 'key', key: 'Enter' });
      // Nothing is submitted for a folder.
      expect(s).toContain('INVALID SELECTION');
      expect(reader.decks).toHaveLength(1);
    } finally {
      await reader.close();
    }
  });

  it('stops a waiting SUBMIT with Escape', async () => {
    const host = await fakeFtp({ statuses: ['ACTIVE'] });
    try {
      const d = new Driver();
      await ftpSetup(d, host.port, { maxWait: 60, poll: 20 });
      await d.enter('SUBMIT');
      for (const e of [{ type: 'key', key: 'EraseEof' }, { type: 'text', text: PASSWORD }, { type: 'key', key: 'Enter' }] as const) d.app.handle(e);
      for (let i = 0; i < 100 && !d.screen.includes('ACTIVE'); i++) await new Promise((r) => setTimeout(r, 20));
      expect(d.app.busy).toBe(true);
      d.app.handle({ type: 'key', key: 'Escape' });
      await d.settle();
      expect(d.screen).toContain('SUBMIT STOPPED');
      expect(d.app.busy).toBe(false);
    } finally {
      await host.close();
    }
  });

  it('works in a macro once the password is known, with return code 0, else 12', async () => {
    const host = await fakeFtp();
    try {
      const d = new Driver();
      const macros = join(d.dir, 'macros');
      mkdirSync(macros);
      d.state.settings.macroFolders = [macros];
      writeFileSync(join(macros, 'jobsub.rexx'), "/* REXX */\n'ISREDIT MACRO'\naddress ISPEXEC 'CONTROL ERRORS RETURN'\n'ISREDIT SUBMIT'\nsay 'rc='rc\n");
      await ftpSetup(d, host.port, { wait: false });
      let s = await d.enter('JOBSUB');
      expect(s).toContain('rc=12');
      await d.send({ type: 'function', number: 3 });
      await d.enter('SUBMIT');
      await d.answer(PASSWORD);
      s = await d.enter('JOBSUB');
      expect(s).toContain('rc=0');
      expect(host.stored).toHaveLength(2);
    } finally {
      await host.close();
    }
  });
});
