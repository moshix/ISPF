import { describe, expect, test } from 'vitest';
import { UsageError, parseCommandLine } from '@ispf/cli';
import { clipboardTools, osc52 } from '@ispf/tui';

const BASE = { action: 'edit', window: false, wait: false, newWindow: false, browse: false };

describe('command line', () => {
  const good: [string[], object][] = [
    [[], BASE],
    [['a.txt'], { ...BASE, file: 'a.txt' }],
    [['-w'], { ...BASE, window: true }],
    [['-wb', 'a'], { ...BASE, window: true, browse: true, file: 'a' }],
    [['--window', '--wait', '--new-window', 'a'], { ...BASE, window: true, wait: true, newWindow: true, file: 'a' }],
    [['-g', '10', 'a'], { ...BASE, file: 'a', line: 10 }],
    [['a', '--goto=10:5'], { ...BASE, file: 'a', line: 10, col: 5 }],
    [['a', '+23'], { ...BASE, file: 'a', line: 23 }],
    [['+23:4', 'a'], { ...BASE, file: 'a', line: 23, col: 4 }],
    [['a', 'b'], { ...BASE, file: 'a', second: { file: 'b' } }],
    [['a', '+23', '-b', 'b', '+5:2'], { ...BASE, browse: true, file: 'a', line: 23, second: { file: 'b', line: 5, col: 2 } }],
    [['a', '-g', '3', 'b', '+5'], { ...BASE, file: 'a', line: 3, second: { file: 'b', line: 5 } }],
    [['./+23', '+x', '+4'], { ...BASE, file: './+23', second: { file: '+x', line: 4 } }],
    [['--', 'a', '+23'], { ...BASE, file: 'a', second: { file: '+23' } }],
    [['--', '-w'], { ...BASE, file: '-w' }],
    [['--help'], { action: 'help' }],
    [['--version'], { action: 'version' }],
  ];
  for (const [args, expected] of good) test(args.join(' ') || '(none)', () => expect(parseCommandLine(args)).toEqual(expected));

  const bad = [['a', 'b', 'c'], ['-w', 'a', 'b'], ['+23'], ['a', '+0'], ['a', '+2x'], ['a', '+1', '+2'], ['+1', '+2', 'a'], ['a', '+1', '-g', '2'], ['--nope'], ['-g'], ['-g', '0', 'a'], ['-g', 'x', 'a'], ['-g', '1:', 'a'], ['-g', '1'], ['-b'], ['--wait', 'a'], ['--new-window'], ['']];
  for (const args of bad) test(`error: ${args.join(' ')}`, () => expect(() => parseCommandLine(args)).toThrow(UsageError));
});

describe('clipboard', () => {
  test('programs for each system', () => {
    const names = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] => clipboardTools(env, platform).write.map((t) => t.command);
    expect(names({}, 'darwin')).toEqual(['/usr/bin/pbcopy']);
    expect(names({ WAYLAND_DISPLAY: 'w', DISPLAY: ':0' }, 'linux')).toEqual(['wl-copy', 'xclip', 'xsel']);
    expect(names({}, 'linux')).toEqual([]);
  });
  test('OSC 52', () => {
    expect(osc52('é')).toBe('\x1b]52;c;w6k=\x07');
    expect(osc52('x'.repeat(100_000))).toBe('');
  });
});
