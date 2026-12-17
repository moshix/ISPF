import { describe, expect, it } from 'vitest';
import { DialogVariables, PanelError, PanelRun, messageMember, parseMessages, parsePanel, showMessage, type DialogMessage, type PanelLayout } from '@ispf/macro';

/** Figure 56 "Sample panel definition" of the Dialog Developer's Guide, with its trailing blanks. */
const EMPLOYEE = [
  ')Body',
  '%----------------------------  EMPLOYEE RECORDS  ------------------------------',
  '%COMMAND ===>_ZCMD                                                            %',
  '%',
  '%EMPLOYEE SERIAL: &EMPSER',
  '',
  '  TYPE OF CHANGE%===>_TYPECHG +  (NEW, UPDATE, OR DELETE)',
  '',
  '  EMPLOYEE NAME:',
  '    LAST   %===>_LNAME         ',
  '    FIRST  %===>_FNAME         ',
  '    INITIAL%===>_I+ ',
  '',
  '  HOME ADDRESS:',
  '    LINE 1 %===>_ADDR1                                   ',
  '    LINE 2 %===>_ADDR2                                   ',
  '    LINE 3 %===>_ADDR3                                   ',
  '    LINE 4 %===>_ADDR4                                   ',
  '',
  '  HOME PHONE:',
  '    AREA CODE   %===>_PHA+ ',
  '    LOCAL NUMBER%===>_PHNUM   ',
  '',
];

/** Figure 74 "Sample messages". */
const MESSAGES = `EMPX210   'INVALID TYPE OF CHANGE' .HELP=PERSO33   .ALARM=YES
'TYPE OF CHANGE MUST BE NEW, UPDATE, OR DELETE.'
EMPX213    'ENTER FIRST NAME'       .HELP=PERSO34  .ALARM=YES
'EMPLOYEE NAME MUST BE ENTERED FOR TYPE OF CHANGE=NEW OR UPDATE.'
EMPX216    'AREA CODE INVALID'      .ALARM=YES
'AREA CODE &PHA IS NOT DEFINED. PLEASE CHECK THE PHONE BOOK.'
EMPX217    '&EMPSER ADDED'
'EMPLOYEE &LNAME, &FNAME &I ADDED TO FILE'
`;

function start(lines: readonly string[], values: Record<string, string> = {}, messages = MESSAGES): { run: PanelRun; vars: DialogVariables } {
  const def = parsePanel('TEST', [...lines, ')End'].join('\n'));
  const vars = new DialogVariables(() => undefined);
  const names = Object.keys(values);
  vars.load(names, names.map((n) => values[n]));
  const library = parseMessages(messages);
  const run = new PanelRun(def, vars, {
    message: async (id): Promise<DialogMessage | undefined> => library.get(id),
    load: async () => undefined,
    pools: { shared: new Map(), profile: new Map(), saveProfile: () => undefined },
  });
  return { run, vars };
}

/** Enter with these fields typed, as the user would. */
async function enter(run: PanelRun, typed: Record<string, string>, end = false): Promise<number | undefined> {
  const layout: PanelLayout = run.layout(80);
  const values = new Map(layout.fields.filter((f) => f.attr.kind === 'input').map((f) => [f.index, typed[f.name] ?? run.initialValue(f)] as const));
  const touched = new Set(layout.fields.filter((f) => f.name in typed).map((f) => f.index));
  return run.submit(layout, values, touched, end);
}

const rowText = (layout: PanelLayout, row: number): string => {
  let out = '';
  for (const t of layout.texts.filter((x) => x.row === row)) out = out.padEnd(t.col) + t.text;
  return out;
};

describe('panel definitions', () => {
  it('lays out the sample panel of Figure 56 with its fields and substituted variables', async () => {
    const { run } = start(EMPLOYEE, { EMPSER: '123456' });
    await run.start();
    const layout = run.layout(80);
    const inputs = layout.fields.filter((f) => f.attr.kind === 'input');
    // "This data entry panel has 11 input fields (for example, ZCMD and TYPECHG)".
    expect(inputs.map((f) => f.name)).toEqual(['ZCMD', 'TYPECHG', 'LNAME', 'FNAME', 'I', 'ADDR1', 'ADDR2', 'ADDR3', 'ADDR4', 'PHA', 'PHNUM']);
    expect(rowText(layout, 3)).toBe(' EMPLOYEE SERIAL: 123456');
    expect(layout.fields[0]).toMatchObject({ name: 'ZCMD', row: 1, col: 14, command: true });
    // The field before % ends there; I is one character long because + follows it.
    expect(inputs.find((f) => f.name === 'I')).toMatchObject({ length: 1, width: 1 });
    expect(inputs.find((f) => f.name === 'TYPECHG')?.attr).toMatchObject({ kind: 'input', fg: 'red', caps: 'ON' });
    expect(layout.texts.find((t) => t.text.includes('EMPLOYEE RECORDS'))?.attr.fg).toBe('white');
    expect(layout.texts.find((t) => t.text.includes('HOME ADDRESS'))?.attr.fg).toBe('blue');
    // The default cursor place: the first empty input field that is first on its row and not ZCMD.
    expect(run.cursorField(layout)?.field.name).toBe('TYPECHG');
  });

  it('translates in )INIT and truncates in )PROC, as Figure 61 does with TYPECHG', async () => {
    const lines = [...EMPLOYEE, ')Init', '  &TYPECHG = Trans (&TYPECHG  N,NEW  U,UPDATE  D,DELETE)', ')Proc', '  &TYPECHG = Trunc (&TYPECHG,1)'];
    const { run, vars } = start(lines, { TYPECHG: 'U' });
    await run.start();
    const field = run.layout(80).fields.find((f) => f.name === 'TYPECHG')!;
    expect(run.initialValue(field)).toBe('UPDATE');
    expect(await enter(run, { TYPECHG: 'delete' })).toBe(0);
    // CAPS(ON) is the default of input fields: the value is stored in upper case and then cut to one character.
    expect(vars.get('TYPECHG')).toBe('D');
    expect([...vars.changed]).toEqual(expect.arrayContaining(['TYPECHG', 'ZCMD']));
  });

  it('chooses between IF and ELSE by indentation, as Figure 62 and the ELSE example do', async () => {
    const lines = [...EMPLOYEE, ')PROC', "  IF (&PHA = '919')", '    &RATE = &LOCAL', '  ELSE', '    &RATE = &LONGD'];
    for (const [pha, rate] of [['919', 'cheap'], ['212', 'dear']]) {
      const { run, vars } = start(lines, { LOCAL: 'cheap', LONGD: 'dear' });
      await run.start();
      await enter(run, { PHA: pha! });
      expect(vars.get('RATE')).toBe(rate);
    }
    const market = ['%Market', ')PROC', '  IF (&DOW = UP)', '    &ACTION = SELL', '  ELSE', '    IF (&DOW = DOWN)', '      &ACTION = BUY', '    ELSE', '      &ACTION = HOLD', '  &DOW = &BEAR'];
    for (const [dow, action] of [['UP', 'SELL'], ['DOWN', 'BUY'], ['FLAT', 'HOLD']]) {
      const { run, vars } = start(market, { DOW: dow!, BEAR: 'B' });
      await run.start();
      expect(await enter(run, {})).toBe(0);
      expect([vars.get('ACTION'), vars.get('DOW')]).toEqual([action, 'B']);
    }
  });

  it('keeps the rest of TRUNC in .TRAIL', async () => {
    const { run, vars } = start(['%===>_ZCMD', ')PROC', "  &AAA = TRUNC (&ZCMD, '.')", '  &BBB = .TRAIL', '  &CCC = TRUNC(&ZCMD,3)', '  &DDD = TRANS( TRUNC(&ZCMD,\'.\') 9,NINE *,* )']);
    await run.start();
    await enter(run, { ZCMD: '9.4.6' });
    expect([vars.get('AAA'), vars.get('BBB'), vars.get('CCC'), vars.get('DDD'), vars.get('ZCMD')]).toEqual(['9', '4.6', '9.4', 'NINE', '9.4.6']);
  });

  it('jumps with GOTO and ends a section with EXIT, as Example 1 of EXIT and GOTO', async () => {
    const lines = ['%Customer', ' Name_CUSTNAME +', ' Number_CUSTNUM +', ')PROC',
      "  IF (&CUSTNAME = ' ')", '    GOTO NAMERR', '    IF (&CUSTNUM = \' \')', '      .msg=EMPX213     /* number is required   */', '      EXIT', '  VER (&CUSTNAME,ALPHA)', '  VER (&CUSTNUM,NUM)', '  GOTO NXTSECT',
      '  NAMERR:', '    .msg=EMPX216', '    EXIT', '  NXTSECT:', '    &DONE = YES'];
    const blank = start(lines);
    await blank.run.start();
    expect(await enter(blank.run, {})).toBeUndefined();
    expect(blank.run.message?.short).toBe('AREA CODE INVALID');
    const typed = start(lines);
    await typed.run.start();
    expect(await enter(typed.run, { CUSTNAME: 'ann', CUSTNUM: 'x1' })).toBeUndefined();
    expect(typed.run.message).toMatchObject({ short: 'Must be numeric', severity: 'error' });
    expect(typed.run.cursorField(typed.run.layout(80))?.field.name).toBe('CUSTNUM');
    expect(await enter(typed.run, { CUSTNUM: '42' })).toBe(0);
    expect(typed.vars.get('DONE')).toBe('YES');
  });

  it('verifies with VER and shows the first message, with the variables of a message definition', async () => {
    const lines = [...EMPLOYEE, ')PROC',
      '  VER (&TYPECHG,NB,LIST,NEW,UPDATE,DELETE,MSG=EMPX210)',
      '  VER (&PHA,NB,PICT,NNN)  VER (&PHNUM,NB,PICT,\'NNN-NNNN\')',
      "  VER (&LNAME,LEN,'<=',8)", '  VER (&I,ALPHA)', '  VER (&ADDR1,RANGE,1,99)',
      "  IF (&PHA ¬= 919,212)", '    .MSG = EMPX216'];
    const { run } = start(lines, { EMPSER: '7' });
    await run.start();
    expect(await enter(run, { TYPECHG: 'X' })).toBeUndefined();
    expect(run.message).toMatchObject({ short: 'INVALID TYPE OF CHANGE', long: 'TYPE OF CHANGE MUST BE NEW, UPDATE, OR DELETE.', alarm: true });
    expect(run.cursorField(run.layout(80))?.field.name).toBe('TYPECHG');
    expect(await enter(run, { TYPECHG: 'new', PHA: '9x9' })).toBeUndefined();
    expect(run.message?.long).toMatch(/PHA must match the picture NNN/);
    expect(await enter(run, { PHA: '555', PHNUM: '123-4567' })).toBeUndefined();
    expect(run.message?.long).toBe('AREA CODE 555 IS NOT DEFINED. PLEASE CHECK THE PHONE BOOK.');
    expect(await enter(run, { PHA: '919', LNAME: 'MUCHTOOLONG' })).toBeUndefined();
    expect(run.message?.short).toBe('Invalid length');
    expect(await enter(run, { LNAME: 'SMITH', I: '1' })).toBeUndefined();
    expect(run.message?.short).toBe('Must be alphabetic');
    expect(await enter(run, { I: 'Q', ADDR1: '120' })).toBeUndefined();
    expect(run.message?.short).toBe('Value not in range');
    expect(await enter(run, { ADDR1: '12' })).toBe(0);
  });

  it('returns 8 after END without a message, after )PROC has run', async () => {
    const { run, vars } = start(['%===>_ZCMD', ' Name_NAME +', ')PROC', '  VER (&NAME,NB)', '  &SEEN = Y']);
    await run.start();
    expect(await enter(run, { NAME: '' }, true)).toBe(8);
    expect(vars.get('SEEN')).toBe('Y');
    expect(run.message).toBeUndefined();
  });

  it('joins conditions with AND before OR, and with VER, as the examples of the IF statement', async () => {
    const lines = ['%Test', ')PROC', '  IF (VER (&vara,NB,ALPHA) & VER (&varb,NB,ALPHA) &', '      &varc = abc,xyz | &vard = 123 | &vard = 456)', '    &R = T', '  ELSE', '    &R = F'];
    const cases: [Record<string, string>, string][] = [
      [{ VARA: 'a', VARB: 'b', VARC: 'xyz' }, 'T'], [{ VARA: 'a', VARB: '1', VARC: 'xyz' }, 'F'], [{ VARD: '456' }, 'T'], [{ VARA: 'a', VARB: 'b', VARC: 'q', VARD: '7' }, 'F'],
    ];
    for (const [values, result] of cases) {
      const { run, vars } = start(lines, values);
      await run.start();
      await enter(run, {});
      expect(vars.get('R')).toBe(result);
    }
  });

  it('takes other default characters and attributes, and names Z fields with .ZVARS', async () => {
    const lines = [')ATTR DEFAULT($ø_)', '  ¬ TYPE(INPUT)  INTENS(NON)', '  # TYPE(OUTPUT) INTENS(LOW) JUST(RIGHT) PAD(0) COLOR(YELLOW)', '  @ TYPE(CEF) CAPS(OFF)', ')BODY',
      '$Title øplain', ' Secret¬PASS   ø Count#CNT  ø', ' @Z$one+', ' @Z$two+', ')INIT', "  .ZVARS = '(BOX1 BOX2)'", '  .CURSOR = BOX2'];
    const { run, vars } = start(lines, { CNT: '42', BOX1: 'a' });
    await run.start();
    const layout = run.layout(80);
    expect(layout.texts.map((t) => [t.text.trim(), t.attr.fg])).toEqual(expect.arrayContaining([['Title', 'white'], ['plain', 'blue']]));
    const [pass, cnt, box1, box2] = layout.fields;
    expect(pass).toMatchObject({ name: 'PASS', attr: { intens: 'NON', kind: 'input' } });
    expect(cnt).toMatchObject({ name: 'CNT', attr: { kind: 'output', just: 'RIGHT', pad: '0', fg: 'yellow' } });
    expect(run.initialValue(cnt!)).toBe('   42');
    expect([box1?.name, box2?.name]).toEqual(['BOX1', 'BOX2']);
    expect(run.cursorField(layout)?.field.name).toBe('BOX2');
    expect(await enter(run, { PASS: 'Hush', BOX2: 'x' })).toBe(0);
    // CAPS(OFF) keeps the case; the others are CAPS(ON).
    expect([vars.get('PASS'), vars.get('BOX2')]).toEqual(['HUSH', 'x']);
  });

  it('expands rows with EXPAND to the width of the window, also narrower', async () => {
    const { run } = start([')BODY EXPAND(#@)', 'TUTORIAL #-@ TITLE OF PAGE #-@ TUTORIAL', '%COMMAND ===>_ZCMD #.@']);
    await run.start();
    expect(rowText(run.layout(57), 0)).toBe('TUTORIAL ------------ TITLE OF PAGE ------------ TUTORIAL');
    expect(rowText(run.layout(30), 0)).toBe('TUTORIAL  TITLE OF PAGE  TUTORIAL');
    const zcmd = run.layout(60).fields[0]!;
    expect(zcmd.col + zcmd.width).toBe(60);
  });

  it('reports mistakes with their line', () => {
    expect(() => parsePanel('X', '%a\n)PROC\n  &A = 1\n  GROAN &B\n)END')).toThrow(/Line 4: Unknown statement/);
    expect(() => parsePanel('X', ')ATTR\n @ TYPE(INPUT) COLOR(MAUVE)\n)BODY\n%a')).toThrow(PanelError);
    expect(() => parsePanel('X', '%a\n)PROC\n  IF (&A = \n)END')).toThrow(/Line 3/);
    const { run } = start(['%a', ')PROC', '  GOTO NOWHERE']);
    return expect(run.start().then(() => enter(run, {}))).rejects.toThrow(/GOTO NOWHERE/);
  });
});

describe('message definitions', () => {
  it('reads Figure 74 and names the files as the manual does', () => {
    const m = parseMessages(MESSAGES);
    expect(m.get('EMPX210')).toMatchObject({ short: 'INVALID TYPE OF CHANGE', long: 'TYPE OF CHANGE MUST BE NEW, UPDATE, OR DELETE.', alarm: true });
    expect(m.get('EMPX217')?.alarm).toBe(false);
    expect(showMessage(m.get('EMPX217')!, (n) => ({ EMPSER: '123', LNAME: 'DOE', FNAME: 'JOHN', I: 'Q' })[n])).toMatchObject({ short: '123 ADDED', long: 'EMPLOYEE DOE, JOHN Q ADDED TO FILE' });
    expect(['G015', 'ISPE241', 'XYZ123A', 'ABCDE965', 'EMPX214'].map(messageMember)).toEqual(['G01', 'ISPE24', 'XYZ12', 'ABCDE96', 'EMPX21']);
  });

  it('joins long messages that go on with a plus sign, and shows the long one without a short one', () => {
    const m = parseMessages("ISPX001 'short message text'\n'Long message text' +\n' continued over ' +\n'multiple lines.'\nABC123 .TYPE=WARNING\n'It''s only long'\n");
    expect(m.get('ISPX001')?.long).toBe('Long message text continued over multiple lines.');
    expect(showMessage(m.get('ABC123')!, () => undefined)).toEqual({ short: "It's only long", long: "It's only long", alarm: true, severity: 'warning' });
  });
});
