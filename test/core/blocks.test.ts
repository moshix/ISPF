import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BlockFinder, type EditSession, type HiliteLanguage, type LineKind } from '@ispf/core';
import { cmd, lc, open, screen, texts, type } from './helpers.ts';

/** The columns of the block lines beside each line of a program, without blanks at the end. */
async function lines(lang: string, text: string): Promise<string[]> {
  const s = open(text.split('\n'), undefined, 'TXT');
  await cmd(s, `hi ${lang}`);
  return beside(await shown(s));
}
async function shown<S extends EditSession>(s: S, rows = 60, cols = 160): Promise<S> {
  await s.handle({ type: 'resize', rows, cols });
  await cmd(s, 'showblocks on');
  return s;
}
const isData = (row: string): boolean => /^.\d{6}/.test(row);
const beside = (s: EditSession): string[] => screen(s).filter(isData).map((row) => /^[│║├┌└ ]*/.exec(row.slice(7))![0].trimEnd());
/** Programs are written as "lines beside | text", so that each test shows what the screen shows. */
async function check(lang: string, picture: string): Promise<void> {
  const rows = picture.split('\n').slice(1, -1).map((row) => row.trimStart());
  const text = rows.map((row) => row.slice(row.indexOf(':') + 1)).join('\n');
  expect(await lines(lang, text)).toEqual(rows.map((row) => row.slice(0, row.indexOf(':')).trimEnd()));
}

describe('SHOWBLOCKS by language', () => {
  it('REXX: DO, SELECT, and routines up to the last RETURN', () => check('rexx', `
      :/* REXX do */
    ┌ :do i = 1 to 3; say 'end'
    │┌:  if i = 2 then do
    ││:    say i,
    ││:   end
    ││:  end
    │└:  else do; nop; end
    │┌:  select
    ││:    when i = 1 then nop
    │└:  end
    └ :end i
      :do.1 = 5; end = 3
      :exit
    ┌ :sub: procedure
    │┌:  if a then
    │└:    return 1
    │ :  if b then return 2
    │ :return 3
    └ :more = 1
  `));
  it('REXX: a routine is one block from its label to its end', async () => {
    await check('rexx', `
        :call a 1; x = f(2) + length('b')
      ┌ :do i = 1 to 2
      │ :  say i
      └ :end
        :exit
        :
      ┌ :a: /* two */
      │ :procedure expose x.,
      │ :    y.
      │┌:  select
      │├┌:    when x = 1 then do
      │││:      return
      ││└:    end
      │├:    when x = 2 then return
      │├:    otherwise
      ││:      nop
      │└:  end
      │ :again:
      │ :  if y < 3 then signal again
      │ :  signal on syntax name oops
      └ :  return 1
      ┌ :oops:
      │ :  say 'failed'
      └ :  return 2
        :/* about f */
      ┌ :f:
      │ :  arg n
      └ :  exit n
        :
      ┌ :unused:
      │ :  x = 1
      └ :  return
    `);
    // One routine runs into the next, so the first has no end. Classes are no part of a routine.
    await check('rexx', `
         :call a; call b
         :exit
         :a:
         :  x = 1
      ┌  :b:
      │  :  y = 1
      └  :  return
      ┌  :c: procedure
      └  :  y = 1
         :::method init
         :  expose x
      ┌  :  if x then
      │  :    return
      ├  :  else
      └  :    nop
    `);
  });
  it('REXX: IF with THEN and ELSE is one block with a mark at ELSE', () => check('rexx', `
      :if a then say 1; else say 2
    ┌ :if a
    │ :then say 1
    │ :
    │ :/* otherwise */
    └ :else say 2
      :
    ┌ :if a = 1 then
    │ :  say 1
    ├ :else if a = 2 then
    │ :  say 2
    ├ :else if a = 3 then do
    │ :  say 3
    │ :end
    ├ :else
    │ :  do i = 1 to 2
    │ :    say 4
    └ :  end
    ┌ :if a then
    │┌:  if b then nop
    │└:  else say 'b'
    ├ :else,
    │ :  do
    │ :    say 'a'
    └ :  end
      :if a then say 'a'
      :say 'b'
    ┌ :if a & ,
    │ :   b then /* c */
    │ :  say 'a',
    └ :      'b'
    ┌┌:if a then if b then
    ││:  say 1
    │└:else say 2
    └ :else say 3
    ┌ :do while b
    │┌:  if a then
    │└:    iterate
    └ :end
      :then = 1; else = 2; if = 3
      :if a
      :say 1
  `));
  it('PL/I: labels, words that are no keywords here, and one END for several blocks', () => check('pli', `
    ┌   :MAIN: PROC OPTIONS(MAIN);
    │   :  DO = 1; PUT LIST((A(I) DO I = 1 TO 3)); /* DO; */
    │┌  :  ON ERROR BEGIN;
    ││  :    PUT LIST('END;');
    │└  :  END;
    │   :  ELSE DO; X = 2; END;
    │┌  :  SELECT (X);
    │├┌ :    WHEN (1) DO;
    ││└ :    END;
    │└  :  END;
    │┌  :SUB:
    ││  :  PROCEDURE (X)
    ││  :    RETURNS(FIXED);
    ││┌ :  OUTER: DO;
    │││ :    DO J = 1 TO 2;
    ││└ :  END OUTER;
    │└  :END SUB;
    └   :END MAIN;
  `));
  it('REXX: a routine ends where every branch leaves, and the next handler is not part of it', () => check('rexx', `
       :/* REXX */
       :signal on error
       :if chk(1) then say 'ok'
       :exit 0
    ┌  :chk: procedure
    │  :  parse arg n
    │┌ :  if n > 0 then
    ││ :    return 1
    │├ :  else do
    ││ :    say 'zero'
    ││ :    return 0
    └└ :  end
    ┌  :error:
    │  :  say 'error' rc sigl
    └  :  exit 8
    ┌  :kind:
    │  :  arg v
    │┌ :  select
    │├ :    when v = 1 then return 'ONE'
    │├ :    when v = 2 then
    ││┌:      if a then signal error
    ││└:      else exit 4
    │├ :    otherwise do; nop; return 'MANY'; end
    └└ :  end
    ┌  :novalue:
    └  :  exit 12
    ┌  :loops:
    │┌ :  do i = 1 to 3
    ││ :    return
    │└ :  end
    │  :failure: say 1
    └  :  exit 12
  `));
  it('REXX: an edit macro', () => check('rexx', `
       :/* REXX - ISREDIT macro: comments out the excluded lines */
       :"ISREDIT MACRO (PARMS) NOPROCESS"
       :if rc > 0 then do; say 'not in the editor'; exit 12; end
       :address ISREDIT
       :"(CUR,COL) = CURSOR"; "(LAST) = LINENUM .ZLAST"
       :signal on syntax name failed
    ┌  :do n = 1 to last /* all lines, up to the end */
    │  :  "(STATE) = XSTATUS" n
    │  :  if state = 'X' then iterate n; else nop
    │  :  "(TEXT) = LINE" n
    │┌ :  select
    │├ :    when text = '' then nop /* do nothing */
    │├ :    when left(text, 2) = '/*' then call count 'OLD'
    │├ :    otherwise
    ││┌:      if length(text) > 68 then ,
    │││:        say 'Line' n 'is too long;',
    │││:          'do it by hand'
    ││├:      else do
    │││:        "LINE" n "= (TEXT)"
    │││:        call count 'NEW'
    ││└:      end
    │└ :  end /* select */
    └  :end n /* do */
       :zedsmsg = total.new 'lines'; "ISPEXEC SETMSG MSG(ISRZ001)"
       :exit 0
    ┌  :count: procedure expose total.; arg kind
    │  :  if symbol('total.kind') = 'LIT' then total.kind = 0; total.kind = total.kind + 1
    └  :return
    ┌  :failed:
    │  :  say errortext(rc) 'in line' sigl':' sourceline(sigl)
    └  :  exit 20
  `));
  it('REXX: files, an error trap and a loop with SIGNAL', () => check('rexx', `
       :/* REXX */ trace o
       :signal on novalue; signal on halt
       :"ALLOC FI(IN) DA('"dsn"') SHR REUSE"
       :"EXECIO * DISKR IN (STEM REC. FINIS"
       :if rc \= 0 then signal nofile
    ┌  :do until done
    │  :  "EXECIO 1 DISKRU IO"; if rc = 2 then leave
    │  :  parse pull rec
    │┌ :  select
    │├┌:    when type(rec) = 'H' then select
    │││:      when word(rec, 2) = 'END' then done = 1
    │││:      otherwise call header rec
    ││└:    end
    │├ :    when type(rec) = 'D' then call detail rec
    │├ :    otherwise nop
    │└ :  end
    └  :end
       :"EXECIO 0 DISKW OUT (FINIS"
       :return
       :type: return left(arg(1), 1)
       :
    ┌  :header:
    │  :  tries = 0
    │  :retry:
    │  :  tries = tries + 1
    │┌ :  if tries < 3 then
    │└ :    signal retry
    └  :  return
    ┌  :nofile: say 'no file'
    └  :  exit 8
    ┌  :novalue: halt:
    └  :  exit 12
  `));
  it('PL/I: ON units, nested procedures, BEGIN and labels', () => check('pli', `
       :*PROCESS MARGINS(2,72);
       :%INCLUDE SYSLIB(DFHAID);
    ┌  : PAY: PROC(PARM) OPTIONS(MAIN) REORDER;
    │  :   DCL 1 REC BASED(P), 2 END CHAR(1), 2 DO FIXED;
    │  :   ON ENDFILE(INF) EOF = '1'B;
    │┌ :   ON ERROR SNAP BEGIN;
    ││ :     ON ERROR SYSTEM; PUT DATA;
    │└ :   END;
    │┌ :   MAIN_LOOP:
    ││ :   DO WHILE(^EOF);
    ││ :     EXEC SQL SELECT A INTO :B FROM T;
    ││┌:     IF REC.END = 'X'
    │││:       THEN BEGIN;
    │││:         DCL Z FIXED BIN(31);
    │││:       END;
    ││├:       ELSE IF REC.END = 'Y' THEN LEAVE MAIN_LOOP;
    ││└:       ELSE CALL BAD('END;');
    ││┌:     SELECT(CODE);
    ││├:       WHEN('A', 'B') CALL A;
    ││├:       OTHERWISE
    │││:         SKIPPED = SKIPPED + 1;
    ││└:     END; /* SELECT */
    │└ :   END MAIN_LOOP;
    │  :   RETURN;
    │┌ :   BAD: PROC(WHY);
    ││ :     DCL WHY CHAR(*);
    ││┌:     SQUARE: PROC(N) RETURNS(FIXED) RECURSIVE;
    │││:       RETURN(N * N);
    ││└:     END;
    ││ :     PUT SKIP LIST(WHY, (SQUARE(I) DO I = 1 TO 3));
    │└ :   END BAD;
    └  : END PAY;
  `));
  it('ignores the numbers of the lines', async () => {
    const programs: [string, string, string[]][] = [
      ['rexx', `
IF A = B THEN
  DO
    X = 1
  END
ELSE
  SAY 'NO',
    'WAY'
EXIT`, ['┌', '│', '│', '│', '├', '│', '└', '']],
      ['pli', `
 P: PROC OPTIONS(MAIN);
   IF A = B THEN
     X = 1;
   ELSE
     DO;
       X = 2;
     END;
 END
 P;`, ['┌', '│┌', '││', '│├', '││', '││', '│└', '└', '']],
      ['cobol', `
           IF A = 1 THEN
              DISPLAY 'A'
           ELSE
              DISPLAY 'B'
           END-IF`, ['┌', '│', '├', '│', '└']],
      ['jcl', `
//A IF RC = 0 THEN
//B EXEC PGM=X
// ENDIF`, ['┌', '│', '└']],
    ];
    for (const [lang, program, picture] of programs) {
      const rows = program.split('\n').slice(1);
      const number = (i: number): string => String(i + 1).padStart(6, '0') + '00';
      expect(await lines(lang, rows.join('\n'))).toEqual(picture);
      expect(await lines(lang, rows.map((t, i) => t.padEnd(72) + number(i)).join('\n'))).toEqual(picture);
      if (lang === 'cobol') expect(await lines(lang, rows.map((t, i) => number(i).slice(2) + t.slice(6).padEnd(66) + `PAY0${number(i).slice(4)}`).join('\n'))).toEqual(picture);
      else if (lang !== 'jcl') expect(await lines(lang, rows.map((t, i) => number(i) + t).join('\n'))).toEqual(picture);
    }
    // Column 1 of PL/I moves the paper.
    expect(await lines('pli', '1P: PROC;\n0  DO;\n   X = 1;\n-  END;\n END P;')).toEqual(['┌', '│┌', '││', '│└', '└']);
  });
  it('Go: a condition of several lines begins at its if', () => check('go', `
    ┌ :func f() {
    │┌:  if a &&
    ││:    b {
    ││:    x++
    │├:  } else if c ||
    ││:    // why
    ││:    d {
    │└:  }
    │ :  i++
    │┌:  {
    ││:    y = 1 +
    ││:      2
    │└:  }
    └ :}
  `));
  it('REXX: a comma before DO, EXEC, LOOP, and a table of WHEN without marks', () => check('rexx', `
    ┌ :do i = 1 to 3
    │┌:  if rc > 0 then ,
    ││:    do
    ││:      say 'bad'
    ││:    end
    │├:  else ,
    ││:    do j = 1 to 2
    ││:      nop
    │└:    end
    │ :  exec cics receive
    │ :    map('A')
    │ :  end-exec
    │ :  exec sql
    │ :    select a into :b from c
    │ :  end-exec
    └ :end
    ┌ :loop x over y
    │┌:  select
    ││:    when x = 1 then nop
    ││:    when x = 2 then nop
    ││:    otherwise nop
    │└:  end
    └ :end
  `));
  it('PL/I: IF and ELSE, several labels, and END as a variable or far from its label', () => check('pli', `
    ┌  : A: PROC;
    │┌ :   L1: L2: DO I = 1 TO 2;
    ││┌:     IF X = 1 THEN
    │││:       Y = 1;
    ││├:     ELSE IF X = 2 THEN DO;
    │││:       END.X = 1; DO->Q = 1; END(3) = 5; DO = 1;
    │││:     END;
    ││├:     ELSE
    ││└:       Y = 2;
    ││ :     IF X = 3 THEN Y = 1; ELSE Y = 2;
    │└ :   END L1;
    │┌ :   B: DO;
    ││┌:     DO J = 1 TO 2;
    ││└:     END;
    ││ :     DO J = 1 TO 2;
    │└ :   END
    │  :     B;
    │┌ :   IF X = 1 THEN SELECT (Y);
    │├ :     WHEN (1)
    ││ :       X = 2;
    │├ :     OTHERWISE;
    │└ :   END;
    └  : END A;
  `));
  it('JavaScript: a function starts where its declaration does', () => check('js', `
      :// {
      :const t = \`{
      :\`; const r = /{/;
    ┌ :function foo(
    │ :  a,
    │ :) {
    │ :  if (a) { return 1; }
    │┌:  if (a &&
    ││:    b) {
    ││:    x('}');
    │├:  } else {
    ││:    y();
    │└:  }
    │┌:  p.then(() => {
    │├:  }).catch(() => {
    │└:  });
    └ :}
  `));
  it('C and Go: braces, also on a line of their own, and quotes in Rust', async () => {
    await check('c', `
        :#define X
      ┌ :int main(void)
      │ :{
      │ :  char c = '{'; /* { */
      │┌:  if (x)
      ││:
      ││:  {
      │└:  }
      └ :}
      ┌ :if a
      │ :  && b
      │ :  && c
      │ :{
      └ :}
      ┌ :fn f<'a>(x: &'a str) {
      └ :}
    `);
    await check('go', `
      ┌ :func main() {
      │ :	x := \`}\`
      │ :	y()
      │┌:	{
      │└:	}
      │┌:	for {
      │└:	}
      └ :}
    `);
  });
  it('COBOL: END-x and the period end a block, and PERFORM of a paragraph is none', () => check('cobol', `
       :           PERFORM 100-READ UNTIL EOF
    ┌  :           PERFORM UNTIL EOF = 'END-PERFORM'
       :      * IF
    │┌ :               READ INFILE
    │└ :               END-READ
    │┌ :               IF A = B
    ││┌:                   EVALUATE TRUE
    │││:                       WHEN C ADD 1.5 TO D
    ││└:                   END-EVALUATE
    │└ :               END-IF
    └  :           END-PERFORM.
    ┌  :           EXEC SQL
    │  :               SELECT X FROM Z IF
    └  :           END-EXEC.
       :           READ INFILE.
    ┌  :           PERFORM
    │  :               3 TIMES
    └  :           END-PERFORM
    ┌  :           IF A = C
    │┌ :             IF B = D
    └└ :                MOVE 2 TO B.
       :           GOBACK.
  `.replace('       :      * IF', '    │  :      * IF')));
  it('COBOL: PERFORM with any count or statement, ELSE IF and WHEN', () => check('cobol', `
    ┌   :       PERFORM UNTIL EOF
    │┌  :         IF A = 1
    ││┌ :           PERFORM WS-N (I) OF B TIMES
    ││└ :           END-PERFORM
    │├  :         ELSE IF A = 2
    ││┌ :           PERFORM LENGTH OF X TIMES
    │││ :             CONTINUE
    ││└ :           END-PERFORM
    │├  :         ELSE
    ││┌ :           PERFORM
    │││ :             OPEN INPUT F
    ││└ :           END-PERFORM
    ││  :         END-IF
    │└  :         END-IF
    │┌  :         PERFORM WS-N
    ││  :           TIMES
    ││  :           GO TO P
    │└  :         END-PERFORM
    │┌  :         EVALUATE X
    │├  :           WHEN 1
    ││  :             ADD 1 TO Y
    │├  :           WHEN OTHER
    ││  :             ADD 2 TO Y
    │└  :         END-EVALUATE
    │   :         PERFORM P
    └   :       END-PERFORM.
  `));
  it('JCL: procedures and IF', () => check('jcl', `
     ://JOB1 JOB 1
    ┌://PR PROC A=1
    │://* IF
    │: IF X
    └:// PEND
    ┌:// IF RC=0 THEN
    ├:// ELSE
    └:// ENDIF
     ://LIB PROC
  `));
  it('shell: if, loops, case, functions, and no patterns or here-documents', () => check('sh', `
    ┌   :foo() {
    │┌  :  if [ "$1" = fi ]; then
    ││  :    echo if done
    │└  :  elif x; then y; fi
    │┌  :  for f in *; do
    ││┌ :    case $f in
    │││ :      done) echo a ;;
    │││┌:      b) while read x
    ││││:        do echo "}"
    │││└:        done ;;
    ││└ :    esac
    │└  :  done
    └   :}
    ┌   :function bar
    │   :{
    │   :  cat <<EOF
    │   :  if {
    │   :EOF
    └   :}
  `));
  it('shell: elif, patterns that look like keywords, and a brace instead of DO', () => check('sh', `
    ┌  :while read s; do
    │┌ :  case $s in
    ││ :    done|failed) echo a ;;
    ││ :    if | x) echo b ;;
    │└ :  esac
    │┌ :  if a; then
    ││ :    b
    │├ :  elif c; then
    ││ :    d
    │├ :  else
    ││┌:    for ((i = 0; i < 3; i++)) {
    │││:      echo \$i
    ││└:    }
    │└ :  fi
    └  :done
       :A=\${A-"\${B}x"}
    ┌  :f() {
    │  :  echo "\${a["\${b}"]}"
    └  :}
  `));
  it('HTML: tags, scripts and styles', () => check('html', `
        :<!doctype html>
    ┌   :<body class="x"
    │   :  id="y">
    │   :  <!-- <div> -->
    │   :  <br> <i>x</i>
    │┌  :  <ul>
    ││  :    <li>one
    ││┌ :    <li>two
    ││└ :    </li>
    │└  :  </ul>
    │┌  :  <svg><path
    │└  :    d="x"/></svg>
    │┌  :  <script>
    ││┌ :    function f() {
    │││ :      return '</div>' + 1 < 2;
    ││└ :    }
    │└  :  </script>
    │┌  :  <style>
    ││┌ :    p {
    ││└ :    }
    │└  :  </style>
    └   :</body>
  `));
});

describe('SHOWBLOCKS while a program is not complete', () => {
  it('leaves out a block without an end, and keeps the others', async () => {
    await check('js', `
       :function a() {
      ┌:  if (x) {
      └:  }
    `);
    await check('js', `
      ┌ :function a() {
      │ :  if (x) {
      └ :}
      ┌ :function b() {
      │┌:  if (x) {
      │└:  }
      └ :}
    `);
    await check('pli', `
      ┌ :A: PROC;
      │ :  DO;
      │┌:  DO;
      │└:  END;
      └ :END;
        :DO;
    `);
  });
  it('a surplus end closes nothing, and the blocks around it stay', async () => {
    await check('js', `
      ┌ :class A {
      │┌:  f() {
      ││:    a();
      │└:  }
      │ :  }
      │┌:  g() {
      ││:    b();
      │└:  }
      └ :}
    `);
    // The quote in JSX text hides the {.
    await check('js', `
      ┌ :function App() {
      │ :  return (
      │ :    <p>
      │ :      Don't panic, {items.map((i) => {
      │ :        return i;
      │ :      })}
      │ :    </p>
      │ :  );
      └ :}
      ┌ :function b() {
      │ :  return 1;
      └ :}
    `);
    await check('pli', `
      ┌ :A: PROC;
      │┌:  DO I = 1 TO 2;
      ││:      X = 1;
      ││:    END;
      │└:  END;
      └ :END;
    `);
  });
  it('REXX: END with a variable ends the DO that counts with it', () => check('rexx', `
      :if a then do
      :   say 'no end'; x = 1
    ┌ :do i = 1 to 3
    │┌:   if b then do
    ││:      nop
    ││:   end
    │└:   else nop
    │ :   do
    │ :   nop
    └ :end i
  `));
  it('PL/I: a block without its own END is not joined to an END with a label', async () => {
    await check('pli', `
      ┌  :A: PROC;
      │  :  DO I = 1 TO 2;
      │┌ :    DO J = 1 TO 2;
      ││ :      X = 1;
      │└ :    END;
      │┌ :  DO K = 1 TO 2;
      │└ :  END;
      └  :END A;
    `);
    await check('pli', `
      ┌ :PGM: PROC OPTIONS(MAIN);
      │ :  ON ERROR SNAP BEGIN;
      │ :    PUT DATA;
      │┌:  DO WHILE(MORE);
      ││:    CALL READ;
      │└:  END;
      │┌:  READ: PROC;
      ││:    GET LIST(X);
      │└:  END READ;
      └ :END PGM;
    `);
  });
  it('C: braces in the branches of #if count once', () => check('c', `
      ┌ :int f(void)
      │ :{
      │┌:  if (a) {
      ││:#ifdef X
      │└:    b(); }
      │ :#else
      │ :    c(); }
      │ :#endif
      │ :  d();
      └ :}
      ┌ :int g(void) {
      │ :#if X
      │┌:  while (a) {
      ││:#elif Y
      ││:  while (b) {
      ││:#else
      ││:  while (c) {
      ││:#endif
      ││:    e();
      │└:  }
      └ :}
  `));
  it('a lost END in REXX harms only its own routine', () => check('rexx', `
      :do i = 1 to 2
      :  say i
      :exit
    ┌ :sub:
    │┌:  do 2
    │└:  end
    └ :return
  `));
  it('an end without a start, and crossing ends', async () => {
    await check('js', '\n:}\n:)\n:x\n');
    await check('sh', `
      ┌:if a; then
      │:  for x in y; do
      └:fi
       :done
    `);
    await check('html', `
       :<div>
       :  <b>
       :</i>
    `);
  });
});

const JS = ['function a() {', '  if (x) {', '    y();', '  }', '}', 'z();'];

describe('SHOWBLOCKS on the screen', () => {
  it('switches on and off, for the file type, and PROFILE shows it', async () => {
    const s = open(JS, undefined, 'js');
    const saved: boolean[] = [];
    s.host.saveProfile = (p) => void saved.push(p.showBlocks);
    const before = screen(s);
    await cmd(s, 'showblocks');
    expect(beside(s)).toEqual(['┌', '│┌', '││', '│└', '└', '']);
    await cmd(s, 'showblocks');
    expect(screen(s)).toEqual(before);
    await cmd(s, 'showblocks on');
    await cmd(s, 'showblocks on');
    await cmd(s, 'reset');
    expect(beside(s)[0]).toBe('┌');
    await cmd(s, 'showblocks off');
    expect(saved).toEqual([true, false, true, true, false]);
    await cmd(s, 'profile');
    expect(s.store.at(4)?.text).toContain('SHOWBLOCKS OFF');
    await cmd(s, 'showblocks maybe');
    expect(s.message?.short).toBe('Invalid operand');
  });
  it('works with HILITE OFF, and says when the language is unknown', async () => {
    const s = open(JS, undefined, 'js');
    await cmd(s, 'hi off');
    await shown(s);
    expect(beside(s)[0]).toBe('┌');
    const t = open(JS);
    await cmd(t, 'showblocks');
    expect([t.message?.short, beside(t)[0]]).toEqual(['No blocks here', '']);
  });
  it('colors levels that are side by side differently', async () => {
    const s = await shown(open(JS, undefined, 'js'));
    const row = s.render().lines[4]!;
    expect(row.filter((r) => /[┌│]/.test(r.text)).map((r) => r.fg)).toEqual(['blue', 'yellow']);
  });
  it('takes columns only as needed, and keeps them while a block is open for a moment', async () => {
    const s = await shown(open(['function a() {', '}', 'b'], undefined, 'js'), 24, 80);
    const at = (): number => screen(s)[3]!.indexOf('function');
    expect(at()).toBe(9);
    await type(s, 3, 0, 'if {');
    await cmd(s, 'find if');
    expect(at()).toBe(9);
    s.store.update(s.store.dataAt(2), { text: ' ' });
    expect([at(), beside(s)]).toEqual([9, ['', '', '']]);
  });
  it('does not move the text while a block is typed', async () => {
    const s = await shown(open(['A: PROC;', '  X = 1;', '', 'END A;'], undefined, 'pli'), 24, 80);
    const at = (): number => screen(s).find((row) => row.includes('A: PROC'))!.indexOf('A: PROC');
    expect(at()).toBe(9);
    await type(s, 3, 0, '  DO;');
    expect(at()).toBe(9);
    await type(s, 3, 5, ' IF X THEN DO; END;');
    expect(at()).toBe(9);
    // A typed block that is complete shows at once, and goes away with Enter when it is deleted.
    s.store.splice(s.store.dataAt(4), 0, ['    Y = 1;', '  END;'].map((t) => s.store.make(t)));
    expect(at()).toBe(10);
    s.store.splice(s.store.dataAt(3), 3);
    expect(at()).toBe(10);
    await s.handle({ type: 'key', key: 'Enter' });
    expect(at()).toBe(9);
  });
  it('sees a change of the indentation alone', async () => {
    const s = await shown(open(['if a', '&& b', '{', '  x();', '}'], undefined, 'c'));
    expect(beside(s)[0]).toBe('');
    await type(s, 2, 0, '  ');
    s.store.update(s.store.dataAt(2), { text: '  && b' });
    expect(beside(s)).toEqual(['┌', '│', '│', '│', '└']);
  });
  it('follows the width: the outermost levels only, and the last line is double where there are more', async () => {
    const s = open([...Array.from({ length: 14 }, (_, i) => `${' '.repeat(i)}{`), ...Array.from({ length: 14 }, () => '}')], undefined, 'c');
    for (const [cols, levels] of [[40, 4], [60, 6], [80, 8], [132, 13], [180, 14], [80, 8], [40, 4]] as const) {
      await shown(s, 31, cols);
      const frame = s.render();
      expect(beside(s)[levels - 1]).toBe(`${'│'.repeat(levels - 1)}┌`);
      expect(beside(s)[13]).toBe(levels < 14 ? `${'│'.repeat(levels - 1)}║` : `${'│'.repeat(13)}┌`);
      expect(frame.lines.every((row) => row.reduce((n, r) => n + (r.cells?.length ?? r.text.length), 0) === cols)).toBe(true);
    }
  });
  it('blocks that begin above or end below the screen go to its edge', async () => {
    const s = await shown(open(['{', ...Array.from({ length: 9000 }, () => ' x;'), ' {', ' }', '}'], undefined, 'c'), 10);
    expect(beside(s)).toEqual(['┌', '│', '│', '│', '│', '│', '│']);
    await cmd(s, 'locate 8990');
    expect(beside(s)).toEqual(['│', '│', '│', '│', '│', '│', '│', '│']);
    await cmd(s, 'bottom');
    expect(beside(s).slice(-4)).toEqual(['│', '│┌', '│└', '└']);
  });
  it('goes past excluded and special lines, and HEX rows', async () => {
    const s = await shown(open(JS, undefined, 'js'));
    const rows = (): string[] => screen(s).slice(3).map((r) => r.slice(1, 10));
    lc(s, 2, 'x');
    await s.enter();
    expect(rows().slice(0, 4)).toEqual(['000001┌  ', '- - - │┌ ', '000003││ ', '000004│└ ']);
    await cmd(s, 'reset');
    lc(s, 2, 'x3');
    await s.enter();
    // A block that is hidden as a whole has no line.
    expect(rows().slice(0, 3)).toEqual(['000001┌  ', '- - - │  ', '000005└  ']);
    await cmd(s, 'reset');
    lc(s, 3, 'cols');
    await s.enter();
    expect(rows().slice(1, 4)).toEqual(['000002│┌ ', '000003││ ', '=COLS>││ ']);
    await cmd(s, 'reset');
    await cmd(s, 'hex on');
    expect(rows().slice(12, 20)).toEqual(['000004│└ ', '      │  ', '      │  ', '      │  ', '000005└  ', '         ', '         ', '         ']);
  });
  it('the cursor, the mouse, typing and COLS use the columns of the text', async () => {
    const s = await shown(open(JS, undefined, 'js'), 24, 80);
    s.render();
    await s.handle({ type: 'mouse', action: 'down', at: { row: 4, col: 12 } });
    expect([s.cursor.zone, s.cursor.col]).toEqual(['text', 2]);
    expect(s.render().cursor).toEqual({ row: 4, col: 12 });
    await s.handle({ type: 'text', text: 'Q' });
    expect(texts(s)[1]).toBe('  Qif (x) {');
    expect(s.render().cursor.col).toBe(13);
    await s.handle({ type: 'key', key: 'Down' });
    expect([s.cursor.col, s.render().cursor]).toEqual([3, { row: 5, col: 13 }]);
    // A click on a block line goes to the line number.
    await s.handle({ type: 'mouse', action: 'down', at: { row: 4, col: 8 } });
    expect(s.cursor.zone).toBe('lc');
    await cmd(s, 'cols on');
    expect(screen(s)[2]!.slice(0, 20)).toBe(' =COLS>   ----+----1');
    expect(screen(s)[0]).toContain('COLUMNS 001 070');
  });
  it('scrolls sideways with wide characters, and never covers the text', async () => {
    const s = await shown(open(['{ 漢字漢字', `  ${'x'.repeat(200)}漢`, '}'], undefined, 'c'), 24, 80);
    expect(screen(s)[3]).toContain('000001┌ { 漢字漢字');
    s.show(1, 202);
    const { cursor } = s.render();
    expect(screen(s)[4]!.slice(1, 9)).toBe('000002│ ');
    expect(cursor.col).toBeGreaterThanOrEqual(9);
    expect(cursor.col).toBeLessThan(80);
    s.left = 3;
    // The first character is cut in half, so its other half is blank.
    expect(screen(s)[3]!.slice(0, 12)).toBe(' 000001┌  字漢');
  });
  it('keeps the cursor in sight when block lines make the text narrower', async () => {
    const s = open(['{', 'x'.repeat(90), '}'], undefined, 'c');
    s.show(1, 71);
    expect(s.render().cursor.col).toBe(79);
    s.profile.showBlocks = true;
    const { cursor } = s.render();
    expect(screen(s)[4]!.charAt(cursor.col)).toBe('x');
    expect(cursor.col).toBe(9 + 71 - s.left);
  });
  it('is display only: not in the file, the selection, the clipboard or FIND', async () => {
    const s = await shown(open(JS, undefined, 'js'));
    await s.handle({ type: 'edit', action: 'selectAll' });
    expect(s.selectedText()).toBe(JS.join('\n'));
    await s.handle({ type: 'edit', action: 'copy' });
    expect(s.host.clips.get('DEFAULT')).toEqual(JS);
    await s.handle({ type: 'key', key: 'Escape' });
    await cmd(s, "find '│'");
    expect(s.message?.short).toBe("No CHARS '│' found");
    await cmd(s, 'save');
    expect(texts(s)).toEqual(JS);
    expect(s.isDirty()).toBe(false);
  });
  it('a drag from the block lines selects from the start of the line', async () => {
    const s = await shown(open(JS, undefined, 'js'));
    s.render();
    await s.handle({ type: 'mouse', action: 'down', at: { row: 3, col: 7 } });
    await s.handle({ type: 'mouse', action: 'drag', at: { row: 4, col: 14 } });
    expect(s.selectedText()).toBe('function a() {\n  if');
  });
  it('TF without a column uses the width of the window, not what the lines leave', async () => {
    const words = ['{', Array.from({ length: 60 }, () => 'word').join(' '), '}'];
    const flowed = async (on: boolean): Promise<string[]> => {
      const s = open(words, undefined, 'c');
      await cmd(s, `showblocks ${on ? 'on' : 'off'}`);
      lc(s, 2, 'tf');
      await s.enter();
      return texts(s);
    };
    expect(await flowed(true)).toEqual(await flowed(false));
  });
  it('is fast with any file: the first search, and after an edit', () => {
    // Ends that find no partner once took seconds, because each one looked through all open blocks.
    for (const [lang, start, end] of [['HTML', '<a>', '</b>'], ['SH', 'if a', 'done'], ['PLI', 'A: DO;', 'END X;'], ['JS', '  {', ' }'], ['REXX', 'do', 'x: return']] as const) {
      const { store } = open(Array.from({ length: 60000 }, (_, i) => (i < 30000 ? start : end)));
      const finder = new BlockFinder();
      const before = performance.now();
      finder.update(store.lines, store.version, lang);
      expect(performance.now() - before).toBeLessThan(1500);
    }
  });
  it('frees what it knows when asked to', () => {
    const { store } = open(['{', '}']);
    const finder = new BlockFinder();
    finder.update(store.lines, store.version, 'JS');
    expect(finder.blocks).toHaveLength(1);
    finder.clear();
    expect([finder.blocks, finder.depth]).toEqual([[], 0]);
    finder.update(store.lines, store.version, 'JS');
    expect(finder.blocks).toHaveLength(1);
  });
  it('works in browse', async () => {
    const s = open(JS, undefined, 'js');
    Object.assign(s, { readOnly: true });
    expect(beside(await shown(s))[1]).toBe('│┌');
  });
});

describe('after changes', () => {
  it('gives the same blocks as a new search in the whole file', () => {
    const pieces: Partial<Record<HiliteLanguage, string[]>> = {
      JS: ['a', '{', '}', 'f(', ') {', '/*', '*/', '`', '', '// {', '}).then(() => {'],
      PLI: ['X: PROC;', 'X:', 'DO;', 'END;', 'END X;', 'A = (', '/*', '*/', '', 'IF A THEN', ' DO; END;', 'ELSE', 'END', 'X;', 'SELECT;', 'WHEN (1)', 'Y = 1;', 'L: M:'],
      REXX: ['do', 'end', 'x:', 'return', 'say a,', 'if a then', '/*', '*/', '', 'select', 'else', 'then ,', 'when a then', 'call x', 'signal x', 'y: procedure', ' exec sql', 'end-exec', 'nop; else if b'],
      C: ['f() {', '}', '#if A', '#else', '#endif', '{', ')', '/*', '*/', ' } }'],
      COBOL: ['IF A', 'END-IF', 'PERFORM', 'UNTIL A', 'END-PERFORM', 'X.', 'EXEC SQL', 'END-EXEC', '      *', 'ELSE', 'PERFORM X', 'TIMES', 'EVALUATE A', 'WHEN 1', 'END-EVALUATE'],
      HTML: ['<div', '>', '</div>', '<p>', '<script>', '{', '}', '</script>', '<!--', '-->', '/>'],
      SH: ['if a', 'fi', 'f()', '{', '}', "'", 'cat <<X', 'X', 'case a in', 'esac', '', 'for ((;;)) {', 'elif b', 'done|x)', 'for a in b; do', 'done'],
    };
    for (const [lang, parts] of Object.entries(pieces)) {
      const part = fc.constantFrom(...parts);
      const edit = fc.record({ at: fc.nat(60), remove: fc.nat(4), add: fc.array(part, { maxLength: 4 }), kind: fc.constantFrom<LineKind>('data', 'data', 'data', 'note') });
      fc.assert(fc.property(fc.array(part, { maxLength: 40 }), fc.array(edit, { maxLength: 12 }), (start, edits) => {
        const { store } = open(start);
        const kept = new BlockFinder();
        kept.update(store.lines, store.version, lang as HiliteLanguage);
        const states = [store.snapshot()];
        for (const e of edits) {
          const at = Math.min(e.at, store.length);
          // Undo brings old lines back, in their old places.
          if (e.at > 55) store.restore(states[e.at % states.length]!);
          else if (e.remove === e.add.length && at + e.remove <= store.length) e.add.forEach((text, i) => store.update(at + i, { text }));
          else store.splice(at, e.remove, e.add.map((text) => store.make(text, e.kind)));
          states.push(store.snapshot());
          const fresh = new BlockFinder();
          kept.update(store.lines, store.version, lang as HiliteLanguage);
          fresh.update(store.lines, store.version, lang as HiliteLanguage);
          expect(kept.blocks).toEqual(fresh.blocks);
          // Lines of one level never overlap, and each is inside the file.
          const ends: number[] = [];
          for (const b of fresh.blocks) {
            expect(b.start >= (ends[b.level] ?? 0) && b.end > b.start && b.end < store.length).toBe(true);
            ends[b.level] = b.end;
          }
        }
      }), { numRuns: 150 });
    }
  });

  it('finds exactly the blocks of correct REXX programs', () => {
    type Block = readonly [start: number, end: number, branches: readonly number[]];
    fc.assert(fc.property(fc.array(fc.nat(999), { maxLength: 200, size: 'max' }), fc.boolean(), (choices, numbered) => {
      const text: string[] = [];
      const wanted: Block[] = [];
      let used = 0;
      /** A number below n. Without choices it is 0, so that each program ends. */
      const pick = (n: number): number => (choices[used++] ?? 0) % n;
      const add = (indent: number, line: string): number => text.push(' '.repeat(indent) + line) - 1;
      const block = (start: number, branches: readonly number[] = []): void => {
        if (text.length - 1 > start) wanted.push([start, text.length - 1, branches]);
      };
      const leave = ['return', 'exit 8', 'return x + 1 /* end */', 'signal fail'];
      const simple = ['say 1', "call r1 'do'", '"EXECIO 1 DISKR IN"', 'if a then b = 1; else b = 2', 'do 3; nop; end', 'nop /* if then do */', "say 'a',\n 'end'", 'exec cics receive\n map(x) end-exec', 'x = 1; end = 2'];
      /** THEN, ELSE and WHEN take one statement, so the last one, which is two, is not for them. */
      const single = (indent: number, kinds = simple.length - 1): void => { for (const line of simple[pick(kinds)]!.split('\n')) add(indent, line); };
      const body = (indent: number, leaves = false): void => {
        for (let n = pick(3); n >= 0; n--) statement(indent);
        if (leaves) final(indent);
      };
      /** What runs after THEN or ELSE. DO gets no line of its own here. */
      const part = (indent: number, leaves: boolean): void => {
        if (pick(3) === 0) { if (leaves) add(indent, leave[pick(4)]!); else single(indent); return; }
        add(indent, leaves || pick(2) ? 'do' : 'do i = 1 to 3');
        body(indent + 2, leaves);
        add(indent, 'end');
      };
      const condition = (indent: number, leaves: boolean): void => {
        const start = add(indent, pick(2) ? 'if a = 1 then' : 'if then.1 > (else + 1) then /* do */');
        const branches: number[] = [];
        part(indent + 2, leaves);
        while (pick(3) === 1) { branches.push(add(indent, 'else if b then')); part(indent + 2, leaves); }
        if (leaves || pick(2)) { branches.push(add(indent, pick(2) ? 'else' : 'else /* do */')); part(indent + 2, leaves); }
        block(start, branches);
      };
      const choice = (indent: number, leaves: boolean): void => {
        const start = add(indent, 'select');
        const branches: number[] = [];
        for (let n = pick(3); n >= 0; n--) {
          branches.push(add(indent + 2, 'when a = 1 then'));
          if (pick(3) === 1) condition(indent + 4, leaves); else if (leaves) add(indent + 4, 'return 1'); else single(indent + 4);
        }
        branches.push(add(indent + 2, 'otherwise'));
        body(indent + 4, leaves);
        add(indent, 'end');
        block(start, branches);
      };
      const loop = (indent: number): void => {
        const start = add(indent, ['do i = 1 to 3', 'do forever', 'do while a'][pick(3)]!);
        body(indent + 2);
        add(indent, 'end');
        block(start);
      };
      function statement(indent: number): void {
        const kind = indent > 10 ? 0 : pick(6);
        if (kind === 1) condition(indent, false);
        else if (kind === 2) choice(indent, false);
        else if (kind === 3) loop(indent);
        else single(indent, simple.length);
      }
      /** The last statement of a routine: nothing runs behind it. */
      function final(indent: number): void {
        const kind = indent > 10 ? 0 : pick(5);
        if (kind === 1) condition(indent, true);
        else if (kind === 2) choice(indent, true);
        else if (kind === 3) {
          const start = add(indent, 'do');
          body(indent + 2, true);
          add(indent, 'end');
          block(start);
        } else add(indent, leave[pick(4)]!);
      }
      add(0, '/* REXX */');
      body(0);
      add(0, 'exit');
      for (let n = pick(4); n >= 0; n--) {
        const start = add(0, [`r${n}:`, `r${n}: procedure expose a.`, `r${n}: /* call */`][pick(3)]!);
        // A label that nothing calls counts behind a statement that leaves.
        body(2, true);
        block(start);
        if (pick(2)) add(0, '/* next */');
      }
      const start = add(0, 'fail:');
      add(2, 'exit 12');
      block(start);
      // A branch on the last line has no mark of its own, so it does not count.
      const name = (start: number, end: number, branches: readonly number[]): string => `${start + 1}-${end + 1} ${branches.filter((x) => x < end).map((x) => x + 1).join()}`;
      const expected = wanted.map((b) => name(...b)).sort();
      const rows = numbered ? text.map((t, i) => t.padEnd(72) + String(i).padStart(8, '0')) : text;
      const { store } = open(rows);
      const finder = new BlockFinder();
      finder.update(store.lines, store.version, 'REXX');
      expect(finder.complete).toBe(true);
      expect(finder.blocks.map((b) => name(b.start, b.end, b.branches)).sort(), text.join('\n')).toEqual(expected);
    }), { numRuns: 400 });
  });
});
