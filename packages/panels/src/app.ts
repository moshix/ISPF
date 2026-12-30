import { access, constants, copyFile, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { CommandError, MIN_COLS, MIN_ROWS, THEMES, fitting, keepEnd, keepStart, themeById, type EditSession, type Color, type InputEvent, type Message, type Run, type ScreenFrame, type Theme, type Position } from '@ispf/core';
import { compareTrees, differs, fileTarget, fingerprint, libraryPath, listFolder, memberTarget, parseDataSet, pathTarget, patternMatcher, patternName, patternRegExp, resolveTarget, sameFile, saveFile, searchFiles, showTime, TIME_WIDTH, type DataSet, type FileEntry, type Fingerprint, type LibraryConfig, type SearchHit, type SearchResult, type Settings, type Target, type TreeCompareOptions, type TreeCompareResult } from '@ispf/files';
import { LogonError, checkJob, loadFile, submitFtp, submitReader, type FtpSettings, type Job, type JobLine, type SubmitResult } from '@ispf/files';
import { DialogCancelled, MacroContext, MacroRunner, TableDisplays, createEngine, ispfLog, type DialogTrace, type StopAnswer, fileId, libraryCandidates, programEnvironment, whyProtected, type DeleteQuestion, type DialogHost, type DialogResult, type DialogTable, type MacroOrigin, type MacroRun, type PopupPlace, type SaveConflict, type TableLibraries } from '@ispf/macro';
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
import { builtInMessage, findBuiltIn } from './builtinfiles.ts';
import { Calendar } from './calendar.ts';
import { connectBreakpoints, openBreakpoints } from './dialogtest/breakpoints.ts';
import { EditList } from './dialogtest/editlist.ts';
import type { DialogTestPort } from './dialogtest/host.ts';
import { openLog } from './dialogtest/log.ts';
import { dialogTestMenu } from './dialogtest/menu.ts';
import { DialogTestSession } from './dialogtest/session.ts';
import { openTables } from './dialogtest/tables.ts';
import { logFolder, openTraces } from './dialogtest/traces.ts';
import { FreeCursor } from './freecursor.ts';
import { CopyrightVisits, PRIMARY_MENU, builtInMenu, insteadOf, jumpTo, loadPrimaryMenu, loadSubmenu, menuForm, type MenuFunction, type MenuHost, type Selection, type SelectionMenu } from './primarymenu.ts';
import { PanelScreen, type PanelOptions } from './panelscreen.ts';
import { TableScreen } from './tablescreen.ts';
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
  /** Rows of the lower part when the user divided the window, so that a lower window keeps them if it can. */
  readonly below?: number;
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
  /** The program that waits. */
  readonly run: MacroRun | undefined;
  /** It waits at a breakpoint of Dialog Test, until the user enters G or C there. */
  readonly breakpoint?: true;
}
/** A question of a program, READ, or PULL. It is on the screen until it is answered; nothing else gets keys meanwhile. */
interface Question {
  readonly run: MacroRun;
  /** The program was stopped before the question was shown, so nobody has to answer it. */
  readonly void: () => boolean;
  readonly show: () => void;
  /** Ends the question; undefined when the user leaves the panel or stops the program. */
  readonly answer: (text: string | undefined) => void;
}
/** What the programs wrote that the user started in one session, until it is shown. */
interface Output {
  /** The split screen where they started. */
  readonly screen: object;
  lines: string[];
  size: number;
  /** A CLIST wrote something, so the panel is not called REXX. */
  clist: boolean;
  /** The user stopped the program, so REXX's own report of that is not shown. */
  halted: boolean;
  /** More will come, although no program runs. */
  held: boolean;
}
const MAX_SCREENS = 8;
/** A panel needs so many rows. A part of a split screen with fewer shows only its first ones. */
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
  /**
   * The inputs and other tasks, such as opening a file at the start, that have not ended. Several are
   * there only when macros wait for the user: a macro belongs to the input that started it.
   */
  private tasks = 0;
  /** Files that are being opened, whose initial macros can be running. */
  private opening = 0;
  /** The paths of those that are not only to be looked at. */
  private readonly toEdit: string[] = [];
  /** A question about unsaved changes was opened and not drawn yet. */
  private unseen = false;
  /** Which panels the window showed, with their first rows, and since when. Keys can be typed ahead, for an older view than the newest. */
  private views: { readonly at: number; readonly parts: ReadonlyMap<Screen, number> }[] = [];
  /** A frame is made only to find the cursor. */
  private finding = false;
  /**
   * The panel that the user went to in a part that is too low for it, and works with there. Any
   * other panel on top of the active screen gets the whole window instead of such a part: one that
   * was opened from it, also by a macro in the middle of a key, needs room to be read.
   */
  private inPlace: Screen | undefined;
  /** The part of the last click, for the dragging after it. */
  private pressed: Region | undefined;
  private readonly free = new FreeCursor((screen) => this.measure(screen));
  private exited = false;
  /** The question that is on the screen, and those that come after it. */
  private prompt: Question | undefined;
  private readonly questions: Question[] = [];
  /** An input for a question is being handled. */
  private answering = false;
  private readonly outputs = new Map<EditSession, Output>();
  /** Macros that wait for the user, the innermost one last. */
  private waits: Wait[] = [];
  /** Number of edit sessions that ended with a save, for the return code of ISREDIT EDIT. */
  private saves = 0;
  private searching: AbortController | undefined;
  /** A SUBMIT that is talking to the host; Escape stops it. */
  private submitting: AbortController | undefined;
  /** The FTP password of this session, for the host, port and user that it was accepted for. Never saved. */
  private ftpPassword: { readonly key: string; readonly password: string } | undefined;
  private readonly settings: Settings;
  private readonly runner: MacroRunner;
  /** The folders of the files in which macros ran. The file of an initial macro is not in a stack yet. */
  private readonly macroPaths = new WeakMap<EditSession, string>();
  private readonly menuHost: MenuHost;
  /** The menus that are panels, by the form that shows them. */
  private readonly menus = new WeakMap<Screen, SelectionMenu>();
  /** Menus that took the place of the one that named them in ZPARENT. END there goes back, so that two menus cannot send the user to each other forever. */
  private readonly chained = new WeakSet<Screen>();
  /** Each visit to option 7, by its menu. It ends when that menu is no longer in a stack. */
  private readonly tests = new Map<Screen, DialogTestSession>();
  /** The traces and breakpoints of these visits, for the programs that run on the same logical screen. */
  private readonly traces = new WeakMap<object, { readonly trace: DialogTrace; readonly screen: string }>();
  /** The logical screens where the user cancelled a program at a breakpoint, while it is still ending. */
  private readonly cancelling = new Set<Logical>();
  /** Breakpoints that were reached while a question was on the screen, which gets all keys. They are shown after it. */
  private readonly held: (() => void)[] = [];
  private readonly dialogHost: DialogHost;
  private readonly visits = new CopyrightVisits();
  /** Set until the first menu has been read. */
  private starting: Promise<void> | undefined;
  /** Files that are to be opened as soon as that is done. */
  private readonly toOpen: (() => Promise<void>)[] = [];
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
    const pools = { shared: new Map<string, string>(), profile: profileVariables, saveProfile: () => state.saveVariables(Object.fromEntries(profileVariables)) };
    this.menuHost = { panelFolders: () => this.settings.panelFolders, system: (name) => this.menuVariable(name), pools };
    this.dialogHost = {
      panelFolders: () => this.settings.panelFolders, builtInPanel: (name) => findBuiltIn('panels', name), builtInMessage,
      systemVariable: (name, session) => this.menuVariable(name, session),
      display: (run, popup, session) => this.display(session, popup, (panel) => new PanelScreen(run, this, panel)),
      displayTable: (view, popup, session) => this.display(session, popup, (panel) => new TableScreen(view, this, panel)),
      replaceTable: (conflict, run, ending) => this.askReplace(conflict, run, ending), saveTables: (tables, run) => this.askSave(tables, run),
    };
    this.runner = new MacroRunner(
      () => createEngine(this.settings.rexxEngine, options.helper, this.settings.rexxPath),
      () => this.settings.macroFolders,
      pools,
      {
        // Leaving the input panel answers PULL with an empty line.
        say: (t, run) => this.say(t, run), pull: async (run) => (await this.ask(run)) ?? '', read: (run) => this.ask(run),
        dialog: this.dialogHost,
      },
      {
        clistFolders: () => this.settings.clistFolders,
        builtInProgram: (name) => findBuiltIn('programs', name),
        screen: (session) => this.logicals.find((l) => l.stack.some((s) => s instanceof EditScreen && s.session === session)) ?? this.active,
        clist: {
          cwd: (session) => this.macroPaths.get(session) ?? options.cwd,
          library: () => this.library, protectedPaths: () => this.protectedPaths(),
          busy: (path, id) => this.whyInUse(path, id),
          confirm: (question, run) => this.askDelete(question, run),
          screenSize: () => ({ lines: this.size.rows, columns: this.size.cols }),
        },
        tableLibraries: () => this.tableLibraries(),
        trace: (screen) => this.traces.get(screen),
        log: (short, long) => ispfLog(logFolder(state.folder)).message(short, long),
      },
    );
    this.services = {
      state, nav: this, clipboards: new Map(), consumed: undefined,
      inUse: (path, except, readOnlyToo) => this.inUse(path, except, readOnlyToo),
      protect: (screen, path) => this.protect(screen, path),
      locate: (name, near) => this.locate(name, near),
      clipboardRead: () => options.clipboard.read(),
      clipboardWrite: (t) => options.clipboard.write(t),
      runMacro: (screen, name, args, origin) => this.runMacro(screen, name, args, origin),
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
    // The first start goes on, and leads to the same menu.
    if (this.starting) return;
    // The built-in menu is there at once. Keys and files wait until the one of the user has been read.
    this.stack = [this.menuScreen(builtInMenu(this.menuHost))];
    this.tasks++;
    this.options.onChange();
    this.starting = this.finishStart();
  }

  private async finishStart(): Promise<void> {
    try {
      await this.toMenu();
      for (let open = this.toOpen.shift(); open; open = this.toOpen.shift()) await open();
    } catch (e) {
      this.fail(e);
    } finally {
      this.starting = undefined;
      this.opened();
    }
  }

  async openFile(name: string, options: OpenOptions = {}): Promise<void> {
    if (this.starting) { this.toOpen.push(() => this.openHere(name, options)); return this.starting; }
    if (this.tasks) return;
    // Busy, so that Escape can stop an initial macro and typed keys wait.
    this.tasks++;
    await this.openHere(name, options);
    this.opened();
  }

  async openTwo(upper: FileToOpen, lower: FileToOpen): Promise<void> {
    if (this.starting) { this.toOpen.push(() => this.openBoth(upper, lower)); return this.starting; }
    if (this.tasks) return;
    this.tasks++;
    await this.openBoth(upper, lower);
    this.opened();
  }

  private async openBoth(upper: FileToOpen, lower: FileToOpen): Promise<void> {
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
      if (!this.stack.length) { this.active.direct = false; await this.toMenu(); }
      this.fail(e);
    }
  }

  private opened(): void {
    this.tasks--;
    this.showOutput();
    this.noteMenus();
    if (!this.exited) this.options.onChange();
    void this.pump();
  }

  resize(rows: number, cols: number): void {
    this.pressed = undefined;
    this.rows = rows;
    this.cols = cols;
    this.options.onChange();
  }

  private get size(): { rows: number; cols: number } {
    // A fixed size that is larger than the window would have rows that no key brings into view,
    // and a proposal of the AI could count as seen there. So it only limits a larger window.
    const { cols = Infinity } = this.fixedSize ?? {};
    return { rows: Math.max(MIN_ROWS, this.windowRows - (this.closed ? 1 : 0)), cols: Math.max(MIN_COLS, Math.min(cols, this.cols)) };
  }

  /** Rows of the window, or of the fixed size when that is lower, with the closing line. */
  private get windowRows(): number {
    const { rows = Infinity } = this.fixedSize ?? {};
    return Math.min(rows, this.rows);
  }

  /**
   * The window ends with a line below the panels, when it has a row for that beside the rows a
   * panel needs. A fixed size such as 24X80 keeps all of its rows for the panels: macros and
   * panels made for that size see it, and the desktop window is made exactly so high.
   */
  private get closed(): boolean {
    return !this.fixedSize && this.windowRows > MIN_ROWS;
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
    // The window can have become lower, or the cursor can have moved without a key.
    this.reveal();
    const frame = this.frame();
    this.noteView();
    return frame;
  }

  private shownParts(): Map<Screen, number> {
    // Of a part that is too low only some rows can be seen, so its panel does not count as shown.
    return new Map(this.regions().filter((r) => r.rows >= MIN_PART).flatMap((r): [Screen, number][] => { const top = r.logical.stack.at(-1); return top ? [[top, r.top]] : []; }));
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
    const parts = this.parts();
    if (!this.closed) return parts;
    return { ...parts, rows: parts.rows + 1, lines: [...parts.lines, this.closingLine(parts.cols)] };
  }

  /**
   * The line at the bottom of the window, which shows where the panels end. It is in the color of
   * the title line. For a panel that scrolls through lines, such as EDIT, it tells the number of the
   * first line on the screen and how many there are, for the panel in the lower part of a split.
   */
  private closingLine(cols: number): Run[] {
    const at = this.regions().at(-1)?.logical.stack.at(-1)?.shownLines?.();
    const digits = (n: number): string => String(n).padStart(6, '0');
    // As the title line, it leaves the first and the last column blank. Two dashes stay after the
    // label, and at least two before it. A narrow window gets the short label or none. Without a
    // data line on the screen (first is 0) there is no number to show.
    const inner = cols - 2;
    const label = at?.total && at.first ? fitting([` LINE ${digits(at.first)} OF ${digits(at.total)} `, ` ${at.first}/${at.total} `, ''], inner - 4) : '';
    const dashes = label ? '-'.repeat(inner - label.length - 2) + label + '--' : '-'.repeat(inner);
    return [{ text: ` ${dashes} `, fg: 'white', input: false, reverse: false }];
  }

  /** The panels of the window: one, or two with the line between them. */
  private parts(): ScreenFrame {
    const { cols } = this.size;
    const regions = this.regions();
    const frames = regions.map((r) => {
      const top = r.logical.stack.at(-1) ?? this.menuScreen(builtInMenu(this.menuHost));
      return r.rows < MIN_PART ? this.firstRows(top, r.rows, cols) : this.free.show(top, top.render(r.rows, cols));
    });
    const [first, second] = frames;
    if (!first || !second) return first ?? this.menuScreen(builtInMenu(this.menuHost)).render(this.size.rows, cols);
    const at = regions.findIndex((r) => r.logical === this.active);
    const own = frames[at] ?? first;
    const divider = [{ text: '. '.repeat(cols).slice(0, cols), fg: 'blue' as const, input: false, reverse: false }];
    return {
      ...own, rows: first.rows + 1 + second.rows, lines: [...first.lines, divider, ...second.lines],
      cursor: { row: own.cursor.row + (regions[at]?.top ?? 0), col: own.cursor.col },
    };
  }

  /**
   * The first rows of a panel in a part that is too low for it. They do not count as read. The
   * panel is drawn for the whole window, which it has while it is active. With another height it
   * would scroll to its cursor, and a program that runs in it would get another terminal size.
   */
  private firstRows(screen: Screen, rows: number, cols: number): ScreenFrame {
    const before = this.finding;
    this.finding = true;
    try {
      const frame = screen.render(this.size.rows, cols);
      const { cursor } = this.free.show(screen, frame);
      return { ...frame, rows, lines: frame.lines.slice(0, rows), cursor: { row: Math.min(rows - 1, cursor.row), col: cursor.col } };
    } finally {
      this.finding = before;
    }
  }

  /** The visible parts of the window: one, or two with a dividing line between them. */
  private regions(): Region[] {
    const { rows } = this.size;
    const view = this.view;
    const whole = [{ logical: this.active, top: 0, rows }];
    if (!view) return whole;
    // A window that became too low for two usable parts shows only the active one, unless the user made one so low.
    const chosen = view.row !== 'middle' && Math.min(view.row, view.below ?? MIN_PART) < MIN_PART;
    if (!chosen && rows < 2 * MIN_PART + 1) return whole;
    // The user can make a part as low as one row. In a window that became lower, the lower part
    // keeps at least the rows that it had, or those that a panel needs.
    const below = Math.min(MIN_PART, view.below ?? MIN_PART);
    const row = Math.max(1, Math.min(rows - 1 - below, view.row === 'middle' ? Math.floor((rows - 1) / 2) : view.row));
    const parts = [{ logical: view.screens[0], top: 0, rows: row }, { logical: view.screens[1], top: row + 1, rows: rows - row - 1 }];
    // The AI panel has questions that count only when all of them could be read.
    const top = this.stack.at(-1);
    const zoomed = !top || top !== this.inPlace || top.ownsKeys || top instanceof AiScreen;
    return zoomed && parts.some((p) => p.logical === this.active && p.rows < MIN_PART) ? whole : parts;
  }

  // -------------------------------------------------------- logical screens

  /** True when only the first rows of the active panel can be seen. */
  get cropped(): boolean {
    return this.regions().some((r) => r.logical === this.active && r.rows < MIN_PART);
  }

  /** With `zoom`, a screen whose part is too low gets the whole window until the user leaves it. */
  private activate(logical: Logical, zoom = true): void {
    if (logical === this.active) return;
    this.inPlace = zoom ? undefined : logical.stack.at(-1);
    // A screen that is not visible takes the place of the active one.
    if (this.view && !this.view.screens.includes(logical)) {
      const [a, b] = this.view.screens;
      this.view = { ...this.view, screens: a === this.active ? [logical, b] : [a, logical] };
    }
    this.previous = this.active;
    this.active = logical;
  }

  /** The frame of a panel in the active part, with the cursor where the panel itself has it. */
  private measure(screen: Screen): ScreenFrame {
    const { rows, cols } = this.size;
    this.finding = true;
    try {
      const own = this.regions().find((r) => r.logical === this.active)?.rows ?? rows;
      return screen.render(own < MIN_PART ? rows : own, cols);
    } finally {
      this.finding = false;
    }
  }

  /** Gives a low part the whole window when its cursor went below the rows that can be seen. */
  private reveal(): void {
    const top = this.stack.at(-1);
    // A program keeps the whole window when it ends, so that its last output stays.
    if (top?.ownsKeys) this.inPlace = undefined;
    const own = this.regions().find((r) => r.logical === this.active);
    if (own && top && own.rows < MIN_PART && this.free.show(top, this.measure(top)).cursor.row >= own.rows) this.inPlace = undefined;
  }

  /**
   * Up and Down take the cursor over the line of a divided window into the other part, as on a
   * terminal. There the arrow does not scroll the panel, or the other part would be out of reach
   * below a long file. True when nothing is left to do for the key.
   */
  private async crossed(event: InputEvent): Promise<boolean> {
    if (event.type !== 'key' || (event.key !== 'Up' && event.key !== 'Down') || event.shift || this.prompt) return false;
    // The file of an initial macro opens in the active screen, so that must stay the same one.
    if (this.opening) return false;
    const regions = this.regions();
    const top = this.stack.at(-1);
    const at = regions.findIndex((r) => r.logical === this.active);
    const own = regions[at];
    if (regions.length < 2 || !own || !top || top.ownsKeys) return false;
    const down = event.key === 'Down';
    const { row, col } = this.free.show(top, this.measure(top)).cursor;
    if (row !== (down ? own.rows - 1 : 0)) return false;
    const next = regions[at + (down ? 1 : -1)];
    // At the end of the window, a low part has more rows that cannot be seen. With one row not
    // even its command line can be seen, so there Down goes on and the part gets the whole window.
    if (!next) return own.rows > 1 && own.rows < MIN_PART;
    this.activate(next.logical, false);
    const screen = this.stack.at(-1);
    if (screen) await this.free.enter(screen, { row: down ? 0 : next.rows - 1, col });
    return true;
  }

  private cursorInWindow(): Position {
    this.finding = true;
    try {
      return this.frame().cursor;
    } finally {
      this.finding = false;
    }
  }

  /**
   * SPLIT divides the window at the row of the cursor, and opens a second logical screen when
   * there is only one. In the first row it divides at the second one, because the upper part
   * needs a row. In the last row there is no room for a lower part, so nothing happens.
   * SPLIT NEW and START always open another screen, from the last row in the whole window.
   */
  private async split(operand: string, open: boolean): Promise<void> {
    if (operand && operand !== 'NEW') throw new CommandError('Invalid operand', 'Use SPLIT or SPLIT NEW');
    const from = this.active;
    let other = this.view?.screens.find((l) => l !== from) ?? (this.previous && this.logicals.includes(this.previous) ? this.previous : this.logicals.find((l) => l !== from));
    const add = open || operand === 'NEW' || !other;
    if (add && this.logicals.length >= MAX_SCREENS) throw new CommandError('Too many screens', `There can be ${MAX_SCREENS} screens; leave one with =X first`);
    // Read before anything changes. The window can get another size meanwhile, so its rows are counted after it.
    const menu = add ? await this.primaryMenu() : undefined;
    const { rows } = this.size;
    // On the command panel the cursor can belong to a program, and its fields are near the top. So
    // the window is halved, unless the user has moved the cursor to another place.
    const top = this.stack.at(-1);
    const row = top instanceof CommandScreen && !this.free.has(top) && !this.view ? Math.floor(rows / 2) : this.cursorInWindow().row;
    const inside = row < rows - 1;
    if (!inside && !open && operand !== 'NEW') return;
    const firstRow = (): number => this.regions().find((r) => r.logical === from)?.top ?? 0;
    const before = firstRow();
    if (menu) {
      other = { stack: [menu], direct: false };
      this.logicals.push(other);
    }
    const upper = this.view?.screens[0] === other && !add ? other! : from;
    const line = Math.max(1, row);
    this.view = inside ? { screens: upper === from ? [from, other!] : [other!, from], row: line, below: rows - 1 - line } : undefined;
    // The first row of the part can have moved, but the cursor stays where it is in the window.
    if (top) this.free.shift(top, before - firstRow());
    if (!menu) {
      // The cursor cannot stay in a part that became too low for it, so it goes to the other one.
      if ((upper === from ? line : rows - 1 - line) < MIN_PART) this.activate(other!, false);
      return;
    }
    this.activate(other!, false);
    // A part of one row shows only the title. With the cursor there the user sees the divided window.
    if (rows - 1 - line === 1) this.free.put(menu, { row: 0, col: 0 });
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
    // A front end can end the process in onExit, so the tables of Dialog Test are closed first.
    if (this.tests.size) void this.endTests().finally(() => this.options.onExit());
    else this.options.onExit();
  }

  selectedText(): string {
    const top = this.stack.at(-1);
    if (top instanceof CommandScreen) return top.selectedText();
    return top instanceof EditScreen ? top.session.selectedText() : '';
  }

  hasUnsavedChanges(): boolean {
    return this.allScreens.some((s) => s instanceof EditScreen && s.dirty) || [...this.tests.values()].some((test) => test.unsaved);
  }

  get commandRunning(): boolean {
    return this.allScreens.some((s) => (s instanceof CommandScreen || s instanceof AiScreen) && s.running);
  }

  get busy(): boolean {
    return this.tasks > 0 || this.queue.length > 0 || this.runner.running;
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
    if (!(top instanceof EditScreen) || this.tasks) return;
    this.free.release(top);
    top.goTo(line, col);
    this.options.onChange();
  }

  flushRecovery(): void {
    for (const s of this.allScreens) if (s instanceof EditScreen) s.flushRecovery();
  }

  handle(event: InputEvent): void {
    if (this.exited || (this.unseen && event.type !== 'resize')) return;
    // An ordinary key can be on its way too; without something to stop, Escape waits behind it like every other key.
    if (event.type === 'key' && event.key === 'Escape' && (this.stoppable() || this.searching || this.submitting || this.prompt)) {
      this.interrupt();
      return;
    }
    this.enqueue(event);
    void this.pump();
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

  /**
   * Whether the next input can be handled now. A question of a program gets every input. Otherwise
   * nothing may be at work, on any split screen, because a macro must not find keys in the middle of
   * its changes. An input that started a macro does not end before it, so the inputs whose macros wait
   * for the user are all that may be left. Each of them has one wait. One run can have several: a file
   * that the user picks in a list of its EDIT can have an initial macro, which belongs to the same run.
   */
  private get ready(): boolean {
    if (this.prompt) return !this.answering;
    return !this.programWorks && this.tasks <= this.waits.length;
  }

  private get waitingRuns(): Set<MacroRun | undefined> {
    return new Set(this.waits.map((w) => w.run));
  }

  /** Some program does not wait for the user. */
  private get programWorks(): boolean {
    const waiting = this.waitingRuns;
    return this.runner.runs.some((run) => !waiting.has(run));
  }

  /**
   * Handles the waiting inputs, one after the other. It is called for a new input, and when a macro
   * begins to wait for the user. While an input runs a macro that waits, further calls handle the
   * next ones. When that macro goes on they stop, and the call whose input ends last continues.
   */
  private async pump(): Promise<void> {
    while (this.ready && !this.exited) {
      const e = this.queue.shift();
      if (!e) return;
      const answers = this.prompt !== undefined;
      if (answers) this.answering = true;
      this.tasks++;
      try {
        await this.deliver(e);
        this.settleWaits();
      } finally {
        this.tasks--;
        if (answers) this.answering = false;
        // The front end asks whether the editor is busy, and that can have changed.
        if (!this.exited && !this.queue.length) this.options.onChange();
      }
    }
  }

  /** Ends the waits whose user is done, from the innermost one. */
  private settleWaits(): void {
    for (const w of [...this.waits].reverse()) if (w.over()) w.finish();
  }

  /** A mouse event in row numbers of its own part; a click there also makes that part active. */
  private locateMouse(event: InputEvent): InputEvent | undefined {
    if (event.type !== 'mouse') return event;
    const { row, col } = event.at;
    const regions = this.regions();
    if (event.action === 'down') this.pressed = undefined;
    if (event.action === 'down' && !this.prompt) {
      const hit = regions.find((r) => row >= r.top && row < r.top + r.rows);
      // The file of an initial macro opens in the active screen, so that must stay the same one.
      if (!hit || (this.opening && hit.logical !== this.active)) return undefined;
      this.activate(hit.logical, false);
    }
    // A click can give its part the whole window. The mouse then still moves over the rows as they were at the click.
    if (event.action === 'down') this.pressed = regions.find((r) => r.logical === this.active);
    const own = event.action === 'drag' && this.pressed?.logical === this.active ? this.pressed : regions.find((r) => r.logical === this.active);
    if (!own) return undefined;
    return { ...event, at: { row: Math.max(0, Math.min(own.rows - 1, row - own.top)), col } };
  }

  private async deliver(received: InputEvent): Promise<void> {
    const event = this.locateMouse(received);
    if (!event) return;
    const before = this.stack.at(-1);
    try {
      if (await this.crossed(event)) {
        this.noteMenus();
        this.options.onChange();
        return;
      }
      if (event.type === 'pasteClipboard') {
        const text = await this.options.clipboard.read();
        if (text && before) await this.free.handle(before, { type: 'paste', text }, false);
      } else if (before) await this.free.handle(before, event, event.type === 'function' && /^(SPLIT|SWAP|START)\b/.test(this.keyCommand(event.number)));
    } catch (e) {
      this.fail(e);
    }
    await this.endCancelled().catch((e: unknown) => this.fail(e));
    const top = this.stack.at(-1);
    if (top instanceof ListScreen && top !== before) await top.resume().catch((e: unknown) => this.fail(e));
    await this.endTests();
    if (!this.prompt) this.showOutput();
    this.reveal();
    this.noteMenus();
    this.options.onChange();
  }

  /**
   * The program that Escape stops: one that works now, or else the innermost one that waits for the
   * user on this screen. A dialog that waits on another split screen goes on.
   */
  private stoppable(): MacroRun | undefined {
    const waiting = this.waitingRuns;
    return this.runner.runs.findLast((run) => !waiting.has(run)) ?? this.runner.runs.findLast((run) => run.screen === this.active);
  }

  private interrupt(): void {
    this.queue = [];
    const { prompt } = this;
    // A search or SUBMIT of the user ends alone; a program that waits on a panel meanwhile goes on.
    const own = !prompt && !this.programWorks && (this.searching ?? this.submitting);
    if (own) { own.abort(); return; }
    const run = prompt?.run ?? this.stoppable();
    if (run) {
      this.outputOf(run).halted = true;
      this.runner.interrupt(run);
      // Panels of its macros close; files that their EDIT opened stay, with what was typed in them.
      for (const w of [...this.waits].reverse()) if (w.run === run) w.finish();
    }
    this.searching?.abort();
    this.submitting?.abort();
    // End a PULL as well, so that the macro's panel closes.
    prompt?.answer(undefined);
  }

  private fail(e: unknown): void {
    // What happens then is in endCancelled.
    if (e instanceof DialogCancelled) return;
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
    if (this.prompt) { this.prompt.answer(undefined); return; }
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
      case 'END': case 'CANCEL': case 'CAN': await this.leaveMenu(); return true;
      case 'RETURN': await this.jump('RETURN'); return true;
      case 'HELP': this.help(this.stack.at(-1)?.topic ?? 'MENU'); return true;
      case 'TUTOR': this.push(new TutorialScreen(this)); return true;
      case 'KEYS': this.push(this.keysPanel()); return true;
      case 'SPLIT': await this.split(rest[0]?.toUpperCase() ?? '', false); return true;
      case 'START': await this.split('', true); return true;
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

  /** Starts the active screen again with a new menu. Who worked in a low part stays there, as after END. */
  private async toMenu(): Promise<void> {
    this.showMenu(await this.primaryMenu());
  }
  private showMenu(menu: Screen): void {
    this.stack = [menu];
    if (this.inPlace) this.inPlace = menu;
  }

  /** The panels that macros wait for, or run under: they must go on before those can close. */
  private get waitBases(): ReadonlySet<Screen | undefined> {
    return new Set(this.waits.map((w) => w.base));
  }

  /**
   * Closes the panel on top as END does, so that nothing that was typed in it is lost. False when it
   * must stay. It then says why, or the user is asked. `path` is where a jump goes on after that question.
   */
  private async closeTop(top: Screen, path?: string): Promise<boolean> {
    if (this.waitBases.has(top)) {
      top.message = this.jumpStopped(top, 'panel');
      return false;
    }
    // A list of Dialog Test has what was typed in it only for itself until END.
    if (top instanceof EditList && !(await top.store())) return false;
    if (top instanceof EditScreen && !top.session.closed) {
      top.jump = path;
      // As with F3: text of TE, typed lines and line commands belong to the file before END saves it.
      await top.session.enter('END');
      top.jump = undefined;
      // The user is asked first, AUTOSAVE is OFF, or saving failed: stay, so that nothing is lost.
      if (!top.session.closed) { top.flushRecovery(); return false; }
      if (top.session.closed === 'saved') this.saves++;
      top.flushRecovery();
      if (top.target.path && !top.session.readOnly) this.options.state.clearRecovery(top.target.path);
    }
    if (top instanceof CommandScreen || top instanceof AiScreen) top.stop();
    this.stack = this.stack.filter((s) => s !== top);
    return true;
  }

  /** Why a jump ends at a panel under which a program waits. */
  private jumpStopped(top: Screen, what: 'panel' | 'file'): Message {
    return this.waits.some((w) => w.base === top && w.breakpoint)
      ? note('Jump has no effect', 'A program waits at this breakpoint. G lets it go on, and C cancels it.', 'warning')
      : note('Jump stopped here', `A macro of this ${what} is still running. It goes on now; jump again when it has ended.`, 'warning');
  }

  /** See DialogTestPort. */
  private async closeAbove(screen: Screen): Promise<'closed' | 'kept' | 'absent'> {
    if (!this.stack.includes(screen)) return 'absent';
    for (let top = this.stack.at(-1); top && top !== screen; top = this.stack.at(-1)) if (!(await this.closeTop(top))) return 'kept';
    return 'closed';
  }

  /**
   * Leaves every open panel, saving edits through END, and then goes to `path`, such as 3.4. `start`
   * is the panel in which the user typed it. RETURN and a jump go on from there, also when it is a
   * menu that would stop them. A file has closed before its jump comes here, so it must be given: the
   * menu that is on top then is not where the user was.
   */
  private async jump(path: string, start = this.stack.at(-1)): Promise<void> {
    // Read before any panel is closed, so that the user always has one.
    const menu = path === 'X' ? undefined : await this.primaryMenu();
    for (let top = this.stack.at(-1); top; top = this.stack.at(-1)) {
      // A submenu with ZPRIM = YES is a primary option menu too: RETURN and jumps stop there.
      const nested = this.stack.length > 1 && path !== 'X' ? this.menus.get(top) : undefined;
      // RETURN on such a menu goes on to the next one.
      if (nested?.primary && !(path === 'RETURN' && top === start)) {
        if (path !== 'RETURN') await this.follow(top, path);
        return;
      }
      // Dialog Test has a menu of its own for RETURN, options of its own for =7.n, and perhaps changed
      // tables. When it has asked about them, it calls this again with its menu on top, as `start`.
      const test = top === start ? undefined : this.tests.get(top);
      if (test) {
        if (path !== 'RETURN') await test.nav.command(`=${path}`);
        return;
      }
      if (!(await this.closeTop(top, path))) return;
    }
    if (!menu || (path === 'RETURN' && this.active.direct)) { this.exit(); return; }
    this.active.direct = false;
    this.showMenu(menu);
    // A jump that was typed on the main menu and fails does not leave it.
    if (start && this.menus.get(start)?.name === PRIMARY_MENU) this.visits.replace(this.active, start, menu);
    if (path !== 'RETURN') await this.follow(menu, path);
  }

  /** The logical screen where a program was started, or the active one when that has ended. */
  private screenOf(run: MacroRun | undefined): Logical {
    return this.logicals.find((l) => l === run?.screen) ?? this.active;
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
      if (top) top.message = this.jumpStopped(top, 'file');
      return;
    }
    if (screen.jump) {
      this.activate(owner);
      await this.jump(screen.jump.replace(/^=/, ''), screen);
      return;
    }
    if (!owner.stack.length) { this.exit(owner); return; }
    const top = owner.stack.at(-1);
    const name = screen.target.path ? basename(screen.target.path) : '';
    if (top && name && closed === 'saved') top.message = note(`${name} saved`, `${screen.target.path} was saved`);
    if (top && name && closed === 'cancelled') top.message = note(`${name} not changed`, `Changes to ${screen.target.path} were cancelled`);
    if (top instanceof ListScreen) await top.reload();
  }

  /** A jump such as 3.4 from the menu that is on top. */
  private async follow(form: Screen, path: string): Promise<void> {
    const menu = this.menus.get(form);
    if (!path || !menu) return;
    const open = (name: string): Promise<SelectionMenu> => loadSubmenu(this.menuHost, name);
    const selection = await jumpTo(menu, path, open);
    const { action, through } = selection;
    // The menu itself says that the user wants to leave it. For a jump that means only that it goes nowhere.
    if (action.kind === 'end' && !through.length) return;
    if (action.kind !== 'broken' || through.length || menu.name !== PRIMARY_MENU) { await this.choose(form, selection); return; }
    const builtIn = builtInMenu(this.menuHost);
    await this.choose(this.useBuiltIn(form, builtIn, action.message), await jumpTo(builtIn, path, open));
  }

  /** The built-in menu takes the place of one that failed, also in a low part of the window. */
  private useBuiltIn(failed: Screen, menu: SelectionMenu, message: Message): Screen {
    const screen = this.menuScreen(menu);
    screen.message = message;
    const owner = this.ownerOf(failed);
    this.visits.replace(owner, failed, screen);
    owner.stack = owner.stack.map((s) => (s === failed ? screen : s));
    if (this.inPlace === failed) this.inPlace = screen;
    return screen;
  }

  /** Carries out what a menu selected. `form` shows the menu. */
  private async choose(form: Screen, { through, action }: Selection): Promise<void> {
    // All of them are made first: one that fails changes nothing.
    const screens = through.map((menu) => this.menuScreen(menu));
    for (const screen of screens) this.push(screen);
    const top = screens.at(-1) ?? form;
    switch (action.kind) {
      case 'none': case 'invalid': if (action.message) top.message = action.message; return;
      case 'exit': this.exit(); return;
      case 'end': this.back(); return;
      case 'broken':
        if (this.menus.get(top)?.name === PRIMARY_MENU) this.useBuiltIn(top, builtInMenu(this.menuHost), action.message);
        else this.back(action.message);
        return;
      // Only programs of the macro folders, never a system command.
      case 'command': await this.runProgram(action.name, action.parameters, true); return;
      case 'function': await this.menuFunction(action.name, action.rest);
    }
  }

  private async menuFunction(name: MenuFunction, rest: string): Promise<void> {
    const [first = '', second] = rest.split('.');
    switch (name) {
      case 'SETTINGS': this.push(this.settingsMenu()); if (first) this.setting(first, second); break;
      case 'BROWSE': this.push(this.entryPanel(true)); break;
      case 'EDIT': this.push(this.entryPanel(false)); break;
      case 'UTILITY': this.push(this.utilitiesMenu()); if (first) await this.utility(first); break;
      case 'COMMAND': this.push(this.commandPanel()); break;
      case 'TUTORIAL': this.push(new TutorialScreen(this)); break;
      case 'DTEST': await this.openDialogTest(rest); break;
    }
  }

  /** Option 7, on the active logical screen. Another one can have a visit of its own. `path` is an option in it, such as 7.1. */
  private async openDialogTest(path: string): Promise<void> {
    if (this.stack.some((s) => this.tests.has(s))) throw new CommandError('Recursive Dialog Test', 'Dialog Test is active on this screen already');
    const test = DialogTestSession.create(this.dialogTestPort(), { 4: openTables, 5: openLog, 7: openTraces, 8: openBreakpoints });
    const menu = dialogTestMenu(test);
    this.tests.set(menu, test);
    const owner = this.active;
    const screen = String(this.logicals.indexOf(owner) + 1);
    this.traces.set(owner, { screen, trace: connectBreakpoints(test, { screen, hold: (make) => this.hold(owner, make) }) });
    this.push(menu);
    if (path && !(await test.open(path))) menu.message = note('Invalid option', `"${path}" is not an option of Dialog Test`, 'error');
  }

  /** A program waits at a breakpoint: like `display`, for the panel of the breakpoint and all that the user opens above it. */
  private hold(owner: Logical, make: (done: (answer: StopAnswer) => void) => Screen): Promise<StopAnswer> {
    const run = this.runner.runs.findLast((r) => r.screen === owner);
    return new Promise((resolve) => {
      const show = (): void => {
        if (run?.stopped || this.cancelling.has(owner)) { resolve({ kind: 'cancel' }); return; }
        const panel = make((answer) => {
          if (answer.kind === 'cancel') this.cancelling.add(owner);
          end(answer);
        });
        const wait: Wait = { base: panel, run, breakpoint: true, over: () => false, finish: () => end({ kind: 'cancel' }) };
        const end = (answer: StopAnswer): void => {
          if (!this.waits.includes(wait)) return;
          this.waits = this.waits.filter((w) => w !== wait);
          const at = owner.stack.indexOf(panel);
          if (at >= 0) {
            const above = owner.stack.slice(at + 1);
            for (const s of above) if (s instanceof CommandScreen || s instanceof AiScreen) s.stop();
            // The panels of Dialog Test belong to this stop, but a file with changes must stay.
            owner.stack = [...owner.stack.slice(0, at), ...above.filter((s) => s instanceof EditScreen && s.dirty)];
          }
          resolve(answer);
          if (!this.exited) this.options.onChange();
        };
        this.activate(owner);
        this.waits.push(wait);
        owner.stack.push(panel);
        this.noteMenus();
        this.queue = [];
        this.unseen = true;
        this.options.onChange();
      };
      if (this.prompt) this.held.push(show);
      else show();
    });
  }

  /**
   * CANCEL at a breakpoint ends all programs of its screen, the innermost one first, and then Dialog
   * Test. This is asked after each event. The event that started a program ends only when that has
   * ended, so then the program under it, which waits at a breakpoint of its own, is the innermost one.
   */
  private async endCancelled(): Promise<void> {
    for (const owner of [...this.cancelling]) {
      const run = this.runner.runs.findLast((r) => r.screen === owner);
      if (run) {
        // Before a program goes on. One that waits for a file or a panel would take that as done, and go on to save its tables.
        for (const r of this.runner.runs) if (r.screen === owner) this.runner.cancel(r);
        for (const w of [...this.waits].reverse()) if (w.run === run) w.finish();
      } else {
        this.cancelling.delete(owner);
        await this.endCancelledTest(owner);
      }
    }
  }

  /** No program runs any more on this screen: closes Dialog Test, unless a file in it has changes. */
  private async endCancelledTest(owner: Logical): Promise<void> {
    const at = owner.stack.findLastIndex((s) => this.tests.has(s));
    if (at < 0) return;
    this.activate(owner);
    const file = owner.stack.findLast((s, i) => i > at && s instanceof EditScreen && s.dirty);
    if (file) {
      owner.stack = owner.stack.slice(0, owner.stack.indexOf(file) + 1);
      file.message = note('Dialog canceled', 'This file has changes that are not saved. Leave it first, and then Dialog Test.', 'warning');
      return;
    }
    const menu = await this.primaryMenu();
    for (const s of owner.stack) if (s instanceof CommandScreen || s instanceof AiScreen) s.stop();
    this.showMenu(menu);
    menu.message = note('Dialog canceled', 'The program and Dialog Test have ended. Its tables were not saved.', 'warning');
  }

  /** What Dialog Test needs of the application. No part of it leads to a system command. */
  private dialogTestPort(): DialogTestPort {
    const owner = this.active;
    return {
      nav: this, dataFolder: this.options.state.folder, profile: this.menuHost.pools,
      pad: () => this.settings.pad, panelFolders: () => this.settings.panelFolders, tableLibraries: () => this.tableLibraries(),
      systemVariable: (name) => this.menuVariable(name),
      newTables: () => this.runner.newTables(),
      newContext: (pools, services) => {
        const { session } = EditScreen.text('DIALOG TEST', [], this.services);
        return new MacroContext(session, 1, '', '', pools, this.dialogHost, {
          substituted: true, tables: () => ({ services, libraries: () => this.tableLibraries() }),
          log: (short, long) => ispfLog(logFolder(this.options.state.folder)).message(short, long),
          trace: () => {
            const own = this.traces.get(owner);
            return own && { trace: own.trace, context: own.trace.context, test: true };
          },
        });
      },
      runProgram: async (name, parameters, dialog) => {
        const screen = EditScreen.text(`PROGRAM - ${name}`, [], this.services);
        // A program that waits at a breakpoint uses the same tables. The rows that the user selected in it are still to come.
        const restore = TableDisplays.of(dialog.tables).keep();
        let rc: number | undefined;
        try { rc = await this.runner.run(screen.session, name, parameters, undefined, dialog); } finally { restore(); }
        // An error here is only the text that the runner makes for a high return code. That of SETMSG is none.
        const { message } = screen;
        return rc === undefined ? undefined : { rc, ...(message && message.severity !== 'error' && { message }) };
      },
      closeAbove: (screen) => this.closeAbove(screen),
      menuFunction: (name, rest) => this.menuFunction(name, rest),
      browse: (title, lines) => this.push(EditScreen.text(title, lines, this.services)),
      tutorial: (topic) => this.help(topic),
      testOption: async (path) => {
        const { action } = await jumpTo(await loadPrimaryMenu(this.menuHost), path, (name) => loadSubmenu(this.menuHost, name));
        return action.kind === 'function' && action.name === 'DTEST' ? action.rest : undefined;
      },
    };
  }

  /** Ends the visits to Dialog Test whose menu is gone, however it was closed, so that no table stays locked. */
  private async endTests(): Promise<void> {
    const open = new Set(this.exited ? [] : this.allScreens);
    for (const [menu, test] of [...this.tests]) {
      if (open.has(menu)) continue;
      this.tests.delete(menu);
      try { await test.end(); } catch (e) { this.fail(e); }
    }
  }

  private tableLibraries(): TableLibraries {
    const [output] = this.settings.tableFolders;
    return { input: this.settings.tableFolders, ...(output !== undefined && { output }) };
  }

  /** END: a menu can name in ZPARENT which menu comes next. */
  private async leaveMenu(): Promise<void> {
    const top = this.stack.at(-1);
    const parent = top && this.stack.length > 1 ? await this.menus.get(top)?.end() : undefined;
    if (!top || !parent || this.chained.has(top)) { this.back(); return; }
    // A menu that is already open is not opened twice: all above it closes.
    const open = this.stack.findLastIndex((s) => s !== top && this.menus.get(s)?.name === parent);
    if (open >= 0) { this.stack = this.stack.slice(0, open + 1); return; }
    let next: Screen;
    // A parent that is missing or broken must not keep the user here.
    try { next = this.menuScreen(await loadSubmenu(this.menuHost, parent)); } catch { this.back(); return; }
    this.chained.add(next);
    this.stack = [...this.stack.slice(0, -1), next];
  }

  /** After each event: which primary menus the user sees, for the copyright text. */
  private noteMenus(): void {
    for (const { logical } of this.regions()) {
      const top = logical.stack.at(-1);
      this.visits.observe(logical, top && this.menus.get(top)?.name === PRIMARY_MENU ? top : undefined, this.runner.running);
    }
  }

  // ---------------------------------------------------------------- panels

  private form(spec: Omit<ConstructorParameters<typeof FormScreen>[0], 'pad'>): FormScreen {
    return new FormScreen({ ...spec, pad: () => this.settings.pad }, this);
  }

  private menuCalendar(): Calendar {
    // In themes of one color, red is almost the same as white.
    return new Calendar(() => this.settings.calendar, { reverse: () => /^(GREEN|AMBER)$/i.test(this.settings.theme) });
  }

  private async primaryMenu(): Promise<Screen> {
    const menu = await loadPrimaryMenu(this.menuHost);
    try { return this.menuScreen(menu); } catch (e) { return this.menuScreen(insteadOf(this.menuHost, e)); }
  }

  private menuScreen(menu: SelectionMenu): Screen {
    const screen: FormScreen = this.form({
      ...menuForm(menu, { calendar: this.menuCalendar(), open: (name) => loadSubmenu(this.menuHost, name), act: (form, selection) => this.choose(form, selection) }),
      notice: () => (menu.name === PRIMARY_MENU ? this.visits.textFor(screen) : undefined),
      ...(menu.name === PRIMARY_MENU ? { source: (width: number) => menu.from(width) } : {}),
    });
    screen.message = menu.message;
    this.menus.set(screen, menu);
    return screen;
  }

  /** System variables of the menus, Dialog Test and all programs. `session` is the one in which a program runs. */
  private menuVariable(name: string, session?: EditSession): string | undefined {
    switch (name) {
      case 'ZUSER': {
        let user = process.env['USER'] ?? process.env['USERNAME'] ?? '';
        try { user = userInfo().username; } catch { /* no account entry, as in some containers */ }
        return user.toUpperCase().slice(0, 8);
      }
      case 'ZTIME': return new Date().toTimeString().slice(0, 5);
      case 'ZDATE': {
        const now = new Date();
        return [now.getFullYear() % 100, now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('/');
      }
      case 'ZSCREEND': case 'ZSCREENW': {
        // A macro of a file gets the size of its part of the window. A program without a file is on no panel.
        // The file of an initial macro is not on a panel yet, but its session has its size already.
        const own = session && (this.opening || this.allScreens.some((s) => s instanceof EditScreen && s.session === session)) ? session : this.size;
        return String(name === 'ZSCREEND' ? own.rows : own.cols);
      }
      case 'ZTERM': return this.options.terminal;
      case 'ZKEYS': return String(this.settings.pfKeys);
      case 'ZVERSION': return VERSION;
      default: return undefined;
    }
  }

  private settingsMenu(): Screen {
    return this.form({
      title: 'ISPF PARAMETER OPTIONS', topic: 'SETTINGS', calendar: this.menuCalendar(),
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        { option: '1', name: 'TERMINAL', text: 'Specify terminal characteristics' },
        { option: '3', name: 'PF KEYS', text: `Specify PF keys (${this.settings.pfKeys} PF keys)` },
        { option: '4', name: 'DISPLAY', text: 'Specify screen colors and calendar' },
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
        ' CONFIRM LEAVE     ===> «leave»     (YES - Ask to save when AUTOSAVE is OFF)',
        '                                    (NO  - END wants SAVE or CANCEL first)',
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
      title: 'DISPLAY CHARACTERISTICS', topic: 'SETTINGS', focus: 'theme', values: { theme: this.settings.theme, calendar: this.settings.calendar ? 'YES' : 'NO' },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' COLOR THEME       ===> «theme___»',
        '',
        ...THEMES.map((t) => `                        [[${t.id.padEnd(8)}]] - ${t.name}`),
        '',
        ' SHOW CALENDAR     ===> «calendar»  (YES or NO - On the menus, where there is room)',
        '',
        ' Press [[ENTER]] to save, or [[END]] to leave without saving.',
      ],
      submit: async (form) => {
        const theme = THEMES.find((t) => t.id === form.get('theme').toUpperCase());
        if (!theme) return form.fail('theme', 'Unknown theme', `Themes: ${THEMES.map((t) => t.id).join(', ')}`);
        const calendar = form.get('calendar').toUpperCase();
        if (!/^(Y|YES|N|NO)$/.test(calendar)) return form.fail('calendar', 'Enter YES or NO');
        this.settings.theme = theme.id;
        this.settings.calendar = calendar.startsWith('Y');
        if (this.persist()) form.message = note('Settings saved');
      },
    });
  }

  private environPanel(): Screen {
    const s = this.settings;
    return this.form({
      title: 'ENVIRON SETTINGS', topic: 'SETTINGS', focus: 'root',
      values: { root: s.libraryRoot, rexx: s.rexxPath, macros: s.macroFolders.join(', '), clists: s.clistFolders.join(', '), panels: s.panelFolders.join(', '), tables: s.tableFolders.join(', '), engine: /^regina$/i.test(s.rexxEngine) ? 'REGINA' : s.rexxEngine },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' LIBRARY FOLDER    ===> «root______________________________________________»',
        '                        (P53.WORK.JCL(TEST) is P53/WORK/JCL/TEST in it)',
        ' REXX FOLDERS      ===> «macros____________________________________________»',
        '                        (Separate several folders with commas)',
        ' CLIST FOLDERS     ===> «clists____________________________________________»',
        '                        (Searched after the REXX folders)',
        ' PANEL FOLDERS     ===> «panels____________________________________________»',
        '                        (Panels of ISPEXEC DISPLAY; messages in their msgs)',
        ' TABLE FOLDERS     ===> «tables____________________________________________»',
        '                        (ISPF tables; new ones go to the first folder)',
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
        const folders = (field: string): string[] => form.get(field).split(',').map((m) => m.trim()).filter(Boolean).map(path);
        s.macroFolders = folders('macros');
        s.clistFolders = folders('clists');
        s.panelFolders = folders('panels');
        s.tableFolders = folders('tables');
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

  private async edit(target: Target, options: OpenOptions & { source?: string; profile?: string; macro?: string; origin?: MacroOrigin } = {}): Promise<void> {
    if (!options.browse) {
      // Else a CLIST could change the text in an initial macro, and END of the user would save it.
      if (options.origin?.restricted) await this.refuseProtected(target.path);
      await this.inUse(target.path);
    }
    this.opening++;
    if (!options.browse) this.toEdit.push(target.path);
    let screen: EditScreen;
    try {
      screen = await EditScreen.open(target, this.services, { ...options, ...this.size });
    } finally {
      this.opening--;
      if (!options.browse) this.toEdit.splice(this.toEdit.indexOf(target.path), 1);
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
    const run = this.runner.runOf(screen.session);
    // Escape came while the file was opened, or its initial macro was cancelled at a breakpoint. It stays, but no macro waits for it.
    if (run?.stopped || this.cancelling.has(owner)) return 4;
    await new Promise<void>((resolve) => {
      const wait: Wait = {
        base, run,
        over: () => !base || !owner.stack.includes(base) || owner.stack.at(-1) === base,
        finish: () => { this.waits = this.waits.filter((w) => w !== wait); resolve(); },
      };
      this.waits.push(wait);
      this.settleWaits();
      // Keys that came while the macro worked are for the file now.
      void this.pump();
    });
    return verb === 'EDIT' && this.saves === saves ? 4 : 0;
  }

  private async openNested(screen: EditScreen, verb: 'EDIT' | 'VIEW' | 'BROWSE', name: string): Promise<void> {
    const browse = verb !== 'EDIT';
    // The initial macros of files that a CLIST opens have its restrictions, also when the user picks the file in a list.
    const origin = this.runner.originOf(screen.session);
    const options = { browse, ...(origin && { origin }) };
    if (!name) { this.push(this.entryPanel(browse, verb)); return; }
    const near = screen.target;
    const ds = /^(.*)\(.*\)$/.exec(near.name)?.[1];
    if (/[*%]/.test(name)) {
      // A member pattern shows a member list, of this library or of a data set in quotes.
      const quoted = parseDataSet(name);
      if (quoted?.member) await this.memberList([{ qualifiers: quoted.qualifiers }], quoted.member, options);
      else if (ds && /^[\w@#$*%-]{1,8}$/.test(name)) await this.memberList([{ qualifiers: ds.split('.') }], name, options);
      else throw new CommandError('Invalid name', 'Patterns with * and % select members of a library; this file is not a member');
      return;
    }
    const target = await this.locate(name, near);
    if (!(await this.openFolder(target.path, browse ? 'B' : 'E', options))) await this.edit(target, options);
  }

  /**
   * ISPEXEC DISPLAY and TBDISPL: shows the panel on the screen of the program until the user presses Enter without
   * a message, or END. Keys that were typed before it was drawn are not for it.
   */
  private display(session: EditSession, popup: PopupPlace | undefined, make: (options: PanelOptions) => Screen): Promise<DialogResult> {
    const program = this.runner.runOf(session);
    return new Promise((resolve) => {
      // A program that Escape stopped can still ask for a panel while it ends.
      if (program?.stopped) { resolve({ rc: 8 }); return; }
      const owner = this.screenOf(program);
      const panel: Screen = make({
        pad: () => this.settings.pad, ...(popup ? { popup } : {}),
        below: () => { const own = this.ownerOf(panel).stack; return own[own.indexOf(panel) - 1]; },
        done: (result) => end(result),
      });
      const wait: Wait = { base: panel, run: program, over: () => false, finish: () => end({ rc: 8 }) };
      const end = (result: DialogResult): void => {
        if (!this.waits.includes(wait)) return;
        this.waits = this.waits.filter((w) => w !== wait);
        for (const l of this.logicals) if (l.stack.includes(panel)) l.stack = l.stack.filter((x) => x !== panel);
        resolve(result);
        if (!this.exited) this.options.onChange();
      };
      this.waits.push(wait);
      owner.stack.push(panel);
      // The macro can have gone to another screen with SWAP.
      this.activate(owner);
      // The key that opened it is not done yet, and its first key can close it again.
      this.noteMenus();
      this.queue = [];
      this.unseen = true;
      this.options.onChange();
    });
  }

  private async openMember(sets: readonly DataSet[], member: string, options: ListOptions & { browse: boolean }): Promise<void> {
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

  /** Why a CLIST must not write a file now. `id` is what fileId gives for it: that also knows a file by its other names. */
  private async whyInUse(path: string, id: string): Promise<string | undefined> {
    try {
      await this.inUse(path);
    } catch (e) {
      if (e instanceof CommandError) return e.long;
      throw e;
    }
    for (const own of [...this.openFiles, ...this.toEdit]) if (await fileId(own) === id) return `${own} is being edited`;
    return undefined;
  }

  /** A CLIST must not change the files of the editor with ISREDIT either, nor may a program that it calls. The user may. */
  private async protect(screen: EditScreen, path: string): Promise<void> {
    if (this.runner.originOf(screen.session)?.restricted) await this.refuseProtected(path);
  }

  private async refuseProtected(path: string): Promise<void> {
    const why = await whyProtected({ protectedPaths: this.protectedPaths() }, path);
    if (why) throw new CommandError('File is protected', why, 12);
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
        cols > 73 ? ' ENTER SYSTEM COMMAND, A SHELL SUCH AS BASH, OR %NAME FOR REXX OR CLIST:' : ' COMMAND, SHELL, %REXX OR %CLIST:',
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

  /** A REXX program or a CLIST for option 6, or for a menu, which says nothing after a good end. */
  private async runProgram(name: string, args: string, menu = false): Promise<void> {
    // A program outside the editor gets an empty, read-only session.
    const screen = EditScreen.text(`PROGRAM - ${name}`, [], this.services);
    // The return code belongs to the output, so that waits for it.
    const home = this.active;
    const output = this.outputFor(screen.session, home);
    output.held = true;
    let rc: number | undefined;
    try {
      rc = await this.runner.run(screen.session, name, args);
      if (rc === undefined) throw new CommandError('Program not found', `${name} is not in the program folders: ${[...this.settings.macroFolders, ...this.settings.clistFolders].join(', ')}`);
      if (!menu) output.lines.push('', `*** Return code ${rc}`);
    } finally {
      output.held = false;
    }
    // The session goes away, but the message of SETMSG is for the user.
    const message = screen.message ?? (menu && rc !== 0 ? note(`${name} RC=${rc}`, `${name} ended with return code ${rc}`, rc >= 8 ? 'error' : 'warning') : undefined);
    const top = (this.logicals.includes(home) ? home : this.active).stack.at(-1);
    if (top && message) top.message = message;
  }

  private async runMacro(screen: EditScreen, name: string, args: string, origin: MacroOrigin | undefined): Promise<number | undefined> {
    const { path } = screen.target;
    if (path) this.macroPaths.set(screen.session, dirname(path));
    return this.runner.run(screen.session, name, args, origin);
  }

  /** What a CLIST must not change: the programs that the editor starts, and its settings. */
  private protectedPaths(): string[] {
    const { helper } = this.options;
    const { rexxEngine, rexxPath } = this.settings;
    const [, script = ''] = process.argv;
    // The program for option 6 is next to the REXX helper. Of Regina every place counts, also where no library is yet.
    return [isAbsolute(helper) ? dirname(helper) : helper, process.execPath, isAbsolute(script) ? script : '', this.options.state.folder, process.env['ISPF_PTY_HELPER'] ?? '', isAbsolute(rexxEngine) ? rexxEngine : '', isAbsolute(rexxPath) ? rexxPath : '', ...libraryCandidates()];
  }

  private outputFor(session: EditSession, screen: object): Output {
    let own = this.outputs.get(session);
    if (!own) this.outputs.set(session, own = { screen, lines: [], size: 0, clist: false, halted: false, held: false });
    return own;
  }

  private outputOf(run: MacroRun): Output {
    return this.outputFor(run.session, run.screen);
  }

  /** SAY. A loop must not fill the memory, so the output has a limit. */
  private say(text: string, run: MacroRun): void {
    const output = this.outputOf(run);
    if (run.language === 'CLIST') output.clist = true;
    if (output.size > MAX_OUTPUT) return;
    output.size += text.length + 50;
    output.lines.push(output.size > MAX_OUTPUT ? '*** The output was cut off here' : text);
  }

  /** Shows what programs wrote with SAY, after they have ended, each on the screen where it was started. */
  private showOutput(): void {
    for (const [session, output] of [...this.outputs]) {
      if (output.held || this.runner.runs.some((run) => run.session === session)) continue;
      this.outputs.delete(session);
      const lines = output.halted ? output.lines.filter((l) => !/^\s*\d+ \+\+\+ |^Error 4 running /.test(l)) : output.lines;
      if (!lines.length) continue;
      const { stack } = this.logicals.find((l) => l === output.screen) ?? this.active;
      const top = stack.at(-1);
      if (top instanceof CommandScreen) top.show(lines, this.outputOptions(top));
      else stack.push(EditScreen.text(output.clist ? 'PROGRAM OUTPUT' : 'REXX OUTPUT', lines, this.services));
    }
  }

  /** PULL, and READ of a CLIST: shows the output so far and waits for one line. Undefined when the user cancels. */
  private ask(run: MacroRun): Promise<string | undefined> {
    const recent = (this.outputs.get(run.session)?.lines ?? []).slice(-12);
    return this.question(run, run.language === 'CLIST' ? 'PROGRAM INPUT' : 'REXX INPUT', recent.map((t): FormRow => ({ plain: ` ${t}`, fg: 'blue' })));
  }

  /** DELETE in a CLIST, which cannot be undone. */
  private async askDelete({ shown, folder }: DeleteQuestion, run: MacroRun): Promise<'yes' | 'no' | 'all' | undefined> {
    const answer = await this.question(run, 'CONFIRM DELETE', [
      { plain: ` A CLIST wants to delete this ${folder ? 'empty folder' : 'file'}. It does not go to the trash.` },
      '',
      { plain: ` ${shown}` },
      '',
      ' Type YES to delete it, ALL to delete also all others that this CLIST wants to delete, or NO.',
    ], ['YES', 'ALL', 'NO']);
    return answer === 'YES' ? 'yes' : answer === 'ALL' ? 'all' : answer === 'NO' ? 'no' : undefined;
  }

  private async askReplace({ name, path, library }: SaveConflict, run: MacroRun | undefined, ending = false): Promise<boolean> {
    if (!run) return false;
    return await this.question(run, 'CONFIRM REPLACE', [
      { plain: ` Table ${name}${library ? ` in library ${library}` : ''} was changed on the disk since it was opened.` },
      ...(path === undefined ? [] : ['', { plain: ` ${path}` }]),
      '',
      ending
        ? ' Type YES to replace what is there now, or NO to save the table of this program under another name.'
        : ' Type YES to replace what is there now, or NO to leave it. Then the changes of this program are not saved.',
    ], ['YES', 'NO'], ending) === 'YES';
  }

  private async askSave(tables: readonly DialogTable[], run: MacroRun): Promise<boolean> {
    return await this.question(run, 'UNSAVED TABLES', [
      ' The program ended without saving its changes of:',
      '',
      ...tables.map(({ name, rows }) => ({ plain: ` ${name} (${rows} row${rows === 1 ? '' : 's'})` })),
      '',
      ' Type YES to save them, or NO to drop them.',
    ], ['YES', 'NO'], true) === 'YES';
  }

  /**
   * A panel of a program with one input field. With `answers` only those can be typed, and they come
   * back in upper case. A program that was stopped gets no answer, except when it is `late`: that is
   * for questions after its end. Questions never cover each other: one waits until those before it are answered.
   */
  private question(run: MacroRun, title: string, below: readonly FormRow[], answers?: readonly string[], late = false): Promise<string | undefined> {
    return new Promise((resolve) => {
      const waited = this.prompt !== undefined;
      let form: Screen | undefined;
      const question: Question = {
        run,
        void: () => run.stopped && !late,
        show: () => {
          const owner = this.screenOf(run);
          const elsewhere = owner !== this.active;
          this.activate(owner);
          form = this.form({
            title, topic: 'MACROS', focus: 'line',
            rows: ['', ' ===> «line__________________________________________________________________»', '', ...below],
            submit: async (f) => {
              const answer = answers ? f.get('line').toUpperCase() : f.raw('line');
              if (answers && !answers.includes(answer)) return f.fail('line', `Enter ${answers.join(' or ')}`, `Type ${answers.join(' or ')}, or press F3`);
              question.answer(answer);
            },
          });
          this.push(form);
          this.noteMenus();
          // Keys that were typed ahead are for READ and PULL, but must not answer a question that nobody
          // has seen, nor go to a program on another screen than they were typed on.
          if (answers || waited || elsewhere) { this.queue = []; this.unseen = true; }
          this.options.onChange();
          void this.pump();
        },
        answer: (text) => {
          if (this.prompt === question) this.prompt = undefined;
          for (const l of this.logicals) if (form && l.stack.includes(form)) l.stack = l.stack.filter((x) => x !== form);
          resolve(text);
          this.nextQuestion();
        },
      };
      this.questions.push(question);
      this.nextQuestion();
    });
  }

  private nextQuestion(): void {
    while (!this.prompt) {
      const next = this.questions.shift();
      if (!next) {
        for (const show of this.held.splice(0)) show();
        return;
      }
      if (next.void()) { next.answer(undefined); continue; }
      this.prompt = next;
      next.show();
    }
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

type ListOptions = { readonly profile?: string; readonly macro?: string; readonly origin?: MacroOrigin };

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
