import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { messageMember, parseMessages, type DialogMessage } from '@ispf/macro';
import list from '../builtinfiles.json';

/**
 * Files that belong to the program: the primary option menu, and the programs, panels and messages
 * of its examples. builtinfiles.json lists them for this file and for the build. They are never
 * written to the disk. Whoever looks for a program, a panel or a message looks in the folders of the
 * user first, and only then here. So a user can replace each of them with a file of the same name.
 */

/** The bundle scripts put the texts here, by path: see scripts/builtinfiles.mjs. Not defined when the program runs from its sources. */
declare const ISPF_FILES: Readonly<Record<string, string>> | undefined;

export type BuiltInKind = keyof typeof list;

export interface BuiltInFile {
  /** For messages to the user, such as "rolodex.clist (built-in)". Its extension comes from the file, but it is no path. */
  readonly title: string;
  /** The path in the project. Its extension tells what kind of program it is. */
  readonly path: string;
  readonly text: string;
}

/** The text of a file, by its path in the project. */
export function builtInText(path: string): string {
  if (typeof ISPF_FILES === 'undefined') return readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
  // In a bundle the path means nothing on this computer, so the disk is never tried.
  const text = Object.hasOwn(ISPF_FILES, path) ? ISPF_FILES[path] : undefined;
  if (text === undefined) throw new Error(`${path} is missing in this program: it was not built completely`);
  return text;
}

/** The file with this name, without its extension and without regard to case. */
export function findBuiltIn(kind: BuiltInKind, name: string): BuiltInFile | undefined {
  const path = list[kind].find((p) => posix.parse(p).name.toLowerCase() === name.toLowerCase());
  return path === undefined ? undefined : { title: `${posix.basename(path)} (built-in)`, path, text: builtInText(path) };
}

/** The message with this id. */
export function builtInMessage(id: string): DialogMessage | undefined {
  const file = findBuiltIn('messages', messageMember(id));
  return file && parseMessages(file.text).get(id.toUpperCase());
}
