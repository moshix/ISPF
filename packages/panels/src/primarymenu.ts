import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, sep } from 'node:path';
import { CommandError, keepEnd, keepStart, padColumns, textColumns, type Color, type Message } from '@ispf/core';
import { DialogVariables, PanelError, PanelRun, findDialogFile, findMessage, parsePanel, substitute, type LaidField, type PanelDefinition, type PanelLayout, type VariablePools } from '@ispf/macro';
import { builtInMessage, findBuiltIn } from './builtinfiles.ts';
import type { Calendar } from './calendar.ts';
import { layoutForm, type FormRow } from './formlayout.ts';
import { note, type FormScreen, type FormSpec } from './screen.ts';

/**
 * The primary option menu ISP@PRIM and the submenus that it selects. They are ISPF panels, which
 * users can change: see "Defining menus" in the ISPF Dialog Developer's Guide, chapter 6. This file
 * loads them, runs their )INIT and )PROC and tells the application in a typed value what &ZSEL asks
 * for. The application carries it out.
 *
 * A menu is drawn by FormScreen and not by PanelScreen: its body is turned into the rows of a form.
 * So it looks the same as the other menus in every window size, with the option field and the title
 * always in view, the texts at the right below the menu in a narrow window, and the calendar.
 */
export const PRIMARY_MENU = 'ISP@PRIM';

// ------------------------------------------------------------------ actions

/** PGM(name) of a menu: the parts of the application that a menu can open. */
export const FUNCTIONS = ['SETTINGS', 'BROWSE', 'EDIT', 'UTILITY', 'COMMAND', 'TUTORIAL', 'DTEST'] as const;
export type MenuFunction = (typeof FUNCTIONS)[number];
/** Functions that are menus themselves, so that 3.4 is allowed without NOCHECK. */
const MENU_FUNCTIONS: ReadonlySet<MenuFunction> = new Set<MenuFunction>(['SETTINGS', 'UTILITY', 'DTEST']);

export type MenuAction =
  /** `rest` is what follows the first period: 4 for 3.4. */
  | { readonly kind: 'function'; readonly name: MenuFunction; readonly parameters: string; readonly rest: string }
  /** A CLIST or REXX program of the macro folders. The name is never a path, and nothing of this may go to a system shell. */
  | { readonly kind: 'command'; readonly name: string; readonly parameters: string; readonly rest: string }
  | { readonly kind: 'panel'; readonly name: string; readonly rest: string }
  | { readonly kind: 'exit' }
  /** The panel set .RESP = END: leave the menu as after the END command. */
  | { readonly kind: 'end' }
  /** The menu stays, for example because nothing was typed or because )PROC has set a message. */
  | { readonly kind: 'none'; readonly message?: Message }
  | { readonly kind: 'invalid'; readonly message: Message }
  /** The panel failed while it ran. The built-in menu must take its place, with this message. */
  | { readonly kind: 'broken'; readonly message: Message };

/** What a typed option or a jump leads to. */
export interface Selection {
  /** The submenus on the way, the last one on top. */
  readonly through: readonly SelectionMenu[];
  /** For the menu on top, and never `panel`: a submenu that was opened is in `through`. */
  readonly action: Exclude<MenuAction, { readonly kind: 'panel' }>;
}

/** What a menu needs of the application. */
export interface MenuHost {
  readonly panelFolders: () => readonly string[];
  /** System variables: ZUSER, ZTIME, ZTERM, ZKEYS and ZVERSION for the built-in menu. */
  readonly system: (name: string) => string | undefined;
  readonly pools: VariablePools;
}

/** Keywords of SELECT. Those that say how z/OS starts a program are read, but have no meaning here. */
const SELECT_KEYWORDS = new Set(['PGM', 'CMD', 'PANEL', 'PARM', 'OPT', 'NOCHECK', 'NEWAPPL', 'NEWPOOL', 'PASSLIB', 'ADDPOP', 'SUSPEND', 'SCRNAME', 'LANG', 'MODE', 'BARRIER', 'NEST']);

/** Reads KEYWORD and KEYWORD(value) from a selection. A value can have parentheses in pairs. Undefined when it cannot be read. */
function selectKeywords(text: string): Map<string, string> | undefined {
  const out = new Map<string, string>();
  const word = /\s*([A-Za-z]+)\s*/y;
  for (let at = 0; text.slice(at).trim(); ) {
    word.lastIndex = at;
    const name = word.exec(text)?.[1]?.toUpperCase();
    if (!name || !SELECT_KEYWORDS.has(name) || out.has(name)) return undefined;
    at = word.lastIndex;
    let value = '';
    if (text.charAt(at) === '(') {
      const start = ++at;
      for (let depth = 1; depth; at++) {
        if (at >= text.length) return undefined;
        if (text.charAt(at) === '(') depth++;
        else if (text.charAt(at) === ')') depth--;
      }
      value = text.slice(start, at - 1).trim();
    }
    out.set(name, value);
  }
  return out;
}

// ------------------------------------------------------------------ mistakes in a panel

const PANEL_EXTENSIONS = ['', '.pnl', '.panel', '.txt'];
/** A menu is a small file. A larger one is a mistake, such as a log file with this name, and could block the program. */
const MAX_BYTES = 1_000_000;
const MAX_ROWS = 1000;
const MAX_LINE = 1000;
/** All sections of the Dialog Developer's Guide. panel.ts skips a name that it does not know, so a mistyped )PROC would be lost silently. */
const SECTIONS = new Set(['PANEL', 'CCSID', 'INEXIT', 'ATTR', 'ATTRX', 'ABC', 'ABCINIT', 'ABCPROC', 'BODY', 'AREA', 'MODEL', 'INIT', 'REINIT', 'PROC', 'HELP', 'PNTS', 'FIELD', 'LIST', 'END']);
const uncomment = (line: string): string => line.replace(/\/\*.*?(\*\/|$)/g, '');

/** The text of a panel, and where things are in it. */
class PanelSource {
  readonly lines: readonly string[];
  /** Comment lines before the first section. panel.ts would show them, so they are left out for it. */
  private readonly skipped: number;

  /** `builtIn` is for a file of the program: then `path` is only its title. */
  constructor(readonly path: string, text: string, readonly builtIn = false) {
    this.lines = text.replace(/\r\n?/g, '\n').split('\n');
    const first = this.lines.findIndex((l) => l.startsWith(')'));
    this.skipped = first > 0 && this.lines.slice(0, first).every((l) => !uncomment(l).trim()) ? first : 0;
  }

  parse(name: string): PanelDefinition {
    for (const [i, line] of this.lines.entries()) {
      if (line.length > MAX_LINE) throw new PanelError(i + 1 - this.skipped, `The line has more than ${MAX_LINE} characters`);
      const section = /^\)(\w+)/.exec(line)?.[1]?.toUpperCase();
      if (section === 'END') break;
      if (section && !SECTIONS.has(section)) throw new PanelError(i + 1 - this.skipped, `)${section} is not a section of a panel`);
    }
    const def = parsePanel(name, this.lines.slice(this.skipped).join('\n'));
    if (def.body.length > MAX_ROWS) throw new PanelError(0, `The menu has more than ${MAX_ROWS} rows`);
    return def;
  }

  /** Line number of the first line that passes the test, or 0. */
  private find(test: (line: string) => boolean): number {
    return this.lines.findIndex(test) + 1;
  }
  has(text: string): number {
    return text ? this.find((l) => uncomment(l).toUpperCase().includes(text.toUpperCase())) : 0;
  }
  section(name: string): number {
    return this.find((l) => new RegExp(`^\\)${name}\\b`, 'i').test(l));
  }

  /**
   * The line of a mistake. panel.ts tells it for most statements. For a statement of several lines,
   * such as &ZSEL = TRANS(...), it tells the last line, and a few errors have no line at all.
   */
  lineOf(e: unknown): number {
    const text = e instanceof CommandError ? e.long : e instanceof Error ? e.message : '';
    const told = e instanceof PanelError && e.line ? e.line + this.skipped : 0;
    if (told) {
      const from = this.lines.slice(0, told).findLastIndex((l) => l.startsWith(')')) + 1;
      // Without its closing quote a text goes on to the end of the section, so no other quote or parenthesis counts.
      if (/Missing closing/.test(text)) {
        const open = this.lines.findIndex((l, i) => i >= from && i < told && (uncomment(l).split("'").length - 1) % 2 === 1);
        return open < 0 ? told : open + 1;
      }
      // The message quotes what follows the mistake, where the lines are joined with wide gaps.
      const quoted = / at "(.+)"$/.exec(text)?.[1]?.split(/\s{2,}/)[0];
      const at = quoted ? this.lines.findLastIndex((l, i) => i >= from && i < told && uncomment(l).includes(quoted)) : -1;
      return at < 0 ? told : at + 1;
    }
    if (e instanceof CommandError && e.short === 'No ZSEL') return this.section('PROC') || this.lines.length;
    const row = /^Row (\d+) has a field/.exec(text)?.[1];
    if (row) return this.section('BODY') + Number(row);
    const word = /^VER keyword (\w+)/.exec(text)?.[1] ?? /^VER \(\w+,(LEN)/.exec(text)?.[1];
    if (word) return this.find((l) => new RegExp(`VER\\b.*,\\s*${word}\\b`, 'i').test(uncomment(l))) || this.section('PROC');
    const header = /^(DEFAULT|EXPAND) needs/.exec(text)?.[1];
    if (header) return this.find((l) => l.startsWith(')') && l.toUpperCase().includes(header)) || 1;
    return this.has(/^Message (\S+) is not/.exec(text)?.[1] ?? '') || this.section('BODY') || 1;
  }

  problem(name: string, e: unknown, after = ''): Message {
    const line = this.lineOf(e);
    const text = (e instanceof CommandError ? e.long : e instanceof Error ? e.message : String(e)).replace(/^Line \d+: /, '').replace(/\.$/, '');
    return note(`${name} error line ${line}`, `${this.path} line ${line}: ${text}.${after && ` ${after}`}`, 'error');
  }
}

const BUILT_IN_USED = 'The built-in menu is shown instead.';

// ------------------------------------------------------------------ a menu

/** Variables with a meaning for one menu. They must not reach other menus through the shared pool. */
const OWN_VARIABLES = new Set(['ZCMD', 'ZSEL', 'ZPRIM', 'ZPARENT']);
/** Text that starts at this column or later, in a field of its own, belongs at the right edge. */
const RIGHT_COL = 50;
/** Width of the option field in a window of 80 columns, as on the other menus. */
const OPTION_WIDTH = 68;
/** These would be read as markup of a form. */
const MARKUP = /[«»]|\[\[|\]\]/;
const plainSigns = (text: string): string => text.replace(/«/g, '<').replace(/»/g, '>').replace(/\[\[/g, '[').replace(/\]\]/g, ']');

/** Text or a field of one row of the body. */
interface Piece {
  readonly col: number;
  readonly text: string;
  readonly fg: Color;
  /** Highlighted, as the options of a menu are. */
  readonly high: boolean;
  /** Set for an input field. */
  readonly input?: LaidField;
}

/** The text of pieces at their columns. */
function joined(pieces: readonly Piece[]): string {
  return pieces.reduce((line, p) => padColumns(line, p.col) + p.text, '');
}

/** Text with its color in the markup of a form, where white and blue are the usual ones. */
function markup(text: string, fg: Color): string {
  const inner = text.trim();
  if (fg === 'blue' || !inner) return text;
  // A white text such as "red: stop" must not lose its first word.
  const color = fg !== 'white' || /^\w+:/.test(inner) ? `${fg}:` : '';
  return text.replace(inner, () => `[[${color}${inner}]]`);
}

/** One row of the body as a row of a form. */
function formRow(pieces: readonly Piece[]): FormRow {
  const own = pieces.filter((p) => p.input || p.text.trim());
  const [first, second] = own;
  if (!first) return '';
  if (!own.some((p) => p.input)) {
    // At the right: a field of its own, with a gap before it.
    const at = own.findIndex((p, i) => p.col >= RIGHT_COL && textColumns(joined(own.slice(0, i)).trimEnd()) + 2 <= p.col);
    const aside = at < 0 ? undefined : joined(own.slice(at)).trim();
    const left = at < 0 ? own : own.slice(0, at);
    const asideFg = own[at]?.fg ?? 'blue';
    if (aside && !left.length) return { aside, ...(asideFg === 'blue' ? {} : { colors: { aside: asideFg } }) };
    const option = first.text.trim();
    const choice = first.high && second && left.length > 1 && /^\S{1,8}$/.test(option) ? /^\s*(\S.*?)(?: +- +| {2,})(\S.*)$/.exec(joined(left).slice(joined([first]).trimEnd().length)) : undefined;
    if (choice && second) {
      const colors = { option: first.fg, name: second.fg, text: left.at(-1)?.fg ?? second.fg, aside: asideFg };
      const usual = colors.option === 'white' && [colors.name, colors.text, colors.aside].every((fg) => fg === 'blue');
      return { option, name: choice[1]!, text: choice[2]!.trimEnd(), ...(aside ? { aside } : {}), ...(usual ? {} : { colors }) };
    }
    const text = joined(own).trimEnd();
    if (MARKUP.test(text)) return { plain: text, fg: first.fg };
  }
  let row = '';
  let col = 0;
  for (const p of own) {
    row += ' '.repeat(Math.max(0, p.col - col));
    if (p.input) {
      const { index, width, attr } = p.input;
      const id = `«v${index}`;
      // The markup is as wide as the field, so a short one has no room for its color.
      const colored = `${id}:${attr.fg}`;
      row += `${(colored.length < width ? colored : id).padEnd(width - 1, '_')}»`;
      col = Math.max(col, p.col) + width;
      continue;
    }
    row += markup(plainSigns(p.text), p.fg);
    col = Math.max(col, p.col) + textColumns(p.text);
  }
  return own.at(-1)?.input ? row : row.trimEnd();
}

/** A selection panel: the primary option menu or a submenu. */
export class SelectionMenu {
  /** For the title row when the menu is shown: a message of )INIT, or why the built-in menu is used. */
  message: Message | undefined;
  private vars: DialogVariables;
  private run: PanelRun;
  private layout: PanelLayout;
  /** )INIT, or )REINIT after a message, has run and no option was chosen since. */
  private ready = false;

  /** `first` is true for the menu that the program starts with. Use the functions below to load one. */
  constructor(readonly name: string, private readonly source: PanelSource, private readonly def: PanelDefinition, private readonly host: MenuHost, private readonly first: boolean) {
    this.vars = this.variables();
    this.run = this.newRun();
    this.layout = this.run.layout(80);
  }

  private variables(): DialogVariables {
    const { system, pools } = this.host;
    return new DialogVariables((n) => system(n) ?? pools.shared.get(n) ?? pools.profile.get(n));
  }
  private newRun(): PanelRun {
    const { pools } = this.host;
    return new PanelRun(this.def, this.vars, { message: async (id) => (await findMessage(this.host.panelFolders(), id)) ?? builtInMessage(id), load: async () => undefined, pools });
  }

  /** Runs )INIT with new variables, as ISPF does each time that it shows a selection panel. */
  async prepare(): Promise<void> {
    this.vars = this.variables();
    this.run = this.newRun();
    await this.run.start();
    this.layout = this.run.layout(80);
    this.ready = true;
    const m = this.run.message;
    this.message = m && { short: m.short, long: m.long, severity: m.severity };
  }

  /** Throws for a panel that is correct, but not a menu: it would accept no option at all. */
  check(): void {
    if (!this.command) throw new CommandError('No option field', 'The menu needs an input field for the option, such as _ZCMD');
    if (!this.def.proc.some((s) => s.k === 'assign' && s.target === 'ZSEL')) throw new CommandError('No ZSEL', 'The menu needs a )PROC section with &ZSEL = TRANS( TRUNC(&ZCMD,\'.\') ... )');
  }

  /** RETURN and jumps stop here: ZPRIM is YES, the panel names itself in ZPARENT, or it is the first menu without ZPRIM = NO. */
  get primary(): boolean {
    const zprim = this.vars.get('ZPRIM')?.trim().toUpperCase();
    return this.vars.get('ZPARENT')?.trim().toUpperCase() === this.name || (zprim ? zprim === 'YES' : this.first);
  }

  // ---------------------------------------------------------------- drawing

  /** The option field: ZCMD wherever it is, or else the command field of the panel. */
  private get command(): LaidField | undefined {
    const inputs = this.layout.fields.filter((f) => f.attr.kind === 'input');
    return inputs.find((f) => f.name === 'ZCMD') ?? inputs.find((f) => f.command);
  }
  /**
   * Input fields that the form shows, other than the option. Fields in the row of the option, such
   * as SCROLL, are not shown and so not submitted: they keep the value that )INIT gave them.
   */
  get inputs(): readonly LaidField[] {
    const { command } = this;
    return this.layout.fields.filter((f) => f.attr.kind === 'input' && f.row !== command?.row);
  }
  valueOf(field: LaidField): string {
    return this.run.initialValue(field);
  }
  /** Id of the form field for the cursor. */
  get focus(): string {
    const at = this.run.cursorField(this.layout)?.field;
    return at && this.inputs.some((f) => f.index === at.index) ? `v${at.index}` : 'cmd';
  }

  /**
   * Where the menu comes from, in at most `width` columns: the path of its file, or else its folder,
   * as the name is always the same. Of a long folder the end is kept.
   */
  from(width: number): string {
    if (this.source.builtIn) return textColumns(this.source.path) <= width ? this.source.path : textColumns('(built-in)') <= width ? '(built-in)' : '';
    const home = homedir();
    const path = this.source.path.startsWith(home + sep) ? `~${this.source.path.slice(home.length)}` : this.source.path;
    if (textColumns(path) <= width) return path;
    // Less than this says nothing.
    return width < 8 ? '' : keepEnd(dirname(path), width);
  }

  /** The title without its dashes, which the form draws for the width of the window, and the rows below it. */
  draw(): { readonly title: string; readonly rows: readonly FormRow[] } {
    const { layout, command } = this;
    const body: Piece[][] = Array.from({ length: layout.rows }, () => []);
    for (const t of layout.texts) body[t.row]?.push({ col: t.col, text: t.text, fg: t.attr.fg, high: t.attr.intens === 'HIGH' });
    for (const f of layout.fields) {
      if (f === command) continue;
      const input = f.attr.kind === 'input';
      const text = input || f.attr.intens === 'NON' ? '' : padColumns(keepStart(this.run.initialValue(f), f.width), f.width);
      body[f.row]?.push({ col: f.col, text, fg: f.attr.fg, high: f.attr.intens === 'HIGH', ...(input ? { input: f } : {}) });
    }
    for (const pieces of body) pieces.sort((a, b) => a.col - b.col);
    // The form keeps its first two rows in view while the others scroll. So the option goes to the
    // second one, wherever the panel has it. Other things in its row, such as SCROLL, are left out.
    const at = command?.row ?? 0;
    const label = joined((body[at] ?? []).filter((p) => p.col < (command?.col ?? 0))).trim();
    const words = (r: number): string => joined(body[r] ?? []).replace(/^[-\s]+|[-\s]+$/g, '');
    const top = body.findIndex((pieces, r) => r < at && !pieces.some((p) => p.input) && !!words(r));
    const rows: FormRow[] = [` [[${plainSigns(label || 'OPTION  ===>')}]] «cmd${'_'.repeat(OPTION_WIDTH - 5)}»`];
    body.forEach((pieces, r) => {
      if (r === at || r === top) return;
      const row = formRow(pieces);
      // Empty rows above the option have no place, and those at the end are not worth scrolling.
      if (row !== '' || r > at) rows.push(row);
    });
    while (rows.at(-1) === '') rows.pop();
    return { title: top < 0 ? `PANEL ${this.name}` : words(top), rows };
  }

  // ---------------------------------------------------------------- choosing

  /**
   * Enter with an option such as 3.4, as typed or from a jump. `values` has the other input
   * fields by number. Never throws for a mistake in the panel: the result tells it.
   */
  async choose(text: string, values: ReadonlyMap<number, string> = new Map()): Promise<MenuAction> {
    try {
      if (!this.ready) await this.prepare();
      const { command } = this;
      const given = new Map(values);
      if (command) given.set(command.index, text.trim());
      // Otherwise the selection before a message could count again.
      this.vars.set('ZSEL', '');
      const rc = await this.run.submit(this.layout, given, new Set(given.keys()), false);
      this.share();
      const m = this.run.message;
      if (rc === undefined) return { kind: 'none', ...(m ? { message: { short: m.short, long: m.long, severity: m.severity } } : {}) };
      this.ready = false;
      if (rc === 8) return { kind: 'end' };
      const caps = command?.attr.caps;
      return this.select(caps === 'ON' || caps === 'IN' ? text.trim().toUpperCase() : text.trim());
    } catch (e) {
      this.ready = false;
      return { kind: 'broken', message: this.source.problem(this.name, e, this.name === PRIMARY_MENU ? BUILT_IN_USED : '') };
    }
  }

  /**
   * END on the menu: )PROC runs, as ISPF does it. Returns the menu that ZPARENT names, which comes
   * next instead of the one below, or undefined. A mistake in the panel never keeps the user here.
   */
  async end(): Promise<string | undefined> {
    try {
      if (!this.ready) await this.prepare();
      await this.run.submit(this.layout, new Map(), new Set(), true);
      this.share();
    } catch { /* The menu is left all the same. */ }
    this.ready = false;
    const parent = this.vars.get('ZPARENT')?.trim().toUpperCase();
    // It counts once: ISPF sets it to blank each time it is used.
    this.host.pools.shared.delete('ZPARENT');
    return parent && parent !== this.name ? parent : undefined;
  }

  /** Variables that a menu sets go to the shared pool, for the programs that it selects. */
  private share(): void {
    for (const n of this.vars.changed) if (!OWN_VARIABLES.has(n)) this.host.pools.shared.set(n, this.vars.get(n) ?? '');
  }

  /** Without TRUNC a period is an ordinary character of an option, as in 1.5,'CMD(%X)'. */
  private get truncates(): boolean {
    return this.def.proc.some((s) => s.k === 'assign' && (s.value.k === 'trunc' || (s.value.k === 'trans' && s.value.of.k === 'trunc')));
  }

  /** Reads &ZSEL. `typed` is the whole option, such as 3.4. */
  private select(typed: string): MenuAction {
    const zsel = (this.vars.get('ZSEL') ?? '').trim();
    const invalid = (short: string, long: string): MenuAction => ({ kind: 'invalid', message: note(short, long, 'error') });
    const unknown = (): MenuAction => invalid('Invalid option', `"${typed}" is not an option of this menu`);
    if (!zsel && !typed) return this.primary ? { kind: 'none' } : { kind: 'none', message: note('Enter an option', 'Type one of the options of this menu, or END to leave it') };
    // A panel without the pair *,'?' gives an empty value for an option that it does not know.
    if (!zsel || zsel === '?') return unknown();
    if (/^EXIT$/i.test(zsel)) return { kind: 'exit' };
    const line = this.source.has(zsel);
    const mistake = (text: string): MenuAction => invalid(`${this.name} error${line ? ` line ${line}` : ''}`, `${this.source.path}${line ? ` line ${line}` : ''}: ${text}`);
    const words = selectKeywords(zsel);
    const kinds = ['PGM', 'CMD', 'PANEL'].filter((k) => words?.has(k));
    if (!words || kinds.length !== 1) return mistake(`"${zsel}" is not PGM(name), CMD(%name), PANEL(name) or EXIT`);
    // Variables count only inside the parentheses, so their values cannot add keywords.
    const value = (key: string): string => substitute(words.get(key) ?? '', (n) => this.vars.get(n)).trim();
    const dot = this.truncates ? typed.indexOf('.') : -1;
    const rest = dot < 0 ? '' : typed.slice(dot + 1);
    if (words.has('PANEL')) {
      const name = value('PANEL').toUpperCase();
      if (!/^[A-Z#$@][\w#$@]{0,7}$/.test(name)) return mistake(`PANEL(${name}) needs a panel name of 1 to 8 characters`);
      return { kind: 'panel', name, rest: rest || value('OPT') };
    }
    if (words.has('PGM')) {
      const name = FUNCTIONS.find((f) => f === value('PGM').toUpperCase());
      if (!name) return mistake(`PGM(${value('PGM')}) is not one of ${FUNCTIONS.join(', ')}. For your own program use CMD(%name)`);
      if (rest && !MENU_FUNCTIONS.has(name) && !words.has('NOCHECK')) return unknown();
      return { kind: 'function', name, parameters: value('PARM'), rest };
    }
    // Only a name, never a path or a shell command: the application looks for it in the macro folders alone.
    const program = /^%?([\w@#$][\w@#$-]{0,63})(?:\s+([^]*))?$/.exec(value('CMD'));
    if (!program) return mistake(`CMD(${value('CMD')}) needs the name of a CLIST or REXX program, such as CMD(%NAME). System commands are not possible here`);
    if (rest && !words.has('NOCHECK')) return unknown();
    return { kind: 'command', name: program[1]!, parameters: program[2] ?? '', rest };
  }
}

// ------------------------------------------------------------------ loading

/** The menu of the program itself. It is ready to be drawn at once, without waiting for a file. */
export function builtInMenu(host: MenuHost): SelectionMenu {
  const file = findBuiltIn('menus', PRIMARY_MENU);
  if (!file) throw new Error(`${PRIMARY_MENU} is missing in builtinfiles.json`);
  const source = new PanelSource(file.title, file.text, true);
  return new SelectionMenu(PRIMARY_MENU, source, source.parse(PRIMARY_MENU), host, true);
}

/** Waits for `work`, but not longer than `ms`: a folder on a network that does not answer must not stop the program. */
export async function withinTime<T>(what: string, work: (signal: AbortSignal) => Promise<T>, ms = 2000): Promise<T> {
  const control = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      control.abort();
      reject(new CommandError(`${what} not loaded`, `${what} could not be read within ${ms / 1000} seconds.`));
    }, ms);
  });
  try {
    return await Promise.race([work(control.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The text of a panel file. Only a regular file is opened: reading a pipe or a device could wait forever. */
async function readPanel(name: string, path: string, signal: AbortSignal): Promise<string> {
  const refused = (why: string): CommandError => new CommandError(`${name} not readable`, `${path} ${why}.`);
  let bytes: Buffer;
  try {
    const file = await stat(path);
    if (!file.isFile()) throw refused('is not a file');
    if (file.size > MAX_BYTES) throw refused(`has more than ${MAX_BYTES / 1_000_000} MB, which is too much for a panel`);
    bytes = await readFile(path, { signal });
  } catch (e) {
    throw e instanceof CommandError ? e : refused(`cannot be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    // This also takes away a byte order mark.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw refused('is not UTF-8');
  }
}

/** A menu that is ready: its )INIT has run, and it can be drawn. A mistake in it is a CommandError with the file and the line. */
async function openMenu(host: MenuHost, name: string, source: PanelSource, first: boolean): Promise<SelectionMenu> {
  try {
    const menu = new SelectionMenu(name, source, source.parse(name), host, first);
    await menu.prepare();
    menu.check();
    // What cannot be laid out must fail here, and not when the window is drawn.
    layoutForm(menu.draw().rows, 24, 80);
    return menu;
  } catch (e) {
    const problem = source.problem(name, e);
    throw new CommandError(problem.short, problem.long);
  }
}

/** The built-in menu, with the message why the one of the user is not used. */
export function insteadOf(host: MenuHost, e: unknown): SelectionMenu {
  const menu = builtInMenu(host);
  const [short, long] = e instanceof CommandError ? [e.short, e.long] : [`${PRIMARY_MENU} not loaded`, `${e instanceof Error ? e.message : String(e)}.`];
  menu.message = note(short, `${long} ${BUILT_IN_USED}`, 'error');
  return menu;
}

/**
 * The first ISP@PRIM of the panel folders, or else the built-in menu. A mistake in the file of the
 * user gives the built-in menu too, with a message that has the file and the line. Never throws,
 * and never waits for long.
 */
export async function loadPrimaryMenu(host: MenuHost): Promise<SelectionMenu> {
  try {
    return await withinTime(PRIMARY_MENU, async (signal) => {
      const path = await findDialogFile(host.panelFolders(), PRIMARY_MENU, PANEL_EXTENSIONS);
      return path ? openMenu(host, PRIMARY_MENU, new PanelSource(path, await readPanel(PRIMARY_MENU, path, signal)), true) : builtInMenu(host);
    });
  } catch (e) {
    return insteadOf(host, e);
  }
}

/** A submenu of the panel folders or of the program. Throws CommandError when it is missing or has a mistake, so that the menu before it stays. */
export async function loadSubmenu(host: MenuHost, name: string): Promise<SelectionMenu> {
  const wanted = name.toUpperCase();
  if (wanted === PRIMARY_MENU) return loadPrimaryMenu(host);
  return withinTime(wanted, async (signal) => {
    const path = await findDialogFile(host.panelFolders(), wanted, PANEL_EXTENSIONS);
    if (path) return openMenu(host, wanted, new PanelSource(path, await readPanel(wanted, path, signal)), false);
    const own = findBuiltIn('panels', wanted);
    if (own) return openMenu(host, wanted, new PanelSource(own.title, own.text, true), false);
    throw new CommandError('Panel not found', `Panel ${wanted} is not in the panel folders: ${host.panelFolders().join(', ')}`);
  });
}

/** Follows an option such as A.2.1 through the submenus. Each step takes one part of it, so this always ends. */
export async function followPath(menu: SelectionMenu, path: string, open: (name: string) => Promise<SelectionMenu>, values?: ReadonlyMap<number, string>): Promise<Selection> {
  const through: SelectionMenu[] = [];
  let action = await menu.choose(path, values);
  // OPT of a panel can lead to the same panel again and again, which a typed path cannot.
  for (let steps = 0; action.kind === 'panel'; steps++) {
    if (steps > 100) return { through: [], action: { kind: 'invalid', message: note('Menus without end', `The menus reached from ${menu.name} select each other without end`, 'error') } };
    const { name, rest } = action;
    try {
      const next = await open(name);
      through.push(next);
      // Without a further option the submenu is shown and waits for one.
      action = rest ? await next.choose(rest) : { kind: 'none', ...(next.message ? { message: next.message } : {}) };
    } catch (e) {
      const m = e instanceof CommandError ? note(e.short, e.long, 'error') : note('Panel not available', e instanceof Error ? e.message : String(e), 'error');
      return { through, action: { kind: 'invalid', message: m } };
    }
  }
  return { through, action };
}

/** A jump such as =3.4, without the equal sign. X always ends the program, whatever the menu has. */
export async function jumpTo(menu: SelectionMenu, path: string, open: (name: string) => Promise<SelectionMenu>): Promise<Selection> {
  return /^\s*X\s*$/i.test(path) ? { through: [], action: { kind: 'exit' } } : followPath(menu, path, open);
}

// ------------------------------------------------------------------ the form of a menu

export interface MenuFormOptions {
  readonly calendar?: Calendar;
  readonly open: (name: string) => Promise<SelectionMenu>;
  /** Carries out what was chosen. It is not called when only this menu is concerned: for a message or an invalid option. */
  readonly act: (form: FormScreen, selection: Selection) => Promise<void>;
}

/** What FormScreen needs for a menu. `lengths` are the characters that each field takes, by its id. */
export type MenuForm = Omit<FormSpec, 'pad'> & { readonly lengths: Readonly<Record<string, number>> };

/** A menu for FormScreen, which draws it like every other menu. */
export function menuForm(menu: SelectionMenu, options: MenuFormOptions): MenuForm {
  const { title, rows } = menu.draw();
  const { inputs } = menu;
  const id = (f: LaidField): string => `v${f.index}`;
  return {
    title, rows, topic: 'MENU', focus: menu.focus,
    values: Object.fromEntries(inputs.map((f) => [id(f), menu.valueOf(f)])),
    secret: inputs.filter((f) => f.attr.intens === 'NON').map(id),
    lengths: Object.fromEntries(inputs.map((f) => [id(f), f.length])),
    ...(options.calendar ? { calendar: options.calendar } : {}),
    submit: async (form, command) => {
      const selection = await followPath(menu, command, options.open, new Map(inputs.map((f) => [f.index, form.raw(id(f))])));
      const { action, through } = selection;
      // )PROC can have changed the fields, for example to capitals.
      for (const f of inputs) form.set(id(f), menu.valueOf(f));
      if (!through.length && action.kind === 'invalid') {
        form.message = action.message;
        form.focus('cmd');
        return;
      }
      if (!through.length && action.kind === 'none') {
        if (action.message) form.message = action.message;
        form.focus(menu.focus);
        return;
      }
      form.set('cmd', '');
      // After an error, such as 3.99, the option is still there to be corrected.
      try { await options.act(form, selection); } catch (e) { form.set('cmd', command); throw e; }
    },
  };
}

// ------------------------------------------------------------------ the copyright text

/** In the title row of the primary option menu, exactly like this and not in capitals. */
export const COPYRIGHT = '(c) by moshix 2026';
const COPYRIGHT_VISITS = 3;

/**
 * Counts how often the user came to the primary option menu since the program started, for all
 * logical screens together, and tells which visits show the copyright text. It knows nothing of
 * drawing: the application calls `observe` after each event, and a frame only asks `textFor`.
 */
export class CopyrightVisits {
  private count = 0;
  /** The primary menu on top of each logical screen; no entry when another panel is there. */
  private readonly on = new WeakMap<object, object>();
  /** The last visit of each menu: true when it shows the text. */
  private readonly shows = new WeakMap<object, boolean>();

  /**
   * Tells what is on top of a logical screen that the user sees: its primary menu, or undefined for
   * any other panel. A visit starts when the menu was not there at the last call. So a key, a
   * resize or SWAP to a menu that was there before does not count. While a program is running, the
   * menu under its panels comes to the top between two of them: that counts only when it has ended.
   */
  observe(logical: object, menu: object | undefined, running = false): void {
    if (this.on.get(logical) === menu) return;
    if (!menu) { this.on.delete(logical); return; }
    // Not noted as there yet, so that the call after the end of the program counts the visit.
    if (running && this.shows.has(menu)) return;
    this.on.set(logical, menu);
    this.shows.set(menu, ++this.count <= COPYRIGHT_VISITS);
  }

  /** The built-in menu takes the place of a menu that failed, or the other way round: still the same visit. */
  replace(logical: object, before: object, after: object): void {
    if (this.on.get(logical) !== before) return;
    this.on.set(logical, after);
    this.shows.set(after, this.shows.get(before) ?? false);
  }

  /** The text for the title row of this menu, or undefined. */
  textFor(menu: object): string | undefined {
    return this.shows.get(menu) ? COPYRIGHT : undefined;
  }
}
