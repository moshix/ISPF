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
  it('colors unified differences by their first characters', async () => {
    expect(colors('DIFF', 'diff -u a/x b/x', '--- a/x\t2026', '+++ b/x', '@@ -1,2 +1,2 @@', ' same', '-old', '+new', '\\ No newline at end of file', 'SUMMARY', '')).toEqual([
      ['diff -u a/x b/x:yellow'], ['--- a/x\t2026:yellow'], ['+++ b/x:yellow'], ['@@ -1,2 +1,2 @@:white'], [], ['-old:red'], ['+new:turquoise'], ['\\ No newline at end of file:blue'], ['SUMMARY:white'], [],
    ]);
    expect(detectLanguage('patch', [])).toBe('DIFF');
    expect(detectLanguage('txt', open(['diff --git a/x b/x']).store.lines)).toBe('DIFF');
    const s = open(['x']);
    await cmd(s, 'hi patch');
    expect(s.language).toBe('DIFF');
  });
  it('HI takes every language, also under other names', async () => {
    const s = open(['x']);
    for (const [name, lang] of [['jcl', 'JCL'], ['rexx', 'REXX'], ['c', 'C'], ['go', 'GO'], ['cobol', 'COBOL'], ['pl/i', 'PLI'], ['pli', 'PLI'], ['node.js', 'JS'], ['node', 'JS'], ['js', 'JS'], ['html', 'HTML'], ['bash', 'SH'], ['sh', 'SH']] as const) {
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
    expect([first('', '#!/usr/bin/env node'), first('', 'package main'), first('', 'HELLO: PROC OPTIONS(MAIN);'), first('', '//A JOB 1'), first('', '<!doctype html>'), first('htm', 'x'), first('sh', 'x'), first('', '#!/bin/bash -e')]).toEqual(['JS', 'GO', 'PLI', 'JCL', 'HTML', 'HTML', 'SH', 'SH']);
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
  it('HTML, with tags, comments and values over several lines', () => {
    expect(colors('HTML', '<!DOCTYPE html>', `<a href="x>y" id=b checked>it's 1 < 2 &amp; R&D</a><br/>`)).toEqual([
      ['<!DOCTYPE:red', 'html:pink', '>:red'],
      ['<a:red', 'href:pink', '=:yellow', '":white', 'x>y":white', 'id:pink', '=:yellow', 'b:white', 'checked:pink', '>:red', '&amp;:pink', '</a:red', '>:red', '<br:red', '/:red', '>:red'],
    ]);
    expect(colors('HTML', 'a <!-- <b>', 'if --> <p', 'title="one', "it's\">if</p>")).toEqual([
      ['<!--:turquoise', ' <b>:turquoise'], ['if -->:turquoise', '<p:red'], ['title:pink', '=:yellow', '":white', 'one:white'],
      ["it's\":white", '>:red', '</p:red', '>:red'],
    ]);
  });
  it('HTML with scripts and styles', () => {
    expect(colors('HTML', '<script', 'type="module">let a = `x', '<b>` /* c', '</b> */ return 1</SCRIPT>if')).toEqual([
      ['<script:red'], ['type:pink', '=:yellow', '":white', 'module":white', '>:red', 'let:red', '=:yellow', '`x:white'],
      ['<b>`:white', '/* c:turquoise'], ['</b> */:turquoise', 'return:red', '</SCRIPT:red', '>:red'],
    ]);
    expect(colors('HTML', '<style>@media x { a: "b" } /* one', 'two */ p {}</style><i>')).toEqual([
      ['<style:red', '>:red', '@media:red', '{:yellow', '::yellow', '"b":white', '}:yellow', '/*:turquoise', ' one:turquoise'],
      ['two */:turquoise', '{:yellow', '}:yellow', '</style:red', '>:red', '<i:red', '>:red'],
    ]);
    expect(colors('HTML', '<script src="a.js"></script>let')).toEqual([['<script:red', 'src:pink', '=:yellow', '":white', 'a.js":white', '>:red', '</script:red', '>:red']]);
  });
  it('shell scripts', () => {
    expect(colors('SH', '#!/bin/sh', 'if [ "$a" = \'b\' ]; then echo if; fi # x', 'for f in *.c; do x#y ${f%.c} $?; done')).toEqual([
      ['#!/bin/sh:turquoise'],
      ['if:red', '[:yellow', '":white', '$a:pink', '":white', '=:yellow', "':white", "b':white", ']:yellow', ';:yellow', 'then:red', 'echo:red', ';:yellow', 'fi:red', '# x:turquoise'],
      ['for:red', 'in:red', ';:yellow', 'do:red', '${f%.c}:pink', '$?:pink', ';:yellow', 'done:red'],
    ]);
    expect(colors('SH', 'x="one \\" $y', 'two"; echo \'a', "b' $((1 << n)) && exit", 'LANG=C exec cat <<< $a')).toEqual([
      ['":white', 'one \\" :white', '$y:pink'], ['two:white', '":white', ';:yellow', 'echo:red', "':white", 'a:white'],
      ["b':white", '<:yellow', '<:yellow', '&:yellow', '&:yellow', 'exit:red'], ['exec:red', '<<<:yellow', '$a:pink'],
    ]);
    // A string in a variable in a string does not change what follows.
    expect(colors('SH', 'a=${b-"${c}x"}', 'fi')).toEqual([['${b-"${c}x"}:pink'], ['fi:red']]);
  });
  it('does not take the numbers of the lines for part of the program', () => {
    const number = (t: string): string => `${t.padEnd(72)}00010000`;
    expect(colors('REXX', number('do /* a'), '00020000b */ end')).toEqual([['do:red', `/* a${' '.repeat(65)}:turquoise`], ['00020000b */:turquoise', 'end:red']]);
    expect(colors('COBOL', number('000100     IF A'), 'AB1234* IF')).toEqual([['IF:red'], ['AB1234* IF:turquoise']]);
    // A number of another length or place is part of the program.
    expect(colors('REXX', `${'x ='.padEnd(72)}0001000`, `${'/*'.padEnd(73)}00010000`)[1]).toHaveLength(1);
  });
  it('here-documents in shell scripts', () => {
    expect(colors('SH', "cat <<-'END' | sort", 'if # no', ' END', '\tEND', 'if a; then')).toEqual([
      ["<<-:yellow", "'END':white", '|:yellow'], ['if # no:white'], [' END:white'], ['\tEND:white'], ['if:red', ';:yellow', 'then:red'],
    ]);
    expect(colors('SH', 'cat <<EOF', '\tEOF', 'EOF', 'fi')).toEqual([['<<:yellow', 'EOF:white'], ['\tEOF:white'], ['EOF:white'], ['fi:red']]);
  });
  it('is quick on long odd lines', () => {
    const start = performance.now();
    // The second group is just short enough to get colors.
    for (const lang of ['JS', 'GO', 'PLI', 'C'] as const) {
      colors(lang, '/'.repeat(50_000), '/['.repeat(20_000), '= /a'.repeat(20_000), '`'.repeat(50_001));
      colors(lang, '/'.repeat(10_000), '/['.repeat(5000), '= /a'.repeat(2500), '`'.repeat(9999), '= /['.repeat(2500));
    }
    colors('HTML', '<'.repeat(10_000), '&a'.repeat(5000), '<a '.repeat(3333), '<!--'.repeat(2500), '-->' + '<script>'.repeat(1200), '</script><style>' + '/*'.repeat(4900), '</style>' + '<script></script>'.repeat(580));
    colors('SH', '$'.repeat(10_000), '"$'.repeat(4999), '(('.repeat(5000), '${'.repeat(5000), '\\'.repeat(9999), '<<'.repeat(5000), '#a'.repeat(5000));
    expect(performance.now() - start).toBeLessThan(1500);
  });
  it('leaves very long lines without colors', () => {
    // As one regular expression this would need more stack than there is.
    const long = `x = /${'a'.repeat(20_000_000)}/`;
    expect(colors('JS', long, 'return 1')).toEqual([[], ['return:red']]);
    expect(colors('JS', '/* open', long, 'end */ return')).toEqual([['/* open:turquoise'], [], ['end */:turquoise', 'return:red']]);
    expect(open([long], undefined, 'JS').render().rows).toBe(24);
  });
});
