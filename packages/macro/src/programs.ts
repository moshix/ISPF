import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, parse } from 'node:path';
import { libraryPath, parseDataSet, pathTarget, type LibraryConfig } from '@ispf/files';
import { detectLanguage, readProgram, type FoundProgram, type ProgramReference } from './clist/engine.ts';

/**
 * Where macros and other programs come from: the REXX folders, then the CLIST folders, each from left
 * to right, and then the programs that belong to the editor. So a user can replace each of those with
 * a file of the same name, and a REXX program comes before a CLIST with its name. The current folder
 * is never searched.
 */

/** A program that belongs to the editor and is not on the disk. */
export interface BuiltInProgram {
  /** Its extension tells the language. */
  readonly path: string;
  readonly text: string;
}

export interface ProgramSources {
  rexxFolders(): readonly string[];
  clistFolders(): readonly string[];
  builtIn(name: string): BuiltInProgram | undefined;
}

/** What names in EXEC start from. */
export interface ProgramPlace {
  readonly cwd: string;
  readonly library: LibraryConfig;
}

const NAME = /^[\w@#$-]{1,64}$/;
/** In the order in which files with the same name in one folder are taken. */
const EXTENSIONS: readonly string[] = ['', '.rexx', '.rex', '.rx', '.exec', '.cmd', '.clist'];

/** A program in a folder, without regard to case. The name can also have the extension. */
async function inFolder(folder: string, name: string): Promise<string | undefined> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const wanted = name.toLowerCase();
  const hits = entries.filter((e) => !e.isDirectory()).map((e) => {
    const { name: member, ext } = parse(e.name);
    const order = EXTENSIONS.indexOf(ext.toLowerCase());
    return { file: e.name, order: e.name.toLowerCase() === wanted ? 0 : member.toLowerCase() === wanted ? order : -1 };
  }).filter((hit) => hit.order >= 0);
  const [first] = hits.sort((a, b) => a.order - b.order || Number(parse(b.file).name === name) - Number(parse(a.file).name === name));
  return first && join(folder, first.file);
}

export class ProgramLibrary {
  constructor(private readonly sources: ProgramSources) {}

  /** The path of a program in the folders of the user. */
  async path(name: string): Promise<string | undefined> {
    if (!NAME.test(name)) return undefined;
    for (const folder of [...this.sources.rexxFolders(), ...this.sources.clistFolders()]) {
      const path = await inFolder(folder, name);
      if (path !== undefined) return path;
    }
    return undefined;
  }

  /** A program by its name alone. Throws an Error with a readable message for a file that cannot be a program. */
  async find(name: string, signal?: AbortSignal): Promise<FoundProgram | undefined> {
    const path = await this.path(name);
    if (path !== undefined) return this.read(path, signal);
    const builtIn = NAME.test(name) ? this.sources.builtIn(name) : undefined;
    return builtIn && { path: builtIn.path, source: builtIn.text.replace(/\r\n?/g, '\n'), language: detectLanguage(builtIn.path, builtIn.text) };
  }

  /** What EXEC, %NAME or a bare name in a CLIST means. */
  async refer({ name, library, explicit }: ProgramReference, { cwd, library: root }: ProgramPlace, signal?: AbortSignal): Promise<FoundProgram | undefined> {
    if (library === undefined) {
      const found = await this.find(name, signal);
      if (found || !explicit) return found;
      // EXEC 'folder/my file.clist', where the extension can be left out.
      const { path } = pathTarget(name, cwd);
      const exact = await stat(path).then((s) => s.isFile(), () => false);
      const file = exact ? path : await inFolder(dirname(path), basename(path));
      return file === undefined ? undefined : this.read(file, signal);
    }
    const dataSet = parseDataSet(`${library}(${name})`);
    // As everywhere in the editor, A.B(C) can be a member of the data set library; a folder with that name comes first.
    for (const folder of [pathTarget(library, cwd).path, ...(dataSet ? [libraryPath(root, dataSet)] : [])]) {
      const path = await inFolder(folder, name);
      if (path !== undefined) return this.read(path, signal);
    }
    return undefined;
  }

  private read(path: string, signal: AbortSignal | undefined): Promise<FoundProgram> {
    return readProgram(path, this.sources.clistFolders(), signal);
  }
}
