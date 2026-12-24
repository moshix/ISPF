// The files that belong to the program, such as the primary option menu and the rolodex, for the
// bundles. Their texts go into the program itself, so that it needs no other files on the computer.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** For `define` of esbuild. A file that is missing, empty or not UTF-8 stops the build. */
export function builtInFiles() {
  const list = JSON.parse(readFileSync(join(root, 'packages', 'panels', 'builtinfiles.json'), 'utf8'));
  const texts = Object.values(list).flat().map((path) => {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(root, path)));
    if (!text.trim()) throw new Error(`${path} is empty`);
    return [path, text];
  });
  return { ISPF_FILES: JSON.stringify(Object.fromEntries(texts)) };
}
