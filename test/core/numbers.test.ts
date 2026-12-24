import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CommandError, defaultProfile, freshNumbers, planNumbers, profileLines, type EditSession } from '@ispf/core';
import { cmd, lc, open, screen, texts, type } from './helpers.ts';

const fixed = (lines: string[], lrecl = 80, kind = 'TXT'): ReturnType<typeof open> => {
  const s = open(lines, undefined, kind);
  s.profile.lrecl = lrecl;
  return s;
};

describe('choosing sequence numbers', () => {
  it('keeps numbers in order and fills the others in steps of 100, 10 or 1, as in the manual', () => {
    // The example of AUTONUM: a line inserted between 000100 and 000200 gets 000110.
    expect(planNumbers([100, undefined, 200], 99_999_999)).toEqual([100, 110, 200]);
    // The figure of MOVE: six lines between 000400 and 000500 get 000410 to 000460.
    expect(planNumbers([400, ...new Array<undefined>(6), 500], 99_999_999)).toEqual([400, 410, 420, 430, 440, 450, 460, 500]);
    expect(planNumbers([undefined, undefined, undefined], 999_999)).toEqual([100, 200, 300]);
    // A number out of order is renumbered; the others stay.
    expect(planNumbers([100, 50, 300], 999_999)).toEqual([100, 200, 300]);
    expect(planNumbers([100, 50, 200], 999_999)).toEqual([100, 110, 200]);
  });

  it('always gives ascending numbers that fit, keeping as many as possible (property)', () => {
    fc.assert(fc.property(fc.array(fc.option(fc.integer({ min: 0, max: 2000 }), { nil: undefined }), { maxLength: 60 }), (values) => {
      const out = planNumbers(values, 999_999);
      return out.length === values.length && out.every((v, i) => v >= 1 && v <= 999_999 && (i === 0 || v > out[i - 1]!));
    }), { numRuns: 500 });
  });

  it('numbers from 100 by 100, and by less when the lines would not fit (RENUM)', () => {
    expect(freshNumbers(3, 999_999)).toEqual([100, 200, 300]);
    expect(freshNumbers(20_000, 999_999).at(-1)).toBeLessThanOrEqual(999_999);
    expect(() => freshNumbers(1_000_000, 999_999)).toThrow(CommandError);
  });
});

describe('NUMBER', () => {
  it('numbers the last 8 columns of fixed-length records with STD', async () => {
    const s = fixed(['//JOB1  JOB', '//STEP1 EXEC PGM=X']);
    await cmd(s, 'NUMBER ON STD');
    expect(texts(s)).toEqual([`${'//JOB1  JOB'.padEnd(72)}00000100`, `${'//STEP1 EXEC PGM=X'.padEnd(72)}00000200`]);
    expect(s.message).toBeUndefined();
    expect(profileLines(s.profile, true)[0]).toContain('NUMBER ON STD');
    // The default bounds leave out the numbers, as in table 3 of the manual.
    expect(s.bounds).toEqual({ left: 0, right: 72 });
  });

  it('numbers the first 8 columns of variable-length records, and scrolls them out of view', async () => {
    const s = open(['        first', '        second']);
    await cmd(s, 'NUMBER ON');
    expect(texts(s)).toEqual(['00000100first', '00000200second']);
    expect(s.left).toBe(8);
    expect(s.bounds.left).toBe(8);
    // The line command field shows the sequence number.
    expect(screen(s).join('\n')).toContain('000100 first');
    await cmd(s, 'NUMBER OFF');
    expect(texts(s)).toEqual(['00000100first', '00000200second']);
    expect(s.left).toBe(0);
    expect(s.bounds.left).toBe(0);
  });

  it('numbers columns 1 to 6 with COBOL, the default for COBOL files', async () => {
    const s = open(['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. X.'], undefined, 'CBL');
    await cmd(s, 'NUMBER');
    expect(texts(s)).toEqual(['000100 IDENTIFICATION DIVISION.', '000200 PROGRAM-ID. X.']);
    expect(s.profile.numberFormat).toBe('COBOL');
    const both = fixed(['       A.'], 80, 'CBL');
    await cmd(both, 'NUMBER ON STD COBOL DISPLAY');
    expect(texts(both)).toEqual([`000100 A.${' '.repeat(63)}00000100`]);
    expect(both.left).toBe(0);
  });

  it('refuses to overlay text and changes nothing then', async () => {
    const s = open(['hello world', '        ok']);
    const before = s.store.lines;
    await cmd(s, 'NUMBER ON STD');
    expect(s.message?.short).toBe('Number field not blank');
    expect(s.message?.long).toContain('Line 1 has "hello wo" in columns 1-8');
    expect(s.store.lines).toBe(before);
    expect(s.profile.number).toBe(false);
    await cmd(s, 'RENUM');
    expect(s.message?.short).toBe('Number field not blank');
    const v = open(['        x']);
    await cmd(v, 'NUMBER ON STD COBOL');
    expect(v.message?.short).toBe('Invalid number format');
  });

  it('keeps numbers in order and fills in new lines', async () => {
    const s = fixed(['A'.padEnd(72) + '00000100', 'B', 'C'.padEnd(72) + '00000200']);
    await cmd(s, 'NUMBER ON');
    expect(texts(s).map((t) => t.slice(72))).toEqual(['00000100', '00000110', '00000200']);
    // In number mode, Enter gives new lines numbers too.
    lc(s, 1, 'R');
    await s.enter();
    // The repeated line has the same number as the first one, so it gets a new one.
    expect(texts(s).map((t) => t.slice(72))).toEqual(['00000100', '00000101', '00000110', '00000200']);
  });

  it('marks a line with text in the field ==ERR> after Enter, and keeps its text', async () => {
    const s = open(['        a']);
    await cmd(s, 'NUMBER ON');
    await type(s, 1, 0, 'TYPED!!!');
    await s.enter();
    expect(texts(s)).toEqual(['TYPED!!!00000100a']);
    expect(s.store.at(s.store.dataAt(1))?.flag).toBe('ERR');
    expect(s.message?.short).toBe('Line(s) not numbered');
  });

  it('RENUM numbers all lines again from 100', async () => {
    const s = fixed(['A'.padEnd(72) + '00000105', 'B'.padEnd(72) + '00000107']);
    await cmd(s, 'RENUM');
    expect(texts(s).map((t) => t.slice(72))).toEqual(['00000100', '00000200']);
    expect(s.profile.number).toBe(true);
    await cmd(s, 'RENUM OFF');
    expect(s.message?.short).toBe('Invalid operand');
  });

  it('UNNUMBER blanks the fields and turns number mode off', async () => {
    const s = fixed(['A']);
    await cmd(s, 'UNNUMBER');
    expect(s.message?.short).toBe('Number mode not on');
    await cmd(s, 'NUMBER ON');
    await cmd(s, 'UNNUM');
    expect(texts(s)).toEqual(['A']);
    expect(s.profile.number).toBe(false);
    const v = open(['        x']);
    await cmd(v, 'NUM ON');
    await cmd(v, 'UNN');
    expect(texts(v)).toEqual(['        x']);
  });

  it('AUTONUM renumbers when the data is saved', async () => {
    const s = fixed(['A'.padEnd(72) + '00000100', 'B'.padEnd(72) + '00000150']);
    await cmd(s, 'AUTONUM ON');
    expect(profileLines(s.profile, true)[2]).toContain('AUTONUM ON');
    await cmd(s, 'NUMBER ON');
    await cmd(s, 'SAVE');
    expect(s.host.files.get('TEST')?.map((t) => t.slice(72))).toEqual(['00000100', '00000200']);
    await cmd(s, 'NONUMBER');
    expect(s.profile.number).toBe(false);
  });

  it('UNDO restores the text and number mode exactly (property)', async () => {
    const line = fc.oneof(fc.constantFrom('', '        a', 'x', 'Grüße 漢字', '00000100', '000100 COBOL'), fc.string({ maxLength: 12 }));
    const command = fc.constantFrom('NUMBER ON', 'NUMBER ON STD', 'NUMBER ON COBOL', 'RENUM', 'RENUM COBOL', 'UNNUMBER', 'NUMBER OFF', 'AUTONUM ON');
    await fc.assert(fc.asyncProperty(fc.array(line, { maxLength: 8 }), fc.array(command, { minLength: 1, maxLength: 4 }), fc.boolean(), async (lines, commands, isFixed) => {
      const s = isFixed ? fixed(lines) : open(lines);
      const start = texts(s).join('\n');
      const seen = new Set([start]);
      for (const c of commands) {
        await cmd(s, c);
        seen.add(texts(s).join('\n'));
      }
      // Each UNDO goes back to an earlier text, and in the end to the first one.
      for (let i = 0; i <= commands.length; i++) {
        await cmd(s, 'UNDO');
        if (!seen.has(texts(s).join('\n'))) return false;
      }
      return texts(s).join('\n') === start;
    }), { numRuns: 150 });
  });

  it('UNDO of NUMBER ON gives back the text and number mode off', async () => {
    const s = open(['        a', '        b']);
    await cmd(s, 'NUMBER ON');
    await cmd(s, 'UNDO');
    expect(texts(s)).toEqual(['        a', '        b']);
    expect(s.profile.number).toBe(false);
    // UNDO again comes back with the numbers when REDO is used.
    await s.handle({ type: 'edit', action: 'redo' });
    expect(texts(s)).toEqual(['00000100a', '00000200b']);
    expect(s.profile.number).toBe(true);
  });

  it('is in the profile and queried by macros as in ISPF', () => {
    const p = { ...defaultProfile('X'), number: true, numberFormat: 'STD COBOL' as const, numberDisplay: true };
    expect(profileLines(p, true)[0]).toContain('NUMBER ON STD COBOL DISPLAY');
    expect(profileLines(defaultProfile('X'), true)[0]).toContain('NUMBER OFF');
  });

  it('numbers 100,000 lines quickly, and Enter stays fast', async () => {
    const s = open(Array.from({ length: 100_000 }, (_, i) => `        line ${i}`));
    let started = performance.now();
    await cmd(s, 'NUMBER ON');
    expect(performance.now() - started).toBeLessThan(3000);
    started = performance.now();
    await cmd(s, '');
    await cmd(s, 'DOWN 5');
    expect(performance.now() - started).toBeLessThan(1000);
    expect(texts(s)[99_999]).toBe('10000000line 99999');
  });
});

describe('HIDE', () => {
  const hidden = async (): Promise<EditSession> => {
    // The example of the manual: three lines hidden after line 20, one after line 60.
    const s = open(Array.from({ length: 10 }, (_, i) => `example text line number ${String((i + 1) * 10).padStart(5, '0')}`));
    for (const n of [3, 4, 5, 7]) lc(s, n, 'X');
    await s.enter();
    return s;
  };

  it('takes away the rows for excluded lines, and RESET HIDE brings them back', async () => {
    const s = await hidden();
    expect(screen(s).join('\n')).toContain('3 LINE(S) NOT DISPLAYED');
    await cmd(s, 'HIDE X');
    const rows = screen(s);
    expect(rows.join('\n')).not.toContain('NOT DISPLAYED');
    expect(rows.slice(3, 9).map((r) => r.slice(7).trim())).toEqual(['00010', '00020', '00060', '00080', '00090', '00100'].map((n) => `example text line number ${n}`));
    // The number of the line before hidden lines is underscored, as are the fields in row 1.
    const frame = s.render();
    const underlined = frame.lines.flatMap((runs, row) => runs.filter((r) => r.underline && row > 1).map((r) => `${row}:${r.text}`));
    expect(underlined).toEqual(['4:000002', '5:000006']);
    await cmd(s, 'RESET HIDE');
    expect(screen(s).join('\n')).toContain('3 LINE(S) NOT DISPLAYED');
    expect(s.dataLines().filter((l) => l.excluded)).toHaveLength(4);
  });

  it('plain RESET also shows the rows again, and scrolling goes over hidden lines', async () => {
    const s = await hidden();
    await cmd(s, 'HIDE EXCLUDED');
    s.top = 1;
    await cmd(s, 'DOWN 1');
    expect(s.store.at(s.top)?.text).toContain('00060');
    await cmd(s, 'UP 1');
    expect(s.store.at(s.top)?.text).toContain('00020');
    await cmd(s, 'RESET');
    expect(s.hideExcluded).toBe(false);
    await cmd(s, 'HIDE');
    expect(s.message?.short).toBe('Enter HIDE X');
  });

  it('works in windows of every size', async () => {
    for (const [rows, cols] of [[4, 20], [24, 40], [30, 180]] as const) {
      const s = await hidden();
      s.resize(rows, cols);
      await cmd(s, 'HIDE X');
      const shown = screen(s);
      expect(shown).toHaveLength(rows);
      expect(shown.every((r) => r.length <= cols)).toBe(true);
    }
  });
});

describe('MOVE', () => {
  const withDelete = (lines: string[]): ReturnType<typeof open> & { deleted: string[] } => {
    const s = open(lines) as ReturnType<typeof open> & { deleted: string[] };
    s.deleted = [];
    s.host.deleteText = async (name, moved) => {
      const now = s.host.files.get(name);
      if (!now || now.join('\n') !== moved.join('\n')) throw new CommandError('File changed', `${name} was changed`);
      s.host.files.delete(name);
      s.deleted.push(name);
    };
    return s;
  };

  it('moves a file to an A or B destination and deletes it only when the data is saved', async () => {
    const s = withDelete(['one', 'two']);
    s.host.files.set('TODATA', ['a', 'b']);
    lc(s, 1, 'A');
    await cmd(s, 'MOVE TODATA');
    expect(texts(s)).toEqual(['one', 'a', 'b', 'two']);
    expect(s.message?.short).toBe('TODATA moved');
    expect(s.host.files.has('TODATA')).toBe(true);
    await cmd(s, 'SAVE');
    expect(s.host.files.has('TODATA')).toBe(false);
    expect(s.message?.long).toContain('TODATA deleted');
  });

  it('takes AFTER and BEFORE with a label, and needs a destination in a file with lines', async () => {
    const s = withDelete(['one', 'two']);
    s.host.files.set('X', ['x']);
    await cmd(s, 'MOVE X');
    expect(s.message?.short).toBe('Enter "A" or "B" line cmd');
    await cmd(s, 'MOVE X BEFORE .ZF');
    expect(texts(s)).toEqual(['x', 'one', 'two']);
    await cmd(s, 'MOVE X AFTER .ZL');
    expect(s.message?.short).toBe('Already moved');
    s.host.files.set('Z', ['z']);
    await cmd(s, 'MOVE Z 1 2 AFTER .ZL');
    expect(s.message?.short).toBe('Too many operands');
  });

  it('keeps the file after UNDO, CANCEL, or a change of the file by another program', async () => {
    const s = withDelete(['one']);
    s.host.files.set('X', ['x']);
    await cmd(s, 'MOVE X AFTER .ZL');
    await cmd(s, 'UNDO');
    await cmd(s, 'SAVE');
    expect(s.host.files.get('X')).toEqual(['x']);
    // REDO brings the lines back, and the next save deletes the file.
    await s.handle({ type: 'edit', action: 'redo' });
    expect(texts(s)).toEqual(['one', 'x']);
    s.host.files.set('X', ['x', 'added elsewhere']);
    await cmd(s, 'SAVE');
    expect(s.host.files.get('X')).toEqual(['x', 'added elsewhere']);
    expect(s.message?.short).toBe('Moved file kept');
    const c = withDelete(['one']);
    c.host.files.set('Y', ['y']);
    await cmd(c, 'MOVE Y AFTER .ZL');
    c.host.confirmLeave = () => false;
    await cmd(c, 'CANCEL');
    expect(c.closed).toBe('cancelled');
    expect(c.host.files.get('Y')).toEqual(['y']);
  });

  it('is refused in browse and where files cannot be deleted', async () => {
    const s = open(['a']);
    s.host.files.set('X', ['x']);
    await cmd(s, 'MOVE X AFTER .ZL');
    expect(s.message?.short).toBe('MOVE not available');
    expect(texts(s)).toEqual(['a']);
  });

  it('never loses text: the moved lines are in the session or in the file (property)', async () => {
    const actions = fc.array(fc.constantFrom('UNDO', 'SAVE', 'D', 'REDO'), { maxLength: 5 });
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('p', 'q', 'Grüße'), { minLength: 1, maxLength: 4 }), actions, async (moved, steps) => {
      const s = withDelete(['own']);
      s.host.files.set('SRC', moved);
      await cmd(s, 'MOVE SRC AFTER .ZL');
      // The file goes only in a save that wrote all of the moved lines.
      const safe = async (step: () => Promise<void>): Promise<boolean> => {
        const before = s.host.files.has('SRC');
        await step();
        return !before || s.host.files.has('SRC') || (s.host.files.get('TEST') ?? []).join('\n').includes(moved.join('\n'));
      };
      for (const step of [...steps, 'SAVE']) {
        const ok = await safe(async () => {
          if (step === 'D') { if (s.store.dataCount > 1) { lc(s, 2, 'D'); await s.enter(); } } else if (step === 'REDO') await s.handle({ type: 'edit', action: 'redo' });
          else await cmd(s, step);
        });
        if (!ok) return false;
      }
      return true;
    }), { numRuns: 200 });
  });
});

describe('number mode of a profile', () => {
  it('goes off for a file without numbers, with ==MSG> lines, and stays on for a numbered one', async () => {
    const { EditSession } = await import('@ispf/core');
    const s0 = open(['        a']);
    const host = s0.host;
    host.loadProfile = (name) => ({ ...defaultProfile(name), number: true, numberFormat: 'STD' });
    const plain = new EditSession('P', 'TXT', [{ text: '        a' }, { text: 'text' }], host);
    expect(plain.profile.number).toBe(false);
    expect(plain.store.lines.filter((l) => l.kind === 'msg').map((l) => l.text.trim())).toEqual([
      '-CAUTION- Profile changed to NUMBER OFF (from NUMBER ON STD).', 'Data does not have valid standard numbers.',
    ]);
    expect(plain.isDirty()).toBe(false);
    plain.command = '';
    await plain.enter();
    expect(plain.dataLines().map((l) => l.text)).toEqual(['        a', 'text']);
    const numbered = new EditSession('N', 'TXT', [{ text: '00000100a' }, { text: '00000200b' }], host);
    expect(numbered.profile.number).toBe(true);
  });
});

describe('typing in number mode', () => {
  it('starts an inserted line after the numbers, which it then gets', async () => {
    const s = open(['        a', '        b']);
    await cmd(s, 'NUMBER ON');
    lc(s, 1, 'I');
    await s.enter();
    expect(s.cursor.col).toBe(8);
    await s.handle({ type: 'text', text: 'new 漢字' });
    s.command = '';
    await s.enter();
    expect(texts(s)).toEqual(['00000100a', '00000110new 漢字', '00000200b']);
  });
});
