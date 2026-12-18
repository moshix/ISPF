import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';

/**
 * A z/OS FTP server with FILETYPE=JES on 127.0.0.1, as far as SUBMIT needs one: multi-line
 * replies, PASV, STOR that submits, LIST in JESINTERFACELEVEL 2 format, RETR of the spool
 * files and DELE. With `system: 'mvs'` it is MVS 3.8 FTPD instead: no SITE, and STOR to a DD.
 */
export interface FakeFtpOptions {
  readonly user?: string;
  readonly password?: string;
  readonly system?: 'zos' | 'mvs';
  /** Statuses that LIST shows one after the other; the last one stays. */
  readonly statuses?: readonly string[];
  /** What the LIST line has after the class, such as RC=0000 or ABEND=S0C4. */
  readonly completion?: string;
  readonly listing?: string;
  readonly tls?: { readonly key: string; readonly cert: string; readonly implicit?: boolean };
  /** Answer nothing to this command, to test the time limit. */
  readonly silentOn?: string;
}

export interface FakeFtp {
  readonly port: number;
  /** Every command line received, as it came. */
  readonly commands: string[];
  /** Data of each STOR. */
  readonly stored: Buffer[];
  readonly deleted: string[];
  close(): Promise<void>;
}

export const JOB_ID = 'JOB01234';

export const SAMPLE_LISTING = [
  '                    J E S 2  J O B  L O G  --  S Y S T E M  S 0 W 1  --',
  '13.32.01 JOB01234 ---- TUESDAY,   17 DEC 2026 ----',
  '13.32.01 JOB01234  IRR010I  USERID IBMUSER  IS ASSIGNED TO THIS JOB.',
  '13.32.01 JOB01234  $HASP373 IEFBR14  STARTED - INIT 1    - CLASS A        - SYS S0W1',
  '13.32.01 JOB01234  IEF142I IEFBR14 STEP1 - STEP WAS EXECUTED - COND CODE 0000',
  '13.32.01 JOB01234  $HASP395 IEFBR14  ENDED - RC=0000',
  '        1 //IEFBR14  JOB (ACCT),\'TEST\',CLASS=A,MSGCLASS=X',
  '        2 //STEP1    EXEC PGM=IEFBR14',
].join('\r\n');

export async function fakeFtp(options: FakeFtpOptions = {}): Promise<FakeFtp> {
  const user = options.user ?? 'IBMUSER';
  const password = options.password ?? 'SECRET99';
  const statuses = options.statuses ?? ['INPUT', 'ACTIVE', 'OUTPUT'];
  const commands: string[] = [];
  const stored: Buffer[] = [];
  const deleted: string[] = [];
  const sockets = new Set<Socket>();
  const servers: Server[] = [];

  const serve = (raw: Socket): void => {
    let control: Socket = raw;
    let buffer = '';
    let named = '';
    let logged = false;
    let protect = false;
    let lists = 0;
    let jes = false;
    let data: Promise<Socket> | undefined;
    const say = (text: string): void => { control.write(`${text}\r\n`); };
    /** Waits for the client of the last PASV; with PROT P the data connection is encrypted after the 1xx reply. */
    const dataSocket = async (): Promise<Socket> => {
      const plain = await data!;
      data = undefined;
      if (!protect || !options.tls) return plain;
      return new TLSSocket(plain, { isServer: true, key: options.tls.key, cert: options.tls.cert });
    };
    const send = async (text: string): Promise<void> => {
      const s = await dataSocket();
      await new Promise<void>((done) => { s.end(text, () => done()); });
      await new Promise<void>((done) => { s.once('close', () => done()); if (s.destroyed) done(); });
    };
    const receive = async (): Promise<Buffer> => {
      const s = await dataSocket();
      const chunks: Buffer[] = [];
      s.on('data', (c: Buffer) => chunks.push(c));
      await new Promise<void>((done) => { s.once('end', () => done()); });
      s.end();
      return Buffer.concat(chunks);
    };
    const handle = async (line: string): Promise<void> => {
      commands.push(line);
      const [verb = '', ...rest] = line.split(' ');
      const arg = rest.join(' ');
      const v = verb.toUpperCase();
      if (options.silentOn === v) return;
      if (v === 'AUTH' && options.tls && !options.tls.implicit) {
        say('234 Security environment established - ready for negotiation');
        const secured = new TLSSocket(control, { isServer: true, key: options.tls.key, cert: options.tls.cert });
        attach(secured);
        control = secured;
        return;
      }
      if (v === 'USER') { named = arg; say(`331 Send password please.`); return; }
      if (v === 'PASS') {
        if (named === user && arg === password) { logged = true; say(`230 ${user} is logged on.  Working directory is "${user}.".`); }
        else say('530 PASS command failed');
        return;
      }
      if (v === 'QUIT') { say('221 Quit command received. Goodbye.'); control.end(); return; }
      if (!logged) { say('530 Not logged in'); return; }
      switch (v) {
        case 'PBSZ': say('200 Protection buffer size accepted'); return;
        case 'PROT': protect = arg.toUpperCase() === 'P'; say('200 Data channel protection level set'); return;
        case 'TYPE': say(`200 Representation type is ${arg === 'A' ? 'Ascii NonPrint' : arg}`); return;
        case 'CWD': say('250 CWD command successful'); return;
        case 'SITE':
          if (options.system === 'mvs') { say('500 Unknown command'); return; }
          if (/FILETYPE=JES/i.test(arg)) jes = true;
          say('200-Some site parameters were accepted\r\n200 SITE command was accepted');
          return;
        case 'PASV': {
          const listener = createServer();
          servers.push(listener);
          data = new Promise((done) => listener.once('connection', (s) => { sockets.add(s); listener.close(); done(s); }));
          await new Promise<void>((done) => listener.listen(0, '127.0.0.1', () => done()));
          const p = (listener.address() as AddressInfo).port;
          // A private address, as z/OS often gives: the client must use the control host.
          say(`227 Entering Passive Mode (10,1,2,3,${p >> 8},${p & 255})`);
          return;
        }
        case 'STOR': {
          if (options.system === 'mvs') {
            if (arg.toUpperCase() !== 'AAINTRDR') { say(`553 ${arg}: Access denied.`); return; }
            say('150 Opening data connection');
            stored.push(await receive());
            say('226 Transfer complete.');
            return;
          }
          if (!jes) { say('550 not JES'); return; }
          say('125 Sending Job to JES internal reader FIXrecfm 80');
          stored.push(await receive());
          say(`250-It is known to JES as ${JOB_ID}\r\n250 Transfer completed successfully.`);
          return;
        }
        case 'LIST': {
          const status = statuses[Math.min(lists++, statuses.length - 1)] ?? 'OUTPUT';
          say('125 List started OK for JESJOBNAME=*, JESSTATUS=ALL and JESOWNER=*');
          const done = status === 'OUTPUT' ? `${options.completion ?? 'RC=0000'} 3 spool files` : '';
          await send(`JOBNAME  JOBID    OWNER    STATUS CLASS\r\nIEFBR14  ${JOB_ID} ${user.padEnd(8)} ${status.padEnd(6)} A        ${done}\r\n`);
          say('250 List completed successfully.');
          return;
        }
        case 'RETR': {
          if (!arg.toUpperCase().startsWith(JOB_ID)) { say(`550 ${arg} not found`); return; }
          say(`125 Sending all SYSOUT data sets for job ${JOB_ID}`);
          await send(`${options.listing ?? SAMPLE_LISTING}\r\n`);
          say('250 Transfer completed successfully.');
          return;
        }
        case 'DELE': deleted.push(arg); say(`250 Cancel successful`); return;
        default: say(`500 unknown command ${v}`);
      }
    };
    let queue = Promise.resolve();
    const attach = (s: Socket): void => {
      s.removeAllListeners('data');
      s.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('latin1');
        for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          queue = queue.then(() => handle(line)).catch(() => undefined);
        }
      });
      s.on('error', () => undefined);
    };
    attach(control);
    say('220-IBM FTP CS V2R4 at S0W1.DAL-EBIS.IHOST.COM, 13:31:58 on 2026-12-17.\r\n220 Connection will close if idle for more than 5 minutes.');
  };

  const server = createServer((s) => {
    sockets.add(s);
    if (options.tls?.implicit) serve(new TLSSocket(s, { isServer: true, key: options.tls.key, cert: options.tls.cert }));
    else serve(s);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  return {
    port: (server.address() as AddressInfo).port, commands, stored, deleted,
    close: async () => {
      for (const s of sockets) s.destroy();
      for (const s of servers) s.close();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** A Hercules socket card reader: it keeps the bytes of each deck and closes when the sender is done. */
export async function fakeReader(onDeck?: (deck: Buffer) => void): Promise<{ readonly port: number; readonly decks: Buffer[]; close(): Promise<void> }> {
  const decks: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    const chunks: Buffer[] = [];
    s.on('data', (c: Buffer) => chunks.push(c));
    s.on('end', () => { const deck = Buffer.concat(chunks); decks.push(deck); s.end(); onDeck?.(deck); });
    s.on('error', () => undefined);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  return {
    port: (server.address() as AddressInfo).port, decks,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((done) => server.close(() => done())); },
  };
}

// ------------------------------------------------- a self-signed certificate

/** DER: a tag, its length and its content. */
function der(tag: number, content: Buffer): Buffer {
  const n = content.length;
  const length = n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
  return Buffer.concat([Buffer.from([tag]), length, content]);
}
const seq = (...items: Buffer[]): Buffer => der(0x30, Buffer.concat(items));
function oid(dotted: string): Buffer {
  const [a = 0, b = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [a * 40 + b];
  for (const n of rest) {
    // Base 128, high bit on all bytes but the last.
    const parts = [n & 127];
    for (let v = n >> 7; v > 0; v >>= 7) parts.unshift((v & 127) | 128);
    bytes.push(...parts);
  }
  return der(0x06, Buffer.from(bytes));
}
const utcTime = (d: Date): Buffer => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-T:]/g, '')}Z`));

/**
 * A self-signed P-256 certificate for localhost and 127.0.0.1, made without the openssl
 * program: the TBSCertificate of RFC 5280 is encoded by hand and signed by node:crypto.
 */
export function selfSigned(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('localhost')))));
  const now = Date.now();
  const serial = randomBytes(8);
  serial[0] = serial[0]! & 0x7f;
  const altNames = seq(oid('2.5.29.17'), der(0x04, seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), algorithm, name,
    seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 86_400_000))), name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(altNames)),
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = seq(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const body = certificate.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '');
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n` };
}
