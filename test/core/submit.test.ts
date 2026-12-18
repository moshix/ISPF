import { describe, expect, it } from 'vitest';
import { PICK } from '@ispf/core';
import { cmd, lc, open } from './helpers.ts';

type Sent = { text: string; number: number }[];

/** A session whose host keeps what SUBMIT sends. */
function session(lines: readonly string[]): { s: ReturnType<typeof open>; sent: Sent[] } {
  const s = open(lines);
  const sent: Sent[] = [];
  s.host.submit = async (l) => { sent.push(l.map((x) => ({ ...x }))); return 0; };
  return { s, sent };
}

describe('SUBMIT in the editor', () => {
  it('sends all data lines as they are now, also hidden ones, but no special lines', async () => {
    const { s, sent } = session(['//A JOB 1', '//S EXEC PGM=X', '//']);
    s.store.splice(1, 0, [s.store.make('a note', 'note'), s.store.make('info', 'info')]);
    await cmd(s, 'X ALL');
    await cmd(s, 'SUB');
    expect(sent).toEqual([[{ text: '//A JOB 1', number: 1 }, { text: '//S EXEC PGM=X', number: 2 }, { text: '//', number: 3 }]]);
  });

  it('sends a label range, or the picked lines', async () => {
    const { s, sent } = session(['x', '//A JOB 1', '//S EXEC PGM=X', 'y']);
    lc(s, 2, '.A');
    lc(s, 3, '.B');
    await cmd(s, '');
    await cmd(s, 'SUBMIT .A .B');
    expect(sent.at(-1)).toEqual([{ text: '//A JOB 1', number: 2 }, { text: '//S EXEC PGM=X', number: 3 }]);
    lc(s, 3, PICK.line);
    await cmd(s, '');
    await cmd(s, 'SUBMIT');
    expect(sent.at(-1)).toEqual([{ text: '//S EXEC PGM=X', number: 3 }]);
    await cmd(s, `SUBMIT ${PICK.operand}`);
    expect(sent).toHaveLength(3);
    await cmd(s, `SUBMIT .A .B ${PICK.operand}`);
    expect(s.message?.short).toBe('Conflicting operands');
  });

  it('refuses unknown operands, one label, and works without a host only with a message', async () => {
    const { s, sent } = session(['//A JOB 1']);
    await cmd(s, 'SUBMIT NOW');
    expect(s.message?.short).toBe('Invalid operand');
    lc(s, 1, '.A');
    await cmd(s, '');
    await cmd(s, 'SUBMIT .A');
    expect(s.message?.short).toBe('Put in two labels');
    expect(sent).toHaveLength(0);
    const bare = open(['//A JOB 1']);
    await cmd(bare, 'SUBMIT');
    expect(bare.message?.short).toBe('SUBMIT not available');
  });
});
