import { readFile } from 'node:fs/promises';
import { CommandError } from '@ispf/core';
import type { DialogResult, VariablePools } from './isredit.ts';
import { findDialogFile, findMessage, substitute, variableNames, type DialogMessage, type ShownMessage } from './messages.ts';
import { DialogVariables, PanelError, PanelRun, parsePanel, withModelLines, type LaidField, type ShownRow, type TableCursor, type TableInput, type TableView } from './panel.ts';
import type { Table, TableRow } from './tables.ts';
import { TBDISPL_OPERANDS, rowOutputs, type FunctionPool, type Operands, type ServiceOutcome, type ServiceReturnCode, type TableServiceResult, type TableServices } from './tableservices.ts';

/**
 * TBDISPL, the scrollable list of table rows: z/OS V2R1 ISPF Services Guide, pages 230-258, and
 * "Defining table display panels" of the Dialog Developer's Guide. This file has the service; the
 * application draws the TableView that `show` gets.
 *
 * TBDISPL table PANEL(p) shows the table. When the user typed in more than one row, the program
 * gets the first of them, and the others with TBDISPL table, without PANEL and MSG. Everything
 * that is kept for that goes by the rowid, so the program can add, delete and sort in between.
 *
 * Deliberate differences from ISPF:
 * - Scrolling never returns to the program. What was typed stays with its row until Enter or END,
 *   also when the row is out of view. So there is no pending scroll request, and ZTDRET, which lets
 *   the program add rows while the user scrolls, does nothing.
 * - Selected rows survive every other display, with or without CONTROL DISPLAY SAVE. SAVE is needed
 *   only when the same table is shown with PANEL again in between.
 * - The rows are read again whenever the panel is drawn. So a selected row that is gone is left out,
 *   and a message never stands beside an old value.
 */

/** What TBDISPL needs from the program and the application. It is given for each call, and used only during that call. */
export interface TableDisplayEnvironment {
  readonly pool: FunctionPool;
  /** The shared and profile pools, for VGET and VPUT of the panel. */
  readonly pools: VariablePools;
  /** A variable such as ZUSER, which has a value without being set. */
  system(name: string): string | undefined;
  /** Folders with panel definitions; each one's msgs folder has the message definitions. */
  panelFolders(): readonly string[];
  /** A panel, or the message with this id, that belongs to the application. It is used when no panel folder has one. */
  builtInPanel?(name: string): { readonly text: string } | undefined;
  builtInMessage?(id: string): DialogMessage | undefined;
  /** Shows the table until `submit` of the view gives a return code, and returns that. */
  show(view: TableView): Promise<DialogResult>;
  /** The message of an earlier SETMSG, which now is shown and so must be forgotten. Asked only when the panel is shown. */
  takeMessage?(): ShownMessage | undefined;
  /** CONTROL NONDISPL: the key that answers this display. To be forgotten too. Asked only when the panel would be shown. */
  takeAnswer?(): 'ENTER' | 'END' | undefined;
}

const PANEL_EXTENSIONS = ['', '.pnl', '.panel', '.txt'];
const severe = (short: string, long: string): CommandError => new CommandError(short, long, 20);
const padded = (n: number, width: number): string => String(n).padStart(width, '0');

/** What was typed in one row, by the index of the field. */
interface RowInput {
  readonly typed: Map<number, string>;
  /** What the program already got from this row. The row is selected again only when the user changes something else. */
  accepted?: ReadonlyMap<number, string>;
}

/** The row that the program gets, and how many selected rows there are with it. */
interface Selected {
  readonly rowid?: number;
  readonly position: number;
  readonly count: number;
}
const NONE: Selected = { position: 0, count: 0 };

/** The table displays of one dialog, for all its programs. They live as long as its TableServices. */
export class TableDisplays {
  private static readonly dialogs = new WeakMap<TableServices, TableDisplays>();
  /** The last display of each table. */
  private displays = new Map<string, TableDisplay>();
  private readonly saved: Map<string, TableDisplay>[] = [];

  private constructor(private readonly tables: TableServices) {}

  static of(tables: TableServices): TableDisplays {
    let displays = this.dialogs.get(tables);
    if (!displays) this.dialogs.set(tables, displays = new TableDisplays(tables));
    return displays;
  }

  /** CONTROL DISPLAY SAVE. A display with PANEL makes a new object, so the saved ones stay as they are. */
  save(): void {
    this.saved.push(new Map(this.displays));
  }

  /** CONTROL DISPLAY RESTORE. False when nothing was saved. */
  restore(): boolean {
    const saved = this.saved.pop();
    if (saved) this.displays = saved;
    return saved !== undefined;
  }

  /**
   * For a program or a service that runs while another program waits: gives the function that brings
   * back all that is there now, however many times CONTROL DISPLAY SAVE and RESTORE were used meanwhile.
   */
  keep(): () => void {
    const displays = new Map(this.displays);
    const saved = [...this.saved];
    return () => {
      this.displays = displays;
      this.saved.splice(0, this.saved.length, ...saved);
    };
  }

  /** Runs TBDISPL. `text` is everything after the service name. Errors of the program are return codes, as for the other table services. */
  execute(text: string, env: TableDisplayEnvironment): Promise<TableServiceResult> {
    return this.tables.run('TBDISPL', text, TBDISPL_OPERANDS, env.pool, (name, operands) => this.perform(name, operands, env));
  }

  private async perform(name: string, operands: Operands, env: TableDisplayEnvironment): Promise<ServiceOutcome> {
    const table = this.tables.opened(name);
    const panel = operands.word('PANEL');
    try {
      if (panel !== undefined) {
        // Also when the panel cannot be shown, the rows that wait from the display before it are dropped.
        this.displays.delete(name);
        const display = await TableDisplay.open(this.tables, table, panel, env);
        const outcome = await display.first(operands);
        // Only a display that was shown can go on without PANEL.
        this.displays.set(name, display);
        return outcome;
      }
      const display = this.displays.get(name);
      if (!display) throw severe('No panel to display', `TBDISPL ${name} without PANEL goes on with an earlier display of the table, and there is none`);
      // The rowids of another table with this name would be those of other rows.
      if (!display.isOf(table)) {
        this.displays.delete(name);
        throw severe('Table was replaced', `Table ${name} was opened or created again after its last display, so TBDISPL needs PANEL`);
      }
      return await display.again(operands, env);
    } catch (e) {
      if (e instanceof PanelError) throw severe(panel === undefined ? 'Panel error' : `Panel ${panel} error`, e.message);
      throw e;
    }
  }
}

/** One table on one panel, from TBDISPL with PANEL until the next one. */
class TableDisplay implements TableView {
  readonly run: PanelRun;
  private readonly vars: DialogVariables;
  /** The input and output fields of )MODEL by index. Those numbers are the same for every width. */
  private fields: readonly LaidField[] = [];
  /** What fields show that are not in the table: the dialog variables as they were when the rows were last read for the program. */
  private base = new Map<string, string>();
  private readonly inputs = new Map<number, RowInput>();
  /** Selected rows that the program still has to get, in their order on the screen. */
  private pending: number[] = [];
  /** The row that the program got last. */
  private current: number | undefined;
  /** The row of CSRROW, which is selected also when nothing was typed in it. */
  private automatic: number | undefined;
  /** Whether a row of CSRROW is selected by itself: AUTOSEL of the call. */
  private selects = true;
  private ended = false;
  /** Calls after END that had no row left. */
  private repeats = 0;
  private finished = false;
  private visible = 0;
  /** The first row in view, and the number that it had. */
  private topRow: { readonly rowid: number | undefined; readonly index: number } = { rowid: undefined, index: 1 };
  /** For ROWS(SCAN): the positions of the rows that match, for one revision of the table. */
  private matches: { readonly revision: number; readonly positions: readonly number[] } | undefined;
  private title: DialogMessage | undefined;
  /** Puts back the variables of a selected row when )PROC did not accept it. */
  private undo: (() => void) | undefined;
  cursor: TableCursor = { pos: 0, reveal: false };

  private constructor(private readonly tables: TableServices, private readonly table: Table, private env: TableDisplayEnvironment, make: (vars: DialogVariables, services: ConstructorParameters<typeof PanelRun>[2]) => PanelRun) {
    // The environment changes with every call, so it is looked up each time.
    this.vars = new DialogVariables((name) => this.env.system(name) ?? this.env.pools.shared.get(name) ?? this.env.pools.profile.get(name));
    const pools = (): VariablePools => this.env.pools;
    this.run = make(this.vars, {
      message: (id) => this.findMessage(id),
      load: (names) => this.load(names),
      get pools() { return pools(); },
    });
  }

  static async open(tables: TableServices, table: Table, panel: string, env: TableDisplayEnvironment): Promise<TableDisplay> {
    const folders = env.panelFolders();
    const path = await findDialogFile(folders, panel, PANEL_EXTENSIONS);
    const builtIn = path === undefined ? env.builtInPanel?.(panel) : undefined;
    if (path === undefined && !builtIn) throw new CommandError('Panel not found', `Panel ${panel} is not in the panel folders: ${folders.join(', ')}`, 12);
    const parsed = parsePanel(panel, path === undefined ? builtIn?.text ?? '' : await readFile(path, 'utf8'), { table: true });
    // Variable model lines are read once and before )INIT.
    const read = await env.pool.read([...parsed.names]);
    const values = new Map([...parsed.names].map((name, i) => [name, read[i]]));
    const def = withModelLines(parsed, (name) => values.get(name));
    return new TableDisplay(tables, table, env, (vars, services) => new PanelRun(def, vars, services));
  }

  isOf(table: Table): boolean {
    return this.table === table;
  }

  private async load(names: readonly string[]): Promise<void> {
    if (names.length) this.vars.load(names, await this.env.pool.read(names));
  }

  private async findMessage(id: string): Promise<DialogMessage | undefined> {
    return (await findMessage(this.env.panelFolders(), id)) ?? this.env.builtInMessage?.(id);
  }

  /** The table, which can be closed or replaced while the program or the user is at work. */
  private open(): Table {
    const table = this.tables.opened(this.table.name);
    if (table !== this.table) throw severe('Table was replaced', `Table ${table.name} was created again while it was displayed`);
    return table;
  }

  // ------------------------------------------------------------- calls

  /** TBDISPL with PANEL: shows the table from its current row on. */
  async first(operands: Operands): Promise<ServiceOutcome> {
    await this.prepare();
    this.vars.set('ZCMD', '');
    await this.start(operands, false);
    const { position } = this.open();
    // TOP counts as the first row. With ROWS(SCAN) the display starts with the first match from there on.
    this.top = this.indexFrom(Math.max(1, position));
    this.capture();
    this.place(operands, false);
    return this.outcome(await this.show(), operands);
  }

  /** TBDISPL without PANEL. */
  async again(operands: Operands, env: TableDisplayEnvironment): Promise<ServiceOutcome> {
    this.env = env;
    await this.prepare();
    this.open();
    if (operands.has('MSG')) {
      // The screen as the user left it. Rows that the program did not get yet stay selected by what is typed in them.
      this.vars.set('ZCMD', '');
      await this.start(operands, true);
      this.place(operands, true);
      return this.outcome(await this.show(), operands);
    }

    // The program is done with the last row, so what was typed there goes away. Otherwise a message
    // for the next row would show it as if it still had to be done.
    if (this.current !== undefined) this.inputs.delete(this.current);
    if (this.pending.length) {
      const rows = this.pending.filter((rowid) => this.table.positionOf(rowid));
      this.pending = [];
      // Every selected row that was left is gone. The program expects no screen here, and must not
      // find the action of the last row in its variables and do it again.
      if (!rows.length) return this.nothing(operands);
      await this.start(undefined, true);
      this.run.message = undefined;
      const rc = await this.accept(rows, this.ended);
      if (rc !== undefined) return this.outcome(rc, operands);
      this.placeMessage();
      // The message of )PROC tells why the list is back. One of SETMSG waits for the next display.
      return this.outcome(await this.show(true), operands);
    }
    if (this.ended) {
      // One more call is normal at the end of a loop; ISPF takes a second one for an endless loop.
      if (++this.repeats > 1) throw severe('Display has ended', `END was entered on the display of table ${this.table.name}, and TBDISPL without PANEL was called again and again`);
      return this.nothing(operands);
    }
    this.inputs.clear();
    await this.start(operands, true);
    this.capture();
    this.place(operands, true);
    return this.outcome(await this.show(), operands);
  }

  /** Reads the variables of the panel. The program can have changed them since the last call. */
  private async prepare(): Promise<void> {
    this.vars.reset();
    this.undo = undefined;
    // TBSARG can have set another argument, which does not count as a change of the table.
    this.matches = undefined;
    await this.load([...new Set([...this.run.def.names, 'ZCMD', 'ZTDMARK', 'ZTDMSG', 'ZSCROLLD'])]);
  }

  /** Runs )INIT or )REINIT, with the operands of the call unless a selected row follows without a display. */
  private async start(operands: Operands | undefined, redisplay: boolean): Promise<void> {
    const { run } = this;
    run.renew(operands?.number('CSRPOS'));
    run.currentRow = redisplay ? this.current : undefined;
    await run.start(operands?.word('MSG'), operands?.word('CURSOR'), redisplay);
    for (const keyword of ['CURSOR', 'MSGLOC']) {
      const field = operands?.word(keyword);
      if (field !== undefined && !run.hasField(field)) throw new CommandError(`${keyword === 'CURSOR' ? 'Cursor' : 'Message'} field not found`, `Panel ${run.name} has no field ${field}`, 12);
    }
    this.fields = run.layoutModel(80).fields;
    const id = (this.vars.get('ZTDMSG') ?? '').trim().toUpperCase();
    this.title = undefined;
    if (!id) return;
    this.title = await this.findMessage(id);
    if (!this.title) throw new CommandError('Message not found', `Message ${id} of ZTDMSG is not in the msgs folder of a panel folder`, 12);
    await this.load([...variableNames(this.title.short), ...variableNames(this.title.long)].filter((name) => !this.vars.has(name)));
  }

  /**
   * Remembers what fields show in every row that are not in the table, such as the field for a
   * selection code. The variable itself gets the code of one row later, which must not be shown in all.
   */
  private capture(): void {
    this.base = new Map(this.fields.map((f) => [f.name, this.vars.get(f.name) ?? '']));
  }

  private async show(keepMessage = false): Promise<number> {
    const { run, env } = this;
    this.finished = false;
    this.ended = false;
    this.repeats = 0;
    this.pending = [];
    const answer = env.takeAnswer?.();
    let sent: ShownMessage | undefined;
    if (answer) {
      const layout = run.layout(80);
      const values = new Map(layout.fields.map((f) => [f.index, run.initialValue(f)]));
      const rc = await this.submit({ layout, values, touched: new Set(), end: answer === 'END', visible: 0 });
      if (rc !== undefined) return rc;
      // )PROC has a message, so the panel is shown after all, and with that one. SETMSG waits for the next.
    } else if (!keepMessage || !run.message) sent = env.takeMessage?.();
    if (sent) {
      run.message = sent;
      run.alarm = sent.alarm;
    }
    const result = await env.show(this);
    if (result.error !== undefined) throw severe(`Panel ${run.name} error`, result.error);
    if (this.finished) return result.rc;
    // The panel was closed from outside, for example because the program was stopped.
    this.ended = true;
    this.current = undefined;
    this.tables.table(this.table.name)?.moveTo(0);
    this.tell(NONE);
    return 8;
  }

  // ------------------------------------------------------------- results

  private selected: Selected = NONE;

  private outcome(rc: number, operands: Operands): ServiceOutcome {
    const { rowid, position } = this.selected;
    const values = new Map([...this.vars.changed].map((name) => [name, this.vars.get(name) ?? '']));
    // POSITION and ROWID last, so that a column of that name does not win over them.
    for (const [name, value] of rowOutputs({ rc: rowid === undefined ? 8 : 0, position, rowid }, operands)) values.set(name, value);
    return { rc: rc as ServiceReturnCode, values };
  }

  /** A call for a selected row when there is none: the CRP goes to TOP, and the fields that are not in the table are null. */
  private nothing(operands: Operands): ServiceOutcome {
    const { keys, names } = this.table;
    for (const { name, attr } of this.fields) if (attr.kind === 'input' && !keys.includes(name) && !names.includes(name)) this.vars.set(name, '');
    this.current = undefined;
    this.table.moveTo(0);
    this.tell(NONE);
    return this.outcome(this.ended ? 8 : 0, operands);
  }

  /** Sets the variables that tell about the display. */
  private tell(selected: Selected): void {
    const { vars, table } = this;
    this.selected = selected;
    vars.set('ZTDSELS', padded(selected.count, 4));
    vars.set('ZTDTOP', padded(this.positionAt(this.top) ?? 0, 6));
    vars.set('ZTDROWS', padded(table.rowCount, 6));
    vars.set('ZTDVROWS', padded(this.visible, 6));
  }

  // ------------------------------------------------------------- Enter and END

  idle(bodyChanged: boolean): boolean {
    return !this.run.def.model?.returns && !bodyChanged && !this.selection().length;
  }

  async submit({ layout, values, touched, end, visible }: TableInput): Promise<number | undefined> {
    this.open();
    this.visible = visible;
    this.undo?.();
    this.undo = undefined;
    this.run.store(layout, values, touched);
    // After Enter, fields with CAPS(ON) show capitals, also when a message brings the panel back.
    for (const { typed } of this.inputs.values()) for (const f of this.fields) {
      const value = typed.get(f.index);
      if (value !== undefined && f.attr.caps === 'ON') typed.set(f.index, value.toUpperCase());
    }
    const rc = await this.accept(this.selection(), end);
    if (rc === undefined) this.placeMessage();
    else this.finished = true;
    return rc;
  }

  /** The rows in which something was typed, and the one of CSRROW, from the top of the table down. */
  private selection(): number[] {
    const { table } = this;
    const rows = new Map<number, number>();
    for (const [rowid, input] of this.inputs) {
      const position = table.positionOf(rowid);
      if (position && this.isChanged(position, input)) rows.set(rowid, position);
    }
    const own = this.automatic === undefined ? 0 : table.positionOf(this.automatic);
    if (own) rows.set(this.automatic!, own);
    return [...rows].sort((a, b) => a[1] - b[1]).map(([rowid]) => rowid);
  }

  /** Typing what is there already does not select a row. */
  private isChanged(position: number, { typed, accepted }: RowInput): boolean {
    const row = this.table.row(position);
    return !!row && this.fields.some((f) => {
      const value = typed.get(f.index);
      return value !== undefined && this.run.stored(f, value) !== this.run.stored(f, accepted?.get(f.index) ?? this.original(row, f));
    });
  }

  /**
   * Retrieves the first of the selected rows and runs )PROC, which can test it. Undefined when
   * )PROC set a message: then the program does not get the row, and all of them stay selected.
   */
  private async accept(rows: readonly number[], end: boolean): Promise<number | undefined> {
    const { vars, run } = this;
    const [rowid] = rows;
    const position = rowid === undefined ? 0 : this.table.positionOf(rowid);
    const row = this.table.row(position);
    const input = rowid === undefined ? undefined : this.inputs.get(rowid);
    const values = row ? this.retrieved(row, input) : new Map<string, string>();
    this.undo = vars.keep(values.keys());
    for (const [name, value] of values) vars.set(name, value);
    run.currentRow = rowid;
    this.tell({ position, count: rows.length, ...(rowid === undefined ? {} : { rowid }) });
    const rc = await run.process(end);
    if (rc === undefined) {
      // A row of CSRROW has nothing that was typed, and must stay selected too.
      if (rowid !== undefined && !(input && this.isChanged(position, input))) this.automatic = rowid;
      return undefined;
    }
    this.undo = undefined;
    // Looking for a message can take a moment, so the row can have moved in a shared table.
    this.open().moveTo(rowid === undefined ? 0 : this.table.positionOf(rowid));
    if (input) input.accepted = new Map(input.typed);
    this.current = rowid;
    // The one of CSRROW can still be among the others, and stays selected if )PROC has a message for one before it.
    if (this.automatic === rowid) this.automatic = undefined;
    this.pending = rows.slice(1);
    this.ended = rc === 8;
    this.repeats = 0;
    return rc === 0 && rows.length > 1 ? 4 : rc;
  }

  /** All variables that a selected row sets: those of the table row, and over them what was typed. */
  private retrieved(row: TableRow, input: RowInput | undefined): Map<string, string> {
    const { run } = this;
    const values = new Map<string, string>();
    for (const name of run.def.model?.clear ?? []) values.set(name, '');
    for (const f of this.fields) if (f.attr.kind === 'input') values.set(f.name, run.stored(f, this.original(row, f)));
    // The value of the table and not what the field showed of it: that has been cut or is in capitals.
    for (const part of [row.extensions, row.names, row.keys]) for (const [name, value] of part) values.set(name, value);
    for (const f of this.fields) {
      const typed = input?.typed.get(f.index);
      if (typed !== undefined && run.stored(f, typed) !== run.stored(f, this.original(row, f))) values.set(f.name, run.stored(f, typed));
    }
    return values;
  }

  // ------------------------------------------------------------- cursor

  /** The cursor and the automatic selection for CURSOR, CSRROW, CSRPOS and AUTOSEL. What the panel assigned comes first. */
  private place(operands: Operands, reveal: boolean): void {
    const { run, table } = this;
    const wanted = Number(run.csrrow || operands.number('CSRROW') || 0);
    const rowid = Number.isSafeInteger(wanted) && wanted > 0 ? table.row(wanted)?.rowid : undefined;
    const automatic = run.autosel || operands.word('AUTOSEL') || '';
    // Without input fields nobody can select a row, so AUTOSEL(YES) must say that it is meant.
    this.selects = automatic === 'YES' || (automatic !== 'NO' && this.fields.some((f) => f.attr.kind === 'input'));
    const listed = rowid !== undefined && this.indexOf(rowid) > 0 ? rowid : undefined;
    this.automatic = this.selects ? listed : undefined;
    // CURSOR without CSRROW is in the current row, and at TOP on the command line.
    this.point(listed ?? (wanted ? undefined : table.row(table.position)?.rowid), listed !== undefined, reveal);
  }

  /** After a message of )PROC: at its field, in the row that )PROC has tested. */
  private placeMessage(): void {
    const { run, table } = this;
    const wanted = Number(run.csrrow || 0);
    const rowid = Number.isSafeInteger(wanted) && wanted > 0 ? table.row(wanted)?.rowid : undefined;
    if (rowid !== undefined && (run.autosel ? run.autosel === 'YES' : this.selects)) this.automatic = rowid;
    this.point(rowid ?? run.currentRow, rowid !== undefined, true);
  }

  /** `always` puts the cursor in the row also when no field was named. */
  private point(rowid: number | undefined, always: boolean, reveal: boolean): void {
    const { name, pos } = this.run.wantedCursor;
    const inRow = name === undefined ? always : this.fields.some((f) => f.name === name);
    this.cursor = { pos, reveal, ...(name === undefined ? {} : { field: name }), ...(inRow && rowid !== undefined ? { rowid } : {}) };
  }

  cursorRowHidden(): void {
    this.automatic = undefined;
  }

  // ------------------------------------------------------------- rows

  /** The rows that match TBSARG, looked for once for each state of the table. */
  private scanned(): readonly number[] | undefined {
    const { table } = this;
    if (!this.run.def.model?.scan) return undefined;
    if (this.matches?.revision === table.revision) return this.matches.positions;
    if (!this.matches) this.checkArgument();
    const positions: number[] = [];
    for (let found = table.findRow(0); found.rc === 0; found = table.findRow(found.position)) positions.push(found.position);
    this.matches = { revision: table.revision, positions };
    return positions;
  }

  /** Only TBSCAN tells whether there is an argument of TBSARG. It moves the CRP, which has to be put back. */
  private checkArgument(): void {
    const { table } = this;
    const { position } = table;
    const { rc } = table.tbscan(undefined, { noread: true });
    table.moveTo(position);
    if (rc === 20) throw severe('No scan arguments', `Panel ${this.run.name} has ROWS(SCAN), so TBSARG must be called for table ${table.name} before TBDISPL`);
  }

  get count(): number {
    return this.scanned()?.length ?? this.table.rowCount;
  }

  private positionAt(index: number): number | undefined {
    if (index < 1 || index > this.count) return undefined;
    const rows = this.scanned();
    return rows ? rows[index - 1] : index;
  }

  /** The number in the list of the first row from a position on. */
  private indexFrom(position: number): number {
    const rows = this.scanned();
    if (!rows) return position;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rows[middle]! < position) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  }

  indexOf(rowid: number): number {
    const position = this.table.positionOf(rowid);
    if (!position) return 0;
    const index = this.indexFrom(position);
    return this.positionAt(index) === position ? index : 0;
  }

  get top(): number {
    const { rowid, index } = this.topRow;
    // The row itself when it is still there, else the one that came to its place.
    const now = rowid === undefined ? 0 : this.indexOf(rowid);
    return now || Math.max(1, Math.min(index, this.count));
  }
  set top(wanted: number) {
    const index = Math.max(1, Math.min(wanted, this.count));
    this.topRow = { index, rowid: this.table.row(this.positionAt(index) ?? 0)?.rowid };
  }

  row(index: number): ShownRow | undefined {
    const row = this.table.row(this.positionAt(index) ?? 0);
    if (!row) return undefined;
    const input = this.inputs.get(row.rowid);
    return { rowid: row.rowid, value: (field) => input?.typed.get(field.index) ?? this.original(row, field) };
  }

  /** What a field shows before the user types in it. */
  private original(row: TableRow, field: LaidField): string {
    const { name } = field;
    const value = row.keys.get(name) ?? row.names.get(name) ?? row.extensions.get(name) ?? (this.run.def.model?.clear.has(name) ? '' : this.base.get(name) ?? '');
    return this.run.displayed(field, value);
  }

  type(rowid: number, field: LaidField, value: string): void {
    const input = this.inputs.get(rowid) ?? { typed: new Map<number, string>() };
    input.typed.set(field.index, value);
    this.inputs.set(rowid, input);
  }

  // ------------------------------------------------------------- texts

  get indicator(): string {
    const position = this.positionAt(this.top);
    if (position === undefined) return '';
    const { rowCount } = this.table;
    const { title } = this;
    if (!title) return `ROW ${position} OF ${rowCount}`;
    const text = substitute(title.short.trim() ? title.short : title.long, (name) => (name === 'ZTDTOP' ? String(position) : name === 'ZTDROWS' ? String(rowCount) : this.vars.get(name)));
    return text.trim();
  }

  get marker(): string | undefined {
    // The null value counts as not set, because a program may have no other way to say that. A blank means no marker.
    return this.vars.get('ZTDMARK') || undefined;
  }
}
