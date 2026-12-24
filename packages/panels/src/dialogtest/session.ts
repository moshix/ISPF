import { CommandError, type Message } from '@ispf/core';
import { substitute, variableNames, type HostCommand, type MacroContext, type VariablePools } from '@ispf/macro';
import { DialogCancelled } from '../../../macro/src/dialogtrace.ts';
import { isTableService, type ExecuteOptions, type TableLibraries, type TableServices } from '../../../macro/src/tableservices.ts';
import { followPath, loadSubmenu, menuForm, type MenuHost, type Selection, type SelectionMenu } from '../primarymenu.ts';
import { FormScreen, note, type FormSpec, type Navigator, type Screen } from '../screen.ts';
import { openFunctions } from './functions.ts';
import type { DialogEnvironment, DialogTestHost, DialogTestOption, DialogTestPort, FunctionVariables, SelectRequest, ServiceResult, TestHooks } from './host.ts';
import { openPanels } from './panels.ts';
import { isDialogName, programOf, readSelect, selectText, splitCall, yesOrNo } from './select.ts';
import { openServices } from './services.ts';
import { openVariables } from './variables.ts';

/** Services that only a compiled program can call. Services Guide, page 3. */
const PROGRAM_ONLY = new Set(['GRERROR', 'GRINIT', 'GRTERM', 'VCOPY', 'VDEFINE', 'VDELETE', 'VMASK', 'VREPLACE', 'VRESET']);
const SYSTEM_VARIABLES = ['ZUSER', 'ZDATE', 'ZTIME', 'ZTERM', 'ZKEYS', 'ZVERSION', 'ZSCREEND', 'ZSCREENW'];

const failed = (e: CommandError): ServiceResult => ({ rc: e.rc, short: e.short, long: e.long });
const problem = (rc: number, short: string, long: string): ServiceResult => ({ rc, short, long });

/** A function pool in memory: that of Dialog Test itself. */
class OwnVariables implements FunctionVariables {
  private readonly values = new Map<string, string>();

  constructor(private readonly pools: VariablePools, private readonly system: (name: string) => string | undefined) {}

  /** Only what is in the function pool, as a program knows its own variables. */
  get(name: string): string | undefined {
    return this.values.get(name);
  }
  async list(): Promise<ReadonlyMap<string, string>> {
    return new Map(this.values);
  }
  async read(names: readonly string[]): Promise<readonly (string | undefined)[]> {
    return names.map((n) => this.values.get(n) ?? this.system(n) ?? this.pools.shared.get(n) ?? this.pools.profile.get(n));
  }
  write(values: ReadonlyMap<string, string>): void {
    for (const [name, value] of values) this.values.set(name, value);
  }
  clear(names: readonly string[]): void {
    for (const name of names) this.values.set(name, '');
  }
}

/** Dialog Test's own function: services without a program run in one context that lasts as long as option 7. */
class OwnEnvironment implements DialogEnvironment {
  readonly variables: OwnVariables;
  private context: MacroContext | undefined;

  constructor(private readonly port: DialogTestPort, readonly pools: VariablePools, readonly tables: TableServices) {
    this.variables = new OwnVariables(pools, (name) => port.systemVariable(name));
  }

  async execute(text: string): Promise<ServiceResult> {
    if (!this.context) {
      this.context = this.port.newContext(this.pools, this.tables);
      // Without it the context would throw for a severe error, to end the program that is not there.
      await this.context.execute(this.command('CONTROL ERRORS RETURN'));
    }
    const { rc, set = new Map<string, string>() } = await this.context.execute(this.command(text));
    this.variables.write(set);
    // For 8, such as END on a panel, the texts can be those of an earlier error.
    return rc >= 12 ? { rc, short: set.get('ZERRSM') || 'Severe error', long: set.get('ZERRLM') || `The service has ended with return code ${rc}` } : { rc };
  }

  private command(text: string): HostCommand {
    return { environment: 'ISPEXEC', text, getVariables: async (names) => names.map((n) => this.variables.get(n)) };
  }
}

/** What all hosts of one visit to option 7 share. */
interface Shared {
  readonly port: DialogTestPort;
  readonly others: OtherOptions;
  readonly kept: Map<symbol | string, object>;
  readonly ends: (() => Promise<void> | void)[];
  readonly hooks: TestHooks;
  ended: Promise<void> | undefined;
}
/** The options that are not in this folder's own menu file. They come from the application, which connects them. */
export type OtherOptions = Readonly<Record<'4' | '5' | '7' | '8', DialogTestOption>>;

/**
 * One visit to option 7. The application makes it with `create`, pushes the menu, and must call `end`
 * when the menu is no longer on its screen, however that happened. The host that a breakpoint gets
 * from `at` is a second object with the same things, but with the environment of the waiting dialog.
 */
export class DialogTestSession implements DialogTestHost {
  readonly nav: Navigator;
  private home: Screen | undefined;

  private constructor(private readonly shared: Shared, readonly environment: DialogEnvironment) {
    this.nav = this.navigator();
  }

  static create(port: DialogTestPort, others: OtherOptions): DialogTestSession {
    // The shared pool is new, and ends with option 7. The profile pool is that of the application.
    const pools: VariablePools = { shared: new Map(), profile: port.profile.profile, saveProfile: () => port.profile.saveProfile() };
    return new DialogTestSession({ port, others, kept: new Map(), ends: [], hooks: {}, ended: undefined }, new OwnEnvironment(port, pools, port.newTables()));
  }

  at(environment: DialogEnvironment): DialogTestHost {
    return new DialogTestSession(this.shared, environment);
  }

  /** Ends the session: what the options registered, and then the tables. A second call only waits for the first. */
  end(): Promise<void> {
    return this.shared.ended ??= this.finish();
  }
  private async finish(): Promise<void> {
    const errors: unknown[] = [];
    // One that fails must not keep the others from ending, or leave a table locked.
    for (const work of this.shared.ends.reverse()) try { await work(); } catch (e) { errors.push(e); }
    await this.environment.tables.endDialog();
    if (errors.length) throw errors[0];
  }

  // ----------------------------------------------------------- the application

  private get port(): DialogTestPort {
    return this.shared.port;
  }
  get hooks(): TestHooks {
    return this.shared.hooks;
  }
  get dataFolder(): string {
    return this.port.dataFolder;
  }
  pad(): string {
    return this.port.pad();
  }
  panelFolders(): readonly string[] {
    return this.port.panelFolders();
  }
  tableLibraries(): TableLibraries {
    return this.port.tableLibraries();
  }
  get systemVariables(): ReadonlyMap<string, string> {
    return new Map(SYSTEM_VARIABLES.flatMap((name) => {
      const value = this.port.systemVariable(name);
      return value === undefined ? [] : [[name, value] as const];
    }));
  }
  form(spec: Omit<FormSpec, 'pad'>): FormScreen {
    return new FormScreen({ ...spec, pad: () => this.pad() }, this.nav);
  }
  push(screen: Screen): void {
    this.port.nav.push(screen);
  }
  back(message?: Message): void {
    this.port.nav.back(message);
  }
  isTop(screen: Screen): boolean {
    return this.port.nav.isTop(screen);
  }
  browse(title: string, lines: readonly string[]): void {
    this.port.browse(title, lines);
  }
  tutorial(topic: string): void {
    this.port.tutorial(topic);
  }
  keep<T extends object>(key: symbol | string, make: () => T): T {
    const { kept } = this.shared;
    let value = kept.get(key) as T | undefined;
    if (!value) kept.set(key, value = make());
    return value;
  }
  /** Some open table has changes that are not saved, for a window that is about to close. */
  get unsaved(): boolean {
    return this.environment.tables.openTables().some((t) => t.unsaved);
  }
  onEnd(work: () => Promise<void> | void): void {
    this.shared.ends.push(work);
  }
  setHome(menu: Screen): void {
    this.home = menu;
  }

  // --------------------------------------------------------------- navigation

  async open(path: string): Promise<boolean> {
    const [option = '', ...rest] = path.trim().toUpperCase().split('.');
    const own: Readonly<Record<string, DialogTestOption>> = { ...this.shared.others, 1: openFunctions, 2: openPanels, 3: openVariables, 6: openServices };
    if (option === 'T' && !rest.length) { this.tutorial('DTEST'); return true; }
    const start = Object.hasOwn(own, option) ? own[option] : undefined;
    // Only these two are menus themselves.
    if (!start || (rest.length && option !== '4' && option !== '7')) return false;
    await start(this, rest.join('.'));
    return true;
  }

  private navigator(command = (text: string): Promise<boolean> => this.command(text)): Navigator & { readonly atHome: boolean } {
    const { nav } = this.shared.port;
    const atHome = (): boolean => this.atHome;
    return {
      get atHome() { return atHome(); },
      keyCommand: nav.keyCommand,
      command,
      back: (message) => nav.back(message),
      push: (screen) => nav.push(screen),
      isTop: (screen) => nav.isTop(screen),
      get measuring() { return nav.measuring; },
      get cropped() { return nav.cropped; },
      get tooSmall() { return nav.tooSmall; },
    };
  }

  /** True when the menu of option 7 is on top. */
  private get atHome(): boolean {
    return this.home !== undefined && this.port.nav.isTop(this.home);
  }

  private async command(text: string): Promise<boolean> {
    const { nav } = this.port;
    const [word = '', next = ''] = text.trim().split(/\s+/);
    const verb = word.toUpperCase();
    const { home, atHome } = this;
    // A panel that must stay says why, so there is nothing more to do.
    if (verb === 'RETURN' && !atHome && home && (await this.port.closeAbove(home)) !== 'absent') return true;
    if (verb.startsWith('=')) {
      const path = verb.slice(1) || next.toUpperCase();
      // The application would close option 7 and open it again, without its variables, tables and traces.
      const own = path === 'X' ? undefined : await this.port.testOption(path);
      const closed = own !== undefined && home ? await this.port.closeAbove(home) : 'absent';
      if (closed === 'kept') return true;
      if (closed === 'closed' && home) {
        if (own && !(await this.open(own))) home.message = note('Invalid option', `"${own}" is not an option of Dialog Test`, 'error');
        return true;
      }
      return this.leave(text);
    }
    if (atHome && ['END', 'CANCEL', 'CAN', 'RETURN'].includes(verb)) return this.leave(text);
    return nav.command(text);
  }

  /** Leaves option 7 with a command of the application. Changed tables end with it, so the user is asked first. */
  async leave(text: string): Promise<boolean> {
    const { nav } = this.port;
    const { tables } = this.environment;
    // A program waits at a breakpoint. The application refuses to leave it, and its tables are its own matter.
    if (!(this.environment instanceof OwnEnvironment)) return nav.command(text);
    await tables.settled();
    const unsaved = tables.openTables().filter((t) => t.unsaved);
    // From the menu of option 7, so that the application does not ask here again on its way.
    const go = async (): Promise<boolean> => {
      if (this.home && (await this.port.closeAbove(this.home)) === 'kept') return true;
      // A list that was stored on the way can have changed a table that the user was not asked about.
      if (tables.openTables().some((t) => t.unsaved && !unsaved.some(({ name }) => name === t.name))) return this.leave(text);
      return nav.command(text);
    };
    if (!unsaved.length) return go();
    nav.push(this.form({
      title: 'TABLES NOT SAVED', topic: 'DTEST', focus: 'answer',
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        ' THESE OPEN TABLES HAVE CHANGES THAT ARE NOT SAVED:',
        '',
        ...unsaved.map((t) => ({ plain: `   ${t.name.padEnd(8)}  ${t.rows} ROW${t.rows === 1 ? '' : 'S'}` })),
        '',
        ' SAVE THEM       ===> «answer»    (YES or NO)',
        '',
        ' Enter END command to stay in Dialog Test.',
      ],
      lengths: { answer: 3 },
      submit: async (form, command) => {
        if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
        const answer = yesOrNo(form.get('answer'));
        if (answer === undefined) { form.fail('answer', 'Enter YES or NO', 'YES saves the tables, NO drops their changes, and END stays in Dialog Test'); return; }
        if (answer) {
          for (const { name } of unsaved) {
            const result = await tables.execute('TBSAVE', name, this.environment.variables, this.tableLibraries());
            // Nothing is dropped after a failure: the user can save it elsewhere with option 6, or answer NO.
            if (result.rc) { form.fail('answer', result.short ?? 'Table not saved', `Table ${name} was not saved: ${result.long ?? result.short ?? `return code ${result.rc}`}`); return; }
          }
        }
        nav.back();
        await go();
      },
    }));
    return true;
  }

  // ----------------------------------------------------------------- services

  async service(written: string, options: ExecuteOptions = {}): Promise<ServiceResult> {
    const { environment } = this;
    // Values can have any text, so &NAME is replaced only once, before anything is read.
    let text = written;
    if (written.includes('&')) {
      const names = variableNames(written);
      const values = await environment.variables.read(names);
      const known = new Map(names.map((name, i) => [name, values[i]] as const));
      text = substitute(written, (name) => known.get(name));
    }
    const { service, operands } = splitCall(text);
    if (!service) return problem(20, 'Enter dialog service', 'Type a dialog service, such as DISPLAY PANEL(name)');
    if (service === 'CONTROL') return problem(20, 'CONTROL not allowed', 'CONTROL would change how Dialog Test itself works, so it cannot be used here');
    if (service === 'ISREDIT') return problem(20, 'ISREDIT not allowed', 'Edit commands need an edit session. Run an edit macro in the editor instead.');
    if (PROGRAM_ONLY.has(service)) return problem(20, 'Service not available', `${service} is for compiled programs. Use VGET, VPUT or VERASE.`);
    return this.traced(service, `${service} ${operands}`.trim(), async () => {
      if (service === 'SELECT') {
        const request = readSelect(operands);
        return request ? this.start(request) : { rc: 0 };
      }
      if (isTableService(service)) return environment.tables.execute(service, operands, environment.variables, this.tableLibraries(), options);
      if (service === 'VERASE') return this.erase(operands);
      return environment.execute(`${service} ${operands}`.trim());
    });
  }

  /** Runs a service with the traces around it. A mistake in it is a return code. */
  private traced(service: string, text: string, work: () => Promise<ServiceResult>): Promise<ServiceResult> {
    const run = async (): Promise<ServiceResult> => {
      try {
        return await work();
      } catch (e) {
        if (e instanceof CommandError) return failed(e);
        // The user cancelled it at a breakpoint, and Dialog Test with it.
        if (e instanceof DialogCancelled) throw e;
        return problem(20, `${service} failed`, e instanceof Error ? e.message : String(e));
      }
    };
    return this.hooks.call ? this.hooks.call({ service, text }, run) : run();
  }

  /** VERASE names SHARED, PROFILE, BOTH or ASIS: all names are done, also after one that does not exist. Services Guide, page 307. */
  private erase(operands: string): ServiceResult {
    const m = /^(?:\(([^)]*)\)|([^\s(),]+))\s*(ASIS|SHARED|PROFILE|BOTH)?$/i.exec(operands);
    const names = (m?.[1] ?? m?.[2] ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean);
    if (!m || !names.length || !names.every(isDialogName)) return problem(20, 'Invalid service', 'Use VERASE (names) ASIS, SHARED, PROFILE or BOTH');
    const pool = m[3]?.toUpperCase() ?? 'ASIS';
    const { shared, profile } = this.environment.pools;
    let rc = 0;
    let stored = false;
    for (const name of names) {
      const inShared = pool !== 'PROFILE' && shared.delete(name);
      const inProfile = (pool === 'PROFILE' || pool === 'BOTH' || (pool === 'ASIS' && !inShared)) && profile.delete(name);
      stored ||= inProfile;
      if (!inShared && !inProfile) rc = 8;
    }
    if (stored) this.environment.pools.saveProfile();
    return rc ? { rc, short: 'Variable not found', long: 'At least one of the variables is not in the pool' } : { rc };
  }

  display(panel: string): Promise<ServiceResult> {
    return this.service(`DISPLAY PANEL(${panel})`);
  }

  select(request: SelectRequest): Promise<ServiceResult> {
    return this.traced('SELECT', selectText(request), () => this.start(request));
  }

  private async start(request: SelectRequest): Promise<ServiceResult> {
    const { pools } = this.environment;
    const own: VariablePools = request.newPool ? { shared: new Map(), profile: pools.profile, saveProfile: () => pools.saveProfile() } : pools;
    if (request.panel !== undefined) {
      await this.selectPanel(request.panel, request.option ?? '', own);
      return { rc: 0 };
    }
    const { name, parameters } = programOf(request);
    return this.runWith(name, parameters, own);
  }

  run(name: string, parameters: string): Promise<ServiceResult> {
    return this.runWith(name, parameters, this.environment.pools);
  }
  private async runWith(name: string, parameters: string, pools: VariablePools): Promise<ServiceResult> {
    const result = await this.port.runProgram(name, parameters, { pools, tables: this.environment.tables });
    if (!result) throw new CommandError('Program not found', `${name} is not a REXX program or a CLIST in the macro folders`, 20);
    return result;
  }

  // ----------------------------------------------------- a menu that is tested

  /** SELECT PANEL. The menus are read from the disk each time, so a change in a file is seen at once. */
  private async selectPanel(name: string, option: string, pools: VariablePools): Promise<void> {
    if (!isDialogName(name)) throw new CommandError('Invalid panel name', `"${name}" is not a panel name of 1 to 8 characters`, 12);
    const host: MenuHost = { panelFolders: () => this.panelFolders(), system: (n) => this.port.systemVariable(n), pools };
    const open = (panel: string): Promise<SelectionMenu> => loadSubmenu(host, panel);
    const menu = await open(name);
    const form = this.menuScreen(menu, open, pools);
    this.push(form);
    if (!option) return;
    try {
      await this.choose(form, await followPath(menu, option, open), open, pools);
    } catch (e) {
      // The menu is shown already, so the message belongs there and not to the panel under it.
      if (!(e instanceof CommandError) || !this.isTop(form)) throw e;
      form.message = note(e.short, e.long, 'error');
    }
  }

  private menuScreen(menu: SelectionMenu, open: (name: string) => Promise<SelectionMenu>, pools: VariablePools): FormScreen {
    const nav = this.navigator(async (text) => {
      // END runs the )PROC section of the menu, as in the application.
      if (/^\s*(END|CANCEL|CAN)\s*$/i.test(text)) { await menu.end(); this.back(); return true; }
      return this.command(text);
    });
    const form: FormScreen = new FormScreen({
      ...menuForm(menu, { open, act: (from, selection) => this.choose(from, selection, open, pools) }), pad: () => this.pad(),
    }, nav);
    form.message = menu.message;
    return form;
  }

  /** Carries out what a tested menu selected, as App.choose does for the menus of the application. */
  private async choose(form: Screen, { through, action }: Selection, open: (name: string) => Promise<SelectionMenu>, pools: VariablePools): Promise<void> {
    if (action.kind === 'function' && action.name === 'DTEST') throw new CommandError('Recursive Dialog Test', 'Dialog Test is active on this screen already');
    const screens = through.map((menu) => this.menuScreen(menu, open, pools));
    for (const screen of screens) this.push(screen);
    const top = screens.at(-1) ?? form;
    switch (action.kind) {
      case 'none': case 'invalid': if (action.message) top.message = action.message; return;
      case 'exit': case 'end': this.back(); return;
      case 'broken': this.back(action.message); return;
      case 'command': {
        const { rc, message } = await this.runWith(action.name, action.parameters, pools);
        top.message = message ?? note(`Function rc = ${rc}`, `${action.name} has ended with return code ${rc}`);
        return;
      }
      case 'function': await this.port.menuFunction(action.name, action.rest);
    }
  }

  // ------------------------------------------------------------------- errors

  showError(call: string, { rc, id, short = '', long = '' }: ServiceResult): void {
    this.push(this.form({
      title: 'DIALOG ERROR', topic: 'DTEST', focus: 'go', values: { go: 'YES' }, lengths: { go: 3 },
      rows: [
        ' [[COMMAND ===>]] «cmd_______________________________________________________________»',
        '',
        { plain: ` SERVICE:      ${call}` },
        ` RETURN CODE:  ${rc}${id ? `     MESSAGE: ${id}` : ''}`,
        '',
        { plain: ` ${short}`, fg: 'red' },
        ...(long && long !== short ? [{ plain: ` ${long}`, fg: 'blue' as const }] : []),
        '',
        ' CONTINUE DIALOG TEST ===> «go_»    (YES, or NO to leave Dialog Test)',
      ],
      submit: async (form, command) => {
        if (command) { form.fail('cmd', 'Invalid command', `${command} is not a command of this panel`); return; }
        const answer = yesOrNo(form.get('go'));
        if (answer === undefined) { form.fail('go', 'Invalid value', 'Enter YES or NO'); return; }
        if (answer) { this.back(); return; }
        if (this.home && (await this.port.closeAbove(this.home)) === 'closed') await this.nav.command('END');
      },
    }));
  }
}
