import {
  CommandError, clusterEnd, clusterStart, commandText, destinationIndex, executePrimary, numberFormat, overlay, resolveLine, ruler,
  type EditLine, type EditSession, type LineKind,
} from '@ispf/core';
import type { HostCommand, HostResult } from './engine.ts';
import { readFile } from 'node:fs/promises';
import { findDialogFile, findMessage, showMessage, variableNames } from './messages.ts';
import { DialogVariables, PanelError, PanelRun, parsePanel } from './panel.ts';

/** Variables shared between macros (VPUT) and kept between sessions (VPUT ... PROFILE). */
export interface VariablePools {
  readonly shared: Map<string, string>;
  readonly profile: Map<string, string>;
  saveProfile(): void;
}

/** Where ADDPOP puts the pop-up windows of the following displays: offsets from the default place. */
export interface PopupPlace {
  readonly row: number;
  readonly col: number;
}
export interface DialogResult {
  /** 0 after Enter, 8 after END, 20 after an error in the panel. */
  readonly rc: number;
  readonly error?: string;
}
/** What the application gives macros for ISPEXEC DISPLAY. */
export interface DialogHost {
  /** Folders with panel definitions; each one's msgs folder has the message definitions. */
  panelFolders(): readonly string[];
  /** Shows a panel until the user is done with it. */
  display(run: PanelRun, popup: PopupPlace | undefined): Promise<DialogResult>;
}
const PANEL_EXTENSIONS = ['', '.pnl', '.panel', '.txt'];

/** Stops a macro after a severe error, as ISPF does unless CONTROL ERRORS RETURN is set. */
export class MacroAbort extends Error {}

type Values = readonly (string | undefined)[];
const pad = (n: number, width = 6): string => String(n).padStart(width, '0');
const onOff = (b: boolean): string => (b ? 'ON' : 'OFF');
const KINDS: Readonly<Record<string, LineKind>> = { DATALINE: 'data', NOTELINE: 'note', MSGLINE: 'msg', INFOLINE: 'info' };
/** Settings that a macro may assign with the syntax KEY = value, by running the command KEY value. */
const COMMAND_KEYS = new Set(['CAPS', 'HEX', 'NULLS', 'TABS', 'RECOVERY', 'AUTOSAVE', 'BOUNDS', 'HILITE', 'SHOWBLOCKS', 'PROFILE', 'IMACRO', 'NUMBER', 'AUTONUM']);
const FIXED: Readonly<Record<string, Values>> = {
  STATS: ['OFF'], PACK: ['OFF'], AUTOLIST: ['OFF', 'NOPRINT'], NOTES: ['ON'],
  RMACRO: ['NONE'], SETUNDO: ['STORAGE'], VERSION: ['01'], LEVEL: ['00'], SCAN: ['ON'], SAVE_LENGTH: ['0'], BLKSIZE: ['00000'],
};

/** KEY(value) operands of a service, with their keys in upper case. */
function keywordsOf(text: string): Map<string, string> {
  return new Map([...text.matchAll(/(\w+)\s*\(\s*([^)]*?)\s*\)/g)].map((m) => [m[1]!.toUpperCase(), m[2] ?? '']));
}

/** One running macro: interprets its ISREDIT and ISPEXEC commands against the session. */
export class MacroContext {
  private started = false;
  private processed = false;
  private returnErrors = false;
  private rangeCommand = '';
  private flowCount = 0;
  /** The panel of the last DISPLAY, which DISPLAY without PANEL shows again. */
  private lastPanel = '';
  /** Pop-up windows of ADDPOP; the last one is used. */
  private readonly popups: PopupPlace[] = [];
  /** CONTROL NONDISPL: the next display is not shown, and ENTER or END is taken as the answer. */
  private nondisplay: 'ENTER' | 'END' | undefined;
  /** Set by SETMSG and shown when the macro ends. */
  message: { short: string; long: string; alarm: boolean } | undefined;

  constructor(
    private readonly s: EditSession,
    private readonly level: number,
    private readonly args: string,
    private readonly typedCommand: string,
    private readonly pools: VariablePools,
    private readonly dialog?: DialogHost,
  ) {}

  async execute(c: HostCommand): Promise<HostResult> {
    let env = c.environment.toUpperCase();
    let text = c.text.trim();
    // "ISREDIT ..." also works as a command of the default environment and of ISPEXEC.
    const prefix = /^(ISREDIT|ISPEXEC)\s+/i.exec(text);
    if (prefix && env !== 'ISREDIT') {
      env = prefix[1]!.toUpperCase();
      text = text.slice(prefix[0].length);
    }
    const set = new Map<string, string>();
    let rc: number;
    const processing = env === 'ISREDIT' && /^PROCESS\b/i.test(text);
    try {
      if (env === 'ISREDIT') rc = await this.isredit(text, c, set);
      else if (env === 'ISPEXEC') rc = await this.ispexec(text, c, set);
      else rc = -3;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      rc = e.rc;
      this.s.setMessage(e.short, e.long, 'error');
    }
    if (rc >= 8) {
      set.set('ZERRSM', this.s.message?.short ?? '');
      set.set('ZERRLM', this.s.message?.long ?? '');
    }
    // For PROCESS, 12 only says that no range and no destination were typed.
    if (rc >= 12 && !this.returnErrors && !(processing && rc === 12)) throw new MacroAbort(`${this.s.message?.long || this.s.message?.short || 'Severe error'} (RC ${rc} from "${text.slice(0, 60)}")`);
    return { rc, set };
  }

  // ------------------------------------------------------------- ISREDIT

  private async isredit(text: string, c: HostCommand, set: Map<string, string>): Promise<number> {
    const verb = /^\w+/.exec(text)?.[0].toUpperCase() ?? '';
    const rest = text.slice(verb.length).trim();
    if (verb === 'MACRO') return this.macro(rest, set);
    if (!this.started) throw new CommandError('Missing MACRO command', 'ISREDIT MACRO must be the first edit command of a macro', 28);
    if (verb === 'PROCESS') return this.process(rest);

    const query = /^\(\s*(\w*)\s*(?:,\s*(\w*)\s*)?\)\s*=\s*(\w+)\s*([^]*)$/.exec(text);
    if (query) {
      const { values, rc } = this.query(query[3]!.toUpperCase(), query[4]!.trim());
      [query[1], query[2]].forEach((name, i) => { if (name) set.set(name.toUpperCase(), values[i] ?? ''); });
      return rc;
    }
    const assign = /^(\w+)\s*([.\w]*)\s*=\s*([^]*)$/.exec(text);
    if (assign && (COMMAND_KEYS.has(verb) || verb in FIXED || ['LINE', 'LINE_AFTER', 'LINE_BEFORE', 'CURSOR', 'LABEL', 'XSTATUS', 'MASKLINE', 'TABSLINE', 'USER_STATE', 'DATA_CHANGED', 'DISPLAY_COLS'].includes(verb))) {
      return this.assign(verb, assign[2] ?? '', assign[3] ?? '', c);
    }
    // Line commands that the user typed are for the lines on the screen, so they run before the first change.
    if (['INSERT', 'SHIFT', 'TFLOW', 'TSPLIT'].includes(verb)) this.needProcess();
    switch (verb) {
      case 'INSERT': {
        const [ref = '', count = '1'] = rest.split(/\s+/);
        const i = this.line(ref);
        this.s.store.splice(i + 1, 0, Array.from({ length: Number(count) || 1 }, () => this.s.store.make(this.s.profile.maskLine, 'insert')));
        this.s.insertedLines = true;
        return 0;
      }
      case 'SHIFT': {
        const m = /^([()<>])\s*(\S+)(?:\s+(\d+))?$/.exec(rest);
        if (!m) throw new CommandError('Invalid SHIFT', 'Use SHIFT ( ) < or > with a line and an optional number of columns', 20);
        const n = Number(m[3] ?? 2) * (m[1] === '(' || m[1] === '<' ? -1 : 1);
        const i = this.line(m[2]!);
        if (m[1] === '(' || m[1] === ')') { this.s.shiftColumns(i, n); return 0; }
        return this.s.shiftData(i, n) ? 0 : 8;
      }
      case 'TFLOW': {
        const [ref = '', col] = rest.split(/\s+/);
        this.flowCount = this.s.textFlow(this.line(ref), col ? Number(col) : undefined);
        return 0;
      }
      case 'TSPLIT': {
        const [ref, col] = rest ? rest.split(/\s+/) : [];
        this.s.textSplit(ref ? this.line(ref) : this.line('.ZCSR'), col ? Number(col) - 1 : this.s.cursor.zone === 'text' ? this.s.cursor.col : 0, 0);
        return 0;
      }
      case 'MEND': return 0;
    }
    this.needProcess();
    return executePrimary(this.s, text);
  }

  private macro(rest: string, set: Map<string, string>): number {
    if (this.started) throw new CommandError('Duplicate MACRO command', 'MACRO can be used only once in a macro', 28);
    this.started = true;
    const m = /^(?:\(([^)]*)\))?\s*(\w*)$/.exec(rest);
    const option = m?.[2]?.toUpperCase() ?? '';
    if (!m || !['', 'PROCESS', 'NOPROCESS'].includes(option)) throw new CommandError('Invalid MACRO command', 'Use MACRO (variables) PROCESS or NOPROCESS', 28);
    if (option !== 'NOPROCESS') this.needProcess();
    const names = (m[1] ?? '').split(/[\s,]+/).filter(Boolean);
    set.set('ZEDITCMD', this.typedCommand);
    let left = this.args.trim();
    if (!names.length && left) {
      this.s.setMessage('Invalid parameters', 'This macro does not accept parameters', 'error');
      return 8;
    }
    names.forEach((name, i) => {
      if (i === names.length - 1) { set.set(name.toUpperCase(), left); return; }
      const word = /^(?:'([^']*)'|"([^"]*)"|([^\s,]+))[\s,]*/.exec(left);
      set.set(name.toUpperCase(), word?.[1] ?? word?.[2] ?? word?.[3] ?? '');
      left = left.slice(word?.[0].length ?? 0);
    });
    return 0;
  }

  /** Runs the line commands that the user typed, once, before the macro works with the data. */
  private needProcess(): void {
    if (this.processed) return;
    this.processed = true;
    this.s.processTyped();
  }

  /** PROCESS DEST RANGE: turns the line commands the user typed into labels. */
  private process(rest: string): number {
    const words = rest.toUpperCase().split(/\s+/).filter(Boolean);
    const { s } = this;
    let missing = 0;
    const entries = [...s.lineCommands].map(([id, raw]) => {
      const m = /^(\D+)(\d*)$/.exec(commandText(raw));
      return { id, name: m?.[1] ?? '', n: m?.[2] ? Number(m[2]) : 1, index: id < 0 ? (id === -1 ? -1 : s.store.length) : s.store.indexOf(id) };
    }).sort((a, b) => a.index - b.index);
    const take = (id: number): void => { s.lineCommands.delete(id); s.marks = {}; };

    if (words.includes('DEST')) {
      const d = entries.find((e) => e.name === 'A' || e.name === 'B');
      // .ZDEST is the line before the insertion point; it is line 0 at the top.
      const before = d ? destinationIndex(s, d.id, d.name === 'A') - 1 : s.store.length - 1;
      s.macroLabels.set('.ZDEST', s.store.at(before)?.id ?? 0);
      if (d) take(d.id);
      else missing += 8;
    }
    const r = words.indexOf('RANGE');
    if (r >= 0) {
      const wanted = words.slice(r + 1, r + 3).filter((w) => w !== 'DEST');
      const doubled = (w: string): string => w + w.slice(-1);
      const hit = entries.filter((e) => wanted.some((w) => e.name === w || e.name === doubled(w)));
      const first = hit[0];
      if (!first) {
        this.rangeCommand = '';
        s.macroLabels.set('.ZFRANGE', s.store.at(s.store.dataAt(1))?.id ?? 0);
        s.macroLabels.set('.ZLRANGE', s.store.at(s.store.dataAt(s.store.dataCount))?.id ?? 0);
        missing += 4;
      } else {
        this.rangeCommand = wanted.find((w) => first.name === w || first.name === doubled(w)) ?? '';
        const block = first.name !== this.rangeCommand;
        const last = hit[1];
        if (hit.length > (block ? 2 : 1) || (block && last?.name !== first.name)) throw new CommandError('Incomplete line command', 'The line commands for this macro are incomplete or conflict', 16);
        const start = first.index;
        const line = s.store.at(start);
        let end = block ? last!.index : start + first.n - 1;
        if (s.store.at(end)?.excluded && (block || (line?.excluded && first.n === 1))) end = s.excludedRun(end)[1];
        end = Math.min(end, s.store.length - 1);
        s.macroLabels.set('.ZFRANGE', line?.id ?? 0);
        s.macroLabels.set('.ZLRANGE', s.store.at(end)?.id ?? 0);
        for (const h of hit) take(h.id);
      }
    }
    // The remaining line commands run now; the labels above follow their lines.
    this.needProcess();
    return missing;
  }

  private line(ref: string): number {
    const i = resolveLine(this.s, ref);
    if (i < 0) throw new CommandError('Invalid line', `Line or label ${ref || '(none)'} does not exist`, 12);
    return i;
  }

  private numberOf(index: number): number {
    return index < 0 ? 0 : this.s.store.numberAt(index);
  }

  private query(key: string, operand: string): { values: Values; rc: number } {
    const { s } = this;
    const p = s.profile;
    const ok = (...values: (string | undefined)[]): { values: Values; rc: number } => ({ values, rc: 0 });
    const counts = (c: readonly [number, number]): { values: Values; rc: number } => ok(pad(c[0], 8), pad(c[1], 8));
    const fixed = FIXED[key];
    if (fixed) return ok(...fixed);
    switch (key) {
      case 'LINE': return ok(s.store.at(this.line(operand))?.text ?? '');
      case 'LINENUM': { const i = resolveLine(s, operand); return i < 0 ? { values: [pad(0)], rc: 8 } : ok(pad(this.numberOf(i))); }
      case 'CURSOR': {
        const at = s.cursorIndex();
        const i = at >= 0 ? at : s.firstDisplayedData();
        return ok(pad(this.numberOf(i)), pad(s.cursor.zone === 'text' ? s.cursor.col + 1 : 0, 3));
      }
      case 'LABEL': { const l = s.labelOf(s.store.at(this.line(operand))); return l ? ok(l.name, pad(l.level, 3)) : { values: ['', '000'], rc: 4 }; }
      case 'XSTATUS': return ok(s.store.at(this.line(operand))?.excluded ? 'X' : 'NX');
      case 'LINE_STATUS': {
        // Position 1 is an original line; position 8 says that the data was changed.
        const l = s.store.at(this.line(operand));
        const flags = new Array<string>(32).fill('0');
        if (l?.eol !== undefined) flags[0] = '1';
        if (l?.flag === 'CHG') flags[7] = '1';
        return ok(flags.join(''));
      }
      case 'FIND_COUNTS': return counts(s.findCounts);
      case 'CHANGE_COUNTS': return counts(s.changeCounts);
      case 'EXCLUDE_COUNTS': return counts(s.excludeCounts);
      case 'SEEK_COUNTS': return counts(s.seekCounts);
      case 'FLOW_COUNTS': return ok(pad(this.flowCount, 8), pad(this.flowCount, 8));
      case 'DATASET': return ok(s.name.replace(/\(.*\)$/, ''));
      case 'MEMBER': return ok(/\((.*)\)$/.exec(s.name)?.[1] ?? '');
      case 'DATA_CHANGED': return ok(s.isDirty() ? 'YES' : 'NO');
      case 'DATA_WIDTH': case 'LRECL': return ok(pad(p.lrecl || Math.max(255, s.store.lines.reduce((m, l) => Math.max(m, l.text.length), 0)), 3));
      case 'RECFM': return ok(p.lrecl ? 'F' : 'V');
      case 'DISPLAY_COLS': return ok(pad(s.left + 1, 3), pad(s.left + s.textWidth, 3));
      case 'DISPLAY_LINES': {
        const first = s.firstDisplayedData();
        let last = first;
        for (let i = 0, at = Math.max(0, s.top); i < s.dataRows && at < s.store.length; i++, at = s.step(at, 1)) last = at;
        return ok(pad(this.numberOf(first)), pad(this.numberOf(last)));
      }
      case 'MACRO_LEVEL': return ok(pad(this.level, 3));
      case 'SESSION': return ok(s.readOnly ? 'VIEW' : 'EDIT', '');
      case 'RANGE_CMD': return this.rangeCommand ? ok(this.rangeCommand) : { values: [''], rc: 4 };
      case 'CAPS': case 'HEX': case 'NULLS': case 'TABS': case 'RECOVERY':
        return ok(onOff(p[key.toLowerCase() as 'caps' | 'hex' | 'nulls' | 'tabs' | 'recovery']), key === 'NULLS' || key === 'TABS' ? 'STD' : '');
      case 'AUTOSAVE': return ok(onOff(p.autosave), p.autosavePrompt ? 'PROMPT' : 'NOPROMPT');
      case 'BOUNDS': return ok(pad(p.left, 3), pad(p.right || p.lrecl || 255, 3));
      case 'IMACRO': return ok(p.imacro || 'NONE');
      case 'HILITE': return ok(onOff(p.hilite !== 'OFF'), s.language);
      case 'SHOWBLOCKS': return ok(onOff(p.showBlocks));
      // The second value tells the fields also while number mode is off, so that a macro can restore it.
      case 'NUMBER': {
        const format = p.numberFormat ?? numberFormat(s);
        return ok(onOff(p.number), `${format.includes('STD') ? 'STD' : 'NOSTD'} ${format.includes('COBOL') ? 'COBOL' : 'NOCOBOL'} ${p.numberDisplay ? 'DISPLAY' : 'NODISPL'}`);
      }
      case 'AUTONUM': return ok(onOff(p.autonum));
      case 'PROFILE': return ok(p.name, p.locked ? 'LOCK' : 'UNLOCK');
      case 'MASKLINE': return ok(p.maskLine);
      case 'TABSLINE': return ok(p.tabsLine);
      case 'USER_STATE': return ok(JSON.stringify({ profile: p, find: s.find, cursor: s.cursor, top: s.store.at(s.top)?.id ?? s.top, left: s.left }));
      default: throw new CommandError('Invalid keyword', `${key} is not an edit assignment keyword`, 20);
    }
  }

  private async assign(key: string, ref: string, raw: string, c: HostCommand): Promise<number> {
    const { s } = this;
    this.needProcess();
    if (key in FIXED) return 0;
    if (COMMAND_KEYS.has(key)) return executePrimary(s, `${key} ${await this.scalar(raw, c)}`);
    switch (key) {
      case 'LINE': {
        if (s.readOnly) throw new CommandError('Read only', 'Data cannot be changed in browse', 12);
        const i = this.line(ref);
        const value = await this.data(raw, c);
        const { lrecl } = s.profile;
        s.store.update(i, { text: lrecl ? value.slice(0, clusterStart(value, lrecl)) : value, kind: 'data', flag: 'CHG' });
        return lrecl && value.trimEnd().length > lrecl ? 4 : 0;
      }
      case 'LINE_AFTER': case 'LINE_BEFORE': {
        const m = /^(DATALINE|NOTELINE|MSGLINE|INFOLINE)\b\s*([^]*)$/i.exec(raw);
        const kind = KINDS[m?.[1]?.toUpperCase() ?? 'DATALINE'] ?? 'data';
        if (kind === 'data' && s.readOnly) throw new CommandError('Read only', 'Data cannot be changed in browse', 12);
        const top = key === 'LINE_AFTER' && (ref === '0' || ref === '000000' || (ref.toUpperCase() === '.ZDEST' && resolveLine(s, ref) < 0) || (!s.store.dataCount && /^\.ZL(AST)?$/i.test(ref)));
        const i = top ? -1 : this.line(ref);
        const value = await this.data(m ? m[2]! : raw, c);
        // Insert lines that the user has not typed on are not data.
        s.store.splice(key === 'LINE_AFTER' ? i + 1 : i, 0, [s.store.make(kind === 'data' ? value : value.slice(0, kind === 'info' ? undefined : clusterStart(value, 72)), kind)]);
        return 0;
      }
      case 'CURSOR': {
        const [l = '', col = '0'] = (await this.scalar(raw, c)).split(/[\s,]+/);
        const i = this.line(l);
        const n = Number(col);
        const line = s.store.at(i);
        if (n > 0) s.show(i, n - 1);
        else if (line) { if (!s.isVisible(i)) s.show(i, 0); s.cursor = { zone: 'lc', id: line.id, col: 0 }; }
        return 0;
      }
      case 'LABEL': {
        const [name = '', level = String(this.level)] = (await this.scalar(raw, c)).toUpperCase().split(/\s+/);
        if (!name) {
          const here = s.labelOf(s.store.at(this.line(ref)));
          if (here) s.removeLabel(here.name, here.level);
          return 0;
        }
        if (!/^\.[A-Z]{1,8}$/.test(name) || name.startsWith('.Z')) throw new CommandError('Invalid label', `${name} is not a valid label`, 12);
        const i = this.line(ref);
        const at = Math.min(this.level, Number(level) || 0);
        const old = s.store.lines.findIndex((l) => l.labels?.some((x) => x.name === name && x.level === at));
        s.setLabel(i, name, at);
        return old >= 0 && old !== i ? 8 : 0;
      }
      case 'XSTATUS': s.store.update(this.line(ref), { excluded: (await this.scalar(raw, c)).toUpperCase() === 'X' }); return 0;
      case 'MASKLINE': s.profile.maskLine = (await this.data(raw, c)).trimEnd(); return 0;
      case 'TABSLINE': s.profile.tabsLine = (await this.data(raw, c)).trimEnd(); return 0;
      case 'USER_STATE': this.restoreState(await this.scalar(raw, c)); return 0;
      case 'DISPLAY_COLS': s.left = Math.max(0, Number((await this.scalar(raw, c)).split(/\s+/)[0]) - 1 || 0); return 0;
      default: return 0;
    }
  }

  private restoreState(json: string): void {
    const { s } = this;
    try {
      const state = JSON.parse(json) as { profile: EditSession['profile']; find?: EditSession['find']; cursor: EditSession['cursor']; top: number; left: number };
      s.profile = state.profile;
      // JSON has no Infinity: an open column end was stored as null.
      const columns = state.find?.columns;
      s.find = state.find && columns ? { ...state.find, columns: { ...columns, end: (columns.end as number | null) ?? Infinity } } : state.find;
      s.cursor = state.cursor;
      s.left = state.left;
      s.top = state.top > 0 ? Math.max(-1, s.store.indexOf(state.top)) : state.top;
    } catch {
      throw new CommandError('Invalid USER_STATE', 'The value was not saved by (variable) = USER_STATE', 20);
    }
  }

  private async variable(name: string, c: HostCommand): Promise<string> {
    const [value] = await c.getVariables([name.toUpperCase()]);
    if (value === undefined) throw new CommandError('Variable not found', `Variable ${name} has no value`, 8);
    return value;
  }

  private async scalar(raw: string, c: HostCommand): Promise<string> {
    const text = raw.trim();
    // One or two variables: CURSOR = (ROW,COL) or CURSOR = (ROW) (COL).
    const m = /^\(([^)]*)\)(?:\s*\(([^)]*)\))?$/.exec(text);
    if (!m) return text.replace(/^(['"])([^]*)\1$/, '$2');
    const names = `${m[1]} ${m[2] ?? ''}`.split(/[\s,]+/).filter(Boolean);
    return (await Promise.all([this.sequence(names, c)]))[0]!.join(' ');
  }

  private async sequence(names: readonly string[], c: HostCommand): Promise<string[]> {
    const out: string[] = [];
    for (const n of names) out.push(/^[\d.]/.test(n) ? n : (await this.variable(n, c)).trim());
    return out;
  }

  /**
   * Evaluates the right side of LINE = ...: a literal, a (variable), LINE n, MASKLINE,
   * TABSLINE, a <column 'text'> template, or two of these joined by +, where the
   * second one shows through the blanks of the first.
   */
  private async data(raw: string, c: HostCommand): Promise<string> {
    let rest = raw.trim();
    let out: string | undefined;
    while (rest) {
      let value: string;
      let used: number;
      const open = /^(['"])/.exec(rest)?.[1];
      const m = /^\((\w+)\)|^LINE\s+(\S+)|^(MASKLINE|TABSLINE)\b|^<([^>]*)>/i.exec(rest);
      if (open) {
        // Quotes inside the text are fine: the string ends at a quote before + or the end.
        let end = 1;
        while (end < rest.length && !(rest.charAt(end) === open && /^\s*(\+\s|$)/.test(rest.slice(end + 1)))) end++;
        if (end >= rest.length) throw new CommandError('Unmatched quote', 'The text has no closing quote', 20);
        value = rest.slice(1, end);
        used = end + 1;
      } else if (m && /^\s*(\+\s|$)/.test(rest.slice(m[0].length))) {
        used = m[0].length;
        if (m[1]) value = await this.variable(m[1], c);
        else if (m[2]) value = this.s.store.at(this.line(m[2]))?.text ?? '';
        else if (m[3]) value = m[3].toUpperCase() === 'MASKLINE' ? this.s.profile.maskLine : this.s.profile.tabsLine;
        else value = await this.template(m[4] ?? '', c);
      } else {
        value = rest;
        used = rest.length;
      }
      out = out === undefined ? value : overlay(value, out, { left: 0, right: Infinity });
      rest = rest.slice(used).trim().replace(/^\+\s*/, '');
    }
    return out ?? '';
  }

  private async template(body: string, c: HostCommand): Promise<string> {
    let out = '';
    const re = /\s*(?:(\d+)|\((\w+)\))[\s,]+(?:(['"])(.*?)\3(?=[\s,]|$)|\((\w+)\)|([^\s,]+))[\s,]*/gy;
    let at = 0;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      at = re.lastIndex;
      const col = Number(m[1] ?? (await this.variable(m[2]!, c))) - 1;
      const text = m[5] ? await this.variable(m[5], c) : m[4] ?? m[6] ?? '';
      if (!(col >= 0)) break;
      // A character that the new text covers only in part becomes blanks.
      const end = col + text.length;
      const next = clusterEnd(out, end);
      out = out.slice(0, clusterStart(out, col)).padEnd(col) + text + ' '.repeat(out.length > end ? next - end : 0) + out.slice(next);
    }
    if (at < body.length) throw new CommandError('Invalid template', `Cannot read the template <${body}>`, 20);
    return out;
  }

  // ------------------------------------------------------------- ISPEXEC

  private async ispexec(text: string, c: HostCommand, set: Map<string, string>): Promise<number> {
    const m = /^(\w+)\s*([^]*)$/.exec(text);
    const verb = m?.[1]?.toUpperCase() ?? '';
    const rest = m?.[2]?.trim() ?? '';
    switch (verb) {
      case 'CONTROL': {
        const words = rest.toUpperCase().split(/\s+/);
        if (words[0] === 'ERRORS') this.returnErrors = words[1] === 'RETURN';
        if (words[0] === 'NONDISPL') this.nondisplay = words[1] === 'END' ? 'END' : 'ENTER';
        // DISPLAY LOCK, REFRESH, SAVE and RESTORE have nothing to do: every display is drawn in full.
        return 0;
      }
      case 'VGET': case 'VPUT': {
        const v = /^(?:\(([^)]*)\)|(\w+))\s*(\w*)$/.exec(rest);
        if (!v) throw new CommandError('Invalid service', `Use ${verb} (names) SHARED or PROFILE`, 20);
        const names = (v[1] ?? v[2] ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean);
        const pool = v[3]?.toUpperCase() ?? '';
        if (verb === 'VPUT') {
          const values = await c.getVariables(names);
          const to = pool === 'PROFILE' ? this.pools.profile : this.pools.shared;
          values.forEach((value, i) => { if (value !== undefined) to.set(names[i]!, value); });
          if (pool === 'PROFILE') this.pools.saveProfile();
          return values.includes(undefined) ? 8 : 0;
        }
        let rc = 0;
        for (const n of names) {
          const value = this.system(n)
            ?? (pool === 'PROFILE' ? undefined : this.pools.shared.get(n))
            ?? (pool === 'SHARED' ? undefined : this.pools.profile.get(n));
          set.set(n, value ?? '');
          if (value === undefined) rc = 8;
        }
        return rc;
      }
      case 'SETMSG': {
        const id = /MSG\(\s*(\w+)\s*\)/i.exec(rest)?.[1]?.toUpperCase() ?? '';
        if (!/^ISRZ00[0-2]$/.test(id)) {
          // A message of the msgs folders, with the variables of the macro in it.
          const found = await findMessage(this.dialog?.panelFolders() ?? [], id);
          if (!found) throw new CommandError('Message not found', `Message ${id} is not in the msgs folder of a panel folder`, 12);
          const names = [...new Set([...variableNames(found.short), ...variableNames(found.long)])];
          const values = new Map(names.map((n, i) => [n, i] as const));
          const got = await c.getVariables(names);
          const shown = showMessage(found, (n) => { const i = values.get(n); return (i === undefined ? undefined : got[i]) ?? this.system(n) ?? this.pools.shared.get(n) ?? this.pools.profile.get(n); });
          this.message = { short: shown.short, long: shown.long, alarm: shown.alarm };
          return 0;
        }
        const names = id === 'ISRZ002' ? ['ZERRSM', 'ZERRLM', 'ZERRALRM'] : ['ZEDSMSG', 'ZEDLMSG', 'ZEDALRM'];
        const [short = '', long = '', alarm = ''] = await c.getVariables(names);
        this.message = { short, long: long || short, alarm: id === 'ISRZ001' || alarm.toUpperCase() === 'YES' };
        return 0;
      }
      case 'DISPLAY': return this.display(rest, c, set);
      case 'ADDPOP': {
        const k = keywordsOf(rest);
        this.popups.push({ row: Number(k.get('ROW') ?? 0) || 0, col: Number(k.get('COLUMN') ?? 0) || 0 });
        return 0;
      }
      case 'REMPOP': {
        if (!this.popups.length) return 16;
        if (/^ALL$/i.test(rest)) this.popups.length = 0;
        else this.popups.pop();
        return 0;
      }
      default: throw new CommandError('Service not available', `ISPEXEC ${verb} is not available in this release`, 20);
    }
  }

  /**
   * DISPLAY PANEL(name) MSG(id) CURSOR(field) CSRPOS(n): the panel works with the variables of
   * the macro, which are read before and set after it. 0 after Enter, 8 after END or RETURN.
   */
  private async display(rest: string, c: HostCommand, set: Map<string, string>): Promise<number> {
    const { dialog } = this;
    if (!dialog) throw new CommandError('Service not available', 'Panels can be displayed only in the editor', 20);
    const k = keywordsOf(rest);
    for (const key of k.keys()) if (!['PANEL', 'MSG', 'CURSOR', 'CSRPOS', 'MSGLOC'].includes(key)) throw new CommandError('Invalid service', `DISPLAY ${key}() is not supported`, 20);
    const name = (k.get('PANEL') ?? this.lastPanel).toUpperCase();
    if (!name) throw new CommandError('No panel to display', 'DISPLAY without PANEL shows the panel of an earlier DISPLAY of this macro again', 20);
    const folders = dialog.panelFolders();
    const path = await findDialogFile(folders, name, PANEL_EXTENSIONS);
    if (!path) throw new CommandError('Panel not found', `Panel ${name} is not in the panel folders: ${folders.join(', ')}`, 12);
    const vars = new DialogVariables((n) => this.system(n) ?? this.pools.shared.get(n) ?? this.pools.profile.get(n));
    const load = async (names: readonly string[]): Promise<void> => { if (names.length) vars.load(names, await c.getVariables(names)); };
    const severe = (e: unknown): never => {
      if (e instanceof PanelError) throw new CommandError(`Panel ${name} error`, e.message, 20);
      throw e;
    };
    let run: PanelRun;
    try {
      const def = parsePanel(name, await readFile(path, 'utf8'));
      await load([...def.names]);
      run = new PanelRun(def, vars, { message: (id) => findMessage(folders, id), load, pools: this.pools });
      await run.start(k.get('MSG'), k.get('CURSOR'), !k.get('PANEL') && name === this.lastPanel);
    } catch (e) {
      return severe(e);
    }
    const cursor = k.get('CURSOR');
    if (cursor && !run.hasField(cursor)) throw new CommandError('Cursor field not found', `Panel ${name} has no field ${cursor.toUpperCase()}`, 12);
    this.lastPanel = name;
    let result: { rc: number; error?: string } | undefined;
    const how = this.nondisplay;
    this.nondisplay = undefined;
    if (how) {
      // CONTROL NONDISPL: Enter or END as if the user had pressed it; a message shows the panel after all.
      const layout = run.layout(80);
      const rc = await run.submit(layout, new Map(layout.fields.map((f) => [f.index, run.initialValue(f)])), new Set(), how === 'END').catch(severe);
      if (rc !== undefined) result = { rc };
    }
    result ??= await dialog.display(run, this.popups.at(-1));
    if (result.error) throw new CommandError(`Panel ${name} error`, result.error, 20);
    for (const n of vars.changed) set.set(n, vars.get(n) ?? '');
    return result.rc;
  }

  private system(name: string): string | undefined {
    const now = new Date();
    switch (name) {
      case 'ZUSER': return (process.env['USER'] ?? process.env['USERNAME'] ?? '').toUpperCase();
      case 'ZTIME': return now.toTimeString().slice(0, 5);
      case 'ZDATE': return `${now.getFullYear() % 100}/${pad(now.getMonth() + 1, 2)}/${pad(now.getDate(), 2)}`;
      case 'ZSCREEND': return String(this.s.rows);
      case 'ZSCREENW': return String(this.s.cols);
      case 'ZCOLS': return ruler(0, 72);
      default: return undefined;
    }
  }

  /** Labels set at this level disappear when the macro ends. */
  finish(): void {
    const { store } = this.s;
    store.lines.forEach((l: EditLine, i: number) => { if (l.labels) this.s.dropLabels(i, (x) => x.level >= this.level); });
  }
}
