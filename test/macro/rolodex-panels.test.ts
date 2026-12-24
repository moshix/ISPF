import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  runClist, type ClistCommand, type ClistCommandResult, type ClistFiles, type ClistHost, type ClistOutcome,
} from '../../packages/macro/src/clist/interpreter.ts';
import { parseClist } from '../../packages/macro/src/clist/parser.ts';
import { readClist } from '../../packages/macro/src/clist/reader.ts';
import { findMessage } from '../../packages/macro/src/messages.ts';
import { DialogVariables, PanelRun, parsePanel, type PanelDefinition } from '../../packages/macro/src/panel.ts';
import { Table } from '../../packages/macro/src/tables.ts';

/**
 * The example examples/rolodex with its own panels and messages, the real table class and the real
 * interpreter. Only the user, the files and what TBDISPL adds to DISPLAY are played here.
 *
 * ROLOEDIT tests .RESP in its )PROC section, which must be ENTER after Enter and END after END.
 */
const FOLDER = fileURLToPath(new URL('../../examples/rolodex/', import.meta.url));
const PANELS = `${FOLDER}panels`;
const COLUMNS = ['RSORT', 'RFIRST', 'RMIDDLE', 'RLAST', 'RTITLE', 'RSEX', 'RADDR1', 'RADDR2', 'RPHONE', 'RHOURS'];

type Card = Record<string, string>;
/** What the user does on a panel. When the panel shows a message, the next answer must be for the same panel. */
interface Answer {
  readonly panel: string;
  readonly key: 'ENTER' | 'END';
  /** What is typed in the fields; the others keep what they show. */
  readonly typed?: Record<string, string>;
  /** Rows of ROLOLIST, by last name, with what is typed in front of them. */
  readonly select?: readonly (readonly [lastName: string, action: string])[];
}

async function definition(name: string): Promise<PanelDefinition> {
  const text = await readFile(`${PANELS}/${name.toLowerCase()}.panel`, 'utf8');
  // The panel code knows no )MODEL section yet. The rows are not needed here: `list` stands for them.
  return parsePanel(name, text.replace(/^\)MODEL.*\n(?:[^)].*\n)*/m, ''));
}

class RolodexServices {
  /** The messages of SETMSG, and the short messages that a panel showed. */
  readonly messages: string[] = [];
  readonly shown: string[] = [];
  /** The row number of every TBSKIP. */
  readonly skipped: number[] = [];
  /** The rows as TBSAVE left them, by their number RID. */
  saved: Card[] | undefined;
  closed = false;
  private table: Table | undefined;
  /** The selected rows by their key, with the action; the first is the current one. */
  private selected: (readonly [id: string, action: string])[] = [];

  /** Without `rows` there is no table yet. `fail` gives a service another return code; it then does nothing. */
  constructor(rows: readonly Card[] | undefined, private readonly answers: Answer[], private readonly fail: Record<string, number>) {
    if (!rows) return;
    this.table = new Table('ROLODEX', { keys: ['RID'], names: COLUMNS });
    for (const row of rows) this.table.tbadd(new Map(Object.entries(row)));
    this.table.tbtop();
  }

  get left(): number {
    return this.answers.length;
  }

  async execute(command: ClistCommand): Promise<ClistCommandResult> {
    const [, service = '', operands = ''] = /^ISPEXEC (\w+)\s*([^]*)$/.exec(command.text) ?? [];
    const keyword = (name: string): string | undefined => new RegExp(`\\b${name}\\(([^)]*)\\)`).exec(operands)?.[1];
    const words = (name: string): string[] => (keyword(name) ?? '').split(/[ ,]+/).filter(Boolean);
    const failure = this.fail[service];
    if (failure !== undefined) return { rc: failure };
    switch (service) {
      case 'CONTROL': return { rc: 0 };
      case 'SETMSG': {
        const id = keyword('MSG') ?? '';
        if (!await findMessage([PANELS], id)) throw new Error(`the message ${id} does not exist`);
        this.messages.push(id);
        return { rc: 0 };
      }
      case 'TBOPEN': return { rc: this.table ? 0 : 8 };
      case 'TBCREATE': this.table = new Table('ROLODEX', { keys: words('KEYS'), names: words('NAMES') }); return { rc: 0 };
      case 'DISPLAY': return this.display(keyword('PANEL') ?? '', command);
    }

    const { table } = this;
    if (!table) return { rc: 12 };
    const names = [...table.keys, ...table.names];
    const current = await command.getVariables(names);
    const values = new Map(names.map((name, i) => [name, current[i] ?? '']));
    switch (service) {
      case 'TBSORT': return table.tbsort(words('FIELDS'));
      case 'TBTOP': return table.tbtop();
      case 'TBSKIP': {
        const number = Number(keyword('NUMBER') ?? '');
        this.skipped.push(number);
        const result = table.tbskip({ number });
        return { rc: result.rc, set: 'values' in result ? result.values : undefined };
      }
      case 'TBVCLEAR': return { rc: 0, set: table.tbvclear() };
      case 'TBSCAN': {
        const result = table.tbscan(values, { args: words('ARGLIST'), conditions: words('CONDLIST') });
        const row = 'values' in result ? result.values : undefined;
        return { rc: result.rc, set: new Map([...(row ?? []), [keyword('POSITION') ?? '', String(result.position).padStart(8, '0')]]) };
      }
      case 'TBDISPL': return this.list(table, keyword('PANEL'), command);
      case 'TBDELETE': return table.tbdelete(values);
      case 'TBQUERY': return { rc: 0, set: new Map([[keyword('ROWNUM') ?? '', String(table.tbquery().rows).padStart(8, '0')]]) };
      case 'TBADD': return table.tbadd(values);
      case 'TBPUT': return table.tbput(values);
      case 'TBSAVE':
        this.saved = this.rows(table).sort((a, b) => Number(a['RID']) - Number(b['RID']));
        return { rc: 0 };
      case 'TBCLOSE': this.closed = true; return { rc: 0 };
      default: return { rc: 20 };
    }
  }

  private rows(table: Table): Card[] {
    return Array.from({ length: table.rowCount }, (_, i) => {
      const row = table.row(i + 1);
      return Object.fromEntries([...(row?.keys ?? []), ...(row?.names ?? [])]);
    });
  }

  /** Shows a panel until it accepts an answer. `prepare` sets what TBDISPL gives )PROC besides the fields. */
  private async display(name: string, command: ClistCommand, prepare?: (answer: Answer, vars: DialogVariables) => void): Promise<{ rc: number; set: Map<string, string> }> {
    const def = await definition(name);
    const vars = new DialogVariables(() => undefined);
    const load = async (names: readonly string[]): Promise<void> => vars.load(names, await command.getVariables(names));
    await load([...def.names]);
    const pools = { shared: new Map<string, string>(), profile: new Map<string, string>(), saveProfile: () => undefined };
    const run = new PanelRun(def, vars, { message: (id) => findMessage([PANELS], id), load, pools });
    await run.start();
    while (true) {
      const answer = this.answers.shift();
      if (!answer || answer.panel !== name) throw new Error(`the test has an answer for ${answer?.panel ?? 'nothing'}, but the CLIST shows ${name}`);
      const typed = answer.typed ?? {};
      for (const field of Object.keys(typed)) if (!run.hasField(field)) throw new Error(`${name} has no field ${field}`);
      prepare?.(answer, vars);
      const layout = run.layout(80);
      const values = new Map(layout.fields.map((f) => [f.index, typed[f.name] ?? run.initialValue(f)] as const));
      const touched = new Set(layout.fields.filter((f) => f.name in typed).map((f) => f.index));
      const rc = await run.submit(layout, values, touched, answer.key === 'END');
      if (rc !== undefined) return { rc, set: new Map([...vars.changed].map((n) => [n, vars.get(n) ?? ''])) };
      this.shown.push(run.message?.short ?? '');
    }
  }

  /** The variables of the first selected row, which becomes the current one. */
  private row(table: Table): Map<string, string> {
    const set = new Map([['ZTDSELS', String(this.selected.length).padStart(4, '0')]]);
    const [first] = this.selected;
    if (!first) return set;
    const position = this.rows(table).findIndex((row) => row['RID'] === first[0]) + 1;
    table.moveTo(position);
    const row = table.row(position);
    for (const [name, value] of [...(row?.keys ?? []), ...(row?.names ?? [])]) set.set(name, value);
    return set.set('SEL', first[1]);
  }

  /** TBDISPL: with a panel it shows the table, without one it goes to the next selected row. */
  private async list(table: Table, panel: string | undefined, command: ClistCommand): Promise<ClistCommandResult> {
    let rc = 0;
    let set: Map<string, string>;
    if (panel) {
      const top = String(Math.max(1, table.position)).padStart(6, '0');
      ({ rc, set } = await this.display(panel, command, ({ select = [] }, vars) => {
        const rows = this.rows(table);
        this.selected = select.map(([last, action]) => [rows.find((row) => row['RLAST'] === last)?.['RID'] ?? '', action]);
        for (const [name, value] of this.row(table)) vars.set(name, value);
        vars.set('ZTDTOP', top);
      }));
    } else {
      this.selected.shift();
      set = this.row(table);
    }
    return { rc: rc || (this.selected.length > 1 ? 4 : 0), set };
  }
}

const NO_FILES: ClistFiles = {
  open: async () => undefined, get: async () => '', put: async () => undefined, close: async () => undefined, closeAll: async () => undefined,
};

interface Played {
  readonly outcome: ClistOutcome;
  readonly services: RolodexServices;
}
async function start(rows: readonly Card[] | undefined, answers: readonly Answer[], fail: Record<string, number> = {}): Promise<Played> {
  const program = parseClist(readClist(await readFile(`${FOLDER}rolodex.clist`, 'utf8')));
  const services = new RolodexServices(rows, [...answers], fail);
  const trace: string[] = [];
  const host: ClistHost = {
    system: {
      user: 'test', application: 'ispf', operatingSystem: 'test', computer: 'test', foreground: true, ispf: true,
      screen: () => ({ lines: 43, columns: 132 }), now: () => new Date(), cpuSeconds: () => 0,
    },
    files: NO_FILES,
    write: (text) => trace.push(text),
    trace: (text) => trace.push(text),
    read: async () => undefined,
    execute: (command) => services.execute(command),
    sysdsn: () => 'DATASET NOT FOUND',
    listdsi: async () => ({ rc: 16 }),
  };
  const outcome = await runClist({ name: 'ROLODEX', program, args: '' }, host, new AbortController().signal);
  expect(trace).toEqual([]);
  expect(services.left).toBe(0);
  return { outcome, services };
}

const card = (id: string, last: string, more: Card = {}): Card => ({
  RID: id, ...Object.fromEntries(COLUMNS.map((name) => [name, ''])), RLAST: last, RSORT: last.toUpperCase(), ...more,
});
const type = (text: string): Answer => ({ panel: 'ROLOLIST', key: 'ENTER', typed: { ZCMD: text } });
/** Selects rows. The command line is cleared, because a wrong command stays there. */
const select = (...rows: (readonly [string, string])[]): Answer => ({ panel: 'ROLOLIST', key: 'ENTER', typed: { ZCMD: '' }, select: rows });
const enter = (panel: string, typed?: Record<string, string>): Answer => ({ panel, key: 'ENTER', ...(typed ? { typed } : {}) });
const end = (panel: string, typed?: Record<string, string>): Answer => ({ panel, key: 'END', ...(typed ? { typed } : {}) });

/** Runs the dialog, with END on the list after the answers. */
async function play(rows: readonly Card[] | undefined, answers: readonly Answer[], fail?: Record<string, number>): Promise<RolodexServices> {
  const { outcome, services } = await start(rows, [...answers, end('ROLOLIST')], fail);
  expect(outcome).toEqual({ kind: 'completed', rc: 0, quit: false });
  expect(services.closed).toBe(true);
  return services;
}

describe('the rolodex: the table', () => {
  it('is created with the first card', async () => {
    const services = await play(undefined, [type('add'), enter('ROLOEDIT', { RLAST: 'Adams', RSEX: 'f' })]);
    expect(services.messages).toEqual(['ROLO001']);
    expect(services.saved).toEqual([card('1', 'Adams', { RSEX: 'F' })]);
  });
  it('gives code 12 when it cannot be opened', async () => {
    const { outcome, services } = await start([], [], { TBOPEN: 12 });
    expect(outcome).toMatchObject({ kind: 'completed', rc: 12 });
    expect(services.messages).toEqual(['ROLO006']);
  });
});

describe('the rolodex: adding and editing', () => {
  it('gives a new card the next free number', async () => {
    // One row, which has number 2: that is the first number that is tried, so TBADD runs twice.
    const services = await play([card('2', 'Adams')], [type('new'), enter('ROLOEDIT', { RLAST: 'Miller', RFIRST: 'Zoë' })]);
    expect(services.saved).toEqual([card('2', 'Adams'), card('3', 'Miller', { RFIRST: 'Zoë' })]);
  });
  it.each(["O'Brien", 'Smith & Sons', 'de Vries', 'A &B + (C'])('keeps the name %s and a phone number as they were typed', async (last) => {
    const typed = { RLAST: last, RPHONE: '555-123-4567', RADDR1: '1/2 Main St, #4' };
    const added = await play([], [type('add'), enter('ROLOEDIT', typed), select([last, 'E']), enter('ROLOEDIT', { RHOURS: '9-5' })]);
    expect(added.messages).toEqual(['ROLO001', 'ROLO002']);
    expect(added.saved).toEqual([card('1', last, { ...typed, RHOURS: '9-5' })]);
  });
  it('edits the selected rows one after the other', async () => {
    const answers = [select(['Adams', 'E'], ['Miller', 'S']), enter('ROLOEDIT', { RPHONE: '1' }), enter('ROLOEDIT', { RPHONE: '2' })];
    const services = await play([card('1', 'Miller'), card('2', 'Adams')], answers);
    expect(services.messages).toEqual(['ROLO002', 'ROLO002']);
    expect(services.saved).toEqual([card('1', 'Miller', { RPHONE: '2' }), card('2', 'Adams', { RPHONE: '1' })]);
  });
  it('changes the place in the list with the name', async () => {
    const services = await play([card('1', 'Adams')], [select(['Adams', 'E']), enter('ROLOEDIT', { RLAST: 'van Dam' })]);
    expect(services.saved).toEqual([card('1', 'van Dam')]);
  });
  it('wants a last name for Enter, but not for END', async () => {
    const services = await play([], [type('add'), enter('ROLOEDIT', { RFIRST: 'Ann' }), enter('ROLOEDIT', { RLAST: 'Adams' })]);
    expect(services.shown).toEqual(['Enter a last name']);
    expect(services.saved).toEqual([card('1', 'Adams', { RFIRST: 'Ann' })]);
    const left = await play([], [type('add'), end('ROLOEDIT')]);
    expect([left.shown, left.messages, left.saved]).toEqual([[], [], undefined]);
  });
  it('says that a card was not saved', async () => {
    const services = await play([], [type('add'), enter('ROLOEDIT', { RLAST: 'Adams' })], { TBSAVE: 20 });
    expect(services.messages).toEqual(['ROLO001', 'ROLO004']);
  });
  it('asks before it drops changes, and keeps them when the user goes back', async () => {
    const change = [select(['Adams', 'E']), end('ROLOEDIT', { RPHONE: '9' }), end('ROLOLOSE')];
    const dropped = await play([card('1', 'Adams')], [...change, end('ROLOEDIT'), enter('ROLOLOSE')]);
    expect([dropped.saved, dropped.messages]).toEqual([undefined, []]);
    const saved = await play([card('1', 'Adams')], [...change, enter('ROLOEDIT')]);
    expect(saved.saved).toEqual([card('1', 'Adams', { RPHONE: '9' })]);
  });
  it('leaves an unchanged card without asking', async () => {
    expect((await play([card('1', 'Adams')], [select(['Adams', 'S']), end('ROLOEDIT')])).saved).toBeUndefined();
  });
});

describe('the rolodex: deleting', () => {
  it.each(['Adams', "O'Brien", 'Smith & Sons'])('deletes %s only when the user confirms it', async (last) => {
    const rows = [card('1', last), card('2', 'Miller')];
    const kept = await play(rows, [select([last, 'D']), end('ROLODEL')]);
    expect([kept.saved, kept.messages]).toEqual([undefined, []]);
    const services = await play(rows, [select([last, 'D']), enter('ROLODEL')]);
    expect(services.messages).toEqual(['ROLO003']);
    expect(services.saved).toEqual([card('2', 'Miller')]);
  });
  it.each([['TBDELETE', 8], ['TBSAVE', 20]])('says that it failed when %s gives %i', async (service, rc) => {
    const services = await play([card('1', 'Adams')], [select(['Adams', 'D']), enter('ROLODEL')], { [service]: rc });
    expect([services.messages, services.saved]).toEqual([['ROLO004'], undefined]);
  });
});

describe('the rolodex: the list', () => {
  it('locates a name in any case, with blanks before it, an ampersand or a quote', async () => {
    const rows = [card('1', 'Smith & Sons'), card('2', 'Adams'), card('3', "O'Brien"), card('4', 'de Vries')];
    const services = await play(rows, [type('locate smith & sons'), type("LOC    o'b"), type('l   de v'), type('l zz')]);
    // The order is Adams, de Vries, O'Brien, Smith & Sons. A name that is not found leaves the list where it is.
    expect(services.skipped).toEqual([0, 4, 3, 2, 2]);
    expect(services.messages).toEqual(['ROLO005']);
  });
  it('shows a message for a wrong command, a missing name and a wrong action', async () => {
    const services = await play([card('1', 'Adams')], [type('xyz'), type('locate'), select(['Adams', 'X']), select()]);
    expect(services.shown).toEqual(['Invalid command', 'Enter a last name', 'Invalid value']);
  });
});
