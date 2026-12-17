/**
 * The part of SEARCH-FOR that reads folders and files. It runs in worker threads.
 *
 * `createKernel` is sent to the threads as source text (see search.ts), because the bundled
 * program, the single-file program and the desktop application have no file that a thread
 * could load. So it must not use anything from outside itself: no imports, no constants of
 * this module, only its arguments and what JavaScript has built in. Types are fine.
 */

/** What to look for in files, in the three forms that the bytes of a file can have. All have the g flag. */
export interface Needle {
  /** For UTF-8 files, whose bytes are searched as if each one were a character. */
  readonly utf8: RegExp;
  readonly latin1: RegExp;
  readonly utf16: RegExp;
}

export interface KernelSetup {
  /** The folder, with a separator at its end. */
  readonly root: string;
  readonly separator: string;
  /** A file is taken when one of these matches its name, or its name without the extension for `stem`. */
  readonly names: readonly { readonly pattern: RegExp; readonly stem: boolean }[];
  /** Files and folders with such a name are left out. */
  readonly exclude: readonly RegExp[];
  /** Without it, the files themselves are the result. */
  readonly find?: Needle;
  /** Lines with this are not shown. */
  readonly hide?: Needle;
  /** Milliseconds; `changedTo` is the first moment that is too late. */
  readonly changedFrom?: number;
  readonly changedTo?: number;
  readonly sizeFrom?: number;
  readonly sizeTo?: number;
  /** Larger files are skipped and counted. */
  readonly sizeLimit?: number;
  /** A part of the work stops when it has so many hits. */
  readonly maxHits: number;
}

export interface SearchHit {
  /** Path from the folder of the search. */
  readonly path: string;
  /** Number of the line, or 0 when the file itself is the hit. */
  readonly line: number;
  /** The line without blanks at its ends; of a very long line, the part with the text. */
  readonly text: string;
  readonly size?: number;
  readonly modified?: number;
}

/** A folder, or with `files` some files of it. The folder is '' or ends with a separator. */
export interface SearchTask {
  readonly folder: string;
  readonly files?: readonly string[];
}

/** What was not searched although nobody asked to leave it out. */
export interface Skipped {
  /** Files over the size limit, or with a line that is too long to keep in memory. */
  large: number;
  /** Files and folders that could not be read. */
  unreadable: number;
  binary: number;
  /** Hidden folders, node_modules and links to folders. */
  folders: number;
}

export interface TaskResult {
  readonly hits: SearchHit[];
  readonly skipped: Skipped;
  /** Lines that were found but have the excluded text. */
  readonly hidden: number;
  /** Number of files that matched the filters. */
  readonly files: number;
  /** Work that is left, in order: it comes after the hits. */
  readonly rest: SearchTask[];
}

export type Kernel = (tasks: readonly SearchTask[], milliseconds: number) => TaskResult[];

export function createKernel(setup: KernelSetup, fs: Pick<typeof import('node:fs'), 'openSync' | 'readSync' | 'closeSync' | 'fstatSync' | 'statSync' | 'readdirSync'>, isUtf8: (bytes: Uint8Array) => boolean): Kernel {
  /** Most files fit into this and are read with one call. Larger ones are searched piece by piece. */
  const PIECE = 256 * 1024;
  /** Pieces end at line ends, so a longer line needs a larger piece, up to this. */
  const MAX_PIECE = 32 * 1024 * 1024;
  /** Files of a large folder are handed out in groups. */
  const GROUP = 100;
  /** Longer lines are cut to this, so that 5000 lines of minified files need little memory. */
  const LONG = 400;
  const { root, separator, names, exclude, find, hide, changedFrom = -Infinity, changedTo = Infinity, sizeFrom = 0, sizeTo = Infinity, sizeLimit = Infinity, maxHits } = setup;
  const needsStat = !find || changedFrom > -Infinity || changedTo < Infinity || sizeFrom > 0 || sizeTo < Infinity;
  const piece = Buffer.allocUnsafeSlow(PIECE);

  let hits: SearchHit[] = [];
  let skipped: Skipped = { large: 0, unreadable: 0, binary: 0, folders: 0 };
  let hidden = 0;
  let files = 0;

  /** Counts what could not be read. A file that has gone in the meantime, or a link to nothing, has no text that could be missed. */
  const failed = (e: unknown, path: string): void => {
    const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
    // Not an error of the system or of the memory: it is a mistake in this program, which must not look like a file.
    if (code === undefined && !(e instanceof RangeError)) throw e;
    // Linux allows names that are not valid UTF-8. They arrive here with this mark in them, and no file has that name.
    const misread = code === 'ENOENT' && path.includes('\ufffd');
    if (misread || (code !== 'ENOENT' && code !== 'ELOOP')) skipped.unreadable++;
  };
  // Patterns are in this form too. The file is always opened by the name that the system gave.
  const excluded = (name: string): boolean => exclude.length > 0 && exclude.some((p) => p.test(name.normalize('NFC')));
  const wanted = (original: string): boolean => {
    if (excluded(original)) return false;
    if (!names.length) return true;
    const name = original.normalize('NFC');
    const dot = name.lastIndexOf('.');
    return names.some((n) => n.pattern.test(name) || (n.stem && dot > 0 && n.pattern.test(name.slice(0, dot))));
  };

  /** Splits a folder into tasks: its files first and then its folders, both by name. */
  function list(folder: string): SearchTask[] {
    const inside: string[] = [];
    const folders: string[] = [];
    try {
      for (const e of fs.readdirSync(root + folder, { withFileTypes: true })) {
        const { name } = e;
        let isFile = e.isFile();
        let isFolder = e.isDirectory();
        if (e.isSymbolicLink() && !excluded(name)) {
          try {
            const target = fs.statSync(root + folder + name);
            isFile = target.isFile();
            // A link to a folder can lead round in circles, so it is not followed.
            if (target.isDirectory()) skipped.folders++;
          } catch (error) {
            failed(error, name);
          }
          isFolder = false;
        }
        if (isFile) {
          if (wanted(name)) inside.push(name);
        } else if (isFolder && !excluded(name)) {
          if (name.startsWith('.') || name === 'node_modules') skipped.folders++;
          else folders.push(name);
        }
      }
    } catch (error) {
      failed(error, folder);
    }
    // The order must not depend on the file system: with it, the hit limit always cuts at the same place.
    inside.sort();
    folders.sort();
    const tasks: SearchTask[] = [];
    for (let i = 0; i < inside.length; i += GROUP) tasks.push({ folder, files: inside.slice(i, i + GROUP) });
    for (const name of folders) tasks.push({ folder: folder + name + separator });
    return tasks;
  }

  function searchFile(path: string): void {
    let fd: number | undefined;
    try {
      if (needsStat) {
        const st = fs.statSync(root + path);
        if (st.size < sizeFrom || st.size > sizeTo || st.mtimeMs < changedFrom || st.mtimeMs >= changedTo) return;
        files++;
        if (!find) { hits.push({ path, line: 0, text: '', size: st.size, modified: st.mtimeMs }); return; }
      } else files++;
      fd = fs.openSync(root + path, 'r');
      if (find) searchText(path, fd, find);
    } catch (error) {
      failed(error, path);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * Searches the bytes of a file without decoding it: only lines that are shown are decoded.
   *
   * The text has the encoding that the editor would find: UTF-16 with a byte order mark,
   * otherwise UTF-8 when the whole file is valid, otherwise Latin-1. UTF-8 is searched as a
   * string with one character for each byte. That is exact, because the bytes of one
   * character never look like another one, and a line feed is never a part of one.
   */
  function searchText(path: string, fd: number, find: Needle, latin1 = false): void {
    const before = hits.length;
    const hiddenBefore = hidden;
    let buffer = piece;
    let filled = 0;
    let position = 0;
    /** Reads until the buffer is full. True at the end of the file. */
    const fill = (): boolean => {
      while (filled < buffer.length) {
        const n = fs.readSync(fd, buffer, filled, buffer.length - filled, position);
        if (!n) return true;
        filled += n;
        position += n;
      }
      return false;
    };
    let end = fill();
    const size = end ? filled : fs.fstatSync(fd).size;
    const utf16 = buffer[0] === 0xff && buffer[1] === 0xfe && filled >= 2 && size % 2 === 0;
    // A zero byte near the start means a binary file.
    if (!utf16 && buffer.subarray(0, Math.min(filled, 4096)).includes(0)) { skipped.binary++; return; }
    if (size > sizeLimit) { skipped.large++; return; }
    const unit = utf16 ? 2 : 1;
    const form = (n: Needle): RegExp => (utf16 ? n.utf16 : latin1 ? n.latin1 : n.utf8);
    // Only for these does the encoding matter before there is a hit.
    const exact = find.utf8 !== find.latin1 || (hide !== undefined && hide.utf8 !== hide.latin1);
    const whole = end;
    /** Starts over with the other encoding. */
    const again = (): void => {
      hits.length = before;
      hidden = hiddenBefore;
      searchText(path, fd, find, true);
    };
    /** Lines before this piece. */
    let lines = 0;

    for (;;) {
      let cut = filled;
      if (!end) {
        if (utf16) {
          cut = filled - (filled % 2);
          while (cut > 0 && (buffer[cut - 2] !== 10 || buffer[cut - 1] !== 0)) cut -= 2;
        } else cut = buffer.lastIndexOf(10, filled - 1) + 1;
        if (cut === 0) {
          if (buffer.length >= MAX_PIECE) {
            // The last line of a file can fill the buffer exactly.
            if (fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, position)) { skipped.large++; return; }
            end = true;
            continue;
          }
          const larger = Buffer.allocUnsafeSlow(buffer.length * 2);
          buffer.copy(larger, 0, 0, filled);
          buffer = larger;
          end = fill();
          continue;
        }
      }
      // One wrong byte anywhere makes the whole file Latin-1. Files that fit into one piece
      // and have no hit do not need the check when the text is plain ASCII.
      let checked = utf16 || latin1;
      const invalid = (): boolean => {
        if (checked) return false;
        checked = true;
        return !isUtf8(buffer.subarray(0, cut));
      };
      if ((exact || !whole) && invalid()) { again(); return; }

      const text = utf16 ? buffer.toString('utf16le', 0, cut) : buffer.toString('latin1', 0, cut);
      const re = form(find);
      let counted = 0;
      let eol = '\n';
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (invalid()) { again(); return; }
        // A lone CR ends a line only in files that have no LF at all. Such a file is always one piece.
        if (eol === '\n' && lines === 0 && counted === 0 && end && !text.includes('\n')) eol = '\r';
        const from = text.lastIndexOf(eol, m.index) + 1;
        let to = text.indexOf(eol, m.index);
        if (to < 0) to = text.length;
        for (let i = text.indexOf(eol, counted); i >= 0 && i < from; i = text.indexOf(eol, i + 1)) { lines++; counted = i + 1; }
        re.lastIndex = to;
        if (hide) {
          const not = form(hide);
          not.lastIndex = 0;
          if (not.test(text.slice(from, to))) { hidden++; continue; }
        }
        // Copied out of the buffer, because a part of `text` would keep all of it in memory.
        let first = from;
        let last = to;
        if (to - from > LONG) {
          if (m.index - from > 100) first = m.index - 20;
          last = Math.min(to, first + LONG);
          // Both cuts move to the start of a character.
          const middle = (i: number): boolean => i > from && i < to && (utf16 ? (text.charCodeAt(i) & 0xfc00) === 0xdc00 : !latin1 && (text.charCodeAt(i) & 0xc0) === 0x80);
          while (middle(first)) first--;
          while (middle(last)) last++;
        }
        const shown = buffer.toString(utf16 ? 'utf16le' : latin1 ? 'latin1' : 'utf8', first * unit, last * unit).trim();
        hits.push({ path, line: lines + 1, text: first > from ? `...${shown}` : shown });
        if (hits.length >= maxHits) return;
      }
      if (end) return;
      for (let i = text.indexOf('\n', counted); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
      buffer.copyWithin(0, cut, filled);
      filled -= cut;
      end = fill();
    }
  }

  return (tasks, milliseconds) => {
    const deadline = performance.now() + milliseconds;
    return tasks.map((task) => {
      hits = [];
      skipped = { large: 0, unreadable: 0, binary: 0, folders: 0 };
      hidden = 0;
      files = 0;
      // The next task is the last one of this list.
      const open: SearchTask[] = [task];
      while (open.length && hits.length < maxHits && performance.now() < deadline) {
        const next = open.pop()!;
        if (!next.files) {
          // One by one: a call takes only so many arguments, and a folder can have more folders than that.
          for (const inside of list(next.folder).reverse()) open.push(inside);
          continue;
        }
        let i = 0;
        while (i < next.files.length && hits.length < maxHits && performance.now() < deadline) searchFile(next.folder + next.files[i++]!);
        if (i < next.files.length) open.push({ folder: next.folder, files: next.files.slice(i) });
      }
      // What comes after enough hits would not be shown.
      return { hits, skipped, hidden, files, rest: hits.length < maxHits ? open.reverse() : [] };
    });
  };
}
