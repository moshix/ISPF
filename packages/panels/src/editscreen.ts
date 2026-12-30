import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CommandError, EditSession, PICK, closeSession, keepEnd, type EditHost, type EditLine, type InputEvent, type LineChange, type Message, type ScreenFrame } from '@ispf/core';
import { encode, loadFile, sameFile, saveFile, showTime, type Fingerprint, type FoundRecovery, type JobLine, type LoadedFile, type StateStore, type Target } from '@ispf/files';
import type { MacroOrigin } from '@ispf/macro';
import { countLines, planEdits, planPicked, type AiEdit } from './aiedits.ts';
import { countOf, differences, partsOf, sameSelection, selectionText, type AiScope, type AiSelection } from './aiselection.ts';
import { holdsKey } from './aistore.ts';
import type { OpenOptions } from './contract.ts';
import type { CursorPlace, Navigator, Screen } from './screen.ts';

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
  inUse(path: string, except?: EditScreen, readOnlyToo?: boolean): Promise<void>;
  /** Fails with RC 12 when a CLIST, or a program that one called, works in this screen and must not change the file. */
  protect(screen: EditScreen, path: string): Promise<void>;
  clipboardRead(): Promise<string | undefined>;
  clipboardWrite(text: string): Promise<void>;
  /** `origin` is there for the initial macro of a file that another macro opened. */
  runMacro(screen: EditScreen, name: string, args: string, origin?: MacroOrigin): Promise<number | undefined>;
  closed(screen: EditScreen): Promise<void>;
  /** Shows the panel that asks about unsaved changes. `jump` is where the user wanted to go. */
  confirmLeave(screen: EditScreen, jump: string | undefined): void;
  /** Opens the AI panel of the file and sends the question, if there is one. With `check` the user must press Enter there first. */
  openAi(screen: EditScreen, question: string, check: boolean): Promise<void>;
  /** EDIT, VIEW or BROWSE in an edit session. In a macro it resolves when the user has left the files it opened. */
  nested(screen: EditScreen, verb: 'EDIT' | 'VIEW' | 'BROWSE', operand: string): Promise<number>;
  /** SUBMIT: sends the lines to the host that option 0.6 names. */
  submit(screen: EditScreen, lines: readonly JobLine[]): Promise<number>;
  /** When the user made an input, on the clock of performance.now(). */
  arrival(event: InputEvent): number;
  /** True when the window showed this screen at the same place as now when the user made an input. */
  wasShown(screen: EditScreen, event: InputEvent): boolean;
}

/** Opens the file that belongs to a line of a text panel, for editing or only to look at it. */
export type Opener = (index: number, browse: boolean) => Promise<void>;

const RECOVERY_DELAY_MS = 1500;

/** The lines at the moment when a frame was drawn. */
interface Drawn {
  readonly at: number;
  readonly lines: readonly EditLine[];
  /** The line in each row of the window. */
  readonly rows: readonly number[];
  /** The line commands that pick lines, as the frame showed them. */
  readonly picks: string;
}

/** True when the same rows are there, with the same text. Labels, colors and the like do not count. */
const sameRows = (a: readonly EditLine[] | undefined, b: readonly EditLine[]): boolean =>
  a === b || (a?.length === b.length && b.every((l, i) => { const m = a[i]; return m === l || (m?.id === l.id && m.text === l.text && m.kind === l.kind && !!m.excluded === !!l.excluded); }));

const sameIds = (a: readonly number[] | undefined, b: readonly number[]): boolean => a?.length === b.length && b.every((id, i) => a[i] === id);

/** The editor panel: an edit session together with its file. */
export class EditScreen implements Screen {
  readonly topic = 'EDIT';
  readonly session: EditSession;
  private print: Fingerprint | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** No command of the entered line has run yet. */
  private firstCommand = true;
  /** A line command that picks lines was on the screen when the line was entered. */
  private pickShown = false;
  /** The picked lines before the first command of the line; undefined when that is not clear. */
  private pickedBefore: string | undefined;
  /**
   * The picked lines as the user last saw them: when they were picked, in the AI panel, or when
   * a proposal was taken. Only these are sent without another look, whatever the editor did to
   * the selection since then. This does not rely on the rules for which lines join or leave it.
   */
  private checked: { readonly mark: number; readonly texts: ReadonlyMap<number, string> } | undefined;
  /** The lines that were on the screen when the user pressed the key that is being handled, when it can pick lines. */
  private seen: readonly EditLine[] | undefined;
  /** What was drawn since the last key arrived, and the frame before that. Keys can be typed ahead, for another frame than the newest. */
  private frames: Drawn[] = [];
  /** P was typed next to the line that the user saw there. */
  private aimed = true;
  /** Lines that the user typed with CAPS ON. Enter changes them to upper case, which is nothing new to look at. */
  private upper: ReadonlySet<number> = new Set();
  /** Number of the newest selection before the event that is being handled. */
  private markBefore = 0;
  /** A macro ran for the event that is being handled. */
  private macroRan = false;
  private journaled = -1;
  private found: FoundRecovery[] = [];
  /** RECOVER DELETE was refused once, because the data seems to be in use. */
  private deleteAnyway = false;
  /** Recovery file whose text is loaded but not yet stored anywhere else. */
  private dropAfterSave: string | undefined;
  /** Where the user wanted to go when END was entered through =x. */
  jump: string | undefined;
  /** While the initial macro runs: the macro whose EDIT opened this file. */
  private origin: MacroOrigin | undefined;
  /** Opens the file of a line of a text panel. */
  private opener: Opener | undefined;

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

  static async open(target: Target, services: EditServices, options: OpenOptions & { source?: string; profile?: string; macro?: string; origin?: MacroOrigin; rows: number; cols: number }): Promise<EditScreen> {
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
      if (macro && macro !== 'NONE') {
        screen.origin = options.origin;
        try { await s.execute(`%${macro}`); } finally { screen.origin = undefined; }
      }
      // After the macro, whose own messages would hide this one.
      screen.found = services.state.findRecovery(target.path);
      if (!s.closed) await screen.offerRecovery();
    }
    if (options.line) screen.goTo(options.line, options.col);
    return screen;
  }

  /** Shows and highlights a line, and puts the cursor on its column, both counted from 1. */
  goTo(line: number, col = 1): void {
    const s = this.session;
    const i = s.store.dataAt(Math.min(line, s.store.dataCount));
    if (i >= 0) s.arriveAt(i, Math.max(0, col - 1));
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

  /**
   * A read-only panel with text that does not come from a file. The type chooses the profile
   * and the colors. With `open`, EDIT, VIEW and BROWSE without a name open the file that
   * belongs to the line of the cursor, or to the top line when the cursor is on the command line.
   */
  static text(name: string, lines: readonly string[], services: EditServices, options: { type?: string; open?: Opener } = {}): EditScreen {
    const target: Target = { path: '', name, type: options.type ?? 'OUTPUT' };
    const file: LoadedFile = { lines: lines.map((text) => ({ text })), format: { encoding: 'utf8', bom: false, eol: '\n', finalEol: true } };
    const screen = new EditScreen(target, file, services, true);
    screen.opener = options.open;
    return screen;
  }

  /** The index of the data line with the cursor, or of the first one on the screen. */
  private cursorLine(): number {
    const s = this.session;
    const lines = s.dataLines();
    const { zone, id } = s.cursor;
    const at = zone === 'text' || zone === 'lc' ? lines.findIndex((l) => l.id === id) : -1;
    if (at >= 0) return at;
    const top = s.store.at(Math.max(0, s.top));
    return Math.max(0, top ? lines.findIndex((l) => l.id === top.id) : 0);
  }

  private host(): EditHost {
    const { services, target } = this;
    const { state, clipboards } = services;
    return {
      save: async (s) => {
        const bytes = encode(s.dataLines().map((l) => (l.eol === undefined ? { text: l.text } : { text: l.text, eol: l.eol })), this.file.format);
        await services.protect(this, target.path);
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
        await services.protect(this, t.path);
        await services.inUse(t.path, this);
        const old = await loadFile(t.path);
        if (mode === 'create' && old.print) throw new CommandError('Already exists', `${t.path} already exists; use REPLACE to overwrite it`, 8);
        await mkdir(dirname(t.path), { recursive: true });
        await saveFile(t.path, encode(lines.map((text) => ({ text })), old.print ? { ...old.format, finalEol: true } : { ...this.file.format, finalEol: true }), old.print);
      },
      checkMove: async (name) => services.protect(this, (await services.locate(name, target)).path),
      deleteText: async (name, lines) => {
        const t = await services.locate(name, target);
        await services.protect(this, t.path);
        if (target.path && (await sameFile(t.path, target.path))) throw new CommandError('File is being edited', 'MOVE does not delete the file that you are editing');
        // A file that is only shown in VIEW or BROWSE must not disappear under it either.
        await services.inUse(t.path, this, true);
        const now = await loadFile(t.path);
        if (!now.print) throw new CommandError('File not found', `${t.path} is gone already`);
        // Only exactly the text that was moved may go: another program may have changed the file since.
        const same = now.lines.length === lines.length && now.lines.every((l, i) => l.text === lines[i]);
        if (!same) throw new CommandError('File changed', `${t.path} was changed after MOVE, so it was not deleted`);
        await rm(t.path).catch((e: unknown) => { throw new CommandError('Not deleted', `${t.path} cannot be deleted (${e instanceof Error ? e.message : String(e)})`); });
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
      runMacro: (_s, name, args) => {
        this.macroRan = true;
        return services.runMacro(this, name, args, this.origin);
      },
      command: (_s, verb, args) => this.command(verb, args),
      submit: (lines) => services.submit(this, lines),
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

  /** Ids of the picked lines, to compare two moments. */
  private get pickedIds(): string {
    return this.session.picked.lines().map((l) => l.id).join();
  }

  /** True while a line command that picks lines is typed and has not run. */
  private get pickTyped(): boolean {
    return this.pickCommands !== '';
  }

  /** The line commands that pick lines, with the ids of their lines. */
  private get pickCommands(): string {
    return [...this.session.lineCommands].filter(([, c]) => [PICK.line, PICK.block].some((p) => p === c.replace(/[^A-Za-z]/g, '').toUpperCase())).map(([id, c]) => `${id} ${c}`).sort().join('\n');
  }

  /**
   * Decides what AI works with, and fails when that is not certain. Returns true when the
   * question may be sent at once: the selection is the one that the user saw or typed. After
   * commands in front of AI, as in UNDO;AI or a macro, the user looks at the panel first.
   */
  private settleSelection(): boolean {
    const { session } = this;
    const typed = this.pickTyped;
    // With a macro in front, typed line commands are still waiting. They belong before AI, as for every other command.
    if (session.lineCommands.size) session.processTyped();
    if (this.pickTyped) throw new CommandError('Lines not picked yet', `${PICK.block} needs a second ${PICK.block} at the other end of the block. Nothing was sent. RESET removes it.`);
    // For example an unknown one that waited for a macro. The user may have meant to pick lines with it.
    if (session.lineCommands.size) throw new CommandError('Line command not used', `${[...session.lineCommands.values()][0]?.replace(/[^!-~]/g, '') ?? ''} is still there as a line command. Nothing was sent. RESET removes it.`);
    if (!session.picked.any && session.picked.save()) throw new CommandError('Picked lines were deleted', 'Pick others, or enter RESET and then AI for the whole file. Nothing was sent.');
    this.noteTaken();
    const selection = this.selection();
    if (this.changedLines(selection)) return false;
    return typed ? session.picked.any : this.pickedIds === this.pickedBefore;
  }

  /**
   * The lines that the user saw when an input was made. While a macro runs, keys wait that were
   * typed for an older frame. When P came to another line than the user saw, nothing was seen.
   */
  private seenAt(frame: Drawn | undefined): readonly EditLine[] | undefined {
    return frame && (this.aimed || frame.picks === this.pickCommands) ? frame.lines : undefined;
  }

  /** The frame that the user saw when an input was made. */
  private frameAt(event: InputEvent): Drawn | undefined {
    const at = this.services.arrival(event);
    while (this.frames[1] && this.frames[1].at <= at) this.frames.shift();
    const frame = this.frames[0];
    return frame && frame.at <= at && this.services.wasShown(this, event) ? frame : undefined;
  }

  /**
   * A macro can take the P that the user typed for itself. Then nothing is picked, or still the
   * lines from before, although the user thinks otherwise. So nothing is known any more.
   */
  private noteTaken(): void {
    const { picked } = this.session;
    if (!this.pickShown || picked.lastMark !== this.markBefore) return;
    picked.expected = true;
    this.checked = undefined;
  }

  /** Notes a new selection of the user, with the text that was on the screen when the line commands were typed. */
  private noteChoice(): void {
    const choice = this.session.picked.takeChoice();
    if (!choice) return;
    const { seen, upper } = this;
    // P3 stands for the lines that the user saw. After another command they could be others.
    const same = seen?.length === choice.lines.length && choice.lines.every((l, i) => l.id === seen[i]?.id && !!l.excluded === !!seen[i]?.excluded);
    this.checked = { mark: choice.mark, texts: new Map(same ? seen.filter((l) => l.kind === 'data' && choice.ids.has(l.id)).map((l) => [l.id, upper.has(l.id) ? l.text.toUpperCase() : l.text]) : []) };
  }

  /**
   * Ids of the picked lines that are not as the user last saw them. Undefined when nothing is
   * different, also no line missing. Without a selection the whole file is meant. That is
   * different when the user picked lines and something else than the user ended that.
   */
  changedLines(selection: AiSelection | undefined): ReadonlySet<number> | undefined {
    this.noteChoice();
    if (!selection) return this.session.picked.expected ? new Set() : undefined;
    return differences(selection, this.checked);
  }

  /** The user has looked at these lines, or knows that the whole file is sent. */
  confirm(selection: AiSelection | undefined): void {
    this.noteChoice();
    if (!selection) { this.session.picked.expected = false; return; }
    this.checked = { mark: selection.mark, texts: new Map(selection.lines.map((l) => [l.id, l.text])) };
  }

  /** Commands that belong to the application and not to the edit session. */
  private async command(verb: string, args: string): Promise<number | undefined> {
    // The first command of a line comes after the typed line commands, unless it is a macro. Then nobody knows yet.
    if (!this.session.macroLevel && this.firstCommand) {
      this.firstCommand = false;
      // One that was typed and is gone without a result was removed by RESET, which AI must not take for "whole file" yet.
      this.pickedBefore = this.pickTyped || (this.pickShown && !this.session.picked.any) ? undefined : this.pickedIds;
    }
    if (verb.startsWith('=') || verb === 'RETURN') {
      this.jump = verb === 'RETURN' ? 'RETURN' : verb;
      const rc = await this.session.execute('END');
      if (!this.session.closed) this.jump = undefined;
      return rc;
    }
    if (['THEME', 'KEYS', 'SPLIT', 'SWAP', 'START'].includes(verb)) { await this.services.nav.command(`${verb} ${args}`.trim()); return 0; }
    if ((verb === 'EDIT' || verb === 'VIEW' || verb === 'BROWSE') && this.opener && !args.trim() && !this.session.macroLevel) {
      await this.opener(this.cursorLine(), verb !== 'EDIT');
      return 0;
    }
    // Recursive editing: the editor of this file waits until the other one is left.
    if (verb === 'EDIT' || verb === 'VIEW' || verb === 'BROWSE') return this.services.nested(this, verb, args);
    if (verb === 'AI') {
      // Only the user decides to send a file to another computer.
      if (this.session.macroLevel) throw new CommandError('AI not allowed in a macro', 'The AI command sends the file to OpenAI, so only you can enter it', 12);
      // A key that was typed here by mistake must not come back with F12.
      if (holdsKey(args)) this.session.forgetCommands(holdsKey);
      // Who picks lines does not want to send the others. So the whole file is sent only when that is certain.
      const known = this.settleSelection();
      await this.services.openAi(this, args, !known);
      return 0;
    }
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

  shownLines(): { first: number; total: number } {
    return this.session.shownLines();
  }

  render(rows: number, cols: number): ScreenFrame {
    const { session } = this;
    session.resize(rows, cols);
    const frame = session.render();
    if (this.services.nav.measuring) return frame;
    const last = this.frames.at(-1);
    const picks = this.pickCommands;
    const lines = session.store.snapshot();
    const shown = session.visibleIds();
    if (!last || last.lines !== lines || last.picks !== picks || !sameIds(last.rows, shown)) this.frames.push({ at: performance.now(), lines, rows: shown, picks });
    return frame;
  }

  get spot(): string {
    return this.session.spot;
  }

  get cursorPlace(): CursorPlace {
    return this.session.cursorPlace;
  }

  nudge(rows: number, from: number): boolean {
    return this.session.nudge(rows, from);
  }

  /** Below the title and the command line every row of the file takes the cursor in all columns. */
  takesRow(row: number): boolean {
    return row >= 2;
  }

  async handle(event: InputEvent): Promise<void> {
    const { nav } = this.services;
    this.firstCommand = true;
    this.pickShown = this.pickTyped;
    const { session } = this;
    const lines = session.store.snapshot();
    const picks = this.pickCommands;
    const shown = session.visibleIds();
    const frame = this.frameAt(event);
    const seen = this.seenAt(frame);
    this.markBefore = session.picked.lastMark;
    this.seen = this.pickShown ? seen : undefined;
    this.upper = session.profile.caps ? new Set(session.typedLines) : new Set();
    this.macroRan = false;
    if (event.type === 'function' && nav.keyCommand(event.number) === 'HELP' && !this.session.message) {
      await nav.command('HELP');
      return;
    }
    await this.session.handle(event, nav.keyCommand);
    this.noteChoice();
    this.seen = undefined;
    const now = this.pickCommands;
    // P can be typed ahead, for a row in which a macro or scrolling has put another line since then.
    if (!now) this.aimed = true;
    else if (now !== picks) this.aimed = sameRows(seen, lines) && sameIds(frame?.rows, shown);
    if (this.macroRan && !now) this.noteTaken();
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

  /** The picked lines as they are now; undefined when there are none. */
  selection(): AiSelection | undefined {
    const { picked } = this.session;
    const state = picked.save();
    return state && picked.any ? { mark: state.mark, lines: picked.lines() } : undefined;
  }

  /**
   * What a question of the AI panel sends now. `mark` is the selection that the panel was
   * opened for. A panel never goes on with another one, and least of all with the whole file.
   */
  scope(mark: number | undefined): AiScope {
    const selection = this.selection();
    if (selection?.mark !== mark || this.pickTyped) throw new CommandError('Selection is gone', 'The picked lines are not the same any more. Nothing was sent. Go back with F3, pick lines and enter AI again.');
    if (selection) return { text: selectionText(selection), label: countOf(selection), selection };
    return { text: this.session.dataLines().map((l) => l.text).join('\n') };
  }

  /**
   * The lines that edits of the AI change now. Fails when they do not fit the text exactly.
   * With a selection the edits are for these lines only, and it must still be the same.
   */
  planEdits(edits: readonly AiEdit[], asked?: AiSelection): LineChange[] {
    const s = this.session;
    if (s.readOnly) throw new CommandError('File is open for browsing', 'Changes cannot be taken into a file that is open for browsing. Open it with option 2.');
    if (s.closed) throw new CommandError('File is not open any more', 'The edit session of this file has ended');
    if (asked) {
      const now = this.selection();
      if (!now || !sameSelection(asked, now)) throw new CommandError('Selection has changed', 'The picked lines are gone or have changed since the question. Nothing was changed. Pick the lines and ask again.');
      return planPicked(partsOf(now), edits);
    }
    return planEdits(s.dataLines().map((l) => l.text), edits);
  }

  /** Takes changes of the AI into the text, without saving it. */
  takeChanges(changes: readonly LineChange[]): void {
    const s = this.session;
    const picked = s.picked.any;
    const before = this.selection();
    const known = before && !this.changedLines(before);
    s.applyChanges(changes);
    if (picked) {
      // Everything that was proposed for picked lines belongs to them, also new lines at their edge.
      const lines = s.dataLines();
      const ids: number[] = [];
      let moved = 0;
      for (const { start, removed, added } of changes) {
        for (let i = 0; i < added.length; i++) { const line = lines[start + moved + i]; if (line) ids.push(line.id); }
        moved += added.length - removed.length;
      }
      s.picked.add(ids);
      // The user has read the new lines in the proposal, and knew the others.
      const after = this.selection();
      if (known && after) this.confirm(after);
    }
    const { changed, inserted, deleted } = countLines(changes);
    const limit = s.profile.lrecl;
    const long = limit ? changes.reduce((n, c) => n + c.added.filter((t) => t.length > limit).length, 0) : 0;
    s.setMessage(`${changed + inserted + deleted} line${changed + inserted + deleted === 1 ? '' : 's'} changed`,
      `${changed} changed, ${inserted} inserted, ${deleted} deleted${long ? `, ${long} too long (==ERR>)` : ''}. Not saved yet; UNDO takes it all back.`, long ? 'warning' : 'info');
    this.scheduleRecovery();
  }

  get dirty(): boolean {
    return !this.session.readOnly && this.session.isDirty();
  }

  private scheduleRecovery(): void {
    const s = this.session;
    // Text typed for TE changes no line yet, so the version of the session counts it too.
    if (s.readOnly || !s.profile.recovery || s.textVersion === this.journaled || this.timer) return;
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
    if (s.textVersion === this.journaled) return true;
    try {
      if (s.isDirty()) this.services.state.writeRecovery(this.target.path, s.recoveryTexts());
      else this.services.state.clearRecovery(this.target.path);
      this.journaled = s.textVersion;
      return true;
    } catch {
      s.setMessage('Recovery data not written', 'The recovery file could not be written. Use SAVE to keep your changes.', 'warning');
      return false;
    }
  }
}
