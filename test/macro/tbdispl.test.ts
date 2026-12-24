import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { frameText, type InputEvent, type NamedKey, type ScreenFrame } from '@ispf/core';
import type { DialogResult } from '../../packages/macro/src/isredit.ts';
import type { ShownMessage } from '../../packages/macro/src/messages.ts';
import { PanelError, parsePanel, withModelLines, type TableView } from '../../packages/macro/src/panel.ts';
import { TableDisplays, type TableDisplayEnvironment } from '../../packages/macro/src/tabledisplay.ts';
import { TableFiles } from '../../packages/macro/src/tablefiles.ts';
import type { TableValues } from '../../packages/macro/src/tables.ts';
import { TableServices, type FunctionPool, type TableServiceResult } from '../../packages/macro/src/tableservices.ts';
import { FreeCursor } from '../../packages/panels/src/freecursor.ts';
import type { Navigator } from '../../packages/panels/src/screen.ts';
import { TableScreen } from '../../packages/panels/src/tablescreen.ts';

class Pool implements FunctionPool {
  readonly vars = new Map<string, string>();
  async read(names: readonly string[]): Promise<(string | undefined)[]> {
    return names.map((name) => this.vars.get(name));
  }
  write(values: TableValues): void {
    for (const [name, value] of values) this.vars.set(name, value);
  }
  clear(names: readonly string[]): void {
    for (const name of names) this.vars.set(name, '');
  }
}

/** SEL is not in the table; K is the key and V a name that can be changed. */
const LIST = [
  ')ATTR',
  '  @ TYPE(OUTPUT) INTENS(LOW) CAPS(OFF)',
  '  # TYPE(INPUT) INTENS(HIGH) CAPS(ON)',
  '  ! TYPE(INPUT) INTENS(HIGH) CAPS(OFF)',
  ')BODY',
  '%---------------------------- TEST LIST ----------------------------------------',
  '%COMMAND ===>!ZCMD                                            %SCROLL ===>#AMT +',
  '%S K        V',
  ')MODEL',
  '#Z+@K       !V         +',
  ')INIT',
  "  .ZVARS = '(SEL)'",
  ')REINIT',
  "  &AGAIN = 'YES'",
  ')PROC',
  "  IF (&ZTDSELS ^= '0000')",
  "    VER (&SEL,LIST,S,D,' ')",
  "  &SEEN = '&K'",
  ')END',
].join('\n');

const KEYS: Record<number, string> = { 3: 'END', 7: 'UP', 8: 'DOWN' };

/** One display as the user sees it, with the free cursor of the application around it. */
class User {
  readonly screen: TableScreen;
  readonly commands: string[] = [];
  private readonly free: FreeCursor;
  constructor(readonly view: TableView, done: (result: DialogResult) => void, public rows = 24, public cols = 80) {
    const nav: Navigator = {
      keyCommand: (n) => KEYS[n] ?? '',
      command: async (text) => { this.commands.push(text); return true; },
      back: () => undefined, push: () => undefined, isTop: () => true, measuring: false, cropped: false, tooSmall: false,
    };
    this.screen = new TableScreen(view, nav, { pad: () => ' ', below: () => undefined, done });
    this.free = new FreeCursor((screen) => screen.render(this.rows, this.cols));
    this.frame();
  }
  frame(): ScreenFrame {
    return this.free.show(this.screen, this.screen.render(this.rows, this.cols));
  }
  get text(): string[] {
    return frameText(this.frame());
  }
  /** The keys K of the table rows in view. */
  get listed(): string[] {
    return this.text.map((line) => /^.{4}(R\d+)/.exec(line)?.[1]).filter((k) => k !== undefined);
  }
  async send(...events: InputEvent[]): Promise<this> {
    for (const event of events) {
      await this.free.handle(this.screen, event, false);
      this.frame();
    }
    return this;
  }
  key(...names: NamedKey[]): Promise<this> {
    return this.send(...names.map((key): InputEvent => ({ type: 'key', key })));
  }
  f(number: number): Promise<this> {
    return this.send({ type: 'function', number });
  }
  type(text: string): Promise<this> {
    return this.send({ type: 'text', text });
  }
  click(row: number, col: number): Promise<this> {
    return this.send({ type: 'mouse', action: 'down', at: { row, col } });
  }
  /** Types at the start of a field in the line that shows this key. */
  async mark(k: string, text: string, col = 1): Promise<this> {
    await this.click(this.text.findIndex((line) => line.slice(4).startsWith(`${k} `)), col);
    return this.type(text);
  }
}

let root: string;
let services: TableServices;
let pool: Pool;
let displays: TableDisplays;
/** What the user does at each display, one entry for each. */
let script: ((user: User) => Promise<unknown>)[];
let shown: number;
let message: ShownMessage | undefined;
let answer: 'ENTER' | 'END' | undefined;
let size: { rows: number; cols: number };

const env = (): TableDisplayEnvironment => ({
  pool,
  pools: { shared: new Map(), profile: new Map(), saveProfile: () => undefined },
  system: () => undefined,
  panelFolders: () => [root],
  show: async (view) => {
    shown++;
    let result: DialogResult | undefined;
    const user = new User(view, (r) => { result = r; }, size.rows, size.cols);
    const act = script.shift();
    if (!act) throw new Error('A display that the test does not expect');
    await act(user);
    // Without a result it was closed from outside.
    return result ?? { rc: 8 };
  },
  takeMessage: () => { const m = message; message = undefined; return m; },
  takeAnswer: () => { const a = answer; answer = undefined; return a; },
});
const table = (statement: string): Promise<TableServiceResult> => {
  const [, name = '', rest = ''] = /^(\w+)(.*)$/s.exec(statement) ?? [];
  return services.execute(name, rest, pool, { input: [] });
};
const display = (operands = 'T'): Promise<TableServiceResult> => displays.execute(operands, env());
const rc = async (operands?: string): Promise<number> => (await display(operands)).rc;
const v = (name: string): string | undefined => pool.vars.get(name);
const panel = (name: string, text: string): void => writeFileSync(join(root, name), text);

/** Rows R1, R2 ... with the values v1, v2 ..., and the CRP at TOP. */
const fill = async (count: number): Promise<void> => {
  await table('TBCREATE T KEYS(K) NAMES(V) NOWRITE');
  for (let i = 1; i <= count; i++) {
    pool.write(new Map([['K', `R${i}`], ['V', `v${i}`]]));
    await table('TBADD T');
  }
  await table('TBTOP T');
  pool.clear(['K', 'V']);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ispf-tbdispl-'));
  mkdirSync(join(root, 'msgs'), { recursive: true });
  panel('LIST', LIST);
  services = new TableServices(new TableFiles(), { user: 'MOE' });
  displays = TableDisplays.of(services);
  pool = new Pool();
  script = [];
  shown = 0;
  message = undefined;
  answer = undefined;
  size = { rows: 24, cols: 80 };
});
afterEach(() => {
  // Every display that a test describes must have been shown.
  const left = script.length;
  rmSync(root, { recursive: true, force: true });
  expect(left).toBe(0);
});

describe(')MODEL', () => {
  const list = (model: string): string => `)BODY\n%TITLE\n%===>_ZCMD\n${model}\n)END\n`;
  const parse = (model: string): ReturnType<typeof parsePanel> => parsePanel('P', list(model), { table: true });

  it('reads the lines, CLEAR and ROWS', () => {
    const { model } = parse(')MODEL CLEAR(A,B) ROWS(SCAN)\n_A+_B\n+text _C');
    expect(model?.lines).toHaveLength(2);
    expect([...model?.clear ?? []]).toEqual(['A', 'B']);
    expect(model?.scan).toBe(true);
    expect(parse(')MODEL ROWS(ALL)\n_A').model?.scan).toBe(false);
  });
  it('is needed for TBDISPL and refused for DISPLAY', () => {
    expect(() => parsePanel('P', list(')MODEL\n_A'))).toThrow(PanelError);
    expect(() => parsePanel('P', ')BODY\n%TITLE\n)END', { table: true })).toThrow(PanelError);
    expect(parsePanel('P', ')BODY\n%TITLE\n)END').model).toBeUndefined();
  });
  it('refuses no lines, more than eight, and unknown keywords', () => {
    expect(() => parse(')MODEL')).toThrow(PanelError);
    expect(() => parse(`)MODEL\n${Array(9).fill('_A').join('\n')}`)).toThrow(PanelError);
    expect(() => parse(')MODEL COLUMNS(2)\n_A')).toThrow(PanelError);
  });
  it('takes lines from variables', () => {
    const def = parse(')MODEL\n&ONE\n&TWO');
    const values = new Map([['ONE', '_A+_B'], ['TWO', 'OMIT']]);
    expect(withModelLines(def, (name) => values.get(name)).model?.lines).toEqual(['_A+_B']);
  });
  it('accepts the panel of the rolodex', () => {
    const text = readFileSync(resolve('examples/rolodex/panels/rololist.panel'), 'utf8');
    expect(parsePanel('ROLOLIST', text, { table: true }).model?.lines).toHaveLength(1);
  });
});

describe('return codes', () => {
  it('is 0 with one selected row, which the program then has', async () => {
    await fill(3);
    script = [(u) => u.mark('R2', 's').then(() => u.key('Enter'))];
    expect(await rc('T PANEL(LIST) POSITION(POS) ROWID(ID)')).toBe(0);
    expect([v('SEL'), v('K'), v('V'), v('ZTDSELS'), v('ZTDROWS'), v('ZTDTOP')]).toEqual(['S', 'R2', 'v2', '0001', '000003', '000001']);
    expect(Number(v('POS'))).toBe(2);
    expect(services.table('T')?.position).toBe(2);
  });
  it('is 4 while more rows are selected, and gives them without a display', async () => {
    await fill(5);
    script = [async (u) => { await u.mark('R4', 'd'); await u.mark('R1', 's'); await u.mark('R3', 's'); await u.key('Enter'); }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('SEL'), v('ZTDSELS')]).toEqual([4, 'R1', 'S', '0003']);
    expect([await rc(), v('K'), v('SEL'), v('ZTDSELS')]).toEqual([4, 'R3', 'S', '0002']);
    expect([await rc(), v('K'), v('SEL'), v('ZTDSELS')]).toEqual([0, 'R4', 'D', '0001']);
    expect(shown).toBe(1);
    // Then the list is there again, and nothing is selected any more. SEL is not in the table, so
    // its value stands in every row: a program clears it, as here.
    pool.vars.set('SEL', '');
    script = [async (u) => { expect(u.text.some((line) => /^ [SD] {2}R/.test(line))).toBe(false); await u.type('X'); await u.key('Enter'); }];
    expect([await rc(), v('ZTDSELS'), v('AGAIN')]).toEqual([0, '0000', 'YES']);
  });
  it('is 8 after END, also with selected rows, and 20 when the program goes on asking', async () => {
    await fill(3);
    script = [async (u) => { await u.mark('R1', 's'); await u.mark('R2', 's'); await u.f(3); }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('ZTDSELS')]).toEqual([8, 'R1', '0002']);
    expect([await rc(), v('K')]).toEqual([8, 'R2']);
    expect([await rc(), v('ZTDSELS')]).toEqual([8, '0000']);
    expect(await rc()).toBe(20);
  });
  it('is 12 for an open table that is missing, a panel, a message or a cursor field', async () => {
    expect(await rc('T PANEL(LIST)')).toBe(12);
    await fill(1);
    expect(await rc('T PANEL(NONE)')).toBe(12);
    expect(await rc('T PANEL(LIST) MSG(NONE001)')).toBe(12);
    expect(await rc('T PANEL(LIST) CURSOR(NOFIELD)')).toBe(12);
    // None of them was shown, so there is nothing to go on with.
    expect(await rc()).toBe(20);
  });
  it('is 20 without a display to go on with, and for errors in the panel', async () => {
    await fill(1);
    expect(await rc()).toBe(20);
    panel('BAD', ')BODY\n%NO MODEL\n)END');
    expect(await rc('T PANEL(BAD)')).toBe(20);
    expect(await rc('T PANEL(LIST) NOSUCH(X)')).toBe(20);
  });
  it('is 20 when the table was created again', async () => {
    await fill(3);
    script = [async (u) => { await u.mark('R1', 's'); await u.mark('R2', 's'); await u.key('Enter'); }];
    expect(await rc('T PANEL(LIST)')).toBe(4);
    await table('TBEND T');
    await fill(3);
    expect(await rc()).toBe(20);
  });
  it('is 8 when the display is closed from outside', async () => {
    await fill(3);
    script = [(u) => u.mark('R1', 's')];
    expect([await rc('T PANEL(LIST)'), v('ZTDSELS')]).toEqual([8, '0000']);
  });
});

describe('selected rows between the calls', () => {
  const select = async (...keys: string[]): Promise<void> => {
    script = [async (u) => { for (const k of keys) await u.mark(k, 's'); await u.key('Enter'); }];
    expect(await rc('T PANEL(LIST)')).toBe(4);
  };

  it('are the same rows after adding, deleting and sorting', async () => {
    await fill(5);
    await select('R1', 'R3', 'R5');
    await table('TBDELETE T');
    pool.write(new Map([['K', 'A0'], ['V', 'new']]));
    await table('TBADD T');
    await table('TBSORT T FIELDS(K,C,D)');
    expect([await rc(), v('K'), v('V')]).toEqual([4, 'R3', 'v3']);
    expect([await rc(), v('K'), v('V')]).toEqual([0, 'R5', 'v5']);
  });
  it('leaves out a row that is gone', async () => {
    await fill(4);
    await select('R1', 'R2', 'R3');
    pool.vars.set('K', 'R2');
    await table('TBDELETE T');
    expect([await rc(), v('K')]).toEqual([0, 'R3']);
  });
  it('gives no old action when all of them are gone', async () => {
    await fill(3);
    await select('R1', 'R2');
    pool.vars.set('K', 'R2');
    await table('TBDELETE T');
    expect([await rc(), v('ZTDSELS'), v('SEL')]).toEqual([0, '0000', '']);
    expect(shown).toBe(1);
  });
  it('stay over the display of another table', async () => {
    await fill(3);
    await select('R1', 'R3');
    await table('TBCREATE U KEYS(K) NAMES(V) NOWRITE');
    await table('TBADD U');
    script = [(u) => u.f(3)];
    expect(await rc('U PANEL(LIST)')).toBe(8);
    expect([await rc(), v('K')]).toEqual([0, 'R3']);
  });
  it('stay over the same table with SAVE and RESTORE', async () => {
    await fill(3);
    await select('R1', 'R3');
    displays.save();
    script = [(u) => u.f(3)];
    expect(await rc('T PANEL(LIST)')).toBe(8);
    expect(displays.restore()).toBe(true);
    expect([await rc(), v('K')]).toEqual([0, 'R3']);
    expect(displays.restore()).toBe(false);
  });
  it('gets a changed column with the typed value, and the others from the table', async () => {
    await fill(2);
    script = [async (u) => { await u.mark('R2', 'new', 13); await u.key('Enter'); }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('V'), v('SEL')]).toEqual([0, 'R2', 'new', '']);
    // The service does not change the table itself.
    expect(services.table('T')?.row(2)?.names.get('V')).toBe('v2');
  });
});

describe('checks, messages and operands', () => {
  it('shows a message of )PROC and keeps everything that was typed', async () => {
    await fill(40);
    script = [async (u) => {
      await u.mark('R2', 'x');
      await u.mark('R3', 's');
      await u.f(8);
      await u.key('Enter');
      // The row with the error is in view again, with the cursor in the field.
      const { cursor } = u.frame();
      expect(u.text[cursor.row]).toMatch(/^ X {2}R2 /);
      expect(cursor.col).toBe(1);
      expect(u.screen.message).toBeDefined();
      await u.type('d');
      await u.key('Enter');
    }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('SEL')]).toEqual([4, 'R2', 'D']);
    expect([await rc(), v('K'), v('SEL')]).toEqual([0, 'R3', 'S']);
  });
  it('selects the row of CSRROW, unless AUTOSEL is NO or it is out of view', async () => {
    await fill(40);
    script = [async (u) => { expect(u.frame().cursor.row).toBe(4); await u.key('Enter'); }];
    expect([await rc('T PANEL(LIST) CSRROW(2)'), v('K'), v('ZTDSELS')]).toEqual([0, 'R2', '0001']);
    await table('TBTOP T');
    script = [async (u) => { expect(u.frame().cursor.row).toBe(4); await u.type('s'); await u.key('Enter'); }];
    expect([await rc('T PANEL(LIST) CSRROW(2) AUTOSEL(NO)'), v('ZTDSELS')]).toEqual([0, '0001']);
    await table('TBTOP T');
    script = [async (u) => { expect(u.frame().cursor.row).toBe(1); await u.type('X'); await u.key('Enter'); }];
    expect([await rc('T PANEL(LIST) CSRROW(39)'), v('ZTDSELS')]).toEqual([0, '0000']);
  });
  it('shows the message of SETMSG once', async () => {
    await fill(1);
    message = { short: 'Row was saved', long: 'The row was saved', alarm: false, severity: 'info' };
    script = [async (u) => { expect(u.text[0]).toContain('ROW WAS SAVED'); await u.f(3); }];
    await rc('T PANEL(LIST)');
    script = [async (u) => { expect(u.text[0]).toContain('ROW 1 OF 1'); await u.f(3); }];
    await rc('T PANEL(LIST)');
  });
  it('lets the message of )PROC for the next row win over SETMSG, which comes later', async () => {
    await fill(3);
    script = [async (u) => { await u.mark('R1', 's'); await u.mark('R2', 'x'); await u.key('Enter'); }];
    expect(await rc('T PANEL(LIST)')).toBe(4);
    message = { short: 'Row was saved', long: 'The row was saved', alarm: false, severity: 'info' };
    script = [async (u) => {
      expect(u.text[0]).not.toContain('ROW WAS SAVED');
      expect(u.screen.message).toBeDefined();
      await u.type('s');
      await u.key('Enter');
    }];
    expect([await rc(), v('K')]).toEqual([0, 'R2']);
    script = [async (u) => { expect(u.text[0]).toContain('ROW WAS SAVED'); await u.f(3); }];
    await rc();
  });
  it('takes the key of CONTROL NONDISPL', async () => {
    await fill(1);
    answer = 'END';
    expect(await rc('T PANEL(LIST)')).toBe(8);
    expect(shown).toBe(0);
  });
  it('lists only the rows of TBSARG with ROWS(SCAN)', async () => {
    await fill(12);
    panel('SCAN', LIST.replace(')MODEL', ')MODEL ROWS(SCAN)'));
    expect(await rc('T PANEL(SCAN)')).toBe(20);
    pool.vars.set('K', 'R1*');
    await table('TBSARG T');
    script = [async (u) => { expect(u.listed).toEqual(['R1', 'R10', 'R11', 'R12']); await u.mark('R11', 's'); await u.key('Enter'); }];
    expect([await rc('T PANEL(SCAN)'), v('K')]).toEqual([0, 'R11']);
  });
});

describe('the screen', () => {
  /** Shows the list once, and ends it with END. */
  const look = async (act: (user: User) => Promise<unknown> | void, operands = 'T PANEL(LIST)'): Promise<void> => {
    script = [async (u) => { await act(u); await u.f(3); }];
    expect(await rc(operands)).toBe(8);
  };

  it('has the indicator, the rows and the line after the last one', async () => {
    await fill(3);
    await look((u) => {
      expect(u.text[0]).toContain('ROW 1 OF 3');
      expect(u.listed).toEqual(['R1', 'R2', 'R3']);
      expect(u.text[6]).toMatch(/^\*+ BOTTOM OF DATA \*+$/);
    });
  });
  it('shows the text of ZTDMARK, and the line also without rows', async () => {
    await fill(0);
    await look((u) => {
      expect(u.text[3]).toContain('BOTTOM OF DATA');
      expect(u.text.join('\n')).not.toContain('ROW ');
    });
    pool.vars.set('ZTDMARK', '-- the end --');
    await look((u) => { expect(u.text[3]).toContain('-- the end --'); });
  });
  it('scrolls by the amount and keeps what was typed', async () => {
    await fill(100);
    script = [async (u) => {
      await u.mark('R2', 's');
      await u.f(8);
      expect(u.listed[0]).toBe('R22');
      await u.click(1, 14);
      await u.type('5');
      await u.f(8);
      expect(u.listed[0]).toBe('R27');
      for (const [command, first] of [['BOTTOM', 'R81'], ['TOP', 'R1'], ['DOWN 7', 'R8'], ['UP 3', 'R5'], ['DOWN MAX', 'R81'], ['UP M', 'R1']] as const) {
        await u.click(1, 14);
        await u.type(command);
        await u.key('Enter');
        expect([command, u.listed[0]]).toEqual([command, first]);
      }
      expect(u.text.some((line) => /^ s {2}R2 /i.test(line))).toBe(true);
      await u.key('Enter');
    }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('SEL')]).toEqual([0, 'R2', 'S']);
  });
  it('refuses a wrong amount', async () => {
    await fill(100);
    await look(async (u) => {
      await u.click(1, 75);
      await u.type('ZZ');
      await u.f(8);
      expect(u.listed[0]).toBe('R1');
      expect(u.screen.message?.short).toBe('Invalid scroll amount');
    });
  });
  it('starts at the current row, and stays at the same place afterwards', async () => {
    await fill(100);
    await table('TBSKIP T NUMBER(50)');
    script = [async (u) => { expect(u.listed[0]).toBe('R50'); await u.mark('R52', 's'); await u.key('Enter'); }];
    expect(await rc('T PANEL(LIST)')).toBe(0);
    script = [async (u) => { expect(u.listed[0]).toBe('R50'); await u.f(3); }];
    expect(await rc()).toBe(8);
  });
  it('moves the cursor freely, and scrolls at the edges', async () => {
    await fill(100);
    await look(async (u) => {
      await u.click(3, 5);
      await u.key('Down', 'Right');
      expect(u.frame().cursor).toEqual({ row: 4, col: 6 });
      await u.click(23, 5);
      await u.key('Down');
      expect(u.listed[0]).toBe('R2');
      expect(u.frame().cursor).toEqual({ row: 23, col: 5 });
      await u.click(3, 5);
      await u.key('Up');
      expect(u.listed[0]).toBe('R1');
      await u.key('Up');
      expect(u.frame().cursor).toEqual({ row: 2, col: 5 });
    });
  });
  it('goes with Tab from the command line to the amount and then to the rows', async () => {
    await fill(3);
    await look(async (u) => {
      const at: string[] = [];
      for (let i = 0; i < 4; i++) {
        await u.key('Tab');
        const { row, col } = u.frame().cursor;
        at.push(`${row}.${col}`);
      }
      expect(at[0]).toMatch(/^1\./);
      expect(at.slice(1)).toEqual(['3.1', '3.13', '4.1']);
      await u.key('BackTab');
      expect(u.frame().cursor).toEqual({ row: 3, col: 13 });
    });
  });
  it('shows a selection code under the cursor, and another one replaces it', async () => {
    await fill(3);
    script = [async (u) => {
      await u.mark('R1', 's');
      expect(u.text[3]).toMatch(/^ s {2}R1/i);
      await u.type('d');
      await u.key('Enter');
    }];
    expect([await rc('T PANEL(LIST)'), v('SEL')]).toEqual([0, 'D']);
  });
  it('takes keys that arrive together like slow ones, and the start of a text that is too long', async () => {
    await fill(3);
    script = [async (u) => {
      await u.mark('R1', 'sd');
      await u.mark('R2', 'x'.repeat(40), 13);
      await u.key('Enter');
    }];
    expect([await rc('T PANEL(LIST)'), v('K'), v('SEL')]).toEqual([4, 'R1', 'D']);
    expect([await rc(), v('K')]).toEqual([0, 'R2']);
    expect(v('V')).toMatch(/^x{10}$/);
  });
  it('underlines the input fields', async () => {
    await fill(1);
    await look((u) => {
      const inputs = (u.frame().lines[3] ?? []).filter((run) => run.input);
      expect(inputs).toHaveLength(2);
      expect(inputs.every((run) => run.underline)).toBe(true);
    });
  });
  it('keeps wide characters whole', async () => {
    await fill(2);
    pool.write(new Map([['K', 'R1'], ['V', '日本語テキスト']]));
    await table('TBMOD T');
    await table('TBTOP T');
    script = [async (u) => {
      expect(u.text.join('\n')).toContain('日本語テ');
      await u.mark('R2', '漢字👍', 13);
      await u.key('Enter');
    }];
    expect([await rc('T PANEL(LIST)'), v('V')]).toEqual([0, '漢字👍']);
  });
  it('works in windows of every size', async () => {
    await fill(30);
    await look(async (u) => {
      for (const rows of [1, 2, 3, 4, 5, 10, 24, 70]) {
        for (const cols of [1, 5, 20, 40, 80, 180]) {
          [u.rows, u.cols] = [rows, cols];
          for (const name of ['Down', 'Tab', 'Up', 'BackTab', 'PageDown', 'PageUp'] as const) {
            await u.key(name);
            const frame = u.frame();
            expect(frame.lines).toHaveLength(rows);
            expect(frame.cursor.row).toBeGreaterThanOrEqual(0);
            expect(frame.cursor.row).toBeLessThan(rows);
            expect(frame.cursor.col).toBeGreaterThanOrEqual(0);
            expect(frame.cursor.col).toBeLessThan(cols);
          }
        }
      }
    });
  });
  it('shows the command line and a table row in a part of two rows', async () => {
    await fill(30);
    size = { rows: 2, cols: 80 };
    await look(async (u) => {
      expect(u.text[0]).toContain('COMMAND ===>');
      expect(u.listed).toEqual(['R1']);
      await u.f(8);
      expect(u.listed).toEqual(['R2']);
    });
  });
  it('shows every line of a high table row in a low part', async () => {
    await fill(3);
    panel('HIGH', LIST.replace('#Z+@K       !V         +', ['#Z+@K       !V         +', '+second line', '+third line'].join('\n')));
    size = { rows: 4, cols: 80 };
    await look(async (u) => {
      expect(u.text.slice(1).join('\n')).toMatch(/R1[^]*second line[^]*third line/);
      u.rows = 3;
      await u.key('Tab', 'Tab');
      expect(u.text.join('\n')).toContain('R1');
    }, 'T PANEL(HIGH)');
  });
  it('is fast with 100,000 rows', async () => {
    await table('TBCREATE T NAMES(K,V) NOWRITE');
    const own = services.table('T');
    for (let i = 1; i <= 100_000; i++) own?.tbadd(new Map([['K', `R${i}`], ['V', `v${i}`]]));
    await table('TBTOP T');
    const start = performance.now();
    await look(async (u) => {
      for (let i = 0; i < 100; i++) await u.f(8);
      await u.click(1, 14);
      await u.type('BOTTOM');
      await u.key('Enter');
      expect(u.listed.at(-1)).toBe('R100000');
      for (let i = 0; i < 100; i++) await u.f(7);
    });
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
