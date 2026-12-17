import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CommandError, EditSession, closeSession, keepEnd, type EditHost, type InputEvent, type Message, type ScreenFrame } from '@ispf/core';
import { encode, loadFile, sameFile, saveFile, showTime, type Fingerprint, type FoundRecovery, type LoadedFile, type StateStore, type Target } from '@ispf/files';
import type { OpenOptions } from './contract.ts';
import type { Navigator, Screen } from './screen.ts';

/** Application services that edit sessions share. */
export interface EditServices {
  readonly state: StateStore;
  readonly nav: Navigator;
  /** Finds the file for COPY, CREATE and REPLACE: a member of the same library, or a path. */
  locate(name: string, near: Target): Promise<Target>;
  readonly clipboards: Map<string, readonly string[]>;
  /** Text that PASTE with DELETE has used up, although the system clipboard still holds it. */
  consumed: string | undefined;
  /** Fails when another panel edits this file. */
  inUse(path: string, except?: EditScreen): Promise<void>;
  clipboardRead(): Promise<string | undefined>;
  clipboardWrite(text: string): Promise<void>;
  runMacro(s: EditSession, name: string, args: string): Promise<number | undefined>;
  closed(screen: EditScreen): Promise<void>;
  /** Shows the panel that asks about unsaved changes. `jump` is where the user wanted to go. */
  confirmLeave(screen: EditScreen, jump: string | undefined): void;
}

const RECOVERY_DELAY_MS = 1500;

/** The editor panel: an edit session together with its file. */
export class EditScreen implements Screen {
  readonly topic = 'EDIT';
  readonly session: EditSession;
  private print: Fingerprint | undefined;
  private timer: NodeJS.Timeout | undefined;
  private journaled = -1;
  private found: FoundRecovery[] = [];
  /** RECOVER DELETE was refused once, because the data seems to be in use. */
  private deleteAnyway = false;
  /** Recovery file whose text is loaded but not yet stored anywhere else. */
  private dropAfterSave: string | undefined;
  /** Where the user wanted to go when END was entered through =x. */
  jump: string | undefined;

  private constructor(readonly target: Target, private readonly file: LoadedFile, private readonly services: EditServices, browse: boolean, profile?: string) {
    const { settings } = services.state;
    this.print = file.print;
    this.session = new EditSession(target.name, profile || target.type, file.lines, this.host(), { enterMode: settings.enterMode, pad: settings.pad, delimiter: settings.delimiter }, browse);
    this.session.setInsertDefault(settings.insertMode);
  }

  get heading(): string {
    const { name } = this.target;
    // The end of a long path tells more than its start.
    return `${this.session.readOnly ? 'BROWSE' : 'EDIT'} - ${keepEnd(name, 50)}`;
  }

  get message(): Message | undefined {
    return this.session.message;
  }
  set message(m: Message | undefined) {
    this.session.message = m;
  }

  static async open(target: Target, services: EditServices, options: OpenOptions & { source?: string; profile?: string; macro?: string; rows: number; cols: number }): Promise<EditScreen> {
    const loaded = await loadFile(options.source ?? target.path);
    // A member read from a later group is saved as a new file in the first group.
    const file = options.source && options.source !== target.path ? { lines: loaded.lines, format: loaded.format } : loaded;
    if (options.browse && !loaded.print) throw new CommandError('File not found', `${target.path} does not exist`);
    const screen = new EditScreen(target, file, services, !!options.browse, options.profile);
    const s = screen.session;
    s.resize(options.rows, options.cols);
    s.fillEmpty();
    if (file.format.encoding === 'latin1') s.setMessage('Not UTF-8: read as Latin-1', 'The file is not valid UTF-8. It is edited and saved as Latin-1, byte for byte.', 'warning');
    if (!options.browse) {
      const macro = options.macro || (s.profile.imacro && options.macro !== 'NONE' ? s.profile.imacro : '');
      if (macro && macro !== 'NONE') await s.execute(`%${macro}`);
      // After the macro, whose own messages would hide this one.
      screen.found = services.state.findRecovery(target.path);
      if (!s.closed) await screen.offerRecovery();
    }
    if (options.line) screen.goTo(options.line, options.col);
    return screen;
  }

  /** Shows a line and column, both counted from 1. */
  goTo(line: number, col = 1): void {
    const s = this.session;
    const i = s.store.dataAt(Math.min(line, s.store.dataCount));
    if (i >= 0) s.show(i, Math.max(0, col - 1));
  }

  private async offerRecovery(): Promise<void> {
    const [first] = this.found;
    if (!first) return;
    const when = new Date(first.saved);
    const file = await stat(this.target.path).catch(() => undefined);
    const more = this.found.length > 1 ? ` (${this.found.length} versions)` : '';
    if (first.alive) this.session.setMessage('File may be in use', `Another editor (process ${first.pid}) has unsaved changes of this file. Saving here can conflict.`, 'warning');
    else if (file && file.mtime > when) this.session.setMessage('Old recovery data found', `OLDER than the file: ${showTime(when).replace(/ +/, ' ')}${more}. RECOVER or RECOVER DELETE`, 'warning');
    else this.session.setMessage('Recovery data found', `Unsaved changes of ${showTime(when).replace(/ +/, ' ')}${more}. RECOVER or RECOVER DELETE`, 'warning');
    this.session.showLong = true;
  }

  /** A read-only panel with text that does not come from a file. */
  static text(name: string, lines: readonly string[], services: EditServices): EditScreen {
    const target: Target = { path: '', name, type: 'OUTPUT' };
    const file: LoadedFile = { lines: lines.map((text) => ({ text })), format: { encoding: 'utf8', bom: false, eol: '\n', finalEol: true } };
    return new EditScreen(target, file, services, true);
  }

  private host(): EditHost {
    const { services, target } = this;
    const { state, clipboards } = services;
    return {
      save: async (s) => {
        const bytes = encode(s.dataLines().map((l) => (l.eol === undefined ? { text: l.text } : { text: l.text, eol: l.eol })), this.file.format);
        if (!this.print) await mkdir(dirname(target.path), { recursive: true });
        this.print = await saveFile(target.path, bytes, this.print, s.forceSave);
        clearTimeout(this.timer);
        this.timer = undefined;
        state.clearRecovery(target.path);
        if (this.dropAfterSave) state.dropRecovery(this.dropAfterSave);
        this.dropAfterSave = undefined;
      },
      readText: async (name) => {
        const t = await services.locate(name, target);
        const f = await loadFile(t.path);
        if (!f.print) throw new CommandError('File not found', `${t.path} does not exist`);
        return f.lines.map((l) => l.text);
      },
      writeText: async (name, lines, mode) => {
        const t = await services.locate(name, target);
        if (target.path && (await sameFile(t.path, target.path))) throw new CommandError('File is being edited', 'Use SAVE to write the file that you are editing');
        await services.inUse(t.path, this);
        const old = await loadFile(t.path);
        if (mode === 'create' && old.print) throw new CommandError('Already exists', `${t.path} already exists; use REPLACE to overwrite it`, 8);
        await mkdir(dirname(t.path), { recursive: true });
        await saveFile(t.path, encode(lines.map((text) => ({ text })), old.print ? { ...old.format, finalEol: true } : { ...this.file.format, finalEol: true }), old.print);
      },
      clipboardWrite: async (name, lines) => {
        if (name === 'DEFAULT') services.consumed = lines.length ? undefined : ((await services.clipboardRead())?.replace(/\r\n?/g, '\n') ?? undefined);
        clipboards.set(name, lines);
        // The default clipboard is also the system clipboard.
        if (name === 'DEFAULT' && lines.length) await services.clipboardWrite(lines.join('\n')).catch(() => this.session.setMessage('System clipboard not set', 'Only this editor has the text; other programs cannot paste it', 'warning'));
      },
      clipboardRead: async (name) => {
        const own = clipboards.get(name);
        if (name !== 'DEFAULT') return own;
        const system = (await services.clipboardRead())?.replace(/\r\n?/g, '\n');
        if (!system || system === own?.join('\n') || system === services.consumed) return own;
        return system.replace(/\n$/, '').split('\n');
      },
      clipboardList: () => [...clipboards].filter(([, l]) => l.length).map(([n, l]) => `${n} (${l.length})`),
      runMacro: (s, name, args) => services.runMacro(s, name, args),
      command: (_s, verb, args) => this.command(verb, args),
      confirmLeave: () => {
        if (!state.settings.confirmLeave) return false;
        services.confirmLeave(this, this.jump);
        return true;
      },
      loadProfile: (name) => state.loadProfile(name),
      saveProfile: (p) => {
        if (!target.path) return;
        // A full disk must not keep the user from leaving the editor.
        try { state.saveProfile(p); } catch { this.session.setMessage('Profile not saved', 'The settings folder cannot be written', 'warning'); }
      },
    };
  }

  /** Commands that belong to the application and not to the edit session. */
  private async command(verb: string, args: string): Promise<number | undefined> {
    if (verb.startsWith('=') || verb === 'RETURN') {
      this.jump = verb === 'RETURN' ? 'RETURN' : verb;
      const rc = await this.session.execute('END');
      if (!this.session.closed) this.jump = undefined;
      return rc;
    }
    if (['THEME', 'KEYS', 'SPLIT', 'SWAP', 'START'].includes(verb)) { await this.services.nav.command(`${verb} ${args}`.trim()); return 0; }
    if (verb === 'RECOVER') {
      const found = this.found.shift();
      if (!found) throw new CommandError('No recovery data', 'There are no unsaved changes from an earlier session');
      const left = this.found.length ? `; ${this.found.length} older version(s) remain` : '';
      if (args.toUpperCase() === 'DELETE') {
        if (found.alive && !this.deleteAnyway) {
          this.found.unshift(found);
          this.deleteAnyway = true;
          throw new CommandError('File may be in use', 'Its editor seems to be running. Enter RECOVER DELETE again to delete the data anyway');
        }
        this.services.state.dropRecovery(found.file);
        this.session.setMessage('Recovery data deleted', `Recovery data deleted${left}`);
        return 0;
      }
      const { store } = this.session;
      store.replaceAll(found.lines.map((t) => store.make(t)));
      this.session.setMessage('Changes recovered', `SAVE keeps the recovered text; UNDO goes back to the saved file${left}`);
      if (found.alive) return 0;
      // The old copy goes only when the text is safe in a new one, or saved.
      if (this.session.profile.recovery && this.flushRecovery()) this.services.state.dropRecovery(found.file);
      else this.dropAfterSave = found.file;
      return 0;
    }
    return undefined;
  }

  render(rows: number, cols: number): ScreenFrame {
    this.session.resize(rows, cols);
    return this.session.render();
  }

  async handle(event: InputEvent): Promise<void> {
    const { nav } = this.services;
    if (event.type === 'function' && nav.keyCommand(event.number) === 'HELP' && !this.session.message) {
      await nav.command('HELP');
      return;
    }
    await this.session.handle(event, nav.keyCommand);
    if (this.session.closed) { await this.finish(); return; }
    this.scheduleRecovery();
  }

  private async finish(): Promise<void> {
    clearTimeout(this.timer);
    if (this.target.path && !this.session.readOnly) this.services.state.clearRecovery(this.target.path);
    await this.services.closed(this);
  }

  /** Leaves with or without saving, and then goes where the user wanted to go. When saving fails the session stays. */
  async leave(save: boolean, jump: string | undefined): Promise<void> {
    try {
      if (save) await this.session.save();
    } catch (e) {
      this.session.report(e);
      return;
    }
    closeSession(this.session, save ? 'saved' : 'cancelled');
    this.jump = jump;
    await this.finish();
  }

  get dirty(): boolean {
    return !this.session.readOnly && this.session.isDirty();
  }

  private scheduleRecovery(): void {
    const s = this.session;
    if (s.readOnly || !s.profile.recovery || s.store.version === this.journaled || this.timer) return;
    // A running timer is not started again: steady typing would put the copy off for ever.
    this.timer = setTimeout(() => this.flushRecovery(), RECOVERY_DELAY_MS);
    this.timer.unref();
  }

  /** True when recovery data for the current text is on disk. */
  flushRecovery(): boolean {
    clearTimeout(this.timer);
    this.timer = undefined;
    const s = this.session;
    if (s.closed || s.readOnly || !s.profile.recovery) return false;
    if (s.store.version === this.journaled) return true;
    try {
      if (s.isDirty()) this.services.state.writeRecovery(this.target.path, s.dataLines().map((l) => l.text));
      else this.services.state.clearRecovery(this.target.path);
      this.journaled = s.store.version;
      return true;
    } catch {
      s.setMessage('Recovery data not written', 'The recovery file could not be written. Use SAVE to keep your changes.', 'warning');
      return false;
    }
  }
}
