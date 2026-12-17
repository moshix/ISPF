import { describe, expect, it } from 'vitest';
import { detectLanguage, hiliteLanguage, highlighter, type HiliteLanguage } from '@ispf/core';
import { cmd, open } from './helpers.ts';

/** The colored parts of each line, as "text:color". */
function colors(lang: HiliteLanguage, ...lines: string[]): string[][] {
  const s = open(lines);
  const at = highlighter(s.store.lines, 0, lang);
  return lines.map((text, i) => at(i).map((x) => `${text.slice(x.start, x.end)}:${x.fg}`));
}

describe('HILITE', () => {
  it('HI takes every language, also under other names', async () => {
    const s = open(['x']);
    for (const [name, lang] of [['jcl', 'JCL'], ['rexx', 'REXX'], ['c', 'C'], ['go', 'GO'], ['cobol', 'COBOL'], ['pl/i', 'PLI'], ['pli', 'PLI'], ['node.js', 'JS'], ['node', 'JS'], ['js', 'JS']] as const) {
      await cmd(s, `hi ${name}`);
      expect([name, s.message?.short, s.language]).toEqual([name, undefined, lang]);
    }
    await cmd(s, 'hi off');
    expect(s.language).toBe('OFF');
    await cmd(s, 'hi fortran');
    expect(s.message?.short).toBe('Invalid operand');
    expect(hiliteLanguage('CONSTRUCTOR')).toBeUndefined();
  });
  it('finds the language by file type or first line', () => {
    const first = (type: string, text: string): string => detectLanguage(type, open([text]).store.lines);
    expect(['go', 'PLI', 'mjs', 'ts', 'c', 'cbl', 'jcl', 'rexx'].map((t) => first(t, 'x'))).toEqual(['GO', 'PLI', 'JS', 'JS', 'C', 'COBOL', 'JCL', 'REXX']);
    expect([first('', '#!/usr/bin/env node'), first('', 'package main'), first('', 'HELLO: PROC OPTIONS(MAIN);'), first('', '//A JOB 1')]).toEqual(['JS', 'GO', 'PLI', 'JCL']);
  });
  it('Go', () => {
    expect(colors('GO', 'func f() { s := `a', 'if "x" ` } // end', "r := '\\''")).toEqual([
      ['func:red', '=:yellow', '`a:white'], ['if "x" `:white', '// end:turquoise'], ['=:yellow', "'\\'':white"],
    ]);
  });
  it('JavaScript, with templates and regular expressions', () => {
    expect(colors('JS', 'const a = /[/"]x/g;', 'b = c / 2 / d; // half', 'await `one', '${two}`', 'return /it\'s/')).toEqual([
      ['const:red', '=:yellow', '/[/"]x/g:white'], ['=:yellow', '/:yellow', '/:yellow', '// half:turquoise'],
      ['await:red', '`one:white'], ['${two}`:white'], ['return:red', "/it's/:white"],
    ]);
  });
  it('PL/I, in any case and with comments over several lines', () => {
    expect(colors('PLI', "dcl A char(3) init('if'); /* one", 'two */ put skip;')).toEqual([
      ['dcl:red', 'char:red', 'init:red', "'if':white", '/* one:turquoise'], ['two */:turquoise', 'put:red', 'skip:red'],
    ]);
  });
  it('C, COBOL, JCL and REXX', () => {
    expect(colors('C', '#include "a.h"', 'let = INT; int x;')).toEqual([['#include:red', '"a.h":white'], ['=:yellow', 'int:red']]);
    expect(colors('COBOL', '      * note', "           MOVE 'A' TO B *> why")).toEqual([['      * note:turquoise'], ['MOVE:red', "'A':white", 'TO:red', '*> why:turquoise']]);
    expect(colors('JCL', '//* note', "//A EXEC PGM=X,PARM='DD'", 'DD data')).toEqual([['//* note:turquoise'], ['/:yellow', '/:yellow', 'EXEC:red', '=:yellow', '=:yellow', "'DD':white"], []]);
    expect(colors('REXX', '/* a /* b */ c */ say 1')).toEqual([['/* a /* b */ c */:turquoise', 'say:red']]);
  });
  it('is quick on long odd lines', () => {
    const start = performance.now();
    for (const lang of ['JS', 'GO', 'PLI', 'C'] as const) colors(lang, '/'.repeat(50_000), '/['.repeat(20_000), '= /a'.repeat(20_000), '`'.repeat(50_001));
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
