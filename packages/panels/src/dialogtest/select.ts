import { CommandError } from '@ispf/core';
import type { SelectRequest } from './host.ts';

/**
 * The operands of SELECT and the text of a service call. z/OS V2R1 ISPF Services Guide, pages 208-217.
 * Nothing that is read here can reach a system shell: CMD and PGM both name a REXX program or a CLIST
 * of the macro folders.
 */

/** What a keyword of SELECT needs: nothing, a value, or a value that can be left out. */
const KEYWORDS: Readonly<Record<string, 'flag' | 'value' | 'either'>> = {
  PANEL: 'value', OPT: 'value', CMD: 'value', PGM: 'value', PARM: 'value', LANG: 'value', MODE: 'value', SCRNAME: 'value', NEWAPPL: 'either',
  NEWPOOL: 'flag', PASSLIB: 'flag', ADDPOP: 'flag', SUSPEND: 'flag', BARRIER: 'flag', NEST: 'flag', EXCLPROF: 'flag',
};
const NAME = /^[A-Z#$@][A-Z0-9#$@]{0,7}$/i;

const severe = (short: string, long: string): CommandError => new CommandError(short, long, 20);

/**
 * KEYWORD and KEYWORD(value). A value can have parentheses in pairs. In a value in quotes, or in a
 * quoted part of it, parentheses do not count: PARM('a) b').
 */
function keywordsOf(text: string): Map<string, string | undefined> {
  const found = new Map<string, string | undefined>();
  let at = 0;
  while (at < text.length) {
    const m = /^[\s,]*([A-Za-z]+)\s*/.exec(text.slice(at));
    if (!m) {
      if (!text.slice(at).replace(/[\s,]/g, '')) break;
      throw severe('Invalid syntax', `SELECT cannot be read at "${text.slice(at).trim().slice(0, 40)}"`);
    }
    at += m[0].length;
    const keyword = m[1]!.toUpperCase();
    if (text.charAt(at) !== '(') { found.set(keyword, undefined); continue; }
    const start = at + 1;
    let depth = 0;
    let quote = '';
    for (; at < text.length; at++) {
      const ch = text.charAt(at);
      if (quote) { if (ch === quote) quote = ''; continue; }
      // An apostrophe in a word, as in O'BRIEN, starts nothing when no other one follows.
      if ((ch === "'" || ch === '"') && text.includes(ch, at + 1)) quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) break;
    }
    if (at >= text.length) throw severe('Invalid syntax', `The parenthesis after ${keyword} is not closed`);
    found.set(keyword, text.slice(start, at).trim());
    at++;
  }
  return found;
}

/** There is one profile pool, so a program that expects that of another application would change the wrong variables. */
export const otherApplication = (id: string): string => `There is only the application ISP here, with one profile pool. A program for ${id.toUpperCase()} would change the profile variables of ISP.`;

/** Reads the operands of SELECT. Throws a CommandError with RC 20 for a mistake. Undefined for no operands, which is no mistake: RC 0. */
export function readSelect(text: string): SelectRequest | undefined {
  const words = keywordsOf(text);
  if (!words.size) return undefined;
  for (const [keyword, value] of words) {
    if (keyword === 'WSCMD' || keyword === 'WSCMDV') throw severe('Not supported', 'There is no workstation connection here. Use CMD(%name) for a REXX program or a CLIST.');
    const needs = Object.hasOwn(KEYWORDS, keyword) ? KEYWORDS[keyword] : undefined;
    if (!needs) throw severe('Invalid keyword', `${keyword} is not a keyword of SELECT`);
    if (needs === 'value' && !value) throw severe('Required parm missing', `${keyword} of SELECT needs a value: ${keyword}(value)`);
    if (needs === 'flag' && value !== undefined) throw severe('Invalid keyword', `${keyword} of SELECT has no value`);
  }
  if (words.has('LANG')) throw severe('Language invalid', 'LANG(APL) and LANG(CREX) are not supported');
  const application = words.get('NEWAPPL');
  if (application && !/^ISP$/i.test(application)) throw severe('Application not available', otherApplication(application));
  const mode = words.get('MODE');
  if (mode !== undefined && !/^(LINE|FSCR)$/i.test(mode)) throw severe('MODE invalid', 'MODE of SELECT is LINE or FSCR');
  if (words.has('PASSLIB') && !words.has('NEWAPPL')) throw severe('Conflicting values', 'PASSLIB of SELECT needs NEWAPPL');
  const [panel, command, program] = [words.get('PANEL'), words.get('CMD'), words.get('PGM')];
  if ([panel, command, program].filter((v) => v !== undefined).length !== 1) throw severe('Invalid SELECT', 'SELECT needs one of PANEL(name), CMD(%name) and PGM(name)');
  const [option, parameters] = [words.get('OPT'), words.get('PARM')];
  return {
    ...(panel !== undefined && { panel }), ...(option !== undefined && { option }), ...(command !== undefined && { command }),
    ...(program !== undefined && { program }), ...(parameters !== undefined && { parameters }), newPool: words.has('NEWPOOL') || words.has('NEWAPPL'),
  };
}

export const isDialogName = (name: string): boolean => NAME.test(name);

/** The program and the parameters of CMD(...) or PGM(...). A path or a system command is refused. */
export function programOf(request: SelectRequest): { readonly name: string; readonly parameters: string } {
  const text = (request.command ?? request.program ?? '').trim();
  const m = /^%?([\w@#$-]{1,64})(?:\s+([^]*))?$/.exec(text);
  if (!m || (request.program !== undefined && m[2])) throw severe('Program not found', `"${text.slice(0, 60)}" is not the name of a REXX program or a CLIST. System commands are not possible here.`);
  return { name: m[1]!, parameters: request.program === undefined ? m[2] ?? '' : request.parameters ?? '' };
}

/** The call as the log and the breakpoints show it. */
export function selectText(request: SelectRequest): string {
  const part = (keyword: string, value: string | undefined): string => (value === undefined || value === '' ? '' : ` ${keyword}(${value})`);
  return `SELECT${part('PANEL', request.panel)}${part('OPT', request.option)}${part('CMD', request.command)}${part('PGM', request.program)}${part('PARM', request.parameters)}${request.newPool ? ' NEWPOOL' : ''}`;
}

/** The name of a service and its operands, without the word ISPEXEC. A second one goes too, so that it cannot hide a service that is refused. */
export function splitCall(text: string): { readonly service: string; readonly operands: string } {
  const call = text.trim().replace(/^(?:ISPEXEC(?![\w@#$])\s*)+/i, '');
  const service = /^[^\s(]+/.exec(call)?.[0] ?? '';
  return { service: service.toUpperCase(), operands: call.slice(service.length).trim() };
}

/** YES, Y or a slash, and NO or N. Undefined for anything else. */
export function yesOrNo(text: string): boolean | undefined {
  const word = text.trim().toUpperCase();
  return ['YES', 'Y', '/'].includes(word) ? true : ['NO', 'N'].includes(word) ? false : undefined;
}
