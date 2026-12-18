import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CommandError } from '@ispf/core';
import { LogonError, checkJob, jesJobId, jobEnd, readSubmit, submitDefaults, submitFtp, submitReader, type FtpSettings, type Job, type ReaderSettings } from '@ispf/files';
import { JOB_ID, fakeFtp, fakeReader, selfSigned } from './fakehosts.ts';

const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });
const temp = (): string => { const d = mkdtempSync(join(tmpdir(), 'ispf-submit-')); folders.push(d); return d; };

const numbered = (texts: readonly string[]): { text: string; number: number }[] => texts.map((text, i) => ({ text, number: i + 1 }));
const JCL = ["//IEFBR14  JOB (ACCT),'TEST',CLASS=A,MSGCLASS=X", '//STEP1    EXEC PGM=IEFBR14'];
const job: Job = { name: 'IEFBR14', lines: JCL };

async function failure(p: Promise<unknown>): Promise<CommandError> {
  const e: unknown = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof CommandError)) throw new Error(`expected a CommandError, got ${String(e)}`);
  return e;
}

describe('checkJob', () => {
  it('takes the job name from the JOB statement, after blank lines and JES2 statements', () => {
    expect(checkJob(numbered(JCL))).toEqual({ name: 'IEFBR14', lines: JCL });
    expect(checkJob(numbered(['', '/*PRIORITY 5', '//myjob job 1', '//S EXEC PGM=X'])).name).toBe('MYJOB');
  });

  it('refuses a missing JOB statement, long lines and characters that are not ASCII, with the line number', () => {
    expect(() => checkJob(numbered(['//STEP1 EXEC PGM=IEFBR14']))).toThrow(/JOB statement/);
    expect(() => checkJob(numbered(['//* comment', ...JCL]))).toThrow(expect.objectContaining({ long: expect.stringMatching(/^Line 1 must be a JOB statement/) }));
    expect(() => checkJob(numbered(['', '   ']))).toThrow('Nothing to submit');
    expect(() => checkJob(numbered([...JCL, `//* ${'x'.repeat(77)}`]))).toThrow(expect.objectContaining({ short: 'Line too long for JCL', long: expect.stringMatching(/^Line 3 has 81 columns/) }));
    expect(() => checkJob(numbered([...JCL, '//* Grüße']))).toThrow(expect.objectContaining({ long: expect.stringMatching(/^Line 3, column 7 has "ü" \(U\+00FC\)/) }));
    expect(() => checkJob(numbered([...JCL, '//*\tx']))).toThrow(expect.objectContaining({ long: expect.stringContaining('a tab') }));
    // 80 columns of a card are fine.
    expect(checkJob(numbered([...JCL, `//* ${'x'.repeat(76)}`])).lines).toHaveLength(3);
  });
});

describe('job results', () => {
  it('finds the job id in the forms that z/OS uses', () => {
    expect(jesJobId('It is known to JES as JOB01234')).toBe('JOB01234');
    expect(jesJobId('250-It is known to JES as J0123456\n250 Transfer completed successfully.')).toBe('J0123456');
    expect(jesJobId('submitted as JOB0123456')).toBe('JOB0123456');
    expect(jesJobId('Transfer completed')).toBeUndefined();
    // It goes into a file name and FTP commands: nothing else counts as a job id.
    expect(jesJobId('It is known to JES as ../../../escaped')).toBeUndefined();
    expect(jesJobId('It is known to JES as JOB01234/x')).toBeUndefined();
  });

  it('reads RC, ABEND and JCL ERROR from the list line or the listing', () => {
    expect(jobEnd(`IEFBR14  ${JOB_ID} IBMUSER  OUTPUT A        RC=0000 3 spool files`, '')).toEqual({ text: 'RC=0000', severity: 'info' });
    expect(jobEnd('X JOB1 U OUTPUT A RC=0004 3 spool files', '')).toEqual({ text: 'RC=0004', severity: 'warning' });
    expect(jobEnd('X JOB1 U OUTPUT A ABEND=S0C4 3 spool files', '')).toEqual({ text: 'ABEND=S0C4', severity: 'error' });
    expect(jobEnd('X JOB1 U OUTPUT A (JCL error) 3 spool files', '')?.text).toBe('JCL ERROR');
    expect(jobEnd('', '$HASP395 IEFBR14  ENDED - RC=0012')).toEqual({ text: 'RC=0012', severity: 'error' });
    expect(jobEnd('', 'IEF142I X S1 - STEP WAS EXECUTED - COND CODE 0004\nIEF142I X S2 - STEP WAS EXECUTED - COND CODE 0000')?.text).toBe('RC=0004');
    expect(jobEnd('', 'IEF472I X S1 - COMPLETION CODE - SYSTEM=0C4 USER=0000')?.text).toBe('ABEND=S0C4');
    expect(jobEnd('', 'IEF450I X S1 - ABEND=S806 U0000 REASON=00000004')?.text).toBe('ABEND=S806');
    expect(jobEnd('', 'IEFC452I X - JOB NOT RUN - JCL ERROR')?.text).toBe('JCL ERROR');
    expect(jobEnd('', 'nothing')).toBeUndefined();
  });
});

describe('submit settings', () => {
  it('has defaults, and repairs what a hand-edited file broke', () => {
    const d = submitDefaults('/h');
    expect(d.method).toBe('NONE');
    expect(d.ftp.output).toBe(join('/h', 'listings'));
    expect(readSubmit(undefined, '/h')).toEqual(d);
    const r = readSubmit({ method: 'FTP', ftp: { host: 'h', port: 'x', jesLevel: 3, security: 'TLS', untrusted: true, password: 'no' }, reader: { port: 3506 } }, '/h');
    expect(r.method).toBe('FTP');
    expect(r.ftp).toMatchObject({ host: 'h', port: 21, jesLevel: 2, security: 'TLS', untrusted: true });
    // A password in the file is never read.
    expect(JSON.stringify(r)).not.toContain('no"');
    expect(r.reader).toMatchObject({ host: 'localhost', port: 3506, lineEnd: 'LF' });
    // Values that would add FTP commands are dropped, as the panels refuse them.
    const bad = readSubmit({ ftp: { host: 'h\r\nDELE X', user: 'U\nQUIT', readerDd: 'A\r\nB' }, reader: { host: 'a b' } }, '/h');
    expect(bad.ftp).toMatchObject({ host: '', user: '', readerDd: 'AAINTRDR' });
    expect(bad.reader.host).toBe('localhost');
  });
});

function ftpSettings(port: number, more: Partial<FtpSettings> = {}): FtpSettings {
  return { ...submitDefaults(temp()).ftp, host: '127.0.0.1', port, user: 'IBMUSER', timeout: 5, poll: 1, maxWait: 10, ...more };
}
const quiet = { signal: new AbortController().signal, progress: () => undefined, loggedOn: () => undefined };

describe('FTP submit to a fake z/OS', () => {
  it('submits with FILETYPE=JES, waits for the job, fetches and deletes its output', async () => {
    const host = await fakeFtp();
    try {
      const output = temp();
      const seen: string[] = [];
      let logged = 0;
      const r = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { output, deleteOutput: true }), password: 'SECRET99', job, progress: (t) => seen.push(t), loggedOn: () => logged++ });
      expect(logged).toBe(1);
      expect(r).toMatchObject({ short: `IEFBR14(${JOB_ID}) RC=0000`, severity: 'info', jobId: JOB_ID, listing: join(output, `IEFBR14.${JOB_ID}.listing`) });
      expect(r.long).toContain('deleted from the spool');
      // Lines of 80 columns at most, as ASCII with CRLF.
      expect(host.stored[0]!.toString('latin1')).toBe(`${JCL.join('\r\n')}\r\n`);
      expect(host.commands.filter((c) => !c.startsWith('PASS'))).toEqual([
        'USER IBMUSER', 'SITE FILETYPE=JES', 'SITE JESINTERFACELEVEL=2', 'TYPE A', 'PASV', 'STOR ISPF.JCL', 'SITE JESJOBNAME=* JESOWNER=* JESSTATUS=ALL',
        'PASV', `LIST ${JOB_ID}`, 'PASV', `LIST ${JOB_ID}`, 'PASV', `LIST ${JOB_ID}`, 'PASV', `RETR ${JOB_ID}.x`, `DELE ${JOB_ID}`, 'QUIT',
      ]);
      expect(host.deleted).toEqual([JOB_ID]);
      const listing = readFileSync(r.listing!, 'utf8');
      expect(listing).toContain('$HASP395 IEFBR14  ENDED - RC=0000');
      expect(listing).not.toContain('\r');
      expect(seen.some((t) => t.includes('ACTIVE'))).toBe(true);
    } finally {
      await host.close();
    }
  });

  it('only submits without WAIT, and says ABEND from the list line', async () => {
    const host = await fakeFtp({ completion: 'ABEND=S0C4', statuses: ['OUTPUT'] });
    try {
      const plain = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { wait: false }), password: 'SECRET99', job });
      expect(plain).toMatchObject({ short: `JOB IEFBR14(${JOB_ID}) SUBMITTED`, severity: 'info' });
      expect(host.commands.at(-1)).toBe('QUIT');
      const abend = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { output: temp(), jesLevel: 1 }), password: 'SECRET99', job });
      expect(abend).toMatchObject({ short: `IEFBR14(${JOB_ID}) ABEND=S0C4`, severity: 'error' });
      // Level 1 lists the jobs of the user and gets all spool files by the job id.
      expect(host.commands).toContain(`RETR ${JOB_ID}`);
      expect(host.commands).toContain('SITE JESINTERFACELEVEL=1');
    } finally {
      await host.close();
    }
  });

  it('stops waiting after MAX WAIT and leaves the output in the spool', async () => {
    const host = await fakeFtp({ statuses: ['ACTIVE'] });
    try {
      const r = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { maxWait: 2 }), password: 'SECRET99', job });
      expect(r).toMatchObject({ short: `${JOB_ID} not ended`, severity: 'warning' });
      expect(r.long).toContain('it is ACTIVE');
      expect(host.commands.some((c) => c.startsWith('RETR'))).toBe(false);
    } finally {
      await host.close();
    }
  });

  it('fails with LogonError for a wrong password, which never shows in the message', async () => {
    const host = await fakeFtp();
    try {
      let logged = 0;
      const e = await failure(submitFtp({ ...quiet, settings: ftpSettings(host.port), password: 'WRONG123', job, loggedOn: () => logged++ }));
      expect(e).toBeInstanceOf(LogonError);
      expect(e.short).toBe('Logon failed');
      expect(`${e.short} ${e.long}`).not.toContain('WRONG123');
      expect(logged).toBe(0);
      expect(host.stored).toHaveLength(0);
    } finally {
      await host.close();
    }
  });

  it('names the setting when the host is not there or does not answer', async () => {
    const host = await fakeFtp({ silentOn: 'SITE' });
    const port = host.port;
    try {
      const e = await failure(submitFtp({ ...quiet, settings: ftpSettings(port, { timeout: 1 }), password: 'SECRET99', job }));
      expect(e.short).toBe('Host does not answer');
      expect(e.long).toContain('TIMEOUT');
    } finally {
      await host.close();
    }
    const refused = await failure(submitFtp({ ...quiet, settings: ftpSettings(port), password: 'x', job }));
    expect(refused.short).toBe('Connection refused');
    expect(refused.long).toContain('option 0.6.1');
  });

  it('stops at once with Escape', async () => {
    const host = await fakeFtp({ statuses: ['ACTIVE'] });
    try {
      const control = new AbortController();
      const p = submitFtp({ ...quiet, signal: control.signal, settings: ftpSettings(host.port, { maxWait: 60, poll: 30 }), password: 'SECRET99', job, progress: (t) => { if (t.includes('ACTIVE')) control.abort(); } });
      const e = await failure(p);
      expect(e.short).toBe('Submit stopped');
    } finally {
      await host.close();
    }
  });

  it('submits to MVS 3.8 FTPD through the DD of its internal reader', async () => {
    const host = await fakeFtp({ system: 'mvs' });
    try {
      const r = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { system: 'MVS' }), password: 'SECRET99', job });
      expect(r).toMatchObject({ short: 'JOB IEFBR14 SUBMITTED', severity: 'info' });
      expect(r.long).toContain('cannot return output');
      expect(host.commands.filter((c) => !c.startsWith('PASS'))).toEqual(['USER IBMUSER', 'TYPE A', 'PASV', 'STOR AAINTRDR', 'QUIT']);
      expect(host.stored[0]!.toString('latin1')).toBe(`${JCL.join('\r\n')}\r\n`);
      const wrong = await failure(submitFtp({ ...quiet, settings: ftpSettings(host.port, { system: 'MVS', readerDd: 'INTRDR' }), password: 'SECRET99', job }));
      expect(wrong.long).toContain('READER DD');
    } finally {
      await host.close();
    }
  });
});

describe('FTP submit with TLS', () => {
  const tls = selfSigned();

  it('refuses a self-signed certificate unless ACCEPT UNTRUSTED is Y, with explicit TLS', async () => {
    const host = await fakeFtp({ tls });
    try {
      const e = await failure(submitFtp({ ...quiet, settings: ftpSettings(host.port, { security: 'TLS' }), password: 'SECRET99', job }));
      expect(e.short).toBe('Certificate not trusted');
      expect(e.long).toContain('ACCEPT UNTRUSTED to Y');
      // Nothing was sent before the certificate was checked, the password least of all.
      expect(host.commands).toEqual(['AUTH TLS']);
      const r = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { security: 'TLS', untrusted: true, output: temp() }), password: 'SECRET99', job });
      expect(r.short).toBe(`IEFBR14(${JOB_ID}) RC=0000`);
      expect(host.commands).toContain('PROT P');
      expect(host.stored.at(-1)!.toString('latin1')).toBe(`${JCL.join('\r\n')}\r\n`);
    } finally {
      await host.close();
    }
  });

  it('works with implicit TLS', async () => {
    const host = await fakeFtp({ tls: { ...tls, implicit: true } });
    try {
      const r = await submitFtp({ ...quiet, settings: ftpSettings(host.port, { security: 'IMPLICIT', untrusted: true, wait: false }), password: 'SECRET99', job });
      expect(r.short).toBe(`JOB IEFBR14(${JOB_ID}) SUBMITTED`);
      expect(host.commands).not.toContain('AUTH TLS');
      const e = await failure(submitFtp({ ...quiet, settings: ftpSettings(host.port, { security: 'IMPLICIT' }), password: 'SECRET99', job }));
      expect(e.short).toBe('Certificate not trusted');
    } finally {
      await host.close();
    }
  });
});

describe('card reader submit', () => {
  const reader = (port: number, more: Partial<ReaderSettings> = {}): ReaderSettings => ({ ...submitDefaults('/h').reader, host: '127.0.0.1', port, ...more });

  it('sends exactly the ASCII lines with LF or CRLF and closes', async () => {
    const host = await fakeReader();
    try {
      const r = await submitReader({ ...quiet, settings: reader(host.port), job });
      expect(r).toEqual({ short: 'JOB IEFBR14 SUBMITTED', long: `JOB IEFBR14 SUBMITTED TO 127.0.0.1:${host.port}`, severity: 'info' });
      expect(host.decks[0]).toEqual(Buffer.from(`${JCL[0]}\n${JCL[1]}\n`, 'latin1'));
      await submitReader({ ...quiet, settings: reader(host.port, { lineEnd: 'CRLF' }), job });
      expect(host.decks[1]).toEqual(Buffer.from(`${JCL[0]}\r\n${JCL[1]}\r\n`, 'latin1'));
    } finally {
      await host.close();
    }
  });

  it('shows the new output of the job in the printer file', async () => {
    const dir = temp();
    const printer = join(dir, 'prt00e.txt');
    writeFileSync(printer, 'OLD JOB OUTPUT\n');
    // The "printer" writes the output a moment after the deck arrived.
    const host = await fakeReader(() => setTimeout(() => appendFileSync(printer, '\f****A  START  JOB  123  IEFBR14\nIEF142I IEFBR14 STEP1 - STEP WAS EXECUTED - COND CODE 0000\n****A   END   JOB  123  IEFBR14\n'), 300));
    try {
      const r = await submitReader({ ...quiet, settings: reader(host.port, { printer, wait: true, maxWait: 10 }), job });
      expect(r.short).toBe('IEFBR14 RC=0000');
      expect(r.output?.join('\n')).not.toContain('OLD JOB');
      expect(r.output).toContain('****A   END   JOB  123  IEFBR14');
    } finally {
      await host.close();
    }
  });

  it('says that nothing came after MAX WAIT, and names an unreachable reader', async () => {
    const dir = temp();
    const host = await fakeReader();
    const port = host.port;
    try {
      const r = await submitReader({ ...quiet, settings: reader(port, { printer: join(dir, 'none.txt'), wait: true, maxWait: 2 }), job });
      expect(r.severity).toBe('warning');
      expect(r.long).toContain('No output');
    } finally {
      await host.close();
    }
    const e = await failure(submitReader({ ...quiet, settings: reader(port), job }));
    expect(e.long).toContain('option 0.6.2');
  });
});
