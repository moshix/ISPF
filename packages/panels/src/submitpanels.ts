import { CommandError } from '@ispf/core';
import { pathTarget, type FtpSettings, type ReaderSettings, type Settings, type SubmitSettings } from '@ispf/files';
import type { FormScreen, Screen } from './screen.ts';
import { note } from './screen.ts';

/** What the panels of option 0.6 need from the application. */
export interface SubmitPanelHost {
  readonly settings: Settings;
  readonly cwd: string;
  form(spec: Omit<ConstructorParameters<typeof FormScreen>[0], 'pad'>): FormScreen;
  push(screen: Screen): void;
  /** Saves the settings; false, with a message, when that failed. */
  persist(): boolean;
}

const yes = (v: string): boolean | undefined => (/^(Y|YES)$/i.test(v) ? true : /^(N|NO)$/i.test(v) ? false : undefined);
const yn = (b: boolean): string => (b ? 'Y' : 'N');

/** A whole number from `low` to `high`, or undefined. */
function whole(v: string, low: number, high: number): number | undefined {
  if (!/^\d{1,6}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= low && n <= high ? n : undefined;
}

/** One line about what SUBMIT does now, for the menu. */
export function submitSummary(s: SubmitSettings): string {
  if (s.method === 'FTP') return s.ftp.host ? `FTP to ${s.ftp.host}:${s.ftp.port} as ${s.ftp.user || '?'} (${s.ftp.system === 'ZOS' ? 'z/OS' : 'MVS 3.8'})` : 'FTP, but no HOST yet';
  if (s.method === 'READER') return `Card reader ${s.reader.host}:${s.reader.port}`;
  return 'Not set up: SUBMIT is refused';
}

/** Option 1 FTP or 2 CARD READER of the menu of option 0.6. */
export function submitOption(host: SubmitPanelHost, n: string): void {
  switch (n) {
    case '1': host.push(ftpPanel(host)); break;
    case '2': host.push(readerPanel(host)); break;
    default: throw new CommandError('Invalid option', `"${n}" is not an option of this menu`);
  }
}

/** Option 0.6 SUBMIT: its options, and the method that SUBMIT uses. */
export function submitMenu(host: SubmitPanelHost): Screen {
  const s = host.settings.submit;
  return host.form({
    title: 'SUBMIT OPTIONS', topic: 'SUBMIT', focus: 'cmd', values: { method: s.method === 'READER' ? 'READER' : s.method },
    rows: [
      ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
      '',
      { option: '1', name: 'FTP', text: 'Submit through FTP to z/OS or MVS 3.8' },
      { option: '2', name: 'CARD READER', text: 'Submit to a Hercules socket card reader' },
      '',
      ' SUBMIT METHOD     ===> «method_»  (FTP, READER or NONE)',
      '',
      ' Choose 1 or 2 to set up a method. Type a METHOD and press [[ENTER]] to use it.',
    ],
    submit: async (form, command) => {
      if (command) { submitOption(host, command.toUpperCase()); form.set('cmd', ''); return; }
      const method = form.get('method').toUpperCase().replace(/^(CARD|CARD READER|RDR)$/, 'READER');
      if (method !== 'FTP' && method !== 'READER' && method !== 'NONE') return form.fail('method', 'Enter FTP, READER or NONE');
      if (method === 'FTP' && (!s.ftp.host || !s.ftp.user)) return form.fail('method', 'FTP not set up', 'Fill in HOST and USER ID in option 1 FTP first');
      s.method = method;
      form.set('method', method);
      form.focus('cmd');
      if (host.persist()) form.message = note('Settings saved', `SUBMIT uses: ${submitSummary(s)}`);
    },
  });
}

function ftpPanel(host: SubmitPanelHost): Screen {
  const f = host.settings.submit.ftp;
  return host.form({
    title: 'SUBMIT OPTIONS - FTP', topic: 'SUBMIT', focus: 'system',
    values: {
      system: f.system, host: f.host, port: String(f.port), user: f.user, security: f.security, trust: yn(f.untrusted), timeout: String(f.timeout),
      jes: String(f.jesLevel), wait: yn(f.wait), maxwait: String(f.maxWait), poll: String(f.poll), delete: yn(f.deleteOutput), output: f.output, dd: f.readerDd,
    },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ' SYSTEM            ===> «system»   (ZOS - z/OS, MVS - MVS 3.8 FTPD)',
      ' HOST              ===> «host______________________________________________»',
      ' PORT              ===> «port_»    (21; MVS 3.8 FTPD often 2121)',
      ' USER ID           ===> «user____» (The password is asked once a session)',
      ' SECURITY          ===> «security» (NONE, TLS - AUTH TLS, IMPLICIT - port 990)',
      ' ACCEPT UNTRUSTED  ===> «trust___»   (Y - No certificate check: not safe)',
      ' TIMEOUT           ===> «timeout»  (Seconds to wait for each reply)',
      '',
      ' Z/OS:',
      ' JES INTERFACE LVL ===> «jes»      (1 or 2, as JESINTERFACELEVEL of the host)',
      ' WAIT FOR OUTPUT   ===> «wait»     (Y - Wait for the job, browse its listing)',
      ' MAX WAIT          ===> «maxwait»  (Seconds)    POLL ===> «poll» (Seconds)',
      ' DELETE OUTPUT     ===> «delete»   (Y - Purge the job from the spool after GET)',
      ' OUTPUT FOLDER     ===> «output____________________________________________»',
      '',
      ' MVS 3.8:',
      ' READER DD         ===> «dd______» (DD of the internal reader of FTPD)',
      '',
      ' Data connections are passive. The password is never saved.',
      ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
    ],
    submit: async (form, command) => {
      if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
      const system = form.get('system').toUpperCase().replace('Z/OS', 'ZOS');
      if (system !== 'ZOS' && system !== 'MVS') return form.fail('system', 'Enter ZOS or MVS');
      const name = form.get('host');
      if (/\s/.test(name)) return form.fail('host', 'Invalid host', 'Type a host name or an IP address without blanks');
      const port = whole(form.get('port'), 1, 65535);
      if (port === undefined) return form.fail('port', 'Invalid port', 'Enter a port from 1 to 65535');
      const user = form.get('user');
      if (/\s/.test(user)) return form.fail('user', 'Invalid user ID', 'A user ID has no blanks');
      const security = form.get('security').toUpperCase();
      if (security !== 'NONE' && security !== 'TLS' && security !== 'IMPLICIT') return form.fail('security', 'Enter NONE, TLS or IMPLICIT');
      const untrusted = yes(form.get('trust'));
      if (untrusted === undefined) return form.fail('trust', 'Enter Y or N');
      const timeout = whole(form.get('timeout'), 1, 600);
      if (timeout === undefined) return form.fail('timeout', 'Invalid timeout', 'Enter seconds from 1 to 600');
      const jes = form.get('jes');
      if (jes !== '1' && jes !== '2') return form.fail('jes', 'Enter 1 or 2');
      const wait = yes(form.get('wait'));
      if (wait === undefined) return form.fail('wait', 'Enter Y or N');
      const maxWait = whole(form.get('maxwait'), 1, 3600);
      if (maxWait === undefined) return form.fail('maxwait', 'Invalid wait', 'Enter seconds from 1 to 3600');
      const poll = whole(form.get('poll'), 1, 60);
      if (poll === undefined) return form.fail('poll', 'Invalid poll time', 'Enter seconds from 1 to 60');
      const deleteOutput = yes(form.get('delete'));
      if (deleteOutput === undefined) return form.fail('delete', 'Enter Y or N');
      if (!form.get('output')) return form.fail('output', 'Enter a folder', 'Listings are saved in this folder');
      const dd = form.get('dd').toUpperCase();
      if (!/^[A-Z@#$][A-Z0-9@#$]{0,7}$/.test(dd)) return form.fail('dd', 'Invalid DD name', 'Use 1 to 8 letters, digits, @ # or $, such as AAINTRDR');
      Object.assign(f, {
        system, host: name, port, user, security, untrusted, timeout, jesLevel: jes === '2' ? 2 : 1, wait, maxWait, poll, deleteOutput,
        output: pathTarget(form.get('output'), host.cwd).path, readerDd: dd,
      } satisfies Partial<FtpSettings>);
      form.set('output', f.output);
      if (!host.persist()) return;
      form.message = !name || !user ? note('Settings saved', 'Fill in HOST and USER ID before SUBMIT can use FTP', 'warning')
        : host.settings.submit.method === 'FTP' ? note('Settings saved', `SUBMIT uses: ${submitSummary(host.settings.submit)}`)
          : note('Settings saved', 'Type FTP as SUBMIT METHOD in option 0.6 to use them', 'warning');
    },
  });
}

function readerPanel(host: SubmitPanelHost): Screen {
  const r = host.settings.submit.reader;
  return host.form({
    title: 'SUBMIT OPTIONS - CARD READER', topic: 'SUBMIT', focus: 'host',
    values: { host: r.host, port: String(r.port), eol: r.lineEnd, printer: r.printer, wait: yn(r.wait), maxwait: String(r.maxWait) },
    rows: [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      '',
      ' HOST              ===> «host______________________________________________»',
      ' PORT              ===> «port_»    (3505 in most Hercules configurations)',
      ' LINE END          ===> «eol_»     (LF or CRLF)',
      ' PRINTER FILE      ===> «printer___________________________________________»',
      '                        (Optional: the printer file of Hercules, such as prt00e.txt)',
      ' WAIT FOR OUTPUT   ===> «wait»     (Y - Browse the new output of the job)',
      ' MAX WAIT          ===> «maxwait»  (Seconds)',
      '',
      ' The cards are sent as ASCII lines; the reader converts them.',
      ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
    ],
    submit: async (form, command) => {
      if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
      const name = form.get('host');
      if (!name || /\s/.test(name)) return form.fail('host', 'Enter a host', 'Type a host name or an IP address, such as localhost');
      const port = whole(form.get('port'), 1, 65535);
      if (port === undefined) return form.fail('port', 'Invalid port', 'Enter a port from 1 to 65535');
      const eol = form.get('eol').toUpperCase();
      if (eol !== 'LF' && eol !== 'CRLF') return form.fail('eol', 'Enter LF or CRLF');
      const wait = yes(form.get('wait'));
      if (wait === undefined) return form.fail('wait', 'Enter Y or N');
      if (wait && !form.get('printer')) return form.fail('printer', 'Enter a printer file', 'WAIT FOR OUTPUT watches the printer file for the output of the job');
      const maxWait = whole(form.get('maxwait'), 1, 3600);
      if (maxWait === undefined) return form.fail('maxwait', 'Invalid wait', 'Enter seconds from 1 to 3600');
      Object.assign(r, {
        host: name, port, lineEnd: eol, wait, maxWait, printer: form.get('printer') ? pathTarget(form.get('printer'), host.cwd).path : '',
      } satisfies Partial<ReaderSettings>);
      form.set('printer', r.printer);
      if (!host.persist()) return;
      form.message = host.settings.submit.method === 'READER' ? note('Settings saved', `SUBMIT uses: ${submitSummary(host.settings.submit)}`)
        : note('Settings saved', 'Type READER as SUBMIT METHOD in option 0.6 to use them', 'warning');
    },
  });
}

/**
 * The logon panel of the first FTP SUBMIT in a session. The password shows as asterisks, is
 * handed to `logon` and cleared from the panel: only the caller keeps it, in memory.
 */
export function passwordPanel(host: SubmitPanelHost, ftp: FtpSettings, job: string, logon: (password: string) => Promise<void>): Screen {
  return host.form({
    title: 'FTP LOGON', topic: 'SUBMIT', focus: 'password', secret: ['password'],
    rows: (cols) => [
      ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
      { plain: ` JOB ${job} TO ${ftp.host}`.slice(0, Math.max(10, cols - 1)) },
      ' PASSWORD ===> «password__________________________»',
      { plain: ` USER ID: ${ftp.user}` },
      '',
      ' The password is kept in memory until you leave the editor. It is never saved.',
      ' Press [[ENTER]] to submit, or [[END]] to cancel.',
    ],
    submit: async (form, command) => {
      if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
      const password = form.raw('password');
      form.set('password', '');
      if (!password) return form.fail('password', 'Enter the password', `The password of ${ftp.user} on ${ftp.host}`);
      await logon(password);
    },
  });
}
