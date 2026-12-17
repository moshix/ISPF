import { access, constants, copyFile, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { CommandError, THEMES, keepEnd, themeById, type EditSession, type InputEvent, type Message, type ScreenFrame, type Theme } from '@ispf/core';
import { decode, fileTarget, libraryPath, listFolder, memberTarget, pathTarget, patternMatcher, resolveTarget, sameFile, showTime, TIME_WIDTH, type DataSet, type FileEntry, type LibraryConfig, type Settings, type Target } from '@ispf/files';
import { MacroRunner, createEngine, programEnvironment } from '@ispf/macro';
import type { AppOptions, AppPort, OpenOptions } from './contract.ts';
import { EditScreen, type EditServices } from './editscreen.ts';
import { TOPICS, TOPIC_MENU } from './help.ts';
import { VERSION } from './version.ts';
import { FormScreen, ListScreen, note, type ListItem, type Navigator, type Screen } from './screen.ts';
import { CommandScreen } from './commandscreen.ts';

const DEFAULT_KEYS: readonly string[] = ['HELP', 'SPLIT', 'END', 'RETURN', 'RFIND', 'RCHANGE', 'UP', 'DOWN', 'SWAP', 'LEFT', 'RIGHT', 'RETRIEVE'];
const MAX_OUTPUT = 5_000_000;
const MAX_HITS = 5000;
const MAX_QUEUE = 200_000;
/** Commands keep their text, because case can matter in it, but their verb is in upper case. */
const keyText = (text: string): string => text.trim().replace(/^\S+/, (verb) => verb.toUpperCase());

interface FileItem extends ListItem {
  readonly entry: FileEntry;
}
interface LogicalItem extends ListItem {
  readonly logical: Logical;
}
interface HitItem extends ListItem {
  readonly path: string;
  readonly line: number;
}

/** One logical screen: a stack of panels that SPLIT opens and SWAP reaches. */
interface Logical {
  stack: Screen[];
  /** True when a file was opened from the command line: leaving it ends the screen. */
  direct: boolean;
}
/** Two logical screens that are visible together, with a line between them at `row`. */
interface SplitView {
  readonly screens: readonly [Logical, Logical];
  readonly row: number;
}
/** Where a logical screen is drawn. */
interface Region {
  readonly logical: Logical;
  readonly top: number;
  readonly rows: number;
}
const MAX_SCREENS = 8;
/** A part of a split screen with fewer rows is not usable. */
const MIN_PART = 4;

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
  /** A question about unsaved changes was opened and not drawn yet. */
  private unseen = false;
  private exited = false;
  private prompt: ((answer: string) => void) | undefined;
  private output: string[] = [];
  private outputSize = 0;
  private answering = false;
  /** The user stopped a macro, so REXX's own report of that is not shown. */
  private halted = false;
  private searching: AbortController | undefined;
  private readonly settings: Settings;
  private readonly runner: MacroRunner;
  private readonly services: EditServices;

  constructor(private readonly options: AppOptions) {
    const { state } = options;
    this.settings = state.settings;
    const profileVariables = new Map(Object.entries(state.loadVariables()));
    this.runner = new MacroRunner(
      () => createEngine(this.settings.rexxEngine, options.helper, this.settings.rexxPath),
      () => this.settings.macroFolders,
      { shared: new Map(), profile: profileVariables, saveProfile: () => state.saveVariables(Object.fromEntries(profileVariables)) },
      { say: (t) => this.say(t), pull: () => this.ask() },
    );
    this.services = {
      state, nav: this, clipboards: new Map(), consumed: undefined,
      inUse: (path, except) => this.inUse(path, except),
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
    this.active.direct = !this.stack.length;
    try {
      const target = options.exact ? fileTarget(resolve(this.options.cwd, name)) : await resolveTarget(name, this.library, this.options.cwd);
      if ((await stat(target.path).catch(() => undefined))?.isDirectory()) await this.showFolder(target.path, options.browse ? 'B' : 'E');
      else await this.edit(target, options);
    } catch (e) {
      // Never drop panels that are open: they may hold unsaved changes.
      if (!this.stack.length) { this.active.direct = false; this.stack = [this.primaryMenu()]; }
      this.fail(e);
    } finally {
      this.working = false;
    }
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
    const m = /^(\d+)X(\d+)$/i.exec(this.settings.screen);
    return m ? { rows: Number(m[1]), cols: Number(m[2]) } : { rows: Math.max(16, this.rows), cols: Math.max(60, this.cols) };
  }

  render(): ScreenFrame {
    this.unseen = false;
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
    const row = Math.max(MIN_PART, Math.min(rows - MIN_PART - 1, view.row));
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

  /**
   * SPLIT divides the window at the cursor, and opens a second logical screen when there
   * is only one. With the cursor near the top or bottom each screen keeps the whole window.
   * SPLIT NEW and START always open another one.
   */
  private split(operand: string, open: boolean): void {
    if (operand && operand !== 'NEW') throw new CommandError('Invalid operand', 'Use SPLIT or SPLIT NEW');
    const { rows } = this.size;
    // On the command panel the cursor can belong to a program, so the window is halved.
    const row = this.stack.at(-1) instanceof CommandScreen && !this.view ? Math.floor(rows / 2) : this.render().cursor.row;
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
      title: 'ISPF TASK LIST', topic: 'SPLIT', heading: 'SCREEN  PANEL                S goes to a screen, C stops its command', nameWidth: 7,
      load: async () => this.logicals.map((logical, i) => {
        // This list itself is on top of the screen that it was called from.
        const shown = logical.stack.filter((s) => s !== own.list).at(-1);
        return { name: String(i + 1), detail: `${logical === home ? '*' : ' '} ${shown?.heading ?? ''}`, logical };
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
    for (const s of this.allScreens) if (s instanceof CommandScreen) s.stop();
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
    return this.allScreens.some((s) => s instanceof CommandScreen && s.running);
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
    const stoppable = this.runner.running || this.searching || this.prompt;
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
    this.enqueue(event);
    void this.drain();
  }

  /** Keys typed during a long command wait, but a stuck one must not fill the memory. */
  private enqueue(event: InputEvent): void {
    const last = this.queue.at(-1);
    if (event.type === 'text' && last?.type === 'text' && last.text.length < 4096) {
      this.queue[this.queue.length - 1] = { type: 'text', text: last.text + event.text };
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
    this.searching?.abort();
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
    switch (name) {
      case '': return true;
      case 'END': case 'CANCEL': case 'CAN': this.back(); return true;
      case 'RETURN': await this.jump('RETURN'); return true;
      case 'HELP': this.help(this.stack.at(-1)?.topic ?? 'MENU'); return true;
      case 'TUTOR': this.push(this.tutorial()); return true;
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
    while (this.stack.length) {
      const top = this.stack.at(-1);
      if (top instanceof EditScreen && !top.session.closed) {
        top.jump = path;
        await top.session.execute('END');
        top.jump = undefined;
        // The user is asked first, AUTOSAVE is OFF, or saving failed: stay, so that nothing is lost.
        if (!top.session.closed) return;
        top.flushRecovery();
        if (top.target.path && !top.session.readOnly) this.options.state.clearRecovery(top.target.path);
      }
      if (top instanceof CommandScreen) top.stop();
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
      case '0': this.push(this.settingsMenu()); if (more[0]) this.setting(more[0]); break;
      case '1': this.push(this.entryPanel(true)); break;
      case '2': this.push(this.entryPanel(false)); break;
      case '3': this.push(this.utilitiesMenu()); if (more[0]) await this.utility(more[0]); break;
      case '6': this.push(this.commandPanel()); break;
      case 'T': this.push(this.tutorial()); break;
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
        `                                                              USERID   - ${user}`,
        `    [[0]]   ISPF PARMS  - Specify terminal and user parameters    TIME     - ${time}`,
        `    [[1]]   BROWSE      - Display source data or output listings  TERMINAL - ${this.options.terminal}`,
        `    [[2]]   EDIT        - Create or change source data            PF KEYS  - ${this.settings.pfKeys}`,
        `    [[3]]   UTILITIES   - Perform utility functions               VERSION  - ${VERSION}`,
        '    [[6]]   COMMAND     - Enter system command, shell or REXX program',
        '    [[T]]   TUTORIAL    - Display information about ISPF/PDF',
        '    [[X]]   EXIT        - Terminate ISPF using log and list defaults',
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
        '    [[1]]  TERMINAL    - Specify terminal characteristics',
        `    [[3]]  PF KEYS     - Specify PF keys (${this.settings.pfKeys} PF keys)`,
        '    [[4]]  DISPLAY     - Specify screen colors',
        '    [[7]]  ENVIRON     - Specify library folder, macro folders and REXX',
      ],
      submit: async (form, command) => {
        if (!command) return;
        this.setting(command);
        form.set('cmd', '');
      },
    });
  }

  private setting(n: string): void {
    switch (n) {
      case '1': this.push(this.terminalPanel()); break;
      case '3': this.push(this.keysPanel()); break;
      case '4': this.push(this.displayPanel()); break;
      case '7': this.push(this.environPanel()); break;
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
      values: { root: s.libraryRoot, rexx: s.rexxPath, macros: s.macroFolders.join(', '), engine: /^regina$/i.test(s.rexxEngine) ? 'REGINA' : s.rexxEngine },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' LIBRARY FOLDER    ===> «root______________________________________________»',
        '                        (P53.WORK.JCL(TEST) is P53/WORK/JCL/TEST in it)',
        ' MACRO FOLDERS     ===> «macros____________________________________________»',
        '                        (Separate several folders with commas)',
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
        if (this.persist()) form.message = note('Settings saved');
      },
    });
  }

  private keysPanel(): Screen {
    const own = this.settings.keys;
    const value = (n: number): string => own[String(n)] ?? DEFAULT_KEYS[(n - 1) % 12] ?? '';
    const numbers = Array.from({ length: 12 }, (_, i) => i + 1);
    return this.form({
      title: 'PF KEY DEFINITIONS', topic: 'SETTINGS', focus: 'k1',
      values: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i + 1}`, value(i + 1)])),
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' F13 to F24 are Shift+F1 to Shift+F12. A blank key returns to its default.',
        '',
        ...numbers.map((n) => ` F${String(n).padEnd(2)} ===> «k${n}${'_'.repeat(24 - String(n).length)}»    F${n + 12} ===> «k${n + 12}${'_'.repeat(22)}»`),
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

  private help(topic: string): void {
    this.push(EditScreen.text(`TUTORIAL - ${topic}`, TOPICS[topic] ?? TOPICS['MENU'] ?? [], this.services));
  }

  private tutorial(): Screen {
    return this.form({
      title: 'TUTORIAL', topic: 'MENU',
      rows: [
        ' [[OPTION  ===>]] «cmd_______________________________________________________________»',
        '',
        ...TOPIC_MENU.map(([n, , text]) => `    [[${n.padEnd(3)}]] ${text}`),
        '',
        ' Type a number and press Enter. [[END]] (F3) goes back.',
      ],
      submit: async (form, command) => {
        if (!command) return;
        const topic = TOPIC_MENU.find(([n]) => n === command)?.[1];
        if (!topic) throw new CommandError('Invalid option', `"${command}" is not a topic number`);
        form.set('cmd', '');
        this.help(topic);
      },
    });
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
    const screen = await EditScreen.open(target, this.services, { ...options, ...this.size });
    // An initial macro may have ended the session already.
    if (screen.session.closed) {
      if (this.stack.length) this.stack.at(-1)!.message = note(`${basename(target.path)} processed`, 'The initial macro ended the edit session');
      else this.exit();
      return;
    }
    this.push(screen);
  }

  private entryPanel(browse: boolean): Screen {
    const f = this.settings.fields;
    const verb = browse ? 'BROWSE' : 'EDIT';
    const ids = ['project', 'group1', 'group2', 'group3', 'group4', 'type', 'member'];
    return this.form({
      title: `${verb} - ENTRY PANEL`, topic: 'ENTRY', focus: f['project'] && f['group1'] && f['type'] ? 'member' : 'project',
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
          if ((await stat(target.path).catch(() => undefined))?.isDirectory()) await this.showFolder(target.path, browse ? 'B' : 'E', options);
          else await this.edit(target, options);
          return;
        }
        for (const id of ['project', 'group1', 'type']) if (!form.get(id)) return form.fail(id, `Enter ${id.replace('1', '')}`, 'Fill in PROJECT, GROUP and TYPE, or the path of a file');
        for (const id of ids) f[id] = form.get(id);
        this.persist();
        const groups = ['group1', 'group2', 'group3', 'group4'].map((g) => form.get(g)).filter(Boolean);
        const sets = groups.map((g): DataSet => ({ qualifiers: [form.get('project'), ...g.split('.'), form.get('type')] }));
        const member = form.get('member');
        if (!member || /[*%]/.test(member)) await this.memberList(sets, member || '*', options);
        else await this.openMember(sets, member, options);
      },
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
      title: `${browse ? 'BROWSE' : 'EDIT'} --- ${name}`, topic: 'LIST', ...FILE_COLUMNS,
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

  private async showFolder(path: string, select: 'E' | 'B', options: ListOptions = {}): Promise<void> {
    this.push(await ListScreen.open<FileItem>({
      title: `DSLIST --- ${keepEnd(path, 50)}`, topic: 'LIST', ...FILE_COLUMNS,
      load: async () => [
        ...(dirname(path) === path ? [] : [{ name: '..', detail: FOLDER_DETAIL, entry: { name: '..', path: dirname(path), folder: true, link: false, size: 0, modified: new Date(0) } }]),
        ...(await listFolder(path)).map(fileItem),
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
        '    [[1]]   LIBRARY     - Rename or delete a file or member',
        '    [[3]]   MOVE/COPY   - Move or copy a file or member',
        '    [[4]]   DSLIST      - List a folder; edit, browse, rename, delete',
        '    [[14]]  SEARCH-FOR  - Search files for text',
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

  /** Fails when a panel edits this file, or a file in this folder. */
  private async inUse(path: string, except?: EditScreen): Promise<void> {
    const real = (p: string): Promise<string> => realpath(p).catch(() => p);
    for (const s of this.allScreens) {
      if (!(s instanceof EditScreen) || s === except || !s.target.path || s.session.readOnly) continue;
      const inside = (await real(s.target.path)).startsWith((await real(path)) + sep);
      if (inside || (await sameFile(s.target.path, path))) throw new CommandError('File in use', `${s.target.path} is being edited`);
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
    const [file = '', folder = ''] = showPath(screen.target.path);
    return this.form({
      title: 'CONFIRM LEAVE', topic: 'LEAVE', focus: 'answer',
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        // A part of a split screen can have only four rows: the name and the question must be in them.
        file,
        ' Unsaved changes: S saves, D discards, F3 goes back ===> «answer»',
        folder,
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
      title: 'DATA SET LIST UTILITY', topic: 'UTILITIES', focus: 'path', values: { path: this.settings.fields['folder'] ?? this.options.cwd },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' FOLDER ===> «path___________________________________________________________»',
      ],
      submit: async (form) => {
        const { path } = pathTarget(form.get('path') || '.', this.options.cwd);
        await this.showFolder(path, 'E');
        this.settings.fields['folder'] = form.get('path');
        this.persist();
      },
    });
  }

  private searchUtility(): Screen {
    return this.form({
      title: 'SEARCH-FOR UTILITY', topic: 'UTILITIES', focus: 'text', values: { path: this.settings.fields['folder'] ?? this.options.cwd, pattern: '*' },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' SEARCH STRING ===> «text____________________________________________________»',
        ' FOLDER        ===> «path____________________________________________________»',
        ' FILE PATTERN  ===> «pattern_________»   (for example *.jcl)',
        '',
        ' Searches this folder and the folders in it, ignoring case.',
      ],
      submit: async (form) => {
        const text = form.get('text');
        if (!text) return form.fail('text', 'Enter a search string');
        const root = pathTarget(form.get('path') || '.', this.options.cwd).path;
        this.searching = new AbortController();
        const hits = await searchFiles(root, text, patternMatcher(form.get('pattern') || '*'), this.searching.signal).finally(() => { this.searching = undefined; });
        if (!hits.length) { form.message = note('String not found', `No file contains "${text}"`, 'warning'); return; }
        const list = await ListScreen.open<HitItem>({
          title: `SEARCH-FOR --- ${text.slice(0, 40)}`, topic: 'LIST', heading: 'FILE AND LINE                            TEXT', nameWidth: 40,
          load: async () => hits,
          act: async (action, item) => {
            if (!['S', 'E', 'B', 'V'].includes(action)) return note('Invalid selection', 'Use S, E or B', 'error');
            await this.edit(fileTarget(item.path), { line: item.line, browse: action === 'B' || action === 'V' });
            return undefined;
          },
        }, this);
        list.message = note(`${hits.length}${hits.length >= MAX_HITS ? ' or more' : ''} line(s) found`);
        this.push(list);
      },
    });
  }

  // ---------------------------------------------------- commands and macros

  /** A command does not hold the event queue, so it goes on while another logical screen is used. */
  private commandPanel(): Screen {
    const form = this.form({
      title: 'COMMAND ENTRY PANEL', topic: 'COMMAND', focus: 'line',
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' ENTER SYSTEM COMMAND, A SHELL SUCH AS BASH, OR %NAME FOR A REXX PROGRAM:',
        '',
        ' ===> «line__________________________________________________________________»',
        '',
        ` Commands run in ${this.options.cwd}`,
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
        rows: ['', ' ===> «line__________________________________________________________________»', '', ...recent.map((t) => ` ${t.replace(/[«»[\]]/g, ' ')}`)],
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

/** The columns after the name: the time of the change, the size and, for folders, the type. */
const fileColumns = (changed: string, size: string, type: string): string => `${changed.padEnd(TIME_WIDTH)}  ${size.padStart(10)}  ${type}`;
const FOLDER_DETAIL = fileColumns('', '', 'FOLDER');
const FILE_COLUMNS = { heading: `${'NAME'.padEnd(25)}${fileColumns('CHANGED', 'SIZE', 'TYPE')}`, nameWidth: 24, detailWidth: FOLDER_DETAIL.length } as const;

type ListOptions = { readonly profile?: string; readonly macro?: string };

/** Panel rows for a file: its name on one line, and its folder, shortened at the start, on another. */
function showPath(path: string): { plain: string }[] {
  const folder = dirname(path);
  return [{ plain: ` FILE:    ${basename(path)}` }, { plain: ` FOLDER:  ${keepEnd(folder, 66)}` }];
}

function fileItem(entry: FileEntry): FileItem {
  return { name: entry.name, detail: entry.folder ? FOLDER_DETAIL : fileColumns(showTime(entry.modified), String(entry.size), ''), entry };
}

async function searchFiles(root: string, text: string, match: (name: string) => boolean, signal: AbortSignal): Promise<HitItem[]> {
  const want = text.toLowerCase();
  const hits: HitItem[] = [];
  const folders = [root];
  await listFolder(root);
  for (let folder = folders.pop(); folder && hits.length < MAX_HITS; folder = folders.pop()) {
    for (const e of await listFolder(folder).catch((): FileEntry[] => [])) {
      if (signal.aborted) throw new CommandError('Search stopped', 'The search was interrupted');
      if (e.folder) {
        if (!e.name.startsWith('.') && e.name !== 'node_modules' && !e.link) folders.push(e.path);
        continue;
      }
      if (!match(e.name) || e.size > 20_000_000) continue;
      const bytes = await readFile(e.path).catch(() => undefined);
      // A zero byte near the start means a binary file.
      if (!bytes || bytes.subarray(0, 4096).includes(0)) continue;
      const short = e.path.slice(root.length + 1) || e.name;
      decode(bytes).lines.forEach((l, i) => {
        if (hits.length < MAX_HITS && l.text.toLowerCase().includes(want)) hits.push({ name: `${short}:${i + 1}`, detail: l.text.trim(), path: e.path, line: i + 1 });
      });
    }
  }
  return hits;
}

