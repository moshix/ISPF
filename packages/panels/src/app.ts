import { access, constants, copyFile, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { CommandError, MIN_COLS, MIN_ROWS, THEMES, keepEnd, keepStart, themeById, type EditSession, type Color, type InputEvent, type Message, type ScreenFrame, type Theme } from '@ispf/core';
import { compareTrees, differs, fileTarget, fingerprint, libraryPath, listFolder, memberTarget, parseDataSet, pathTarget, patternMatcher, patternName, patternRegExp, resolveTarget, sameFile, saveFile, searchFiles, showTime, TIME_WIDTH, type DataSet, type FileEntry, type Fingerprint, type LibraryConfig, type SearchHit, type SearchResult, type Settings, type Target, type TreeCompareOptions, type TreeCompareResult } from '@ispf/files';
import { LogonError, checkJob, loadFile, submitFtp, submitReader, type FtpSettings, type Job, type JobLine, type SubmitResult } from '@ispf/files';
import { MacroRunner, createEngine, programEnvironment, type DialogResult, type PanelRun, type PopupPlace } from '@ispf/macro';
import type { AppOptions, AppPort, FileToOpen, OpenOptions } from './contract.ts';
import { DEFAULT_MODEL, OPENAI_URL } from './aiclient.ts';
import { AiScreen } from './aiscreen.ts';
import { AiSettingsScreen } from './aisettings.ts';
import { AiStore, aiFolder, type AiConversation } from './aistore.ts';
import { EditScreen, type EditServices } from './editscreen.ts';
import { VERSION } from './version.ts';
import type { FormRow } from './formlayout.ts';
import { FormScreen, ListScreen, note, type ListColumns, type ListItem, type Navigator, type Screen } from './screen.ts';
import { CommandScreen } from './commandscreen.ts';
import { PanelScreen } from './panelscreen.ts';
import { TutorialScreen } from './tutorialscreen.ts';
import { passwordPanel, submitMenu, submitOption, type SubmitPanelHost } from './submitpanels.ts';
import { SEARCH_ROWS, readSearch, rememberSearch, searchMessage, searchValues, type SearchRequest } from './searchpanel.ts';
import { COMPARE_ROWS, compareSummary, compareValues, listingMessage, looksLikePatch, patchMessage, readCompare, rememberCompare, type CompareRequest } from './comparepanel.ts';

const DEFAULT_KEYS: readonly string[] = ['HELP', 'SPLIT', 'END', 'RETURN', 'RFIND', 'RCHANGE', 'UP', 'DOWN', 'SWAP', 'LEFT', 'RIGHT', 'RETRIEVE'];
const MAX_OUTPUT = 5_000_000;
/** Time between two reports of a running search. */
const PROGRESS_MS = 150;
const MAX_QUEUE = 200_000;
/** Commands keep their text, because case can matter in it, but their verb is in upper case. */
const keyText = (text: string): string => text.trim().replace(/^\S+/, (verb) => verb.toUpperCase());

/** What lists tell about a file. Folders have no size and no time. */
interface FileFacts {
  readonly folder: boolean;
  readonly size: number;
  readonly modified: Date;
}
interface FileItem extends ListItem, FileFacts {
  readonly entry: FileEntry;
}
interface LogicalItem extends ListItem {
  readonly logical: Logical;
  readonly mark: string;
  readonly panel: string;
}
interface HitItem extends ListItem, FileFacts {
  /** The line that was found. */
  readonly text: string;
  readonly path: string;
  readonly line: number;
}

/** One logical screen: a stack of panels that SPLIT opens and SWAP reaches. */
interface Logical {
  stack: Screen[];
  /** True when a file was opened from the command line: leaving it ends the screen. */
  direct: boolean;
}
/** Two logical screens that are visible together, with a line between them at `row`, or always in the middle. */
interface SplitView {
  readonly screens: readonly [Logical, Logical];
  readonly row: number | 'middle';
}
/** Where a logical screen is drawn. */
interface Region {
  readonly logical: Logical;
  readonly top: number;
  readonly rows: number;
}
/**
 * A macro that waits for the user: for a panel of ISPEXEC DISPLAY, or for a file that ISREDIT
 * EDIT opened. Keys go to the panels meanwhile, while the macro holds the event queue.
 */
interface Wait {
  /** True when the user is done, for example when the file of EDIT was left. */
  readonly over: () => boolean;
  /** Lets the macro go on. */
  readonly finish: () => void;
  /** The panel that the macro waits for, or the one under the files that it opened: =X stops there. */
  readonly base: Screen | undefined;
  pumping: boolean;
}
const MAX_SCREENS = 8;
/** A part of a split screen with fewer rows is not usable. */
const MIN_PART = MIN_ROWS;

export class App implements AppPort, Navigator {
  private active: Logical = { stack: [], direct: false };
  private logicals: Logical[] = [this.active];
  /** The screen that SWAP goes back to. */
  private previous: Logical | undefined;
  private view: SplitView | undefined;
  private rows = 24;
  private cols = 80;
  private queue: InputEvent[] = [];
  private working = false;
  /** Files that are being opened, whose initial macros can be running. */
  private opening = 0;
  /** A question about unsaved changes was opened and not drawn yet. */
  private unseen = false;
  /** Which panels the window showed, with their first rows, and since when. Keys can be typed ahead, for an older view than the newest. */
  private views: { readonly at: number; readonly parts: ReadonlyMap<Screen, number> }[] = [];
  /** A frame is made only to find the cursor. */
  private finding = false;
  private exited = false;
  private prompt: ((answer: string) => void) | undefined;
  private output: string[] = [];
  private outputSize = 0;
  private answering = false;
  /** Macros that wait for the user, the innermost one last. */
  private waits: Wait[] = [];
  /** Number of edit sessions that ended with a save, for the return code of ISREDIT EDIT. */
  private saves = 0;
  /** The user stopped a macro, so REXX's own report of that is not shown. */
  private halted = false;
  private searching: AbortController | undefined;
  /** A SUBMIT that is talking to the host; Escape stops it. */
  private submitting: AbortController | undefined;
  /** The FTP password of this session, for the host, port and user that it was accepted for. Never saved. */
  private ftpPassword: { readonly key: string; readonly password: string } | undefined;
  private readonly settings: Settings;
  private readonly runner: MacroRunner;
  private readonly services: EditServices;
  private readonly ai: AiStore;
  /** When each event came, so that keys typed ahead cannot answer a question that was not shown yet. */
  private readonly arrived = new WeakMap<InputEvent, number>();
  /** Conversations about texts without a file, which last as long as their panel. */
  private readonly unnamed = new WeakMap<EditScreen, AiConversation>();

  constructor(private readonly options: AppOptions) {
    const { state } = options;
    this.settings = state.settings;
    this.ai = new AiStore(options.ai?.folder ?? aiFolder(state.folder), options.ai?.environmentKey);
    const profileVariables = new Map(Object.entries(state.loadVariables()));
    this.runner = new MacroRunner(
      () => createEngine(this.settings.rexxEngine, options.helper, this.settings.rexxPath),
      () => this.settings.macroFolders,
      { shared: new Map(), profile: profileVariables, saveProfile: () => state.saveVariables(Object.fromEntries(profileVariables)) },
      {
        say: (t) => this.say(t), pull: () => this.ask(),
        dialog: { panelFolders: () => this.settings.panelFolders, display: (run, popup) => this.display(run, popup) },
      },
    );
    this.services = {
      state, nav: this, clipboards: new Map(), consumed: undefined,
      inUse: (path, except, readOnlyToo) => this.inUse(path, except, readOnlyToo),
      locate: (name, near) => this.locate(name, near),
      clipboardRead: () => options.clipboard.read(),
      clipboardWrite: (t) => options.clipboard.write(t),
      runMacro: (s, name, args) => this.runMacro(s, name, args),
      closed: (screen) => this.editClosed(screen),
      confirmLeave: (screen, jump) => {
        this.ownerOf(screen).stack.push(this.confirmLeave(screen, jump));
        // Keys that were typed ahead must not answer a question that nobody has seen.
        this.queue = [];
        this.unseen = true;
      },
      openAi: (screen, question, check) => this.openAi(screen, question, check),
      nested: (screen, verb, operand) => this.nested(screen, verb, operand),
      submit: (screen, lines) => this.submitJob(screen, lines),
      arrival: (event) => this.arrived.get(event) ?? 0,
      wasShown: (screen, event) => this.wasShown(screen, event),
    };
  }

  /** The panels of the active logical screen; all others are reached through `logicals`. */
  private get stack(): Screen[] {
    return this.active.stack;
  }
  private set stack(stack: Screen[]) {
    this.active.stack = stack;
  }

  /** The panels of all logical screens. */
  private get allScreens(): Screen[] {
    return this.logicals.flatMap((l) => l.stack);
  }

  // --------------------------------------------------------- front end port

  get theme(): Theme {
    return themeById(this.settings.theme);
  }

  start(): void {
    this.stack = [this.primaryMenu()];
    this.options.onChange();
  }

  async openFile(name: string, options: OpenOptions = {}): Promise<void> {
    if (this.working) return;
    // Busy, so that Escape can stop an initial macro and typed keys wait.
    this.working = true;
    await this.openHere(name, options);
    this.opened();
  }

  async openTwo(upper: FileToOpen, lower: FileToOpen): Promise<void> {
    if (this.working) return;
    this.working = true;
    const first = this.active;
    // Both screens exist before a file is opened: an initial macro that ends one leaves the other.
    const second: Logical = { stack: [], direct: false };
    this.logicals.push(second);
    await this.openHere(upper.name, upper.options);
    this.active = second;
    await this.openHere(lower.name, lower.options);
    if (this.logicals.includes(first) && this.logicals.includes(second)) {
      this.view = { screens: [first, second], row: 'middle' };
      this.active = first;
      this.previous = second;
    }
    this.opened();
  }

  /** Opens a file in the active logical screen. */
  private async openHere(name: string, options: OpenOptions = {}): Promise<void> {
    this.active.direct = !this.stack.length;
    try {
      const target = options.exact ? fileTarget(resolve(this.options.cwd, name)) : await resolveTarget(name, this.library, this.options.cwd);
      if (!(await this.openFolder(target.path, options.browse ? 'B' : 'E'))) await this.edit(target, options);
      const top = this.stack.at(-1);
      const count = top instanceof EditScreen ? top.session.dataLines().length : 0;
      // Recovery data or another problem of the file is more important.
      if (top instanceof EditScreen && options.line && options.line > Math.max(1, count)) top.message ??= note(`No line ${options.line}`, `The file has only ${count} line${count === 1 ? '' : 's'}`, 'warning');
    } catch (e) {
      // Never drop panels that are open: they may hold unsaved changes.
      if (!this.stack.length) { this.active.direct = false; this.stack = [this.primaryMenu()]; }
      this.fail(e);
    }
  }

  private opened(): void {
    this.working = false;
    this.showOutput();
    if (!this.exited) this.options.onChange();
    void this.drain();
  }

  resize(rows: number, cols: number): void {
    this.rows = rows;
    this.cols = cols;
    this.options.onChange();
  }

  private get size(): { rows: number; cols: number } {
    // A fixed size that is larger than the window would have rows that no key brings into view,
    // and a proposal of the AI could count as seen there. So it only limits a larger window.
    const { rows = Infinity, cols = Infinity } = this.fixedSize ?? {};
    return { rows: Math.max(MIN_ROWS, Math.min(rows, this.rows)), cols: Math.max(MIN_COLS, Math.min(cols, this.cols)) };
  }

  get fixedSize(): { rows: number; cols: number } | undefined {
    const m = /^(\d+)X(\d+)$/i.exec(this.settings.screen);
    return m ? { rows: Number(m[1]), cols: Number(m[2]) } : undefined;
  }

  get tooSmall(): boolean {
    return this.rows < MIN_ROWS || this.cols < MIN_COLS;
  }

  get measuring(): boolean {
    return this.finding || this.tooSmall;
  }

  render(): ScreenFrame {
    this.unseen = false;
    const frame = this.frame();
    this.noteView();
    return frame;
  }

  private shownParts(): Map<Screen, number> {
    return new Map(this.regions().flatMap((r): [Screen, number][] => { const top = r.logical.stack.at(-1); return top ? [[top, r.top]] : []; }));
  }

  private noteView(): void {
    const parts = this.shownParts();
    const last = this.views.at(-1)?.parts;
    if (last?.size === parts.size && [...parts].every(([screen, top]) => last.get(screen) === top)) return;
    this.views.push({ at: performance.now(), parts });
    // Without a note of it, an input counts as made for another view, which is the safe side.
    if (this.views.length > 10) this.views.shift();
  }

  private wasShown(screen: Screen, event: InputEvent): boolean {
    const at = this.arrived.get(event) ?? 0;
    const top = this.views.findLast((v) => v.at <= at)?.parts.get(screen);
    return top !== undefined && top === this.shownParts().get(screen);
  }

  private frame(): ScreenFrame {
    const { cols } = this.size;
    const regions = this.regions();
    const frames = regions.map((r) => (r.logical.stack.at(-1) ?? this.primaryMenu()).render(r.rows, cols));
    const [first, second] = frames;
    if (!first || !second) return first ?? this.primaryMenu().render(this.size.rows, cols);
    const at = regions.findIndex((r) => r.logical === this.active);
    const own = frames[at] ?? first;
    const divider = [{ text: '. '.repeat(cols).slice(0, cols), fg: 'blue' as const, input: false, reverse: false }];
    return {
      ...own, rows: first.rows + 1 + second.rows, lines: [...first.lines, divider, ...second.lines],
      cursor: { row: own.cursor.row + (regions[at]?.top ?? 0), col: own.cursor.col },
    };
  }

  /** The visible parts of the window: one, or two with a dividing line between them. */
  private regions(): Region[] {
    const { rows } = this.size;
    const view = this.view;
    // A window that became too low for two parts shows only the active one.
    if (!view || rows < 2 * MIN_PART + 1) return [{ logical: this.active, top: 0, rows }];
    const row = Math.max(MIN_PART, Math.min(rows - MIN_PART - 1, view.row === 'middle' ? Math.floor((rows - 1) / 2) : view.row));
    return [{ logical: view.screens[0], top: 0, rows: row }, { logical: view.screens[1], top: row + 1, rows: rows - row - 1 }];
  }

  // -------------------------------------------------------- logical screens

  private activate(logical: Logical): void {
    if (logical === this.active) return;
    // A screen that is not visible takes the place of the active one.
    if (this.view && !this.view.screens.includes(logical)) {
      const [a, b] = this.view.screens;
      this.view = { ...this.view, screens: a === this.active ? [logical, b] : [a, logical] };
    }
    this.previous = this.active;
    this.active = logical;
  }

  private cursorRow(): number {
    this.finding = true;
    try {
      return this.frame().cursor.row;
    } finally {
      this.finding = false;
    }
  }

  /**
   * SPLIT divides the window at the cursor, and opens a second logical screen when there
   * is only one. With the cursor near the top or bottom each screen keeps the whole window.
   * SPLIT NEW and START always open another one.
   */
  private split(operand: string, open: boolean): void {
    if (operand && operand !== 'NEW') throw new CommandError('Invalid operand', 'Use SPLIT or SPLIT NEW');
    const { rows } = this.size;
    // On the command panel the cursor can belong to a program, so the window is halved.
    const row = this.stack.at(-1) instanceof CommandScreen && !this.view ? Math.floor(rows / 2) : this.cursorRow();
    const inside = row >= MIN_PART && row < rows - MIN_PART;
    const from = this.active;
    let other = this.view?.screens.find((l) => l !== from) ?? (this.previous && this.logicals.includes(this.previous) ? this.previous : this.logicals.find((l) => l !== from));
    const add = open || operand === 'NEW' || !other;
    if (add) {
      if (this.logicals.length >= MAX_SCREENS) throw new CommandError('Too many screens', `There can be ${MAX_SCREENS} screens; leave one with =X first`);
      other = { stack: [], direct: false };
      this.logicals.push(other);
    } else if (!inside && !this.view) {
      from.stack.at(-1)!.message = note('Screen already split', 'F9 goes to the other screen. SPLIT NEW opens one more.');
      return;
    }
    const upper = this.view?.screens[0] === other && !add ? other! : from;
    this.view = inside ? { screens: upper === from ? [from, other!] : [other!, from], row } : undefined;
    if (!add) return;
    this.activate(other!);
    this.stack = [this.primaryMenu()];
  }

  /** SWAP, SWAP NEXT, SWAP PREV, SWAP number and SWAP LIST. */
  private async swap(operand: string): Promise<void> {
    if (operand === 'LIST') { await this.screenList(); return; }
    const count = this.logicals.length;
    const at = this.logicals.indexOf(this.active);
    let to: Logical | undefined;
    if (operand === 'NEXT' || operand === 'PREV') to = this.logicals[(at + (operand === 'NEXT' ? 1 : count - 1)) % count];
    else if (/^\d+$/.test(operand)) {
      to = this.logicals[Number(operand) - 1];
      if (!to) throw new CommandError('Invalid screen number', `There are ${count} screens; SWAP LIST shows them`);
    } else if (operand) throw new CommandError('Invalid operand', 'Use SWAP, SWAP NEXT, SWAP PREV, SWAP LIST or SWAP and a number');
    else to = this.view?.screens.find((l) => l !== this.active) ?? (this.previous && this.logicals.includes(this.previous) ? this.previous : this.logicals[(at + 1) % count]);
    if (count === 1) throw new CommandError('No other screen', 'SPLIT (F2) opens another screen');
    if (to) this.activate(to);
  }

  private async screenList(): Promise<void> {
    const home = this.active;
    // The first load runs before the list exists, so `load` looks it up here.
    const own: { list?: Screen } = {};
    const list = await ListScreen.open<LogicalItem>({
      title: 'ISPF TASK LIST', topic: 'SPLIT', heading: 'SCREEN', nameWidth: 7,
      columns: ['PANEL                S goes to a screen, C stops its command', 'PANEL'].map((heading) => ({ heading, width: heading.length, best: Infinity, detail: (item, room) => `${item.mark} ${keepStart(item.panel, room - 2)}` })),
      load: async () => this.logicals.map((logical, i) => {
        // This list itself is on top of the screen that it was called from.
        const shown = logical.stack.filter((s) => s !== own.list).at(-1);
        return { name: String(i + 1), mark: logical === home ? '*' : ' ', panel: shown?.heading ?? '', logical };
      }),
      act: async (action, item) => {
        if (action === 'C') {
          // All keys of a running command go to the command. One that ignores Ctrl+C is ended here.
          const commands = item.logical.stack.filter((s) => s instanceof CommandScreen && s.running);
          if (!commands.length) return note('No command running', `No command is running in screen ${item.name}`, 'error');
          for (const s of commands) if (s instanceof CommandScreen) s.stop();
          return note('Command stopped', `The command of screen ${item.name} gets a moment to end and is then killed`);
        }
        if (action !== 'S') return note('Invalid selection', 'S goes to a screen, C stops its command', 'error');
        this.back();
        this.activate(item.logical);
        return undefined;
      },
    }, this);
    own.list = list;
    this.push(list);
  }

  /** Ends a logical screen, normally the active one, and the application with the last one. */
  private exit(ended = this.active): void {
    if (this.exited) return;
    if (this.logicals.length > 1) {
      this.logicals = this.logicals.filter((l) => l !== ended);
      if (ended !== this.active) {
        // The user looks at another screen and stays there.
        if (this.view?.screens.includes(ended)) this.view = undefined;
        if (this.previous === ended) this.previous = undefined;
        return;
      }
      const next = this.view?.screens.find((l) => l !== ended) ?? (this.previous !== ended ? this.previous : undefined);
      this.view = undefined;
      this.active = next && this.logicals.includes(next) ? next : this.logicals[0]!;
      this.previous = undefined;
      return;
    }
    this.exited = true;
    for (const s of this.allScreens) if (s instanceof CommandScreen || s instanceof AiScreen) s.stop();
    this.options.onExit();
  }

  selectedText(): string {
    const top = this.stack.at(-1);
    if (top instanceof CommandScreen) return top.selectedText();
    return top instanceof EditScreen ? top.session.selectedText() : '';
  }

  hasUnsavedChanges(): boolean {
    return this.allScreens.some((s) => s instanceof EditScreen && s.dirty);
  }

  get commandRunning(): boolean {
    return this.allScreens.some((s) => (s instanceof CommandScreen || s instanceof AiScreen) && s.running);
  }

  get busy(): boolean {
    return this.working || this.queue.length > 0;
  }

  get currentFile(): { path: string; browse: boolean } | undefined {
    const top = this.stack.at(-1);
    return top instanceof EditScreen && top.target.path ? { path: top.target.path, browse: top.session.readOnly } : undefined;
  }

  get openFiles(): readonly string[] {
    return this.allScreens.flatMap((s) => (s instanceof EditScreen && s.target.path && !s.session.readOnly ? [s.target.path] : []));
  }

  goTo(line: number, col = 1): void {
    const top = this.stack.at(-1);
    // A running macro owns the cursor.
    if (!(top instanceof EditScreen) || this.working) return;
    top.goTo(line, col);
    this.options.onChange();
  }

  flushRecovery(): void {
    for (const s of this.allScreens) if (s instanceof EditScreen) s.flushRecovery();
  }

  handle(event: InputEvent): void {
    if (this.exited || (this.unseen && event.type !== 'resize')) return;
    // Busy can also mean an ordinary key; Escape must not discard the keys typed before it then.
    const stoppable = this.runner.running || this.searching || this.prompt || this.submitting;
    if (this.working && stoppable && event.type === 'key' && event.key === 'Escape') {
      this.interrupt();
      return;
    }
    // A macro that waits for PULL holds the queue, so its panel gets events directly.
    if (this.working && this.prompt) {
      this.enqueue(event);
      void this.answer();
      return;
    }
    // So do a macro's panel and the files that its EDIT opened.
    if (this.working && this.waits.length) {
      this.enqueue(event);
      void this.pump();
      return;
    }
    this.enqueue(event);
    void this.drain();
  }

  /** Keys typed during a long command wait, but a stuck one must not fill the memory. */
  private enqueue(event: InputEvent): void {
    this.arrived.set(event, performance.now());
    const last = this.queue.at(-1);
    if (event.type === 'text' && last?.type === 'text' && last.text.length < 4096) {
      const both: InputEvent = { type: 'text', text: last.text + event.text };
      // What was on the screen for the first part was there for all of it.
      this.arrived.set(both, this.arrived.get(last) ?? 0);
      this.queue[this.queue.length - 1] = both;
      return;
    }
    if (this.queue.length < MAX_QUEUE) { this.queue.push(event); return; }
    const top = this.stack.at(-1);
    if (top) top.message = note('Input lost', 'Too much was typed while a command was running', 'error');
  }

  /** Gives the waiting events, also those typed ahead, to the REXX input panel in order. */
  private async answer(): Promise<void> {
    if (this.answering) return;
    this.answering = true;
    try {
      while (this.prompt) {
        const e = this.queue.shift();
        if (!e) return;
        await this.deliver(e);
      }
    } finally {
      this.answering = false;
    }
  }

  /**
   * Gives waiting events to the panels while the innermost macro waits for the user. A key
   * there can start a macro that waits too; that one gets a pump of its own, and this one goes
   * on when it is done.
   */
  private async pump(): Promise<void> {
    const wait = this.waits.at(-1);
    if (!wait || wait.pumping) return;
    wait.pumping = true;
    try {
      while (this.waits.at(-1) === wait && !this.prompt && !this.exited) {
        const e = this.queue.shift();
        if (!e) return;
        await this.deliver(e);
        this.settleWaits();
      }
    } finally {
      wait.pumping = false;
    }
  }

  /** Ends the waits whose user is done, from the innermost one. */
  private settleWaits(): void {
    for (const w of [...this.waits].reverse()) if (w.over()) w.finish();
  }

  private async drain(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (let e = this.queue.shift(); e && !this.exited; e = this.queue.shift()) await this.deliver(e);
    } finally {
      this.working = false;
      if (!this.exited) this.options.onChange();
    }
  }

  /** A mouse event in row numbers of its own part; a click there also makes that part active. */
  private locateMouse(event: InputEvent): InputEvent | undefined {
    if (event.type !== 'mouse') return event;
    const { row, col } = event.at;
    const regions = this.regions();
    if (event.action === 'down' && !this.prompt) {
      const hit = regions.find((r) => row >= r.top && row < r.top + r.rows);
      if (!hit) return undefined;
      this.activate(hit.logical);
    }
    const own = regions.find((r) => r.logical === this.active);
    if (!own) return undefined;
    return { ...event, at: { row: Math.max(0, Math.min(own.rows - 1, row - own.top)), col } };
  }

  private async deliver(received: InputEvent): Promise<void> {
    const event = this.locateMouse(received);
    if (!event) return;
    const before = this.stack.at(-1);
    try {
      if (event.type === 'pasteClipboard') {
        const text = await this.options.clipboard.read();
        if (text) await before?.handle({ type: 'paste', text });
      } else await before?.handle(event);
    } catch (e) {
      this.fail(e);
    }
    const top = this.stack.at(-1);
    if (top instanceof ListScreen && top !== before) await top.resume().catch((e: unknown) => this.fail(e));
    if (!this.prompt) this.showOutput();
    this.options.onChange();
  }

  private interrupt(): void {
    this.queue = [];
    this.halted = this.runner.running;
    this.runner.interrupt();
    // Panels of the macros close; files that their EDIT opened stay, with what was typed in them.
    for (const w of [...this.waits].reverse()) w.finish();
    this.searching?.abort();
    this.submitting?.abort();
    // End a PULL as well, so that the macro's panel closes.
    const answer = this.prompt;
    if (answer) { this.prompt = undefined; this.stack.pop(); answer(''); }
  }


  private fail(e: unknown): void {
    const screen = this.stack.at(-1);
    const m: Message = e instanceof CommandError ? note(e.short, e.long, 'error') : note('Request failed', e instanceof Error ? e.message : String(e), 'error');
    if (screen) screen.message = m;
  }

  // ------------------------------------------------------------ navigation

  readonly keyCommand = (n: number): string => {
    const own = this.settings.keys[String(n)];
    if (own) return keyText(own);
    if (n > this.settings.pfKeys) return '';
    return DEFAULT_KEYS[(n - 1) % 12] ?? '';
  };

  push(screen: Screen): void {
    this.stack.push(screen);
  }

  isTop(screen: Screen): boolean {
    return this.stack.at(-1) === screen;
  }

  /** Saves the settings. False, with a message, when the folder cannot be written. */
  private persist(): boolean {
    try {
      this.options.state.saveSettings();
      return true;
    } catch {
      const top = this.stack.at(-1);
      if (top) top.message = note('Settings not saved', 'The settings folder cannot be written. They apply until you leave.', 'warning');
      return false;
    }
  }

  back(message?: Message): void {
    const answer = this.prompt;
    if (answer) {
      // Leaving the REXX input panel answers PULL with an empty line.
      this.prompt = undefined;
      this.stack.pop();
      answer('');
      return;
    }
    this.stack.pop();
    const top = this.stack.at(-1);
    if (!top) { this.exit(); return; }
    if (message) top.message = message;
  }

  async command(text: string): Promise<boolean> {
    const [verb = '', ...rest] = text.trim().split(/\s+/);
    const name = verb.toUpperCase();
    if (this.prompt) {
      if (name === 'END') this.back();
      return true;
    }
    if (name.startsWith('=')) { await this.jump(name.slice(1) || rest[0]?.toUpperCase() || ''); return true; }
    // The file will be shown on the active screen, so an initial macro must not change that.
    if (this.opening && ['SPLIT', 'START', 'SWAP'].includes(name)) throw new CommandError('Not in an initial macro', `${name} works after the file is open`);
    switch (name) {
      case '': return true;
      case 'END': case 'CANCEL': case 'CAN': this.back(); return true;
      case 'RETURN': await this.jump('RETURN'); return true;
      case 'HELP': this.help(this.stack.at(-1)?.topic ?? 'MENU'); return true;
      case 'TUTOR': this.push(new TutorialScreen(this)); return true;
      case 'KEYS': this.push(this.keysPanel()); return true;
      case 'SPLIT': this.split(rest[0]?.toUpperCase() ?? '', false); return true;
      case 'START': this.split('', true); return true;
      case 'SWAP': await this.swap(rest[0]?.toUpperCase() ?? ''); return true;
      case 'RFIND': case 'RCHANGE': case 'RETRIEVE': case 'LEFT': case 'RIGHT': {
        const top = this.stack.at(-1);
        if (top) top.message = note('Not available here', `${name} does nothing on this panel`, 'warning');
        return true;
      }
      case 'THEME': {
        const theme = THEMES.find((t) => t.id === rest[0]?.toUpperCase());
        const top = this.stack.at(-1);
        if (theme) { this.settings.theme = theme.id; if (!this.persist()) return true; }
        if (top) top.message = theme ? note(`Theme ${theme.name}`) : note('Unknown theme', `Themes: ${THEMES.map((t) => t.id).join(', ')}`, 'error');
        return true;
      }
    }
    return false;
  }

  /** Leaves every open panel, saving edits through END, and then goes to `path`, such as 3.4. */
  private async jump(path: string): Promise<void> {
    const bases = new Set(this.waits.map((w) => w.base));
    while (this.stack.length) {
      const top = this.stack.at(-1);
      // A macro waits for this panel, or runs in the file under the ones that it opened: it must go on first.
      if (top && bases.has(top)) {
        top.message = note('Jump stopped here', 'A macro of this panel is still running. It goes on now; jump again when it has ended.', 'warning');
        return;
      }
      if (top instanceof EditScreen && !top.session.closed) {
        top.jump = path;
        await top.session.execute('END');
        top.jump = undefined;
        // The user is asked first, AUTOSAVE is OFF, or saving failed: stay, so that nothing is lost.
        if (!top.session.closed) return;
        top.flushRecovery();
        if (top.target.path && !top.session.readOnly) this.options.state.clearRecovery(top.target.path);
      }
      if (top instanceof CommandScreen || top instanceof AiScreen) top.stop();
      this.stack.pop();
    }
    if (path === 'X' || (path === 'RETURN' && this.active.direct)) { this.exit(); return; }
    this.active.direct = false;
    this.stack = [this.primaryMenu()];
    if (path !== 'RETURN') await this.option(path);
  }

  /** The logical screen that has the panel. */
  private ownerOf(screen: Screen): Logical {
    return this.logicals.find((l) => l.stack.includes(screen)) ?? this.active;
  }

  private async editClosed(screen: EditScreen): Promise<void> {
    // A macro can go to another screen before it ends the session, so this may not be the active one.
    const owner = this.ownerOf(screen);
    owner.stack = owner.stack.filter((s) => s !== screen);
    const { closed } = screen.session;
    if (closed === 'saved') this.saves++;
    // A macro that waits for this file goes on; a jump must not end the file in which it runs.
    const waited = this.waits.some((w) => w.base !== undefined && w.base === owner.stack.at(-1));
    this.settleWaits();
    if (screen.jump && waited) {
      const top = owner.stack.at(-1);
      if (top) top.message = note('Jump stopped here', 'A macro of this file is still running. It goes on now; jump again when it has ended.', 'warning');
      return;
    }
    if (screen.jump) {
      this.activate(owner);
      await this.jump(screen.jump.replace(/^=/, ''));
      return;
    }
    if (!owner.stack.length) { this.exit(owner); return; }
    const top = owner.stack.at(-1);
    const name = screen.target.path ? basename(screen.target.path) : '';
    if (top && name && closed === 'saved') top.message = note(`${name} saved`, `${screen.target.path} was saved`);
    if (top && name && closed === 'cancelled') top.message = note(`${name} not changed`, `Changes to ${screen.target.path} were cancelled`);
    if (top instanceof ListScreen) await top.reload();
  }

  private async option(path: string): Promise<void> {
    const [first = '', ...more] = path.split('.');
    switch (first) {
      case '0': this.push(this.settingsMenu()); if (more[0]) this.setting(more[0], more[1]); break;
      case '1': this.push(this.entryPanel(true)); break;
      case '2': this.push(this.entryPanel(false)); break;
      case '3': this.push(this.utilitiesMenu()); if (more[0]) await this.utility(more[0]); break;
      case '6': this.push(this.commandPanel()); break;
      case 'T': this.push(new TutorialScreen(this)); break;
      case 'X': this.exit(); break;
      default: throw new CommandError('Invalid option', `"${path}" is not an option of this menu`);
    }
  }

  // ---------------------------------------------------------------- panels

  private form(spec: Omit<ConstructorParameters<typeof FormScreen>[0], 'pad'>): FormScreen {
    return new FormScreen({ ...spec, pad: () => this.settings.pad }, this);
  }

  private primaryMenu(): Screen {
    let user = '';
    try { user = userInfo().username.toUpperCase().slice(0, 8); } catch { /* no account entry */ }
    const time = new Date().toTimeString().slice(0, 5);
    return this.form({
      title: 'ISPF/PDF PRIMARY OPTION MENU', topic: 'MENU',
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        { aside: `USERID   - ${user}` },
        { option: '0', name: 'ISPF PARMS', text: 'Specify terminal and user parameters', aside: `TIME     - ${time}` },
        { option: '1', name: 'BROWSE', text: 'Display source data or output listings', aside: `TERMINAL - ${this.options.terminal}` },
        { option: '2', name: 'EDIT', text: 'Create or change source data', aside: `PF KEYS  - ${this.settings.pfKeys}` },
        { option: '3', name: 'UTILITIES', text: 'Perform utility functions', aside: `VERSION  - ${VERSION}` },
        { option: '6', name: 'COMMAND', text: 'Enter system command, shell or REXX program' },
        { option: 'T', name: 'TUTORIAL', text: 'Display information about ISPF/PDF' },
        { option: 'X', name: 'EXIT', text: 'Terminate ISPF using log and list defaults' },
        '',
        ' Enter [[END]] command to terminate ISPF.',
      ],
      submit: async (form, command) => {
        if (!command) return;
        form.set('cmd', '');
        try { await this.option(command.toUpperCase()); } catch (e) { form.set('cmd', command); throw e; }
      },
    });
  }

  private settingsMenu(): Screen {
    return this.form({
      title: 'ISPF PARAMETER OPTIONS', topic: 'SETTINGS',
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        { option: '1', name: 'TERMINAL', text: 'Specify terminal characteristics' },
        { option: '3', name: 'PF KEYS', text: `Specify PF keys (${this.settings.pfKeys} PF keys)` },
        { option: '4', name: 'DISPLAY', text: 'Specify screen colors' },
        { option: '6', name: 'SUBMIT', text: 'Specify submit options' },
        { option: '7', name: 'ENVIRON', text: 'Specify library folder, macro folders and REXX' },
        { option: '8', name: 'AI', text: 'Specify AI settings' },
      ],
      submit: async (form, command) => {
        if (!command) return;
        this.setting(command);
        form.set('cmd', '');
      },
    });
  }

  private setting(n: string, sub?: string): void {
    switch (n) {
      case '1': this.push(this.terminalPanel()); break;
      case '3': this.push(this.keysPanel()); break;
      case '4': this.push(this.displayPanel()); break;
      case '6': this.push(submitMenu(this.submitHost)); if (sub) submitOption(this.submitHost, sub); break;
      case '7': this.push(this.environPanel()); break;
      case '8': this.push(this.aiSettings()); break;
      default: throw new CommandError('Invalid option', `"${n}" is not an option of this menu`);
    }
  }

  private terminalPanel(): Screen {
    const s = this.settings;
    return this.form({
      title: 'TERMINAL CHARACTERISTICS', topic: 'SETTINGS', focus: 'screen',
      values: {
        screen: s.screen, pf: String(s.pfKeys), pad: s.pad === ' ' ? 'B' : s.pad, delim: s.delimiter,
        enter: s.enterMode === 'ispf' ? 'ISPF' : 'LINE', insert: s.insertMode ? 'YES' : 'NO', leave: s.confirmLeave ? 'YES' : 'NO',
      },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' SCREEN SIZE       ===> «screen__»  (ADAPT   - Follow the window size)',
        '                                    (24X80, 32X80, 43X80, 27X132 or any',
        '                                     other ROWSxCOLUMNS - Fixed size)',
        '',
        ' NUMBER OF PF KEYS ===> «pf»        (12 or 24)',
        ' INPUT FIELD PAD   ===> «pad»       (B - Blanks)  (Special character)',
        ' COMMAND DELIMITER ===> «delim»     (Special character for command stacking)',
        '',
        ' ENTER KEY         ===> «enter»     (ISPF - Process commands)',
        '                                    (LINE - Start a new line in the data)',
        ' INSERT MODE       ===> «insert»    (YES or NO - for the editor; panels type over)',
        ' CONFIRM LEAVE     ===> «leave»     (YES - Ask before leaving a changed file)',
        '                                    (NO  - AUTOSAVE of the profile decides)',
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (form, command) => {
        if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
        const screen = form.get('screen').toUpperCase();
        const size = /^(\d+)X(\d+)$/.exec(screen);
        if (screen !== 'ADAPT' && !(size && Number(size[1]) >= 24 && Number(size[1]) <= 200 && Number(size[2]) >= 80 && Number(size[2]) <= 400)) return form.fail('screen', 'Invalid screen size', 'Use ADAPT, or ROWSxCOLUMNS from 24X80 to 200X400');
        const pf = form.get('pf');
        if (pf !== '12' && pf !== '24') return form.fail('pf', 'Enter 12 or 24');
        const delimiter = form.get('delim') || ';';
        const pad = /^[BN]?$/i.test(form.get('pad')) ? ' ' : form.get('pad');
        // Other characters occur in paths, patterns or operands and would split them.
        if (!/^[;!|#~]$/.test(delimiter)) return form.fail('delim', 'Invalid delimiter', 'Use one of ; ! | # ~');
        if (pad.length !== 1 || pad === delimiter) return form.fail('pad', 'Invalid pad character', 'Use one character that is not the command delimiter');
        const enter = form.get('enter').toUpperCase();
        if (enter !== 'ISPF' && enter !== 'LINE') return form.fail('enter', 'Enter ISPF or LINE');
        const insert = form.get('insert').toUpperCase();
        if (!/^(Y|YES|N|NO)$/.test(insert)) return form.fail('insert', 'Enter YES or NO');
        const leave = form.get('leave').toUpperCase();
        if (!/^(Y|YES|N|NO)$/.test(leave)) return form.fail('leave', 'Enter YES or NO');
        Object.assign(s, {
          screen, pfKeys: pf === '12' ? 12 : 24, delimiter, pad, enterMode: enter === 'ISPF' ? 'ispf' : 'newline', insertMode: insert.startsWith('Y'),
          confirmLeave: leave.startsWith('Y'),
        } satisfies Partial<Settings>);
        if (this.persist()) form.message = note('Settings saved', 'Files that are already open keep their Enter and insert settings');
      },
    });
  }

  private displayPanel(): Screen {
    return this.form({
      title: 'DISPLAY CHARACTERISTICS', topic: 'SETTINGS', focus: 'theme', values: { theme: this.settings.theme },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' COLOR THEME       ===> «theme___»',
        '',
        ...THEMES.map((t) => `                        [[${t.id.padEnd(8)}]] - ${t.name}`),
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (form) => {
        const theme = THEMES.find((t) => t.id === form.get('theme').toUpperCase());
        if (!theme) return form.fail('theme', 'Unknown theme', `Themes: ${THEMES.map((t) => t.id).join(', ')}`);
        this.settings.theme = theme.id;
        if (this.persist()) form.message = note('Settings saved');
      },
    });
  }

  private environPanel(): Screen {
    const s = this.settings;
    return this.form({
      title: 'ENVIRON SETTINGS', topic: 'SETTINGS', focus: 'root',
      values: { root: s.libraryRoot, rexx: s.rexxPath, macros: s.macroFolders.join(', '), panels: s.panelFolders.join(', '), engine: /^regina$/i.test(s.rexxEngine) ? 'REGINA' : s.rexxEngine },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' LIBRARY FOLDER    ===> «root______________________________________________»',
        '                        (P53.WORK.JCL(TEST) is P53/WORK/JCL/TEST in it)',
        ' MACRO FOLDERS     ===> «macros____________________________________________»',
        '                        (Separate several folders with commas)',
        ' PANEL FOLDERS     ===> «panels____________________________________________»',
        '                        (Panels of ISPEXEC DISPLAY; messages in their msgs)',
        ' REXX ENGINE       ===> «engine____________________________________________»',
        '                        (REGINA, or the path of an engine program)',
        ' REXX LIBRARY      ===> «rexx______________________________________________»',
        '                        (Blank searches the usual places for Regina)',
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (form) => {
        if (!form.get('root')) return form.fail('root', 'Enter a folder');
        const path = (t: string): string => pathTarget(t, this.options.cwd).path;
        const engine = form.get('engine');
        const regina = /^(regina)?$/i.test(engine);
        if (!regina && !(await stat(path(engine)).then((x) => x.isFile(), () => false))) return form.fail('engine', 'Engine not found', `${path(engine)} is not a program. Type REGINA or the path of an engine.`);
        if (!regina && !(await access(path(engine), constants.X_OK).then(() => true, () => false))) return form.fail('engine', 'Engine cannot run', `${path(engine)} has no execute permission`);
        s.rexxEngine = regina ? 'regina' : path(engine);
        s.libraryRoot = path(form.get('root'));
        // Another engine gets this text as it was typed.
        s.rexxPath = regina && form.get('rexx') ? path(form.get('rexx')) : form.get('rexx');
        s.macroFolders = form.get('macros').split(',').map((m) => m.trim()).filter(Boolean).map(path);
        s.panelFolders = form.get('panels').split(',').map((m) => m.trim()).filter(Boolean).map(path);
        if (this.persist()) form.message = note('Settings saved');
      },
    });
  }

  private aiSettings(): Screen {
    return new AiSettingsScreen(this.ai, this.options.state, this, this.options.ai?.baseUrl ?? OPENAI_URL, () => { if (!this.exited) this.options.onChange(); });
  }

  private async openAi(screen: EditScreen, question: string, check: boolean): Promise<void> {
    const { path, name } = screen.target;
    const conversation = this.unnamed.get(screen) ?? this.ai.conversation(path);
    if (!path) this.unnamed.set(screen, conversation);
    const mark = screen.selection()?.mark;
    const panel = new AiScreen({
      name, fileName: path ? basename(path) : name, conversation,
      scope: () => screen.scope(mark), picked: mark !== undefined,
      changed: (selection) => screen.changedLines(selection), confirm: (selection) => screen.confirm(selection),
      key: () => this.ai.key(), model: () => this.settings.aiModel || DEFAULT_MODEL, baseUrl: this.options.ai?.baseUrl ?? OPENAI_URL,
      pad: () => this.settings.pad, onCopy: (text) => this.options.clipboard.write(text),
      onChange: () => { if (!this.exited) this.options.onChange(); },
      openSettings: () => this.push(this.aiSettings()),
      editable: !screen.session.readOnly, plan: (edits, selection) => screen.planEdits(edits, selection), take: (changes) => screen.takeChanges(changes),
      arrival: (event) => this.arrived.get(event) ?? 0,
    }, this);
    this.push(panel);
    if (check) await panel.prepare(question);
    else await panel.ask(question);
  }

  private keysPanel(): Screen {
    const own = this.settings.keys;
    const value = (n: number): string => own[String(n)] ?? DEFAULT_KEYS[(n - 1) % 12] ?? '';
    const numbers = Array.from({ length: 12 }, (_, i) => i + 1);
    const keyField = (n: number): string => ` F${String(n).padEnd(2)} ===> «k${n}${'_'.repeat(24 - String(n).length)}»`;
    return this.form({
      title: 'PF KEY DEFINITIONS', topic: 'SETTINGS', focus: 'k1',
      values: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i + 1}`, value(i + 1)])),
      rows: (cols) => [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' F13 to F24 are Shift+F1 to Shift+F12. A blank key returns to its default.',
        '',
        // Two keys side by side need 74 columns. In a narrower window the keys are in one column, in their order.
        ...(cols >= 74 ? numbers.map((n) => `${keyField(n)}   ${keyField(n + 12)}`) : [0, 12].flatMap((more) => numbers.map((n) => keyField(n + more)))),
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (form) => {
        const keys: Record<string, string> = {};
        for (let n = 1; n <= 24; n++) {
          const v = keyText(form.get(`k${n}`));
          if (v && v !== DEFAULT_KEYS[(n - 1) % 12]) keys[String(n)] = v;
        }
        this.settings.keys = keys;
        if (this.persist()) form.message = note('Keys saved');
      },
    });
  }

  // ------------------------------------------------------------------ submit

  /** What the panels of option 0.6 need. */
  private get submitHost(): SubmitPanelHost {
    return { settings: this.settings, cwd: this.options.cwd, form: (spec) => this.form(spec), push: (screen) => this.push(screen), persist: () => this.persist() };
  }

  /**
   * SUBMIT in an edit session. The JCL is checked before anything is sent. The first FTP
   * SUBMIT of a session asks for the password on a panel and goes on from there; a macro
   * cannot answer that panel, so ISREDIT SUBMIT needs a password that was given before.
   */
  private async submitJob(screen: Screen, lines: readonly JobLine[]): Promise<number> {
    const s = this.settings.submit;
    if (s.method === 'NONE') throw new CommandError('SUBMIT not set up', 'Choose FTP or CARD READER in option 0.6 SUBMIT (=0.6) first. Nothing was sent.');
    if (s.method === 'FTP' && (!s.ftp.host || !s.ftp.user)) throw new CommandError('SUBMIT not set up', 'Fill in HOST and USER ID in option 0.6.1 FTP (=0.6.1) first. Nothing was sent.');
    const job = checkJob(lines);
    if (s.method === 'READER') return this.runSubmit(screen, job, '');
    const known = this.ftpPassword?.key === ftpKey(s.ftp) ? this.ftpPassword.password : undefined;
    if (known !== undefined) return this.runSubmit(screen, job, known);
    if (screen instanceof EditScreen && screen.session.macroLevel) throw new CommandError('Password needed', 'A macro cannot ask for the FTP password. Enter SUBMIT yourself once in this session.');
    const panel = passwordPanel(this.submitHost, s.ftp, job.name, async (password) => {
      // Back to the file first: what the submit says is shown there.
      if (this.isTop(panel)) this.back();
      await this.runSubmit(screen, job, password);
    });
    this.push(panel);
    // Keys that were typed ahead must not become the password: a wrong one counts as a failed logon.
    this.queue = [];
    this.unseen = true;
    return 0;
  }

  /** J in a list of files: submits the file as it is saved. */
  private async submitFile(item: FileItem): Promise<Message | undefined> {
    if (item.entry.folder) return note('Invalid selection', 'J submits a file, not a folder', 'error');
    const file = await loadFile(item.entry.path);
    const top = this.stack.at(-1);
    if (top) await this.submitJob(top, file.lines.map((l, i) => ({ text: l.text, number: i + 1 })));
    return undefined;
  }

  /** Sends the job, with progress in the message line of `screen`, and shows its output. */
  private async runSubmit(screen: Screen, job: Job, password: string): Promise<number> {
    const s = this.settings.submit;
    const control = new AbortController();
    this.submitting = control;
    const progress = (text: string): void => {
      screen.message = note(text, `${text}. Esc stops the SUBMIT.`);
      if (!this.exited) this.options.onChange();
    };
    let result: SubmitResult;
    try {
      result = s.method === 'FTP'
        ? await submitFtp({ settings: s.ftp, password, job, signal: control.signal, progress, loggedOn: () => { this.ftpPassword = { key: ftpKey(s.ftp), password }; } })
        : await submitReader({ settings: s.reader, job, signal: control.signal, progress });
    } catch (e) {
      if (e instanceof LogonError) this.ftpPassword = undefined;
      // Nothing that a host or the network says may show the password.
      if (e instanceof CommandError) throw new CommandError(hide(e.short, password), hide(e.long, password), 12);
      throw new CommandError('Submit failed', hide(e instanceof Error ? e.message : String(e), password), 12);
    } finally {
      this.submitting = undefined;
    }
    const message = note(result.short, result.long, result.severity);
    screen.message = message;
    if (result.listing) {
      await this.edit(fileTarget(result.listing), { browse: true });
      const top = this.stack.at(-1);
      if (top) top.message = message;
    } else if (result.output) {
      const output = EditScreen.text(`${job.name} OUTPUT`, result.output, this.services);
      output.message = message;
      this.push(output);
    }
    return 0;
  }

  private help(topic: string): void {
    this.push(new TutorialScreen(this, topic));
  }

  // --------------------------------------------------------- edit and browse

  private get library(): LibraryConfig {
    return { root: this.settings.libraryRoot, extensions: this.settings.extensions };
  }

  private async locate(name: string, near: Target): Promise<Target> {
    const ds = /^(.*)\(.*\)$/.exec(near.name)?.[1];
    if (ds && /^[\w@#$-]{1,8}$/.test(name)) return memberTarget(this.library, { qualifiers: ds.split('.') }, name);
    // Relative names start at the folder of the edited file.
    return resolveTarget(name, this.library, near.path ? dirname(near.path) : this.options.cwd);
  }

  private async edit(target: Target, options: OpenOptions & { source?: string; profile?: string; macro?: string } = {}): Promise<void> {
    if (!options.browse) await this.inUse(target.path);
    this.opening++;
    let screen: EditScreen;
    try {
      screen = await EditScreen.open(target, this.services, { ...options, ...this.size });
    } finally {
      this.opening--;
    }
    // An initial macro may have ended the session already.
    if (screen.session.closed) {
      if (this.stack.length) this.stack.at(-1)!.message = note(`${basename(target.path)} processed`, 'The initial macro ended the edit session');
      else this.exit();
      return;
    }
    this.push(screen);
  }

  /** Option 1 or 2; with `command`, the Edit Command Entry panel of EDIT, VIEW or BROWSE without a name in an edit session. */
  private entryPanel(browse: boolean, command?: string): Screen {
    const f = this.settings.fields;
    const verb = browse ? 'BROWSE' : 'EDIT';
    const ids = ['project', 'group1', 'group2', 'group3', 'group4', 'type', 'member'];
    // END of the file that it opens goes back to the edit session, as the manual says, and not to this panel.
    const replace = (form: FormScreen): void => {
      const owner = this.ownerOf(form);
      if (command && owner.stack.at(-1) instanceof EditScreen && owner.stack.at(-1) !== form) owner.stack = owner.stack.filter((x) => x !== form);
    };
    return this.form({
      title: command ? `${command} COMMAND - ENTRY PANEL` : `${verb} - ENTRY PANEL`, topic: 'ENTRY', focus: f['project'] && f['group1'] && f['type'] ? 'member' : 'project',
      values: Object.fromEntries(ids.map((id) => [id, f[id] ?? ''])),
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' ISPF LIBRARY:',
        '    PROJECT ===> «project»',
        '    GROUP   ===> «group1_» ===> «group2_» ===> «group3_» ===> «group4_»',
        '    TYPE    ===> «type____»',
        '    MEMBER  ===> «member______»  (Blank or pattern for member selection list)',
        '',
        ' OTHER PARTITIONED OR SEQUENTIAL DATA SET, OR ANY FILE OR FOLDER:',
        '    DATA SET NAME  ===> «other_____________________________________________»',
        '',
        ' PROFILE NAME      ===> «profile_» (Blank defaults to data set type)',
        ...(browse ? [] : [
          '',
          ' INITIAL MACRO     ===> «macro___» (NONE skips the macro of the profile)',
        ]),
      ],
      submit: async (form, command) => {
        if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
        const profile = form.get('profile').toUpperCase();
        const macro = browse ? '' : form.get('macro').toUpperCase();
        const options = { browse, ...(profile ? { profile } : {}), ...(macro ? { macro } : {}) };
        const other = form.get('other');
        if (other) {
          const target = await resolveTarget(other, this.library, this.options.cwd);
          if (!(await this.openFolder(target.path, browse ? 'B' : 'E', options))) { await this.edit(target, options); replace(form); }
          return;
        }
        for (const id of ['project', 'group1', 'type']) if (!form.get(id)) return form.fail(id, `Enter ${id.replace('1', '')}`, 'Fill in PROJECT, GROUP and TYPE, or the path of a file');
        for (const id of ids) f[id] = form.get(id);
        this.persist();
        const groups = ['group1', 'group2', 'group3', 'group4'].map((g) => form.get(g)).filter(Boolean);
        const sets = groups.map((g): DataSet => ({ qualifiers: [form.get('project'), ...g.split('.'), form.get('type')] }));
        const member = form.get('member');
        if (!member || /[*%]/.test(member)) await this.memberList(sets, member || '*', options);
        else { await this.openMember(sets, member, options); replace(form); }
      },
    });
  }

  /**
   * EDIT, VIEW and BROWSE in an edit session: a member of the same library, a data set, a path
   * relative to the folder of the file, or the entry panel without a name. In a macro, ISREDIT
   * EDIT waits until the user has left the files that it opened: 0 when one was saved, else 4.
   */
  private async nested(screen: EditScreen, verb: 'EDIT' | 'VIEW' | 'BROWSE', operand: string): Promise<number> {
    const inMacro = screen.session.macroLevel > 0;
    // The file of an initial macro is not on the screen yet, so nothing can be opened above it.
    if (this.opening) throw new CommandError('Not in an initial macro', `${verb} works after the file is open`, 20);
    if (inMacro && !operand.trim()) throw new CommandError('Member name required', `ISREDIT ${verb} needs a member name or a pattern`, 12);
    const owner = this.ownerOf(screen);
    this.activate(owner);
    const base = owner.stack.at(-1);
    const saves = this.saves;
    try {
      await this.openNested(screen, verb, operand.trim());
    } catch (e) {
      // ISREDIT EDIT has its own return code for a member in use.
      if (inMacro && e instanceof CommandError && e.short === 'File in use') throw new CommandError(e.short, e.long, 14);
      throw e;
    }
    if (!inMacro) return 0;
    if (owner.stack.at(-1) !== base) {
      // Keys typed ahead must not change a file that the user has not seen yet.
      this.queue = [];
      this.unseen = true;
      this.options.onChange();
    }
    await new Promise<void>((resolve) => {
      const wait: Wait = {
        base, pumping: false,
        over: () => !base || !owner.stack.includes(base) || owner.stack.at(-1) === base,
        finish: () => { this.waits = this.waits.filter((w) => w !== wait); resolve(); },
      };
      this.waits.push(wait);
      this.settleWaits();
    });
    return verb === 'EDIT' && this.saves === saves ? 4 : 0;
  }

  private async openNested(screen: EditScreen, verb: 'EDIT' | 'VIEW' | 'BROWSE', name: string): Promise<void> {
    const browse = verb !== 'EDIT';
    if (!name) { this.push(this.entryPanel(browse, verb)); return; }
    const near = screen.target;
    const ds = /^(.*)\(.*\)$/.exec(near.name)?.[1];
    if (/[*%]/.test(name)) {
      // A member pattern shows a member list, of this library or of a data set in quotes.
      const quoted = parseDataSet(name);
      if (quoted?.member) await this.memberList([{ qualifiers: quoted.qualifiers }], quoted.member, { browse });
      else if (ds && /^[\w@#$*%-]{1,8}$/.test(name)) await this.memberList([{ qualifiers: ds.split('.') }], name, { browse });
      else throw new CommandError('Invalid name', 'Patterns with * and % select members of a library; this file is not a member');
      return;
    }
    const target = await this.locate(name, near);
    if (!(await this.openFolder(target.path, browse ? 'B' : 'E'))) await this.edit(target, { browse });
  }

  /**
   * ISPEXEC DISPLAY: shows the panel on the active screen until the user presses Enter without
   * a message, or END. Keys that were typed before it was drawn are not for it.
   */
  private display(run: PanelRun, popup: PopupPlace | undefined): Promise<DialogResult> {
    return new Promise((resolve) => {
      const owner = this.active;
      const panel: PanelScreen = new PanelScreen(run, this, {
        pad: () => this.settings.pad, ...(popup ? { popup } : {}),
        below: () => { const own = this.ownerOf(panel).stack; return own[own.indexOf(panel) - 1]; },
        done: (result) => end(result),
      });
      const wait: Wait = { base: panel, pumping: false, over: () => false, finish: () => end({ rc: 8 }) };
      const end = (result: DialogResult): void => {
        if (!this.waits.includes(wait)) return;
        this.waits = this.waits.filter((w) => w !== wait);
        for (const l of this.logicals) if (l.stack.includes(panel)) l.stack = l.stack.filter((x) => x !== panel);
        resolve(result);
        if (!this.exited) this.options.onChange();
      };
      this.waits.push(wait);
      owner.stack.push(panel);
      this.queue = [];
      this.unseen = true;
      this.options.onChange();
    });
  }

  private async openMember(sets: readonly DataSet[], member: string, options: { browse: boolean; profile?: string; macro?: string }): Promise<void> {
    const first = await memberTarget(this.library, sets[0]!, member);
    for (const ds of sets) {
      const t = await memberTarget(this.library, ds, member);
      if (await stat(t.path).then((x) => x.isFile(), () => false)) {
        await this.edit(options.browse ? t : first, { ...options, source: t.path });
        return;
      }
    }
    if (options.browse) throw new CommandError('Member not found', `${first.name} does not exist`);
    await this.edit(first, options);
  }

  private async memberList(sets: readonly DataSet[], pattern: string, options: ListOptions & { browse: boolean }): Promise<void> {
    const { browse } = options;
    const match = patternMatcher(pattern);
    const name = sets[0]!.qualifiers.join('.');
    const list = await ListScreen.open<FileItem>({
      title: browse ? 'BROWSE' : 'EDIT', subject: (width) => keepEnd(name, width), topic: 'LIST', heading: 'NAME', nameWidth: FILE_NAME, columns: FILES,
      load: async () => {
        const items = new Map<string, FileItem>();
        for (const ds of sets) {
          const entries = await listFolder(libraryPath(this.library, ds)).catch((): FileEntry[] => []);
          // The first group wins when several groups have the same member.
          for (const e of entries) if (!e.folder && !e.name.startsWith('.') && match(e.name) && !items.has(e.name)) items.set(e.name, fileItem(e));
        }
        return [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
      },
      act: (action, item) => this.fileAction(action === 'S' ? (browse ? 'B' : 'E') : action, item, () => this.openMember(sets, item.name, { ...options, browse: action === 'B' || action === 'V' || (action === 'S' && browse) })),
      command: async (text) => {
        const m = /^(?:S|SELECT|E|EDIT)\s+(\S+)$/i.exec(text);
        if (!m) return false;
        await this.openMember(sets, m[1]!, options);
        return true;
      },
    }, this);
    if (!list.count) throw new CommandError('No members found', `${name} has no members that match ${pattern}. Type a member name to create one.`);
    this.push(list);
  }

  /**
   * Shows the list of a folder, or of the names in a folder that match a pattern such as
   * /Users/me/*.bash. Returns false when `path` is neither, so the caller opens it as a file.
   * Only `strict` (option 3.4) fails when no name matches: EDIT opens such a path as a new
   * file, since names such as 100%.txt are common.
   */
  private async openFolder(path: string, select: 'E' | 'B', options: ListOptions = {}, strict = false): Promise<boolean> {
    if ((await stat(path).catch(() => undefined))?.isDirectory()) {
      await this.showFolder(path, select, options);
      return true;
    }
    const pattern = basename(path);
    const folder = dirname(path);
    // A real file whose name has a * or a ? is opened as it is.
    if (await stat(path).catch(() => undefined)) return false;
    const folderThere = (await stat(folder).catch(() => undefined))?.isDirectory() ?? false;
    if (strict && !folderThere && /[*?]/.test(folder)) throw new CommandError('Invalid pattern', 'Only the last part of the path can have * % or ?, as in /Users/me/*.bash');
    if (!/[*%?]/.test(pattern)) return false;
    if (!folderThere) {
      if (!strict) return false;
      throw new CommandError('Folder not found', `${folder} is not a folder`);
    }
    const re = patternRegExp(pattern);
    if (!(await listFolder(folder)).some((e) => re.test(patternName(e.name)))) {
      if (!strict) return false;
      throw new CommandError('No names match', `No file or folder in ${folder} matches ${pattern}`);
    }
    await this.showFolder(folder, select, options, pattern);
    return true;
  }

  /** The list of a folder; with `pattern` (* any text, % or ? one character, any case) only the names that match it. */
  private async showFolder(path: string, select: 'E' | 'B', options: ListOptions = {}, pattern?: string): Promise<void> {
    const re = pattern === undefined ? undefined : patternRegExp(pattern);
    const shown = pattern === undefined ? path : join(path, pattern);
    this.push(await ListScreen.open<FileItem>({
      title: 'DSLIST', subject: (width) => keepEnd(shown, width), topic: 'LIST', heading: 'NAME', nameWidth: FILE_NAME, columns: FILES_AND_FOLDERS,
      load: async () => [
        ...(dirname(path) === path ? [] : [fileItem({ name: '..', path: dirname(path), folder: true, link: false, size: 0, modified: new Date(0) })]),
        ...(await listFolder(path)).filter((e) => !re || re.test(patternName(e.name))).map(fileItem),
      ],
      act: (action, item) => {
        if (item.entry.folder && ['S', 'E', 'B', 'V'].includes(action)) return this.showFolder(item.entry.path, select, options).then(() => undefined);
        if (item.name === '..') return Promise.resolve(note('Invalid selection', 'Only S opens the folder above', 'error'));
        return this.fileAction(action === 'S' ? select : action, item, () => this.edit(fileTarget(item.entry.path), { ...options, browse: action === 'B' || action === 'V' || (action === 'S' && select === 'B') }));
      },
      command: async (text) => {
        const m = /^(?:S|SELECT|E|EDIT)\s+(.+)$/i.exec(text);
        if (!m) return false;
        await this.edit(pathTarget(m[1]!, path), { ...options, browse: select === 'B' });
        return true;
      },
    }, this));
  }

  private async fileAction(action: string, item: FileItem, open: () => Promise<void>): Promise<Message | undefined> {
    switch (action) {
      case 'E': case 'B': case 'V': await open(); return undefined;
      case 'D': this.push(this.confirmDelete(item.entry.path)); return undefined;
      case 'R': this.push(this.renamePanel(item.entry.path)); return undefined;
      case 'J': return this.submitFile(item);
      default: return note('Invalid selection', `"${action}" is not a command of this list`, 'error');
    }
  }

  // --------------------------------------------------------------- utilities

  private utilitiesMenu(): Screen {
    return this.form({
      title: 'UTILITY SELECTION MENU', topic: 'UTILITIES',
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        { option: '1', name: 'LIBRARY', text: 'Rename or delete a file or member' },
        { option: '3', name: 'MOVE/COPY', text: 'Move or copy a file or member' },
        { option: '4', name: 'DSLIST', text: 'List a folder; edit, browse, rename, delete' },
        { option: '12', name: 'SUPERCOMPARE', text: 'Compare files or folders; listing or patch' },
        { option: '14', name: 'SEARCH-FOR', text: 'Search files for text' },
      ],
      submit: async (form, command) => {
        if (!command) return;
        await this.utility(command.toUpperCase());
        form.set('cmd', '');
      },
    });
  }

  private async utility(n: string): Promise<void> {
    switch (n) {
      case '1': this.push(this.libraryUtility()); break;
      case '3': this.push(this.copyUtility()); break;
      case '4': this.push(this.listUtility()); break;
      case '12': this.push(this.compareUtility()); break;
      case '14': this.push(this.searchUtility()); break;
      default: throw new CommandError('Invalid option', `"${n}" is not an option of this menu`);
    }
  }

  private async existing(text: string): Promise<string> {
    if (!text) throw new CommandError('Enter a file', 'Type a path or a data set name such as P53.WORK.JCL(TEST)');
    const { path } = await resolveTarget(text, this.library, this.options.cwd);
    if (!(await stat(path).catch(() => undefined))) throw new CommandError('File not found', `${path} does not exist`);
    return path;
  }

  private libraryUtility(): Screen {
    return this.form({
      title: 'LIBRARY UTILITY', topic: 'UTILITIES', focus: 'cmd',
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        '    [[R]]  Rename           [[D]]  Delete',
        '',
        ' FILE OR MEMBER    ===> «file________________________________________________»',
      ],
      submit: async (form, command) => {
        const what = command.toUpperCase();
        if (what !== 'R' && what !== 'D') return form.fail('cmd', 'Enter R or D');
        const path = await this.existing(form.get('file'));
        this.push(what === 'R' ? this.renamePanel(path) : this.confirmDelete(path));
      },
    });
  }

  /** Fails when a panel edits this file, or a file in this folder; with `readOnlyToo` also when it only shows it. */
  private async inUse(path: string, except?: EditScreen, readOnlyToo = false): Promise<void> {
    const real = (p: string): Promise<string> => realpath(p).catch(() => p);
    for (const s of this.allScreens) {
      if (!(s instanceof EditScreen) || s === except || !s.target.path || (s.session.readOnly && !readOnlyToo)) continue;
      const inside = (await real(s.target.path)).startsWith((await real(path)) + sep);
      if (inside || (await sameFile(s.target.path, path))) throw new CommandError('File in use', `${s.target.path} is being ${s.session.readOnly ? 'shown' : 'edited'}`);
    }
  }

  private confirmDelete(path: string): Screen {
    return this.form({
      title: 'CONFIRM DELETE', topic: 'UTILITIES', focus: 'confirm',
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ...showPath(path),
        '',
        ' The file is deleted permanently. It does not go to the trash.',
        '',
        ' Type YES to delete the file, or press F3 to keep it ===> «confirm»',
      ],
      submit: async (form) => {
        if (form.get('confirm').toUpperCase() !== 'YES') return form.fail('confirm', 'Not deleted', 'Type YES in full to delete the file');
        await this.inUse(path);
        if ((await stat(path)).isDirectory()) throw new CommandError('Is a folder', 'Folders cannot be deleted here');
        await rm(path);
        await this.backAndReload(note(`${basename(path)} deleted`));
      },
    });
  }

  /** Asks what to do with unsaved changes. Nothing is saved or lost without an answer. */
  private confirmLeave(screen: EditScreen, jump: string | undefined): Screen {
    const { path } = screen.target;
    return this.form({
      title: 'CONFIRM LEAVE', topic: 'LEAVE', focus: 'answer',
      rows: (cols) => [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        // A part of a split screen can have only four rows: the name and the question must be in them.
        { plain: ` FILE:    ${keepEnd(basename(path), cols - 11)}` },
        [' Unsaved changes: S saves, D discards, F3 goes back ===> «answer»', ' S=Save D=Discard F3=Back ===> «answer»'].find((row) => row.length < cols) ?? ' S, D or F3 ===> «answer»',
        { plain: ` FOLDER:  ${dirname(path)}` },
        '',
        ' [[S]] - Save the changes and leave',
        ' [[D]] - Leave without saving; the changes are lost',
        ' Press F3, or Enter without an answer, to go back to editing.',
      ],
      submit: async (form, command) => {
        if (command) throw new CommandError('Invalid command', `"${command}" is not a command of this panel`);
        const answer = form.get('answer').toUpperCase();
        if (answer && answer !== 'S' && answer !== 'D') return form.fail('answer', 'Enter S or D', 'S saves, D leaves without saving, and F3 goes back to editing');
        this.back();
        if (answer) await screen.leave(answer === 'S', jump);
      },
    });
  }

  private renamePanel(path: string): Screen {
    return this.form({
      title: 'RENAME', topic: 'UTILITIES', focus: 'name', values: { name: basename(path) },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ...showPath(path),
        '',
        ' NEW NAME ===> «name_______________________________________________________»',
      ],
      submit: async (form) => {
        const name = form.get('name');
        if (name === basename(path)) return form.fail('name', 'Enter a new name');
        if (!name || /[/\\]/.test(name) || name === '.' || name === '..') return form.fail('name', 'Invalid name', 'Type a name without / or \\');
        await this.inUse(path);
        const to = join(dirname(path), name);
        await this.refuseExisting(path, to);
        await rename(path, to);
        await this.backAndReload(note(`Renamed to ${name}`));
      },
    });
  }

  /** On case-insensitive disks, TEST and test are one file, and renaming between them is fine. */
  private async refuseExisting(from: string, to: string): Promise<void> {
    const [a, b] = [await stat(from), await stat(to).catch(() => undefined)];
    if (b && !(a.ino === b.ino && a.dev === b.dev && from !== to && from.toLowerCase() === to.toLowerCase())) throw new CommandError('Already exists', `${to} already exists`);
  }

  private async backAndReload(message: Message): Promise<void> {
    this.back(message);
    const top = this.stack.at(-1);
    if (top instanceof ListScreen) await top.reload();
  }

  private copyUtility(): Screen {
    return this.form({
      title: 'MOVE/COPY UTILITY', topic: 'UTILITIES', focus: 'cmd', values: { replace: 'NO' },
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        '    [[C]]  Copy             [[M]]  Move',
        '',
        ' FROM              ===> «from________________________________________________»',
        ' TO                ===> «to__________________________________________________»',
        '',
        ' REPLACE EXISTING  ===> «replace»    (YES or NO)',
      ],
      submit: async (form, command) => {
        const what = command.toUpperCase();
        if (what !== 'C' && what !== 'M') return form.fail('cmd', 'Enter C or M');
        const from = await this.existing(form.get('from'));
        if (!(await stat(from)).isFile()) return form.fail('from', 'Not a file', 'Only single files can be moved or copied');
        if (!form.get('to')) return form.fail('to', 'Enter a file or folder');
        let { path: to } = await resolveTarget(form.get('to'), this.library, this.options.cwd);
        if ((await stat(to).catch(() => undefined))?.isDirectory()) to = join(to, basename(from));
        const same = await Promise.all([stat(from), stat(to).catch(() => undefined)]);
        // Copying a file onto itself would empty it on some systems.
        if (same[1] && same[0].ino === same[1].ino && same[0].dev === same[1].dev) return form.fail('to', 'Same file', 'FROM and TO are the same file');
        if (same[1] && form.get('replace').toUpperCase() !== 'YES') return form.fail('replace', 'Already exists', `${to} exists; type YES to replace it`);
        await this.inUse(to);
        if (what === 'M') await this.inUse(from);
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to);
        if (what === 'M') await rm(from);
        form.message = note(what === 'M' ? 'File moved' : 'File copied', `${from} to ${to}`);
      },
    });
  }

  private listUtility(): Screen {
    return this.form({
      title: 'DATA SET LIST UTILITY', topic: 'UTILITIES', focus: 'path', values: { path: this.settings.fields['folder'] || this.options.cwd },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' FOLDER ===> «path___________________________________________________________»',
      ],
      submit: async (form) => {
        const { path } = pathTarget(form.get('path') || '.', this.options.cwd);
        if (!(await this.openFolder(path, 'E', {}, true))) return form.fail('path', 'Folder not found', `${path} is not a folder. A pattern such as /Users/me/*.bash lists the matching names`);
        this.settings.fields['folder'] = form.get('path');
        this.persist();
      },
    });
  }

  private searchUtility(): Screen {
    return this.form({
      title: 'SEARCH-FOR UTILITY', topic: 'SEARCH', focus: 'text', values: searchValues(this.settings.fields, this.options.cwd), rows: SEARCH_ROWS,
      submit: async (form) => {
        const request = readSearch(form);
        if (!request) return;
        const root = pathTarget(form.get('path') || '.', this.options.cwd).path;
        if (!(await stat(root).catch(() => undefined))?.isDirectory()) return form.fail('path', 'Folder not found', `${root} is not a folder`);
        const result = await this.runSearch(form, root, request);
        rememberSearch(form, this.settings.fields);
        const message = searchMessage(result, request);
        if (!result.hits.length) form.message = message;
        else {
          const list = await this.hitList(root, request, result.hits);
          list.message = message;
          this.push(list);
        }
        this.persist();
      },
    });
  }

  /** Searches while `screen` shows the progress. */
  private runSearch(screen: Screen, root: string, request: SearchRequest): Promise<SearchResult> {
    this.searching = new AbortController();
    let shown = Date.now();
    return searchFiles({
      ...request, root, signal: this.searching.signal,
      onProgress: (files, hits) => {
        if (Date.now() - shown < PROGRESS_MS) return;
        shown = Date.now();
        screen.message = note(`${files} files, ${hits} found. Esc stops`);
        this.options.onChange();
      },
    }).finally(() => { this.searching = undefined; screen.message = undefined; });
  }

  /** The lines that a search found, or without a search string the files. */
  private hitList(root: string, request: SearchRequest, found: readonly SearchHit[]): Promise<ListScreen<HitItem>> {
    const { text } = request;
    const toItem = (hit: SearchHit): HitItem => {
      const path = join(root, hit.path);
      const facts = { folder: false, size: hit.size ?? 0, modified: new Date(hit.modified ?? 0), text: hit.text };
      if (text) return { ...facts, name: `${hit.path}:${hit.line}`, color: 'blue', path, line: hit.line };
      return { ...facts, name: hit.path, color: 'green', path, line: 1 };
    };
    let items = found.map(toItem);
    return ListScreen.open<HitItem>({
      title: 'SEARCH-FOR', subject: (width) => (text ? keepStart(text, width) : keepEnd(root, width)), topic: 'SEARCH', cutStart: true,
      ...(text ? { heading: 'FILE AND LINE', nameWidth: 40, leastName: 16, columns: HITS } : { heading: 'NAME', nameWidth: FILE_NAME, columns: FILES }),
      // Coming back from a file shows the list as it was. Only REFRESH takes the time to search again.
      load: async () => items,
      refresh: async (list) => {
        const result = await this.runSearch(list, root, request);
        items = result.hits.map(toItem);
        list.message = searchMessage(result, request);
      },
      act: async (action, item) => {
        if (!['S', 'E', 'B', 'V'].includes(action)) return note('Invalid selection', 'Use S, E or B', 'error');
        return this.openHit(item, action === 'B' || action === 'V');
      },
    }, this);
  }

  /** Opens a file of the result, which can have changed since the search. */
  private async openHit(item: HitItem, browse: boolean): Promise<Message | undefined> {
    // Without this, editing a file that is gone would look like a new, empty one.
    const there = await stat(item.path).then(() => true, (e: unknown) => !(e instanceof Error && 'code' in e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')));
    if (!there) return note('File not found', `${item.name} is gone. REFRESH searches again.`, 'error');
    await this.edit(fileTarget(item.path), { line: item.line, browse });
    const top = this.stack.at(-1);
    if (!(top instanceof EditScreen) || top.target.path !== item.path) return undefined;
    const count = top.session.dataLines().length;
    if (item.line > Math.max(1, count)) {
      // What the editor says about recovery data or the encoding still matters, so it stays in full.
      top.message = note(`Line ${item.line} is gone`, top.message?.long ?? `The file has only ${count} line${count === 1 ? '' : 's'} now`, 'warning');
    }
    return undefined;
  }

  // ----------------------------------------------------------------- compare

  private compareUtility(): Screen {
    return this.form({
      title: 'SUPERCOMPARE UTILITY', topic: 'UTILITIES', focus: 'new', values: compareValues(this.settings.fields), rows: COMPARE_ROWS,
      submit: async (form) => {
        const request = readCompare(form);
        if (!request) return;
        const sides = await this.compareSides(form);
        if (!sides) return;
        const { newPath, oldPath, folders } = sides;
        let patchPath = '';
        let inside = '';
        if (request.patch) {
          // Relative names are in the current folder.
          if (!form.get('patch')) form.set('patch', `${basename(newPath)}.patch`);
          patchPath = pathTarget(form.get('patch'), this.options.cwd).path;
          if ((await stat(patchPath).catch(() => undefined))?.isDirectory()) return form.fail('patch', 'Is a folder', `${patchPath} is a folder; type the name of the patch file`);
          for (const [side, path] of [['NEW', newPath], ['OLD', oldPath]] as const) {
            if (!folders && (await sameFile(patchPath, path))) return form.fail('patch', `Same file as ${side}`, `The patch file must not replace ${side}`);
            if (folders && (await this.isInside(patchPath, path))) inside ||= side;
          }
          // In a folder, PATCH FILE may name a source file by mistake, such as src/main.c: only an old patch is replaced.
          if (inside && (await stat(patchPath).catch(() => undefined)) && !(await looksLikePatch(patchPath).catch(() => false))) {
            return form.fail('patch', 'Not a patch file', `${patchPath} is a file in ${inside} and not a patch; type another name for the patch file`);
          }
          // The patch is written later, after the compare, and must not replace a file that a panel edits.
          await this.inUse(patchPath);
        }
        const result = await this.runCompare(form, { newPath, oldPath, ...request, ...(patchPath ? { skip: [patchPath] } : {}) });
        rememberCompare(form, this.settings.fields);
        this.persist();
        const { counts } = result;
        if (!differs(counts) && !counts.unreadable) {
          form.message = note('No differences', `NEW and OLD are the same${folders ? ` in ${counts.files} files` : ''}${request.patch ? '; no patch was written' : ''}`);
          return;
        }
        if (!request.patch) { this.push(this.compareListing(newPath, oldPath, request, result)); return; }
        const bytes = Buffer.concat(result.patch);
        const done = patchMessage(patchPath, basename(oldPath), folders, counts, request.context, inside);
        const known = await fingerprint(patchPath);
        if (known) { this.push(this.confirmReplace(patchPath, bytes, known, done)); return; }
        await this.writePatch(patchPath, bytes, undefined);
        form.message = done;
      },
    });
  }

  /** NEW and OLD as two files or two folders; a file and a folder mean the file of that name in the folder, as for diff. */
  private async compareSides(form: FormScreen): Promise<{ newPath: string; oldPath: string; folders: boolean } | undefined> {
    const paths: Record<'new' | 'old', string> = { new: '', old: '' };
    for (const id of ['new', 'old'] as const) {
      try {
        paths[id] = await this.existing(form.get(id));
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        form.fail(id, e.short, e.long);
        return undefined;
      }
    }
    const kind = async (path: string): Promise<'folder' | 'file' | 'other'> => {
      const st = await stat(path);
      return st.isDirectory() ? 'folder' : st.isFile() ? 'file' : 'other';
    };
    const kinds = { new: await kind(paths.new), old: await kind(paths.old) };
    for (const id of ['new', 'old'] as const) if (kinds[id] === 'other') { form.fail(id, 'Not a file', `${paths[id]} is neither a file nor a folder`); return undefined; }
    if (kinds.new !== kinds.old) {
      const [folder, file] = kinds.new === 'folder' ? (['new', 'old'] as const) : (['old', 'new'] as const);
      paths[folder] = join(paths[folder], basename(paths[file]));
      if (!(await stat(paths[folder]).catch(() => undefined))?.isFile()) { form.fail(folder, 'File not found', `${paths[folder]} is not a file`); return undefined; }
    }
    return { newPath: paths.new, oldPath: paths.old, folders: kinds.new === 'folder' && kinds.old === 'folder' };
  }

  /** True when `path` is in the folder or a folder in it, also through links. */
  private async isInside(path: string, folder: string): Promise<boolean> {
    const real = async (p: string): Promise<string> => realpath(p).catch(() => resolve(p));
    return join(await real(dirname(path)), basename(path)).startsWith((await real(folder)) + sep);
  }

  /** Compares while `screen` shows the progress. Escape stops it. */
  private runCompare(screen: Screen, options: Omit<TreeCompareOptions, 'signal' | 'onProgress'>): Promise<TreeCompareResult> {
    this.searching = new AbortController();
    let shown = Date.now();
    return compareTrees({
      ...options, signal: this.searching.signal,
      onProgress: (files) => {
        if (Date.now() - shown < PROGRESS_MS) return;
        shown = Date.now();
        screen.message = note(`${files} files compared. Esc stops`);
        this.options.onChange();
      },
    }).finally(() => { this.searching = undefined; screen.message = undefined; });
  }

  /** The differences in a BROWSE panel, with the summary on top. EDIT and BROWSE open the file of a line. */
  private compareListing(newPath: string, oldPath: string, request: CompareRequest, result: TreeCompareResult): Screen {
    const { listing, counts, folders } = result;
    const head = compareSummary(newPath, oldPath, folders, counts, request, listing.cut);
    const screen = EditScreen.text(`SUPERCOMPARE ${basename(newPath)}`, [...head, ...listing.lines], this.services, {
      type: 'DIFF',
      open: async (index, browse) => {
        const place = listing.place(index - head.length);
        if (!place) throw new CommandError('No file on this line', 'Put the cursor on a line of a file, or scroll it to the top, and enter EDIT or BROWSE again');
        if (!(await stat(place.path).catch(() => undefined))) throw new CommandError('File not found', `${place.path} is gone`);
        await this.edit(fileTarget(place.path), { line: place.line, browse });
      },
    });
    screen.message = listingMessage(folders, counts);
    return screen;
  }

  /** Asks before an existing patch file is replaced. */
  private confirmReplace(path: string, bytes: Buffer, known: Fingerprint, done: Message): Screen {
    return this.form({
      title: 'CONFIRM REPLACE', topic: 'UTILITIES', focus: 'confirm',
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        ' Type YES to replace the patch file, or press F3 to keep it ===> «confirm»',
        '',
        ...showPath(path),
        { plain: ` PATH:    ${path}` },
        '',
        ' The file exists. What is in it now is lost when it is replaced.',
      ],
      submit: async (form) => {
        if (form.get('confirm').toUpperCase() !== 'YES') return form.fail('confirm', 'Not replaced', 'Type YES in full to replace the patch file, or press F3 to keep it');
        await this.inUse(path);
        await this.writePatch(path, bytes, known);
        this.back(done);
      },
    });
  }

  /** Writes the patch as the editor saves a file. `known` is the file that the user agreed to replace. */
  private async writePatch(path: string, bytes: Buffer, known: Fingerprint | undefined): Promise<void> {
    try {
      await mkdir(dirname(path), { recursive: true });
      await saveFile(path, bytes, known);
    } catch (e) {
      if (e instanceof CommandError && e.short === 'File changed on disk') throw new CommandError('Patch file changed', `Another program changed ${path} meanwhile; it was not replaced. Compare again.`);
      if (e instanceof CommandError) throw new CommandError('Patch not written', e.long);
      throw e;
    }
  }

  // ---------------------------------------------------- commands and macros

  /** A command does not hold the event queue, so it goes on while another logical screen is used. */
  private commandPanel(): Screen {
    const form = this.form({
      title: 'COMMAND ENTRY PANEL', topic: 'COMMAND', focus: 'line',
      rows: (cols) => [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        cols > 73 ? ' ENTER SYSTEM COMMAND, A SHELL SUCH AS BASH, OR %NAME FOR A REXX PROGRAM:' : ' COMMAND, SHELL OR %REXX PROGRAM:',
        '',
        ' ===> «line__________________________________________________________________»',
        '',
        { plain: ` Commands run in ${this.options.cwd}`, fg: 'blue' },
      ],
      submit: async () => {
        const line = form.get('line');
        if (!line) return;
        // =3.4 and =X leave the panel from this field too; no system command starts like that.
        if (/^=[\w.]+$/.test(line)) { await this.jump(line.slice(1).toUpperCase()); return; }
        screen.remember(line);
        const rexx = /^%(\S+)\s*(.*)$/.exec(line);
        if (rexx) { await this.runProgram(rexx[1]!, rexx[2] ?? ''); return; }
        screen.run({ command: line, cwd: this.options.cwd, helper: this.options.helper, env: programEnvironment(), ...this.outputOptions(screen) });
      },
    });
    const screen = new CommandScreen(form, this);
    return screen;
  }

  /** How the output of option 6 reaches the clipboard and the screen. */
  private outputOptions(screen: Screen): { onCopy(text: string): void; onChange(): void } {
    return {
      onCopy: (text) => void this.options.clipboard.write(text).catch((e: unknown) => { screen.message = note('Copy failed', String(e), 'error'); this.options.onChange(); }),
      onChange: () => { if (!this.exited) this.options.onChange(); },
    };
  }

  private async runProgram(name: string, args: string): Promise<void> {
    // A REXX program outside the editor gets an empty, read-only session.
    const screen = EditScreen.text(`REXX - ${name}`, [], this.services);
    const rc = await this.runner.run(screen.session, name, args);
    if (rc === undefined) throw new CommandError('Program not found', `${name} is not in the macro folders: ${this.settings.macroFolders.join(', ')}`);
    this.output.push('', `*** Return code ${rc}`);
  }

  private async runMacro(s: EditSession, name: string, args: string): Promise<number | undefined> {
    return this.runner.run(s, name, args);
  }

  /** SAY. A loop must not fill the memory, so the output has a limit. */
  private say(text: string): void {
    if (this.outputSize > MAX_OUTPUT) return;
    this.outputSize += text.length + 50;
    this.output.push(this.outputSize > MAX_OUTPUT ? '*** The output was cut off here' : text);
  }

  /** Shows what a macro wrote with SAY, after it has ended. */
  private showOutput(): void {
    if (!this.output.length || this.runner.running) return;
    const lines = this.halted ? this.output.filter((l) => !/^\s*\d+ \+\+\+ |^Error 4 running /.test(l)) : this.output;
    this.halted = false;
    this.output = [];
    this.outputSize = 0;
    if (!lines.length) return;
    const top = this.stack.at(-1);
    if (top instanceof CommandScreen) { top.show(lines, this.outputOptions(top)); return; }
    this.push(EditScreen.text('REXX OUTPUT', lines, this.services));
  }

  /** PULL: shows the output so far and waits for one line. */
  private ask(): Promise<string> {
    const recent = this.output.slice(-12);
    return new Promise((resolve) => {
      this.prompt = resolve;
      const form: Screen = this.form({
        title: 'REXX INPUT', topic: 'MACROS', focus: 'line',
        rows: ['', ' ===> «line__________________________________________________________________»', '', ...recent.map((t): FormRow => ({ plain: ` ${t}`, fg: 'blue' }))],
        submit: async (f) => {
          const answer = f.raw('line');
          this.prompt = undefined;
          this.stack.pop();
          resolve(answer);
        },
      });
      this.push(form);
      this.options.onChange();
      void this.answer();
    });
  }
}

/** Columns for names in a usual window. */
const FILE_NAME = 24;
const SIZE_WIDTH = 10;

/** The date without the time, 28/September/2026, and in its short form 28/Sep/2026. A month always has letters. */
const longDate = (t: Date): string => showTime(t).slice(0, TIME_WIDTH - 6).trimEnd();
const shortDate = (t: Date): string => longDate(t).replace(/[^/]+(?=\/\d+$)/, (month) => month.slice(0, 3));

/**
 * What lists of files show after the name, from everything to nothing. The narrower the
 * window, the less: the time goes first, then the month gets shorter, and then the size
 * goes. FOLDER always stays: without a column of its own it is where files have their size
 * or their date. A list without folders does not need that.
 */
function fileColumns(folders: boolean): ListColumns<ListItem & FileFacts>[] {
  const dates = [[TIME_WIDTH, showTime], [TIME_WIDTH - 6, longDate], [11, shortDate]] as const;
  const colors = (date: number) => (item: ListItem & FileFacts): readonly (readonly [number, Color])[] => (item.folder ? [[0, 'turquoise']] : [[0, 'blue'], [date, 'yellow']]);
  const all = dates.map(([date, show]): ListColumns<ListItem & FileFacts> => ({
    heading: `${'CHANGED'.padEnd(date)}  ${'SIZE'.padStart(SIZE_WIDTH)}  TYPE`, width: date + SIZE_WIDTH + 10, colors: colors(date),
    detail: (item) => (item.folder ? `${' '.repeat(date + SIZE_WIDTH + 4)}FOLDER` : `${show(item.modified).padEnd(date)}  ${String(item.size).padStart(SIZE_WIDTH)}`),
  }));
  const [date, show] = dates[2];
  return [
    ...all,
    {
      heading: `${'CHANGED'.padEnd(date)}  ${'SIZE'.padStart(SIZE_WIDTH)}`, width: date + SIZE_WIDTH + 2, colors: colors(date),
      detail: (item) => (item.folder ? 'FOLDER'.padStart(date + SIZE_WIDTH + 2) : `${show(item.modified).padEnd(date)}  ${String(item.size).padStart(SIZE_WIDTH)}`),
    },
    { heading: 'CHANGED', width: date, colors: colors(date), detail: (item) => (item.folder ? 'FOLDER' : show(item.modified)) },
    folders
      ? { heading: 'TYPE', width: 6, colors: colors(date), detail: (item) => (item.folder ? 'FOLDER' : '') }
      : { heading: '', width: 0, detail: () => '' },
  ];
}
const FILES_AND_FOLDERS = fileColumns(true);
const FILES = fileColumns(false);
/** Found lines have their text next to the name, as long as both have some room. */
const HITS: readonly ListColumns<HitItem>[] = [
  { heading: 'TEXT', width: 16, best: 60, detail: (item) => item.text, colors: () => [[0, 'green']] },
  { heading: '', width: 0, detail: () => '' },
];

type ListOptions = { readonly profile?: string; readonly macro?: string };

/** Panel rows for a file: its name and its folder, each in as many rows as it needs. */
function showPath(path: string): { plain: string }[] {
  return [{ plain: ` FILE:    ${basename(path)}` }, { plain: ` FOLDER:  ${dirname(path)}` }];
}

/** The same colors in every list of files: names as the data in the editor, and folders in one color from the name to the word FOLDER. */
function fileItem(entry: FileEntry): FileItem {
  const { name, folder, size, modified } = entry;
  return { name, folder, size, modified, color: folder ? 'turquoise' : 'green', entry };
}

/** The FTP password belongs to these settings; another host or user needs its own. */
const ftpKey = (f: FtpSettings): string => `${f.system} ${f.host} ${f.port} ${f.user} ${f.security}`;

/** Takes the password out of a text, in case a host repeats it. */
const hide = (text: string, password: string): string => (password ? text.split(password).join('********') : text);
