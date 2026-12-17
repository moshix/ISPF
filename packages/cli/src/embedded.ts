import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRawAsset, isSea } from 'node:sea';

/** The names under which scripts/standalone.mjs stores the helpers in the program. */
const HELPERS = ['ispf-rexx', 'ispf-pty'] as const;

function sameContent(path: string, content: Buffer): boolean {
  try {
    return readFileSync(path).equals(content);
  } catch {
    return false;
  }
}

/**
 * Writes the helpers below `folder` and returns the path of the REXX helper; the other
 * one lies beside it. The system can only run a program that is a file of its own.
 *
 * The folder name comes from the contents. Another version of the editor, which may be
 * running, therefore has its own copies and never sees its helpers change.
 */
export function writeHelpers(folder: string, helpers: ReadonlyMap<string, Buffer>): string {
  const hash = createHash('sha256');
  for (const [name, content] of helpers) hash.update(`${name}:${content.length}:`).update(content);
  const target = join(folder, 'helpers', hash.digest('hex').slice(0, 16));
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const [name, content] of helpers) {
    const path = join(target, name);
    // A copy that was cut short or changed is replaced.
    if (sameContent(path, content)) continue;
    // Two editors can start at once. Renaming shows each of them only a complete file.
    const temp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, content, { mode: 0o700 });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
  return join(target, HELPERS[0]);
}

/** The REXX helper carried inside the single-file program, or undefined when running from ispf.mjs. */
export function embeddedHelper(folder: string): string | undefined {
  if (!isSea()) return undefined;
  return writeHelpers(folder, new Map(HELPERS.map((name) => [name, Buffer.from(getRawAsset(name))])));
}
