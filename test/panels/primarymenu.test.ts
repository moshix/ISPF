import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Grid, frameText, textColumns } from '@ispf/core';
import { builtInMessage, builtInText, findBuiltIn } from '../../packages/panels/src/builtinfiles.ts';
import { Calendar } from '../../packages/panels/src/calendar.ts';
import { layoutForm } from '../../packages/panels/src/formlayout.ts';
import { FormScreen, drawTitle, note, type Navigator } from '../../packages/panels/src/screen.ts';
import {
  COPYRIGHT, CopyrightVisits, builtInMenu, followPath, jumpTo, loadPrimaryMenu, loadSubmenu, menuForm, withinTime,
  type MenuHost, type Selection, type SelectionMenu,
} from '../../packages/panels/src/primarymenu.ts';

const folders: string[] = [];
afterAll(() => { for (const f of folders) rmSync(f, { recursive: true, force: true }); });

const DEFAULT = builtInText('packages/panels/panels/ISP@PRIM.panel');
const SYSTEM: Readonly<Record<string, string>> = { ZUSER: 'MOE', ZTIME: '10:20', ZTERM: 'TEST', ZKEYS: '24', ZVERSION: '1.1' };

interface TestHost extends MenuHost { readonly dirs: readonly string[] }
/** Each argument is one panel folder with its files. */
function host(...contents: Readonly<Record<string, string | Buffer>>[]): TestHost {
  const dirs = contents.map((files) => {
    const dir = mkdtempSync(join(tmpdir(), 'ispf-menu-'));
    folders.push(dir);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, 'msgs'), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  });
  return { dirs, panelFolders: () => dirs, system: (n) => SYSTEM[n], pools: { shared: new Map(), profile: new Map(), saveProfile: () => undefined } };
}
/** Replaces one part of a panel, which must be there exactly once. */
function changed(text: string, ...pairs: readonly (readonly [string, string])[]): string {
  return pairs.reduce((t, [from, to]) => {
    expect(t.split(from), from).toHaveLength(2);
    return t.replace(from, () => to);
  }, text);
}
const lineOf = (text: string, part: string): number => text.split('\n').findIndex((l) => l.includes(part)) + 1;
const small = (body: string, proc: string, init = ''): string => `)BODY EXPAND(\\\\)\n%\\-\\  SMALL MENU  \\-\\\n%OPTION  ===>_ZCMD                +\n${body}\n)INIT\n${init}\n)PROC\n&ZSEL = TRANS( TRUNC(&ZCMD,'.')\n${proc}\n' ',' '\n*,'?' )\n)END\n`;
const follow = (h: MenuHost, menu: SelectionMenu, path: string): Promise<Selection> => followPath(menu, path, (name) => loadSubmenu(h, name));

const nav: Navigator = { keyCommand: () => '', command: async () => false, back: () => undefined, push: () => undefined, isTop: () => true, measuring: false, cropped: false, tooSmall: false };
function form(h: MenuHost, menu: SelectionMenu, calendar?: Calendar): { screen: FormScreen; acted: Selection[] } {
  const acted: Selection[] = [];
  const screen = new FormScreen(menuForm(menu, { open: (name) => loadSubmenu(h, name), act: async (_form, s) => void acted.push(s), ...(calendar ? { calendar } : {}) }), nav);
  return { screen, acted };
}
const enter = async (screen: FormScreen, text: string): Promise<void> => {
  screen.set('cmd', text);
  await screen.handle({ type: 'key', key: 'Enter' });
};

describe('the built-in menu', () => {
  const functions: readonly (readonly [string, string])[] = [
    ['0', 'SETTINGS'], ['1', 'BROWSE'], ['2', 'EDIT'], ['3', 'UTILITY'], ['6', 'COMMAND'], ['T', 'TUTORIAL'],
    // The line can be left out of a release.
    ...(DEFAULT.includes("'PGM(DTEST)'") ? [['7', 'DTEST'] as const] : []),
  ];
  it.each(functions)('option %s is %s', async (option, name) => {
    expect(await builtInMenu(host()).choose(option)).toEqual({ kind: 'function', name, parameters: '', rest: '' });
  });

  it('E runs the rolodex, X ends, nothing does nothing and other options are invalid', async () => {
    const menu = await loadPrimaryMenu(host({}));
    expect(menu.message).toBeUndefined();
    expect(await menu.choose('E')).toEqual({ kind: 'command', name: 'ROLODEX', parameters: '', rest: '' });
    expect(await menu.choose('X')).toEqual({ kind: 'exit' });
    expect(await menu.choose('')).toEqual({ kind: 'none' });
    expect(await menu.choose('9')).toEqual({ kind: 'invalid', message: { short: 'Invalid option', long: '"9" is not an option of this menu', severity: 'error' } });
    // The same menu goes on after an invalid option.
    expect(await menu.choose('2')).toMatchObject({ kind: 'function', name: 'EDIT' });
  });

  it('takes small letters', async () => {
    const menu = builtInMenu(host());
    expect(await menu.choose('t')).toMatchObject({ name: 'TUTORIAL' });
    expect(await menu.choose(' x ')).toEqual({ kind: 'exit' });
    expect(await menu.choose('e')).toMatchObject({ kind: 'command', name: 'ROLODEX' });
  });

  it('gives what follows the first period to a menu, and refuses it for other functions', async () => {
    const h = host();
    const menu = builtInMenu(h);
    expect(await menu.choose('3.4')).toMatchObject({ kind: 'function', name: 'UTILITY', rest: '4' });
    expect(await menu.choose('0.6.1')).toMatchObject({ kind: 'function', name: 'SETTINGS', rest: '6.1' });
    expect(await menu.choose('3.')).toMatchObject({ kind: 'function', name: 'UTILITY', rest: '' });
    expect(await menu.choose('1.5')).toMatchObject({ kind: 'invalid', message: { long: '"1.5" is not an option of this menu' } });
    expect(await menu.choose('e.1')).toMatchObject({ kind: 'invalid' });
    expect(menu.primary).toBe(true);
  });
});

describe('how the menu looks', () => {
  it('is the menu of before with its two new options, and all texts in one column', () => {
    const h = host();
    const lines = frameText(form(h, builtInMenu(h)).screen.render(24, 80));
    expect(lines[0]).toMatch(/^ -+ {2}ISPF\/PDF PRIMARY OPTION MENU {2}-+$/);
    expect(lines[1]).toMatch(/^ OPTION {2}===>/);
    expect(lines.slice(2, 14).map((l) => l.trimEnd())).toEqual([
      '                                                              USERID   - MOE',
      '   0  ISPF PARMS    - Specify terminal and user parameters    TIME     - 10:20',
      '   1  BROWSE        - Display source data or output listings  TERMINAL - TEST',
      '   2  EDIT          - Create or change source data            PF KEYS  - 24',
      '   3  UTILITIES     - Perform utility functions               VERSION  - 1.1',
      '   6  COMMAND       - Enter system command, shell or REXX program',
      '   7  DIALOG TEST   - Perform dialog testing',
      '   E  EXAMPLE CLIST - Rolodex application written in CLIST',
      '   T  TUTORIAL      - Display information about ISPF/PDF',
      '   X  EXIT          - Terminate ISPF using log and list defaults',
      '',
      ' Enter END command to terminate ISPF.',
      '',
    ].slice(0, 12));
  });

  it('has all texts in one column in every window that shows them beside the names', () => {
    const h = host();
    const { screen } = form(h, builtInMenu(h));
    for (let cols = 80; cols <= 200; cols++) {
      const dashes = frameText(screen.render(40, cols)).flatMap((l) => (/^ +[0-9ETX] +[A-Z]/.test(l) ? [l.indexOf(' - ')] : []));
      expect([cols, dashes.length, new Set(dashes).size]).toEqual([cols, 9, 1]);
    }
  });

  it('keeps long options apart from the names, and two blanks before the texts at the right', async () => {
    for (const option of ['ABC', 'ABCDE', 'ABCDEFGH']) {
      const own = changed(DEFAULT, ['%   E +EXAMPLE CLIST', `%${option} +EXAMPLE CLIST`], ["      E,'CMD", `      ${option},'CMD`]);
      const h = host({ 'ISP@PRIM': own });
      const { screen } = form(h, await loadPrimaryMenu(h));
      for (let cols = 60; cols <= 120; cols++) {
        const text = frameText(screen.render(60, cols)).join('\n');
        expect(text, `${option} ${cols}`).toMatch(new RegExp(`^ +${option} {2,}EXAMPLE CLIST`, 'm'));
        if (cols >= 80) expect(text, `${option} ${cols}`).toMatch(/\S {2,}TIME {5}- 10:20/);
      }
    }
  });

  it('keeps every option and the texts at the right in every size', () => {
    const h = host();
    const { screen } = form(h, builtInMenu(h));
    for (const cols of [20, 30, 40, 60, 79, 80, 100, 180, 250]) {
      const lines = frameText(screen.render(100, cols));
      const text = lines.join('').replace(/\s+/g, '');
      for (const word of ['ISPFPARMS', 'BROWSE', 'EDIT', 'UTILITIES', 'COMMAND', 'TUTORIAL', 'EXIT', 'MOE', '10:20', 'TERMINAL']) expect(text, `${cols}`).toContain(word);
      if (cols < 80) expect(lines.findIndex((l) => l.includes('USERID')), `${cols}`).toBeGreaterThan(lines.findIndex((l) => l.includes('EXIT')));
    }
    expect(frameText(screen.render(8, 80))[0]).toContain('MORE:');
    expect(frameText(screen.render(8, 80))[1]).toContain('===>');
  });

  it('leaves the free area to the calendar', () => {
    const h = host();
    const calendar = new Calendar(() => true, { now: () => new Date(2026, 11, 24) });
    expect(frameText(form(h, builtInMenu(h), calendar).screen.render(30, 100)).join('\n')).toContain('Day of year 358');
    expect(calendar.command('LEFT')).toBe(true);
  });

  it('shows long menus, other fields and wherever the option field is', async () => {
    const options = Array.from({ length: 40 }, (_, i) => `%  ${String(i + 1).padStart(2)} +NAME${i + 1}   - Text ${i + 1}`);
    const h = host({ 'ISP@PRIM': `)BODY\n%---  MY MENU  ---\n${options.join('\n')}\n+NAME :_WHO     + «odd» [[text]]\n%CHOICE ===>_ZCMD    +\n)PROC\n&ZSEL = TRANS(TRUNC(&ZCMD,'.') 40,'CMD(%A &WHO)' *,'?')\n)END` });
    const menu = await loadPrimaryMenu(h);
    expect(menu.message).toBeUndefined();
    const { screen, acted } = form(h, menu);
    const lines = frameText(screen.render(60, 80));
    expect(lines[0]).toContain('MY MENU');
    expect(lines[1]).toContain('CHOICE ===>');
    expect(lines.join('\n')).toMatch(/40 +NAME40 +- Text 40/);
    expect(frameText(screen.render(10, 80))[0]).toContain('MORE:');
    const who = menu.inputs[0]!;
    screen.set(`v${who.index}`, 'moe');
    await enter(screen, '40');
    expect(acted).toEqual([{ through: [], action: { kind: 'command', name: 'A', parameters: 'MOE', rest: '' } }]);
    expect(h.pools.shared.get('WHO')).toBe('MOE');
    expect(h.pools.shared.has('ZCMD')).toBe(false);
  });
});

describe('the form of a menu', () => {
  it('acts, keeps an invalid option to be corrected, and ignores an empty one', async () => {
    const h = host();
    const { screen, acted } = form(h, builtInMenu(h));
    await enter(screen, '');
    expect([acted.length, screen.message]).toEqual([0, undefined]);
    await enter(screen, 'q');
    expect(screen.message).toMatchObject({ short: 'Invalid option', long: '"Q" is not an option of this menu' });
    expect(screen.get('cmd')).toBe('q');
    await enter(screen, '2');
    expect([screen.get('cmd'), screen.message]).toEqual(['', undefined]);
    expect(acted).toEqual([{ through: [], action: { kind: 'function', name: 'EDIT', parameters: '', rest: '' } }]);
  });

  it('puts the option back when the application cannot do it', async () => {
    const h = host();
    const screen = new FormScreen(menuForm(builtInMenu(h), { open: (name) => loadSubmenu(h, name), act: async () => { throw new Error('no'); } }), nav);
    screen.set('cmd', '3.99');
    await expect(screen.handle({ type: 'key', key: 'Enter' })).rejects.toThrow('no');
    expect(screen.get('cmd')).toBe('3.99');
  });
});

describe('a changed menu', () => {
  it('is found in the first folder that has one, and jumps follow it', async () => {
    const own = changed(DEFAULT, ["3,'PGM(UTILITY)'", "U,'PGM(UTILITY)'"], ["E,'CMD(%ROLODEX)'", "E,'CMD(%Report all 2026 (x) ; rm)'"]);
    const h = host({}, { 'isp@prim.panel': own }, { 'ISP@PRIM.panel': DEFAULT });
    const menu = await loadPrimaryMenu(h);
    expect(menu.message).toBeUndefined();
    expect((await jumpTo(menu, 'u.4', (n) => loadSubmenu(h, n))).action).toMatchObject({ kind: 'function', name: 'UTILITY', rest: '4' });
    expect((await follow(h, menu, '3.4')).action.kind).toBe('invalid');
    // Nothing of it is a shell command: the application gets a program name and its parameters.
    expect(await menu.choose('E')).toEqual({ kind: 'command', name: 'Report', parameters: 'all 2026 (x) ; rm', rest: '' });
  });

  it('=X works without an option X, and a typed X does not', async () => {
    const h = host({ 'ISP@PRIM': changed(DEFAULT, ['      X,EXIT\n', ''], ['%   X +EXIT          - Terminate ISPF using log and list defaults\n', '']) });
    const menu = await loadPrimaryMenu(h);
    expect(menu.message).toBeUndefined();
    expect(await menu.choose('X')).toMatchObject({ kind: 'invalid' });
    expect(await jumpTo(menu, 'x', (n) => loadSubmenu(h, n))).toEqual({ through: [], action: { kind: 'exit' } });
  });

  it('tells the file and the line of a selection that means nothing', async () => {
    const cases = ["'PGM(FORMAT)'", "'CMD(/bin/sh -c ls)'", "'ls -la'", "'WSCMD(ls)'", "'PGM(EDIT) CMD(X)'", "'CMD(X'", "'PANEL(../secret)'"];
    for (const zsel of cases) {
      const text = changed(DEFAULT, ["'PGM(EDIT)'", zsel]);
      const h = host({ 'ISP@PRIM': text });
      const action = await (await loadPrimaryMenu(h)).choose('2');
      expect(action, zsel).toMatchObject({ kind: 'invalid' });
      expect(action.kind === 'invalid' && action.message.long, zsel).toContain(`${join(h.dirs[0]!, 'ISP@PRIM')} line ${lineOf(text, `2,${zsel}`)}:`);
    }
  });

  it('allows NOCHECK, variables in parameters and lower-case text of the panel', async () => {
    const h = host({ 'ISP@PRIM': small('+text', "1,'PGM(BROWSE) NOCHECK SCRNAME(B)'\n2,'cmd(%calc &ZUSER) newappl(abc)'") });
    const menu = await loadPrimaryMenu(h);
    expect(await menu.choose('1.5')).toMatchObject({ kind: 'function', name: 'BROWSE', rest: '5' });
    expect(await menu.choose('2')).toMatchObject({ kind: 'command', name: 'calc', parameters: 'MOE' });
  });

  it('treats an option without a translation as invalid', async () => {
    const h = host({ 'ISP@PRIM': ")BODY\n%===>_ZCMD    +\n)PROC\n&ZSEL = TRANS(&ZCMD 1,'PGM(EDIT)')\n)END" });
    expect(await (await loadPrimaryMenu(h)).choose('2')).toMatchObject({ kind: 'invalid' });
  });

  it('stays with the message of )PROC, and shows the one of )INIT', async () => {
    const msg = "MENU001 'NOT TODAY' .ALARM=YES\n'Option &ZCMD is closed'\nMENU002 'WELCOME'\n'Hello'\n";
    const text = small('+text', "1,'PGM(EDIT)'", '.MSG = MENU002').replace("&ZSEL =", "IF (&ZCMD = 1)\n  .MSG = MENU001\n&ZSEL =");
    const h = host({ 'ISP@PRIM': text, 'msgs/MENU00.msg': msg });
    const menu = await loadPrimaryMenu(h);
    expect(menu.message).toMatchObject({ short: 'WELCOME' });
    expect(await menu.choose('1')).toMatchObject({ kind: 'none', message: { short: 'NOT TODAY', long: 'Option 1 is closed' } });
    expect(await menu.choose('2')).toMatchObject({ kind: 'invalid' });
  });
});

describe('submenus', () => {
  const PRIM = changed(DEFAULT, ["E,'CMD(%ROLODEX)'", "E,'PANEL(SUB)'"]);
  const SUB = small('%   1 +ONE   - First', "1,'PGM(EDIT)'\n2,'PANEL(DEEP)'\n3,'PANEL(NONE)'\n4,'PANEL(DEEP) OPT(1)'");
  const DEEP = small('%   1 +ONE   - First', "1,'CMD(%GO)'", '&ZPARENT = SUB');

  it('are opened, also by nested options and jumps', async () => {
    const h = host({ 'ISP@PRIM': PRIM, 'SUB.panel': SUB, deep: DEEP });
    const menu = await loadPrimaryMenu(h);
    const one = await follow(h, menu, 'e');
    expect([one.through.map((m) => m.name), one.action]).toEqual([['SUB'], { kind: 'none' }]);
    const two = await jumpTo(menu, 'E.2.1', (n) => loadSubmenu(h, n));
    expect([two.through.map((m) => m.name), two.action]).toEqual([['SUB', 'DEEP'], { kind: 'command', name: 'GO', parameters: '', rest: '' }]);
    expect((await follow(h, menu, 'E.4')).action).toMatchObject({ kind: 'command', name: 'GO' });
    const wrong = await follow(h, menu, 'E.2.9');
    expect([wrong.through.length, wrong.action.kind]).toEqual([2, 'invalid']);
    // A submenu that is missing leaves the user on the menu before it.
    const none = await follow(h, menu, 'E.3');
    expect([none.through.length, none.action]).toMatchObject([1, { kind: 'invalid', message: { short: 'Panel not found' } }]);
  });

  it('ask for an option, are not primary menus, and can name the next menu', async () => {
    const h = host({ SUB, DEEP, TOP: small('+x', "1,'PGM(EDIT)'", '&ZPRIM = YES'), SELF: small('+x', "1,'PGM(EDIT)'", '&ZPARENT = SELF') });
    const sub = await loadSubmenu(h, 'sub');
    expect(sub.primary).toBe(false);
    expect(await sub.choose('')).toMatchObject({ kind: 'none', message: { short: 'Enter an option' } });
    expect(await sub.end()).toBeUndefined();
    expect(await (await loadSubmenu(h, 'DEEP')).end()).toBe('SUB');
    expect(h.pools.shared.has('ZPARENT')).toBe(false);
    expect((await loadSubmenu(h, 'TOP')).primary).toBe(true);
    const self = await loadSubmenu(h, 'SELF');
    expect([self.primary, await self.end()]).toEqual([true, undefined]);
  });

  it('that select each other without end stop with a message', async () => {
    const h = host({ 'ISP@PRIM': PRIM, SUB: small('+x', "1,'PANEL(SUB) OPT(1)'") });
    expect((await follow(h, await loadPrimaryMenu(h), 'E.1')).action).toMatchObject({ kind: 'invalid', message: { short: 'Menus without end' } });
  });
});

describe('a broken panel', () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["2,'PGM(EDIT)'", "2 'PGM(EDIT)'", "2 'PGM(EDIT)'"],
    ["2,'PGM(EDIT)'", "2,'PGM(EDIT)", "2,'PGM(EDIT)"],
    ['  &ZPRIM = YES ', '  &ZPRIM ? YES ', '&ZPRIM ? YES'],
    [')PROC\n', ')PORC\n', ')PORC'],
    ['  &ZSEL = TRANS', '  &ZSOL = TRANS', ')PROC'],
    ['===>_ZCMD ', '===> ZCMD ', ')BODY EXPAND'],
    ['===>_ZCMD ', '===>_ ZCMD', '===>_ ZCMD'],
    ['  &ZPRIM = YES ', '  .MSG = NONE001 ', 'NONE001'],
    [')ATTR DEFAULT(%+_)', ')ATTR DEFAULT(%+_)\n # TYPE(TEXT) COLOR(GRAY)', 'COLOR(GRAY)'],
  ];
  it.each(cases)('%s changed to %s gives the built-in menu and tells the line', async (from, to, where) => {
    const text = changed(DEFAULT, [from, to]);
    const h = host({ 'ISP@PRIM.panel': text });
    const menu = await loadPrimaryMenu(h);
    const line = lineOf(text, where);
    expect(menu.message).toMatchObject({ short: `ISP@PRIM error line ${line}`, severity: 'error' });
    expect(menu.message?.long).toContain(`${join(h.dirs[0]!, 'ISP@PRIM.panel')} line ${line}: `);
    expect(menu.message?.long).toContain('built-in menu');
    expect(await menu.choose('2')).toMatchObject({ kind: 'function', name: 'EDIT' });
    expect(await jumpTo(menu, 'X', (n) => loadSubmenu(h, n))).toMatchObject({ action: { kind: 'exit' } });
  });

  it('counts lines also after comments at the top of the file', async () => {
    const text = `/* My own menu */\n\n${changed(DEFAULT, ['  &ZPRIM = YES ', '  &ZPRIM ? YES '])}`;
    const menu = await loadPrimaryMenu(host({ 'ISP@PRIM': text }));
    expect(menu.message?.short).toBe(`ISP@PRIM error line ${lineOf(text, '&ZPRIM ? YES')}`);
    expect((await loadPrimaryMenu(host({ 'ISP@PRIM': `/* My own menu */\n${DEFAULT}` }))).message).toBeUndefined();
  });

  it('that fails only when it runs says so, with its line', async () => {
    const text = changed(DEFAULT, [')PROC\n', ')PROC\n  IF (&ZCMD = 2)\n    GOTO NOWHERE\n']);
    const menu = await loadPrimaryMenu(host({ 'ISP@PRIM': text }));
    expect(menu.message).toBeUndefined();
    expect(await menu.choose('2')).toMatchObject({ kind: 'broken', message: { short: `ISP@PRIM error line ${lineOf(text, 'GOTO NOWHERE')}` } });
    expect(await menu.choose('1')).toMatchObject({ kind: 'function', name: 'BROWSE' });
  });

  it('as a submenu keeps the menu before it', async () => {
    const h = host({ 'ISP@PRIM': changed(DEFAULT, ["E,'CMD(%ROLODEX)'", "E,'PANEL(SUB)'"]), SUB: ')BODY\n%===>_ZCMD   +\n)END' });
    const { through, action } = await follow(h, await loadPrimaryMenu(h), 'E');
    expect([through.length, action.kind]).toEqual([0, 'invalid']);
    expect(action.kind === 'invalid' && action.message.short).toMatch(/^SUB error line \d+$/);
  });

  it('that cannot be read is not used', async () => {
    const h = host({});
    mkdirSync(join(h.dirs[0]!, 'ISP@PRIM'));
    const menu = await loadPrimaryMenu(h);
    expect(menu.message).toMatchObject({ short: 'ISP@PRIM not readable' });
    expect(menu.message?.long).toContain('is not a file');
    expect(await menu.choose('1')).toMatchObject({ name: 'BROWSE' });
  });
});

describe('files that are no menus', () => {
  const load = async (content: string | Buffer): Promise<SelectionMenu> => loadPrimaryMenu(host({ 'ISP@PRIM': content }));

  it('takes a byte order mark and UTF-8, and refuses other encodings', async () => {
    const own = changed(DEFAULT, ['+BROWSE        - Display source data', '+DURCHSEHEN    - Überblick 漢字 data ']);
    const good = await load(`\ufeff${own}`);
    expect(good.message).toBeUndefined();
    expect(JSON.stringify(good.draw().rows)).toContain('Überblick 漢字');
    const latin = await load(Buffer.from(own.replace('漢字', ''), 'latin1'));
    expect(latin.message?.long).toMatch(/ISP@PRIM is not UTF-8\. The built-in menu/);
    expect(await latin.choose('1')).toMatchObject({ name: 'BROWSE' });
  });

  it('refuses huge files, long lines and too many rows', async () => {
    expect((await load(DEFAULT + 'x'.repeat(1_000_001))).message?.long).toContain('more than 1 MB');
    expect((await load(changed(DEFAULT, [')INIT\n', `${'+row\n'.repeat(150_000)})INIT\n`]))).message?.long).toContain('more than 1000 rows');
    const long = changed(DEFAULT, ['&ZPRIM = YES', `&ZPRIM = YES ${' '.repeat(2000)}`]);
    expect((await load(long)).message?.short).toBe(`ISP@PRIM error line ${lineOf(long, '&ZPRIM = YES')}`);
  });

  it.skipIf(process.platform === 'win32')('never waits for a pipe', async () => {
    const h = host({});
    execFileSync('mkfifo', [join(h.dirs[0]!, 'ISP@PRIM')]);
    const menu = await loadPrimaryMenu(h);
    expect(menu.message?.long).toContain('is not a file');
  });

  it('gives up after a time, and passes other results on', async () => {
    let stopped = false;
    const never = withinTime('MENU', (signal) => new Promise<void>(() => { signal.addEventListener('abort', () => { stopped = true; }); }), 20);
    await expect(never).rejects.toMatchObject({ short: 'MENU not loaded' });
    expect(stopped).toBe(true);
    expect(await withinTime('MENU', async () => 5, 20)).toBe(5);
    await expect(withinTime('MENU', async () => { throw new Error('no'); }, 20)).rejects.toThrow('no');
  });
});

describe('fields and texts of a user menu', () => {
  it('a field in the row of the option keeps its value and never gets the cursor', async () => {
    const h = host({ 'ISP@PRIM': ")BODY\n%MENU\n%OPTION ===>_ZCMD         +SCROLL ===>_AMT +\n%  1 +ONE  - First\n)INIT\n&AMT = PAGE\n.CURSOR = AMT\n)PROC\n&ZSEL = TRANS(TRUNC(&ZCMD,'.') 1,'CMD(%A &AMT)' *,'?')\n)END" });
    const menu = await loadPrimaryMenu(h);
    expect([menu.message, menu.inputs.length, menu.focus]).toEqual([undefined, 0, 'cmd']);
    const { screen, acted } = form(h, menu);
    await enter(screen, '1');
    expect(acted[0]?.action).toMatchObject({ kind: 'command', parameters: 'PAGE' });
  });

  it('a period is part of the option when the panel does not cut it there', async () => {
    const h = host({ 'ISP@PRIM': ")BODY\n%===>_ZCMD    +\n)PROC\n&ZSEL = TRANS(&ZCMD 1.5,'CMD(%X)' *,'?')\n)END" });
    const menu = await loadPrimaryMenu(h);
    expect(await menu.choose('1.5')).toEqual({ kind: 'command', name: 'X', parameters: '', rest: '' });
    expect(await menu.choose('1')).toMatchObject({ kind: 'invalid' });
  });

  /** From here on the changes of formlayout.ts and screen.ts are needed. */
  it('a short field takes no more characters than it has', async () => {
    const h = host({ 'ISP@PRIM': small('+A :_AA+B :_B+', "1,'PGM(EDIT)'") });
    const menu = await loadPrimaryMenu(h);
    const { screen } = form(h, menu);
    const [a, b] = menu.inputs.map((f) => `v${f.index}`);
    for (const [id, typed, value] of [[a!, 'xy', 'xy'], [a!, 'xyz', ''], [b!, 'x', 'x'], [b!, '漢', '']] as const) {
      screen.set(id, '');
      screen.focus(id);
      await screen.handle({ type: 'text', text: typed });
      expect(screen.get(id), `${id} ${typed}`).toBe(value);
    }
    const input = screen.render(24, 80).lines.slice(2).flat().filter((run) => run.input).map((run) => textColumns(run.text));
    expect(input).toEqual([2, 1]);
  });

  it('keeps the colors of the panel', async () => {
    const text = `)ATTR\n @ TYPE(TEXT) COLOR(YELLOW)\n # TYPE(TEXT) COLOR(GREEN)\n${small('@  1 #ONE  - First\n+Press@red: now#to go', "1,'PGM(EDIT)'")}`;
    const h = host({ 'ISP@PRIM': text });
    const runs = form(h, await loadPrimaryMenu(h)).screen.render(24, 80).lines.flat();
    const colorOf = (part: string): string | undefined => runs.find((r) => r.text.includes(part))?.fg;
    expect(['1', 'ONE', 'First', 'red: now', 'to go', 'Press'].map(colorOf)).toEqual(['yellow', 'green', 'green', 'yellow', 'green', 'blue']);
  });

  it.each([
    ['long information at the right', [{ option: '1', name: 'ONE', text: 'A text that needs very much room in its row', aside: 'FOLDER - /a/rather/long/path' }, { option: '2', name: 'TWO', text: 'Short', aside: 'TIME - 10:20' }]],
    ['information wider than half of the window', [{ option: '1', name: 'ONE', text: 'First', aside: 'x'.repeat(70) }]],
    ['a very long name', [{ option: '1', name: 'N'.repeat(75), text: 'The text of it', aside: 'TIME - 10:20' }, { option: '2', name: 'TWO', text: 'Second' }]],
    ['wide characters', [{ option: '1', name: '漢字漢字漢字', text: '漢字 '.repeat(12).trim(), aside: '時間 - 10:20' }]],
  ])('nothing overlaps or is lost: %s', (_name, menu) => {
    for (let cols = 40; cols <= 180; cols++) {
      const { texts } = layoutForm([' [[OPTION  ===>]] «cmd______________________________»', ...menu], 100, cols);
      for (const t of texts) {
        expect(t.col + textColumns(t.text), `${cols}: ${t.text}`).toBeLessThanOrEqual(cols);
        for (const u of texts) if (u !== t && u.row === t.row && u.col >= t.col) expect(t.col + textColumns(t.text), `${cols}: ${t.text}|${u.text}`).toBeLessThanOrEqual(u.col);
      }
      const all = texts.map((t) => t.text).join('').replace(/\s/g, '');
      for (const { text } of menu) expect(all, `${cols}`).toContain(text.replace(/\s/g, ''));
    }
  });
});

describe('files of the program', () => {
  it('are found by name, without regard to case', async () => {
    expect(findBuiltIn('programs', 'rolodex')).toMatchObject({ title: 'rolodex.clist (built-in)', path: 'examples/rolodex/rolodex.clist' });
    expect(findBuiltIn('panels', 'ROLOLIST')?.text).toContain(')BODY');
    expect(findBuiltIn('programs', '../rolodex')).toBeUndefined();
    expect(builtInMessage('rolo001')).toMatchObject({ id: 'ROLO001' });
    expect(builtInMessage('NONE001')).toBeUndefined();
  });

  it('give way to a panel of the user with the same name', async () => {
    const h = host({ 'rolodel.panel': small('+Mine', "1,'PGM(EDIT)'") });
    expect((await loadSubmenu(h, 'ROLODEL')).draw().title).toBe('SMALL MENU');
    // The one of the program is no menu, and the message tells that it is built in.
    await expect(loadSubmenu(host({}), 'ROLODEL')).rejects.toMatchObject({ long: expect.stringContaining('rolodel.panel (built-in) line') as string });
  });
});

describe('the title row', () => {
  const TITLE = 'ISPF/PDF PRIMARY OPTION MENU';
  const row = (cols: number, title = TITLE, message?: string, sign = ''): string => {
    const g = new Grid(4, cols);
    drawTitle(g, title, message ? note(message) : undefined, sign, COPYRIGHT);
    return frameText(g.frame({ row: 1, col: 0 }, ''))[0]!;
  };

  it('has the text only where the whole title has room beside it', () => {
    for (const cols of [40, 54]) expect([row(cols).includes(TITLE), row(cols).includes('moshix')], `${cols}`).toEqual([true, false]);
    for (const cols of [55, 56, 57, 80, 180]) {
      expect(row(cols), `${cols}`).toContain(` ${TITLE} `);
      expect(row(cols).endsWith(` ${COPYRIGHT}`), `${cols}`).toBe(true);
      expect(row(cols)).toHaveLength(cols);
    }
  });

  it('leaves the title in the middle where it can stay', () => {
    const g = new Grid(4, 80);
    drawTitle(g, TITLE, undefined);
    expect(row(80).indexOf(TITLE)).toBe(frameText(g.frame({ row: 1, col: 0 }, ''))[0]!.indexOf(TITLE));
  });

  it('shows a message or MORE instead, in every width', () => {
    for (const cols of [40, 54, 55, 56, 57, 80, 180]) {
      expect(row(cols, TITLE, 'Saved')).toContain('SAVED');
      expect(row(cols, TITLE, 'Saved')).not.toContain('moshix');
      expect(row(cols, TITLE, undefined, ' MORE:  + ')).toContain('MORE:');
      expect(row(cols, TITLE, undefined, ' MORE:  + ')).not.toContain('moshix');
    }
  });

  it('counts wide characters by their columns', () => {
    const title = '漢'.repeat(14);
    expect([54, 55].map((cols) => row(cols, title).includes('moshix'))).toEqual([false, true]);
    expect(row(55, title)).toContain(title);
  });
});

describe('the copyright text', () => {
  it('has exactly these signs', () => expect(COPYRIGHT).toBe('(c) by moshix 2026'));

  it('is there on the first three visits and gone on the fourth', () => {
    const visits = new CopyrightVisits();
    const [screen, menu] = [{}, {}];
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) {
      visits.observe(screen, menu);
      seen.push(visits.textFor(menu));
      visits.observe(screen, undefined);
    }
    expect(seen).toEqual([COPYRIGHT, COPYRIGHT, COPYRIGHT, undefined, undefined]);
  });

  it('does not count drawing again, and stays for the whole visit', () => {
    const visits = new CopyrightVisits();
    const [screen, menu] = [{}, {}];
    expect(visits.textFor(menu)).toBeUndefined();
    for (let i = 0; i < 20; i++) { visits.observe(screen, menu); expect(visits.textFor(menu)).toBe(COPYRIGHT); }
    // A jump from the menu to the menu brings a new one: visits two, three and four.
    const next = [{}, {}, {}].map((m) => { visits.observe(screen, m); return visits.textFor(m); });
    expect(next).toEqual([COPYRIGHT, COPYRIGHT, undefined]);
  });

  it('counts two split screens together, and SWAP between them not at all', () => {
    const visits = new CopyrightVisits();
    const [upper, lower, one, two] = [{}, {}, {}, {}];
    visits.observe(upper, one);
    visits.observe(lower, two);
    for (let i = 0; i < 5; i++) { visits.observe(upper, one); visits.observe(lower, two); }
    visits.observe(upper, undefined);
    visits.observe(upper, one);
    visits.observe(lower, undefined);
    visits.observe(lower, two);
    // The third visit goes on in one screen while the fourth one is in the other.
    expect([visits.textFor(one), visits.textFor(two)]).toEqual([COPYRIGHT, undefined]);
  });

  it('goes on when the built-in menu replaces one that failed', () => {
    const visits = new CopyrightVisits();
    const [screen, own, builtIn] = [{}, {}, {}];
    visits.observe(screen, own);
    visits.replace(screen, own, builtIn);
    visits.observe(screen, builtIn);
    expect(visits.textFor(builtIn)).toBe(COPYRIGHT);
    const more = [{}, {}, {}].map((m) => { visits.observe(screen, m); return visits.textFor(m); });
    expect(more).toEqual([COPYRIGHT, COPYRIGHT, undefined]);
  });
});
