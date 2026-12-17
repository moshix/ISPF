import { readFile, readdir } from 'node:fs/promises';
import { join, parse } from 'node:path';

/**
 * Message definitions as in the ISPF Dialog Developer's Guide, chapter 8 "Defining messages":
 *
 *   EMPX210   'INVALID TYPE OF CHANGE' .HELP=PERSO33   .ALARM=YES
 *   'TYPE OF CHANGE MUST BE NEW, UPDATE, OR DELETE.'
 *
 * The first line has the id, an optional short message and keywords; the long message follows,
 * on more lines when a line ends with a plus sign. A file holds the messages whose ids start with
 * its name: the id cut after the second digit, so EMPX214 is in the file EMPX21.
 */
export interface DialogMessage {
  readonly id: string;
  readonly short: string;
  readonly long: string;
  readonly alarm: boolean;
  /** .TYPE: NOTIFY, WARNING, ACTION or CRITICAL; empty when not given. */
  readonly type: string;
}

/** A shown message, with variables already substituted. */
export interface ShownMessage {
  readonly short: string;
  readonly long: string;
  readonly alarm: boolean;
  readonly severity: 'info' | 'warning' | 'error';
}

/** Prefix of one to five letters, three digits and an optional letter, in at most eight characters. */
const MESSAGE_ID = /^(?=.{4,8}$)[A-Z#$@]{1,5}\d{3}[A-Z#$@]?$/i;
const EXTENSIONS = ['', '.msg', '.msgs', '.txt'];

export function isMessageId(id: string): boolean {
  return MESSAGE_ID.test(id);
}

/** The file of a message: its id cut after the second digit, G015 is in G01. */
export function messageMember(id: string): string {
  const m = /^([A-Z#$@]+\d\d)/i.exec(id);
  return (m?.[1] ?? id).toUpperCase();
}

/** Reads a quoted string at `at`, where '' stands for one quote. Undefined when it has no end. */
function quoted(text: string, at: number): { value: string; end: number } | undefined {
  let value = '';
  for (let i = at + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch !== "'") { value += ch; continue; }
    if (text.charAt(i + 1) === "'") { value += "'"; i++; continue; }
    return { value, end: i + 1 };
  }
  return undefined;
}

/** All messages of one message file, by id in upper case. Lines that are not messages are skipped. */
export function parseMessages(text: string): Map<string, DialogMessage> {
  const out = new Map<string, DialogMessage>();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*(\S+)\s*(.*)$/.exec(lines[i] ?? '');
    if (!head || !isMessageId(head[1]!)) continue;
    const id = head[1]!.toUpperCase();
    let rest = head[2] ?? '';
    let short = '';
    if (rest.startsWith("'")) {
      const q = quoted(rest, 0);
      if (q) { short = q.value; rest = rest.slice(q.end); }
    }
    const keyword = (names: string): string => new RegExp(`\\.(?:${names})\\s*=\\s*(\\w+)`, 'i').exec(rest)?.[1]?.toUpperCase() ?? '';
    const type = { N: 'NOTIFY', W: 'WARNING', A: 'ACTION', C: 'CRITICAL' }[keyword('TYPE|T').charAt(0)] ?? '';
    const alarm = keyword('ALARM|A').startsWith('Y') || type === 'WARNING' || type === 'ACTION' || type === 'CRITICAL';
    // The long message: one or more quoted parts; a plus sign after a part continues on the next line.
    let long = '';
    for (i++; i < lines.length; i++) {
      const line = (lines[i] ?? '').trim();
      let more = false;
      if (line.startsWith("'")) {
        const q = quoted(line, 0);
        long += q ? q.value : line.slice(1);
        more = !!q && /^\s*\+\s*$/.test(line.slice(q.end));
      } else long += line;
      if (!more) break;
    }
    out.set(id, { id, short, long, alarm, type });
  }
  return out;
}

/** Names of the variables in a text: &NAME, where && is an ampersand. */
export function variableNames(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/&&|&([A-Za-z#$@][\w#$@]{0,7})/g)) if (m[1]) names.add(m[1].toUpperCase());
  return [...names];
}

/** Replaces &NAME and &NAME. by the values of the variables; && is one ampersand. */
export function substitute(text: string, get: (name: string) => string | undefined): string {
  return text.replace(/&&|&([A-Za-z#$@][\w#$@]{0,7})\.?/g, (all, name: string | undefined) => (name ? (get(name.toUpperCase()) ?? '').trimEnd() : '&'));
}

/** The file with this name in one of the folders, without regard to case, with or without an extension. */
export async function findDialogFile(folders: readonly string[], name: string, extensions: readonly string[]): Promise<string | undefined> {
  if (!/^[\w#$@-]{1,64}$/.test(name)) return undefined;
  for (const folder of folders) {
    const files = await readdir(folder).catch((): string[] => []);
    const hit = files.find((f) => extensions.includes(parse(f).ext.toLowerCase()) && parse(f).name.toLowerCase() === name.toLowerCase())
      ?? files.find((f) => f.toLowerCase() === name.toLowerCase());
    if (hit) return join(folder, hit);
  }
  return undefined;
}

/** The message with this id from the msgs folder of each panel folder. */
export async function findMessage(panelFolders: readonly string[], id: string): Promise<DialogMessage | undefined> {
  if (!isMessageId(id)) return undefined;
  const path = await findDialogFile(panelFolders.map((f) => join(f, 'msgs')), messageMember(id), EXTENSIONS);
  if (!path) return undefined;
  const text = await readFile(path, 'utf8').catch(() => '');
  return parseMessages(text).get(id.toUpperCase());
}

/** A message as it is shown: with its variables, and the long message when there is no short one. */
export function showMessage(m: DialogMessage, get: (name: string) => string | undefined): ShownMessage {
  const long = substitute(m.long, get);
  const short = substitute(m.short, get);
  const severity = m.type === 'ACTION' || m.type === 'CRITICAL' ? 'error' : m.type === 'WARNING' ? 'warning' : m.alarm ? 'error' : 'info';
  return { short: short || long, long: long || short, alarm: m.alarm, severity };
}
