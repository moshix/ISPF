import { describe, expect, test } from 'vitest';
import { KeyDecoder, WAIT, detectFlavor, type DecodedEvent, type KeyFlavor } from '@ispf/tui';

const fn = (number: number): DecodedEvent => ({ type: 'function', number });
const key = (name: string, shift = false): unknown => (shift ? { type: 'key', key: name, shift } : { type: 'key', key: name });
const text = (t: string): DecodedEvent => ({ type: 'text', text: t });
const decode = (input: string, flavor?: KeyFlavor): DecodedEvent[] => new KeyDecoder(flavor).push(Buffer.from(input));

/** F1 to F12, then Shift+F1 to F12, as each terminal sends them. */
const TERMINALS: Record<string, { flavor: KeyFlavor; first?: number; keys: string[] }> = {
  xterm: {
    flavor: 'xterm',
    keys: [
      '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS', '\x1b[15~', '\x1b[17~', '\x1b[18~', '\x1b[19~', '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~',
      '\x1b[1;2P', '\x1b[1;2Q', '\x1b[1;2R', '\x1b[1;2S', '\x1b[15;2~', '\x1b[17;2~', '\x1b[18;2~', '\x1b[19;2~', '\x1b[20;2~', '\x1b[21;2~', '\x1b[23;2~', '\x1b[24;2~',
    ],
  },
  'linux console': {
    flavor: 'xterm',
    keys: [
      '\x1b[[A', '\x1b[[B', '\x1b[[C', '\x1b[[D', '\x1b[[E', '\x1b[17~', '\x1b[18~', '\x1b[19~', '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~',
      '\x1b[25~', '\x1b[26~', '\x1b[28~', '\x1b[29~', '\x1b[31~', '\x1b[32~', '\x1b[33~', '\x1b[34~',
    ],
  },
  'Terminal.app Shift+F5 to F12': {
    flavor: 'apple', first: 17,
    keys: ['\x1b[25~', '\x1b[26~', '\x1b[28~', '\x1b[29~', '\x1b[31~', '\x1b[32~', '\x1b[33~', '\x1b[34~'],
  },
  'rxvt Shift+F3 to F12': {
    flavor: 'rxvt', first: 15,
    keys: ['\x1b[25~', '\x1b[26~', '\x1b[28~', '\x1b[29~', '\x1b[31~', '\x1b[32~', '\x1b[33~', '\x1b[34~', '\x1b[23$', '\x1b[24$'],
  },
  'Esc prefix': {
    flavor: 'xterm',
    keys: [...'1234567890-=!@#$%^&*()_+'].map((c) => `\x1b${c}`),
  },
};

describe('function keys', () => {
  for (const [name, { flavor, first = 1, keys }] of Object.entries(TERMINALS)) {
    test(name, () => {
      expect(keys.map((k) => decode(k, flavor))).toEqual(keys.map((_, i) => [fn(first + i)]));
    });
  }

  test('vt codes 11 to 14', () => {
    expect(decode('\x1b[11~\x1b[12~\x1b[13~\x1b[14~')).toEqual([1, 2, 3, 4].map(fn));
  });
});

describe('other keys', () => {
  const cases: [string, unknown[]][] = [
    ['\r', [key('Enter')]],
    ['\r\n', [key('Enter')]],
    ['\t', [key('Tab')]],
    ['\x1b[Z', [key('BackTab')]],
    ['\x7f\b', [key('Backspace'), key('Backspace')]],
    ['\x1b[A\x1b[B\x1b[C\x1b[D', [key('Up'), key('Down'), key('Right'), key('Left')]],
    ['\x1bOA\x1bOB', [key('Up'), key('Down')]],
    ['\x1b[1;2A\x1b[1;2D\x1b[a', [key('Up', true), key('Left', true), key('Up', true)]],
    ['\x1b[H\x1b[F\x1b[1~\x1b[4~\x1b[7~\x1b[8~', [key('Home'), key('End'), key('Home'), key('End'), key('Home'), key('End')]],
    ['\x1b[2~\x1b[3~\x1b[5~\x1b[6~', [key('Insert'), key('Delete'), key('PageUp'), key('PageDown')]],
    ['\x1b[3;2~\x1b[5$', [key('Delete', true), key('PageUp', true)]],
    ['\x05', [key('EraseEof')]],
    ['\x01\x03\x18\x19\x1a', ['selectAll', 'copy', 'cut', 'redo', 'undo'].map((action) => ({ type: 'edit', action }))],
    ['\x16\x0c', [{ type: 'pasteClipboard' }, { type: 'redraw' }]],
    ['\x1b\x1b[A', [key('Up')]],
    ['\x1bOj\x1bOp', [text('*0')]],
    // Alt+letter and unknown sequences must not type anything. Alt+B and Alt+F are the word keys.
    ['\x1ba', []],
    ['\x1b[?1;2c', []],
    ['\x1b[?2026;2$y', []],
    ['\x1b]11;rgb:0/0/0\x07x', [text('x')]],
    ['\x1bP1+r\x1b\\x', [text('x')]],
    ['\x00\x02\x1f', []],
  ];
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => expect(decode(input)).toEqual(expected));
  }
});

describe('kitty protocol', () => {
  const cases: [string, unknown[]][] = [
    ['\x1b[?0u', [{ type: 'kittySupported' }]],
    ['\x1b[99;5u', [{ type: 'edit', action: 'copy' }]],
    // Ctrl+C on a Russian layout, then on Dvorak, where the US key is I.
    ['\x1b[1089::99;5u', [{ type: 'edit', action: 'copy' }]],
    ['\x1b[99::105;5u', [{ type: 'edit', action: 'copy' }]],
    ['\x1b[1089;5u', []],
    // Alt+1 on a French layout.
    ['\x1b[38::49;3u', [fn(1)]],
    ['\x1b[99;133u', [{ type: 'edit', action: 'copy' }]],
    ['\x1b[122;6u', [{ type: 'edit', action: 'redo' }]],
    ['\x1b[9;2u', [key('BackTab')]],
    ['\x1b[13;2u', [key('Enter')]],
    ['\x1b[57376u', [fn(13)]],
    ['\x1b[57387u', [fn(24)]],
    ['\x1b[49;3u', [fn(1)]],
    ['\x1b[49;4u', [fn(13)]],
    ['\x1b[57414u', [key('Enter')]],
    ['\x1b[57404u', [text('5')]],
    ['\x1b[99;5:3u', []],
    ['\x1b[27;5;99~', [{ type: 'edit', action: 'copy' }]],
    ['\x1b[27u3', [fn(3)]],
    ['\x1b[27ux', [key('Escape'), text('x')]],
  ];
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => expect(decode(input)).toEqual(expected));
  }
});

describe('word, line and top keys of the editor', () => {
  const cases: [string, unknown[]][] = [
    // Ctrl and Alt with Left and Right in xterm, and with Shift for a selection.
    ['\x1b[1;5C\x1b[1;5D', [key('WordRight'), key('WordLeft')]],
    ['\x1b[1;3C\x1b[1;3D', [key('WordRight'), key('WordLeft')]],
    ['\x1b[1;6C\x1b[1;4D\x1b[1;7C', [key('WordRight', true), key('WordLeft', true), key('WordRight')]],
    // Up and Down stay what they are, and Shift alone keeps the plain arrows.
    ['\x1b[1;5A\x1b[1;3B\x1b[1;2C', [key('Up'), key('Down'), key('Right', true)]],
    // SS3 with modifiers, and rxvt that sends small letters for Ctrl with the arrows.
    ['\x1bO5C\x1bO5D', [key('WordRight'), key('WordLeft')]],
    ['\x1bOc\x1bOd', [key('WordRight'), key('WordLeft')]],
    ['\x1bOa\x1bOb', [key('Up'), key('Down')]],
    ['\x1bOC\x1bOD', [key('Right'), key('Left')]],
    // rxvt Shift with the arrows is not a word key.
    ['\x1b[c\x1b[d', [key('Right', true), key('Left', true)]],
    // macOS Terminal: Option with Left and Right.
    ['\x1bb\x1bf', [key('WordLeft'), key('WordRight')]],
    ['\x1bbx', [key('WordLeft'), text('x')]],
    ['\x1bB\x1bF', []],
    // Ctrl+G, and Ctrl+4 that is Ctrl+$ in a terminal without the Kitty protocol.
    ['\x07', [key('Top')]],
    ['\x07\x07', [key('Top'), key('Top')]],
    ['\x1c', [key('LineEnd')]],
    // Kitty: Ctrl+0, Ctrl+$ with the shifted key, without it, and as its own code point.
    ['\x1b[48;5u', [key('LineStart')]],
    ['\x1b[52:36;6u', [key('LineEnd')]],
    ['\x1b[52;6u', [key('LineEnd')]],
    ['\x1b[36;5u', [key('LineEnd')]],
    ['\x1b[52;5u', []],
    ['\x1b[48:41;6u', []],
    ['\x1b[103;5u', [key('Top')]],
    // xterm modifyOtherKeys.
    ['\x1b[27;5;48~', [key('LineStart')]],
    ['\x1b[27;5;103~', [key('Top')]],
  ];
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => expect(decode(input)).toEqual(expected));
  }

  test('the same in every flavor of terminal', () => {
    for (const flavor of ['xterm', 'apple', 'rxvt'] as const) {
      expect(decode('\x1b[1;5C\x1b[1;5D\x07\x1c', flavor)).toEqual([key('WordRight'), key('WordLeft'), key('Top'), key('LineEnd')]);
    }
  });

  test('a terminal panel gets the plain keys as before', () => {
    const control = (letter: string): DecodedEvent => ({ type: 'control', letter });
    const raw = (input: string): DecodedEvent[] => {
      const d = new KeyDecoder();
      d.raw = true;
      return d.push(Buffer.from(input));
    };
    expect(raw('\x1b[1;5C\x1b[1;5D\x1b[1;3C\x1b[1;3D')).toEqual([key('Right'), key('Left'), key('Right'), key('Left')]);
    expect(raw('\x1b[1;6C')).toEqual([key('Right', true)]);
    expect(raw('\x1bOc\x1bOd\x1bO5C')).toEqual([key('Right'), key('Left'), key('Right')]);
    expect(raw('\x07\x1c')).toEqual([control('g'), control('\\')]);
    expect(raw('\x1bf')).toEqual([key('Escape'), text('f')]);
    expect(raw('\x1b[103;5u')).toEqual([control('g')]);
    expect(raw('\x1b[48;5u\x1b[52:36;6u\x1b[36;5u')).toEqual([]);
  });

  test('switching a decoder back from raw gives the word keys again', () => {
    const d = new KeyDecoder();
    d.raw = true;
    expect(d.push(Buffer.from('\x1b[1;5C'))).toEqual([key('Right')]);
    d.raw = false;
    expect(d.push(Buffer.from('\x1b[1;5C'))).toEqual([key('WordRight')]);
  });
});

describe('keys for a terminal panel', () => {
  const control = (letter: string): DecodedEvent => ({ type: 'control', letter });
  const raw = (input: string): DecodedEvent[] => {
    const d = new KeyDecoder();
    d.raw = true;
    return d.push(Buffer.from(input));
  };
  const cases: [string, unknown[]][] = [
    ['\x03\x04\x1a\x12\x16\x05\x0c\x0a\x08', [...'cdzrveljh'].map(control)],
    ['\x00\x1c\x1f', [...'@\\_'].map(control)],
    ['\r\t\x7f\x1b[Z', [key('Enter'), key('Tab'), key('Backspace'), key('BackTab')]],
    // Alt+b, and an Escape that is not a prefix for function keys.
    ['\x1bb', [key('Escape'), text('b')]],
    ['\x1b3', [key('Escape'), text('3')]],
    ['\x1bOQ\x1b[20~', [fn(2), fn(9)]],
    ['\x1b[99;5u\x1b[1089::99;5u\x1b[32;5u\x1b[105;5u', [control('c'), control('c'), control('@'), key('Tab')]],
    ['\x1b[99;6u\x1b[118;6u', [{ type: 'edit', action: 'copy' }, { type: 'pasteClipboard' }]],
    ['\x1b[99;9u', [{ type: 'edit', action: 'copy' }]],
    ['\x1b[27u', [key('Escape')]],
    ['\x1b[98;3u', [key('Escape'), text('b')]],
  ];
  for (const [input, expected] of cases) test(JSON.stringify(input), () => expect(raw(input)).toEqual(expected));

  test('Escape does not wait for a digit', () => {
    const d = new KeyDecoder();
    d.raw = true;
    expect(d.push(Buffer.from('\x1b'))).toEqual([]);
    expect(d.waitMs).toBe(WAIT.escape);
    expect(d.expire()).toEqual([key('Escape')]);
    expect(d.waitMs).toBeUndefined();
  });
});

describe('mouse', () => {
  test('down, drag and wheel', () => {
    expect(decode('\x1b[<0;10;5M\x1b[<32;11;6M\x1b[<0;11;6m\x1b[<64;1;1M\x1b[<65;1;1M')).toEqual([
      { type: 'mouse', action: 'down', at: { row: 4, col: 9 } },
      { type: 'mouse', action: 'drag', at: { row: 5, col: 10 } },
      { type: 'wheel', lines: -3 },
      { type: 'wheel', lines: 3 },
    ]);
  });
  test('other buttons are ignored', () => expect(decode('\x1b[<2;1;1M\x1b[<35;1;1M')).toEqual([]));
  test('old report form', () => {
    expect(decode('\x1b[M !!a')).toEqual([{ type: 'mouse', action: 'down', at: { row: 0, col: 0 } }, text('a')]);
  });
});

describe('Escape', () => {
  test('alone it is Escape after both waits', () => {
    const d = new KeyDecoder();
    expect(d.push(Buffer.from('\x1b'))).toEqual([]);
    expect(d.waitMs).toBe(WAIT.escape);
    expect(d.expire()).toEqual([]);
    expect(d.waitMs).toBe(WAIT.prefix);
    expect(d.expire()).toEqual([key('Escape')]);
    expect(d.waitMs).toBeUndefined();
  });
  test('a digit typed later is a function key', () => {
    const d = new KeyDecoder();
    d.push(Buffer.from('\x1b'));
    d.expire();
    expect(d.push(Buffer.from('3x'))).toEqual([fn(3), text('x')]);
  });
  test('another key typed later', () => {
    const d = new KeyDecoder();
    d.push(Buffer.from('\x1b'));
    d.expire();
    expect(d.push(Buffer.from('x'))).toEqual([key('Escape'), text('x')]);
  });
  test('a sequence that arrives late is still one key', () => {
    const d = new KeyDecoder();
    d.push(Buffer.from('\x1b'));
    d.expire();
    expect(d.push(Buffer.from('[15~'))).toEqual([fn(5)]);
  });
  test('a sequence that arrives late and byte by byte is still one key', () => {
    for (const [sequence, expected] of [['[A', key('Up')], ['OP', fn(1)], ['[15~', fn(5)]] as const) {
      const d = new KeyDecoder();
      d.push(Buffer.from('\x1b'));
      d.expire();
      expect([...sequence].flatMap((c) => d.push(Buffer.from(c)))).toEqual([expected]);
    }
  });
  test('a [ typed after Escape is text', () => {
    const d = new KeyDecoder();
    d.push(Buffer.from('\x1b'));
    d.expire();
    expect(d.push(Buffer.from('['))).toEqual([]);
    expect(d.waitMs).toBe(WAIT.escape);
    expect(d.expire()).toEqual([key('Escape'), text('[')]);
    expect(d.push(Buffer.from('A'))).toEqual([text('A')]);
  });
  test('an incomplete sequence is dropped', () => {
    const d = new KeyDecoder();
    expect(d.push(Buffer.from('\x1b[1'))).toEqual([]);
    expect(d.waitMs).toBe(WAIT.sequence);
    expect(d.expire()).toEqual([]);
    expect(d.push(Buffer.from('a'))).toEqual([text('a')]);
  });
});

describe('split input', () => {
  const stream = 'aé€😀\x1b[15;2~b\x1bOP\x1b[<0;3;4M\x1b[200~one\r\ntwo\x1b[3~é\x1b[201~z\x1b[?1u\x1b3\x1b[[A\r';
  const join = (events: readonly DecodedEvent[]): DecodedEvent[] => events.reduce<DecodedEvent[]>((all, e) => {
    const last = all.at(-1);
    if (e.type === 'text' && last?.type === 'text') all[all.length - 1] = text(last.text + e.text);
    else all.push(e);
    return all;
  }, []);
  const expected = [
    text('aé€😀'), fn(17), text('b'), fn(1), { type: 'mouse', action: 'down', at: { row: 3, col: 2 } },
    { type: 'paste', text: 'one\ntwo\x1b[3~é' }, text('z'), { type: 'kittySupported' }, fn(3), fn(1), key('Enter'),
  ];
  const bytes = Buffer.from(stream);

  test('in one piece', () => expect(decode(stream)).toEqual(expected));
  test('byte by byte', () => {
    const d = new KeyDecoder();
    expect(join([...bytes].flatMap((b) => d.push(Uint8Array.of(b))))).toEqual(expected);
  });
  test('split at every position', () => {
    for (let i = 1; i < bytes.length; i++) {
      const d = new KeyDecoder();
      expect(join([...d.push(bytes.subarray(0, i)), ...d.push(bytes.subarray(i))]), `at ${i}`).toEqual(expected);
    }
  });
  test('a paste without its end marker is delivered in the end', () => {
    const d = new KeyDecoder();
    expect(d.push(Buffer.from('\x1b[200~hello'))).toEqual([]);
    expect(d.waitMs).toBe(WAIT.paste);
    expect(WAIT.paste).toBeGreaterThanOrEqual(30_000);
    expect(d.expire()).toEqual([{ type: 'paste', text: 'hello' }]);
  });
  test('invalid UTF-8 is skipped', () => {
    expect(new KeyDecoder().push(Uint8Array.of(0x61, 0xff, 0xc3, 0x62, 0xc2, 0x85, 0x63))).toEqual([text('abc')]);
  });
});

test('terminal family', () => {
  expect(detectFlavor({ TERM_PROGRAM: 'Apple_Terminal' }, 'darwin')).toBe('apple');
  expect(detectFlavor({ TERM: 'rxvt-unicode-256color' }, 'linux')).toBe('rxvt');
  expect(detectFlavor({}, 'win32')).toBe('rxvt');
  expect(detectFlavor({ TERM: 'xterm' }, 'linux')).toBe('xterm');
  expect(detectFlavor({ TERM: 'xterm', ISPF_KEYS: 'apple' }, 'linux')).toBe('apple');
});
