import type { InputEvent, NamedKey } from '@ispf/core';

/** Requests that the front end handles itself instead of passing them to the application. */
export type LocalRequest =
  | { readonly type: 'pasteClipboard' }
  | { readonly type: 'redraw' }
  /** The terminal answered the query for the Kitty keyboard protocol. */
  | { readonly type: 'kittySupported' };

export type DecodedEvent = InputEvent | LocalRequest;

/**
 * Terminals disagree about ESC[25~ to ESC[34~, the codes of F13 to F20 on a VT220:
 * - xterm: the keys F13 to F20, which are Shift+F1 to F8 on the linux console
 * - apple: macOS Terminal.app sends them for Shift+F5 to F12
 * - rxvt:  Shift+F3 to F10, also used by Cygwin and by Node on Windows
 */
export type KeyFlavor = 'xterm' | 'apple' | 'rxvt';

const VT_OFFSET: Readonly<Record<KeyFlavor, number>> = { xterm: 0, apple: 4, rxvt: 2 };

const ESC = 0x1b;
const WHEEL_LINES = 3;
const MAX_CONTROL_STRING = 4096;
const PASTE_END = Buffer.from('\x1b[201~');

/** How long to wait for more bytes, in milliseconds. */
export const WAIT = {
  /** After a lone ESC byte, which may start a sequence. */
  escape: 50,
  /** After the Escape key, for the digit of the Esc+digit function keys. */
  prefix: 700,
  /** Inside a sequence. Long, because a late remainder would be typed into the file. */
  sequence: 500,
  /** Inside a paste. Very long: the rest of a stalled paste must not run as commands. */
  paste: 60_000,
} as const;

/** Esc followed by a digit key is F1 to F12; with Shift (US layout) F13 to F24. */
const PREFIX_KEYS = '1234567890-=!@#$%^&*()_+';

const DIGIT_ROW = PREFIX_KEYS.slice(0, 12);

const VT_KEYS: Readonly<Record<number, NamedKey>> = {
  1: 'Home', 2: 'Insert', 3: 'Delete', 4: 'End', 5: 'PageUp', 6: 'PageDown', 7: 'Home', 8: 'End',
};

const VT_FUNCTIONS: Readonly<Record<number, number>> = {
  11: 1, 12: 2, 13: 3, 14: 4, 15: 5, 17: 6, 18: 7, 19: 8, 20: 9, 21: 10, 23: 11, 24: 12,
  25: 13, 26: 14, 28: 15, 29: 16, 31: 17, 32: 18, 33: 19, 34: 20,
};

const LETTER_KEYS: Readonly<Record<string, NamedKey>> = {
  A: 'Up', B: 'Down', C: 'Right', D: 'Left', H: 'Home', F: 'End',
};

/** rxvt sends lower case letters for arrows with Shift (CSI) or Ctrl (SS3). */
const RXVT_ARROWS: Readonly<Record<string, NamedKey>> = { a: 'Up', b: 'Down', c: 'Right', d: 'Left' };

/** Keypad keys of the Kitty protocol, from code 57417. */
const KITTY_KEYPAD: readonly (NamedKey | undefined)[] = [
  'Left', 'Right', 'Up', 'Down', 'PageUp', 'PageDown', 'Home', 'End', 'Insert', 'Delete',
];

const key = (name: NamedKey, shift = false): InputEvent =>
  shift ? { type: 'key', key: name, shift } : { type: 'key', key: name };

/** Ctrl or Alt makes Left and Right move by words. */
const WORD_KEYS: Readonly<Partial<Record<NamedKey, NamedKey>>> = { Left: 'WordLeft', Right: 'WordRight' };

function functionKey(number: number, shift = false): InputEvent[] {
  const n = shift && number <= 12 ? number + 12 : number;
  return n >= 1 && n <= 24 ? [{ type: 'function', number: n }] : [];
}

function prefixKey(byte: number | undefined): InputEvent[] {
  const at = byte === undefined ? -1 : PREFIX_KEYS.indexOf(String.fromCharCode(byte));
  return functionKey(at + 1);
}

/** A control character, or the letter typed with Ctrl. */
function controlKey(code: number): DecodedEvent[] {
  switch (code) {
    case 0x01: return [{ type: 'edit', action: 'selectAll' }];
    case 0x03: return [{ type: 'edit', action: 'copy' }];
    case 0x05: return [key('EraseEof')];
    case 0x07: return [key('Top')];
    case 0x08: case 0x7f: return [key('Backspace')];
    case 0x09: return [key('Tab')];
    case 0x0a: case 0x0d: return [key('Enter')];
    case 0x0c: return [{ type: 'redraw' }];
    case 0x16: return [{ type: 'pasteClipboard' }];
    case 0x18: return [{ type: 'edit', action: 'cut' }];
    case 0x19: return [{ type: 'edit', action: 'redo' }];
    case 0x1a: return [{ type: 'edit', action: 'undo' }];
    // Ctrl+4, and so Ctrl+$, in terminals without the Kitty protocol.
    case 0x1c: return [key('LineEnd')];
    default: return [];
  }
}

/** `button` as in the SGR mouse report: bit 5 is motion, bit 6 the wheel, bits 2 to 4 modifiers. */
function mouseEvent(button: number, col: number, row: number): InputEvent[] {
  if (button & 64) {
    const direction = button & 3;
    return direction > 1 ? [] : [{ type: 'wheel', lines: direction ? WHEEL_LINES : -WHEEL_LINES }];
  }
  if ((button & 3) !== 0 || button >= 128 || !(row >= 1 && col >= 1)) return [];
  return [{ type: 'mouse', action: button & 32 ? 'drag' : 'down', at: { row: row - 1, col: col - 1 } }];
}

interface Modifiers {
  readonly shift: boolean;
  readonly alt: boolean;
  /** Ctrl or the Command key: both are for shortcuts. */
  readonly ctrl: boolean;
  /** The Command key alone. */
  readonly command: boolean;
}

/** xterm adds 1 to the modifier bits: 1 Shift, 2 Alt, 4 Ctrl, 8 Super. Lock keys use higher bits. */
function modifiers(value: number | undefined): Modifiers {
  const bits = Math.max(0, (value ?? 1) - 1);
  return { shift: !!(bits & 1), alt: !!(bits & 2), ctrl: !!(bits & 12), command: (bits & 12) === 8 };
}

function utf8Length(first: number): number {
  if (first < 0x80) return 1;
  if (first >= 0xc2 && first < 0xe0) return 2;
  if (first >= 0xe0 && first < 0xf0) return 3;
  return first >= 0xf0 && first < 0xf5 ? 4 : 0;
}

/**
 * Turns terminal input bytes into events. It has no timers of its own: when
 * `waitMs` is set, call `expire()` if no bytes arrive within that time.
 */
export class KeyDecoder {
  private rest: Buffer = Buffer.alloc(0);
  /** Escape was pressed; a digit can still turn it into a function key. */
  private escapeHeld = false;
  /** The buffer holds Escape and a [ or O that may have been typed after it. */
  private maybeTyped = false;
  private paste: Buffer[] | undefined;
  private out: DecodedEvent[] = [];
  /**
   * Set while a terminal panel is active (see ScreenFrame.rawKeys): Ctrl keys become
   * `control` events, and Escape is sent without waiting for a digit after it.
   */
  raw = false;

  constructor(private readonly flavor: KeyFlavor = 'xterm') {}

  get waitMs(): number | undefined {
    if (this.paste) return WAIT.paste;
    if (this.escapeHeld) return WAIT.prefix;
    if (this.rest.length === 0) return undefined;
    return this.maybeTyped || (this.rest.length === 1 && this.rest[0] === ESC) ? WAIT.escape : WAIT.sequence;
  }

  push(chunk: Uint8Array): DecodedEvent[] {
    let bytes: Buffer = Buffer.from(chunk);
    const first = bytes[0];
    if (first === undefined) return [];
    this.maybeTyped = false;
    if (this.escapeHeld && (first === 0x5b || first === 0x4f)) {
      // A slow line may have split a sequence after its ESC. Nobody types [ and
      // more in one read; a single [ is a typed one if nothing follows at once.
      this.escapeHeld = false;
      this.maybeTyped = bytes.length === 1;
      bytes = Buffer.concat([Buffer.from([ESC]), bytes]);
    }
    this.parse(this.rest.length ? Buffer.concat([this.rest, bytes]) : bytes);
    return this.take();
  }

  /** The time given by `waitMs` passed without input. */
  expire(): DecodedEvent[] {
    const { rest, maybeTyped } = this;
    this.rest = Buffer.alloc(0);
    this.maybeTyped = false;
    if (this.paste) {
      this.endPaste(rest);
    } else if (this.escapeHeld) {
      this.escapeHeld = false;
      this.emit([key('Escape')]);
    } else if (maybeTyped) {
      this.emit([key('Escape'), { type: 'text', text: rest.toString('latin1', 1) }]);
    } else if (rest.length === 1 && rest[0] === ESC) {
      if (this.raw) this.emit([key('Escape')]);
      else this.escapeHeld = true;
    }
    // Anything else is an incomplete sequence or character and is dropped.
    return this.take();
  }

  private take(): DecodedEvent[] {
    const events = this.out;
    this.out = [];
    return events;
  }

  private emit(events: readonly DecodedEvent[]): void {
    for (const event of events) {
      const last = this.out.at(-1);
      if (event.type === 'text' && last?.type === 'text') {
        this.out[this.out.length - 1] = { type: 'text', text: last.text + event.text };
      } else {
        this.out.push(event);
      }
    }
  }

  private parse(data: Buffer): void {
    let at = 0;
    while (at < data.length) {
      if (this.paste) {
        const end = data.indexOf(PASTE_END, at);
        if (end < 0) {
          // The end marker can be split, so its possible start stays in the buffer.
          const keep = Math.max(at, data.length - PASTE_END.length + 1);
          this.paste.push(data.subarray(at, keep));
          at = keep;
          break;
        }
        this.endPaste(data.subarray(at, end));
        at = end + PASTE_END.length;
        continue;
      }
      if (this.escapeHeld) {
        this.escapeHeld = false;
        const functions = prefixKey(data[at]);
        if (functions.length) {
          this.emit(functions);
          at++;
          continue;
        }
        this.emit([key('Escape')]);
      }
      const used = data[at] === ESC ? this.escape(data, at) : this.plain(data, at);
      if (used === 0) break;
      at += used;
    }
    this.rest = Buffer.from(data.subarray(at));
  }

  private endPaste(tail: Buffer): void {
    const text = Buffer.concat([...(this.paste ?? []), tail]).toString('utf8').replace(/\r\n?/g, '\n');
    this.paste = undefined;
    if (text) this.emit([{ type: 'paste', text }]);
  }

  // The methods below return the number of bytes used; 0 means more bytes are needed.

  private plain(data: Buffer, at: number): number {
    const first = data[at] ?? 0;
    if (first === 0x0d && data[at + 1] === 0x0a) {
      this.emit([key('Enter')]);
      return 2;
    }
    if (first < 0x20 || first === 0x7f) {
      this.emit(this.control(first));
      return 1;
    }
    const length = utf8Length(first);
    if (length === 0) return 1;
    for (let i = 1; i < length; i++) {
      const next = data[at + i];
      if (next === undefined) return 0;
      if ((next & 0xc0) !== 0x80) return i;
    }
    const text = data.toString('utf8', at, at + length);
    if (text >= '\xa0' || first < 0x7f) this.emit([{ type: 'text', text }]);
    return length;
  }

  private escape(data: Buffer, at: number): number {
    const next = data[at + 1];
    const after = data[at + 2];
    if (next === undefined) return 0;
    if (next === ESC) {
      // Alt with an arrow or function key sends ESC before the sequence. Alt is ignored.
      if (after !== 0x5b && after !== 0x4f) this.emit([key('Escape')]);
      return 1;
    }
    if (next === 0x5b) return this.csi(data, at);
    if (next === 0x4f) return this.ss3(data, at);
    const functions = this.raw ? [] : prefixKey(next);
    if (functions.length) {
      this.emit(functions);
      return 2;
    }
    if (next < 0x20 || next === 0x7f) return 1;
    // ESC ] P X start a string that a terminal sends as an answer; alone they are Alt+key.
    if ((next === 0x5d || next === 0x50 || next === 0x58) && after !== undefined) return this.controlString(data, at);
    const length = Math.max(1, utf8Length(next));
    // Programs in a terminal panel know Alt+key as Escape and the key.
    if (this.raw) {
      this.emit([key('Escape')]);
      return 1;
    }
    // macOS Terminal sends ESC b and ESC f for Option with Left and Right.
    if (next === 0x62 || next === 0x66) {
      this.emit([key(next === 0x62 ? 'WordLeft' : 'WordRight')]);
      return 2;
    }
    // Elsewhere other Alt combinations mean nothing and must not type their letter.
    return at + 1 + length > data.length ? 0 : 1 + length;
  }

  private controlString(data: Buffer, at: number): number {
    for (let i = at + 2; i < data.length; i++) {
      if (data[i] === 0x07) return i + 1 - at;
      if (data[i] === ESC && data[i + 1] === 0x5c) return i + 2 - at;
    }
    return data.length - at > MAX_CONTROL_STRING ? data.length - at : 0;
  }

  private ss3(data: Buffer, at: number): number {
    let i = at + 2;
    while (i < data.length && i < at + 8 && ((data[i] ?? 0) >= 0x30 && (data[i] ?? 0) <= 0x3b)) i++;
    const final = data[i];
    if (final === undefined) return 0;
    if (final < 0x40 || final > 0x7e) return i - at;
    const letter = String.fromCharCode(final);
    const params = data.toString('latin1', at + 2, i).split(';').map(Number);
    const mods = modifiers(params.at(-1) || 1);
    const { shift } = mods;
    const named = LETTER_KEYS[letter] ?? RXVT_ARROWS[letter];
    // rxvt sends small letters here for the arrows with Ctrl.
    const word = mods.ctrl || mods.alt || (!LETTER_KEYS[letter] && !!RXVT_ARROWS[letter]);
    if (final >= 0x50 && final <= 0x53) this.emit(functionKey(final - 0x4f, shift));
    else if (named) this.emit([this.arrow(named, shift, word)]);
    else if (letter === 'M') this.emit([key('Enter')]);
    else if (letter === 'X') this.emit([{ type: 'text', text: '=' }]);
    // The application keypad: j to y are the characters * to 9.
    else if (final >= 0x6a && final <= 0x79) this.emit([{ type: 'text', text: String.fromCharCode(final - 0x40) }]);
    return i + 1 - at;
  }

  private csi(data: Buffer, at: number): number {
    let i = at + 2;
    if (data[i] === 0x5b) {
      // The linux console sends ESC[[A to ESC[[E for F1 to F5.
      const letter = data[i + 1];
      if (letter === undefined) return 0;
      if (letter >= 0x41 && letter <= 0x45) this.emit(functionKey(letter - 0x40));
      return 4;
    }
    while ((data[i] ?? 0) >= 0x30 && (data[i] ?? 0) <= 0x3f) i++;
    const params = data.toString('latin1', at + 2, i);
    // rxvt ends Shift sequences with $, which is otherwise an intermediate byte.
    const rxvtShift = data[i] === 0x24 && /^\d+$/.test(params);
    const plain = i;
    if (!rxvtShift) while ((data[i] ?? 0) >= 0x20 && (data[i] ?? 0) <= 0x2f) i++;
    const final = data[i];
    if (final === undefined) return 0;
    if (!rxvtShift && (final < 0x40 || final > 0x7e)) return i - at;
    if (final === 0x4d && params === '') {
      // The old mouse report, from terminals without the SGR form.
      if (data.length < i + 4) return 0;
      this.emit(mouseEvent((data[i + 1] ?? 0) - 32, (data[i + 2] ?? 0) - 32, (data[i + 3] ?? 0) - 32));
      return i + 4 - at;
    }
    if (i === plain) this.sequence(params, String.fromCharCode(final));
    return i + 1 - at;
  }

  private sequence(params: string, final: string): void {
    if (params.startsWith('?')) {
      if (final === 'u') this.emit([{ type: 'kittySupported' }]);
      return;
    }
    if (params.startsWith('<')) {
      const [button = -1, col = 0, row = 0] = params.slice(1).split(';').map(Number);
      if (final === 'M' && button >= 0) this.emit(mouseEvent(button, col, row));
      return;
    }
    // Kitty adds details after a colon: other layouts for the key, the event type for modifiers.
    const fields = params.split(';').map((p) => p.split(':').map(Number));
    if (fields[1]?.[1] === 3) return;
    const first = fields[0]?.[0] ?? 0;
    const mods = modifiers(fields[1]?.[0] || 1);
    const named = LETTER_KEYS[final];
    if (named) {
      this.emit([this.arrow(named, mods.shift, mods.ctrl || mods.alt)]);
    } else if (final >= 'P' && final <= 'S') {
      this.emit(functionKey(final.charCodeAt(0) - 0x4f, mods.shift));
    } else if (RXVT_ARROWS[final]) {
      this.emit([key(RXVT_ARROWS[final], true)]);
    } else if (final === 'Z') {
      this.emit([key('BackTab')]);
    } else if (final === 'u') {
      this.unicodeKey(first, mods, fields[0]?.[2], fields[0]?.[1]);
    } else if (final === '~' && first === 27) {
      // The modifyOtherKeys form of xterm: 27;modifiers;code~
      this.unicodeKey(fields[2]?.[0] ?? 0, mods);
    } else if (final === '~' && first === 200) {
      this.paste = [];
    } else if ('~$^@'.includes(final)) {
      this.vtKey(first, mods.shift || final === '$' || final === '@');
    }
  }

  /**
   * An arrow key. With Ctrl or Alt, Left and Right are the word keys, except in a
   * terminal panel: the program there gets the plain arrow, as before.
   */
  private arrow(name: NamedKey, shift: boolean, word: boolean): InputEvent {
    const wordKey = word && !this.raw ? WORD_KEYS[name] : undefined;
    return key(wordKey ?? name, shift);
  }

  /** A control character below 0x20, or DEL. */
  private control(code: number): DecodedEvent[] {
    const named = code === 0x09 || code === 0x0d || code === 0x7f;
    if (!this.raw || named) return controlKey(code);
    return [{ type: 'control', letter: String.fromCharCode(code + 0x40).toLowerCase() }];
  }

  private vtKey(code: number, shift: boolean): void {
    const named = VT_KEYS[code];
    const number = VT_FUNCTIONS[code];
    if (named) this.emit([key(named, shift)]);
    else if (number !== undefined) this.emit(functionKey(number > 12 ? number + VT_OFFSET[this.flavor] : number, shift));
  }

  /**
   * A key reported by its Unicode code point, or by a private Kitty code. `base` is
   * the same key on a US keyboard. It serves the shortcuts only where the layout has
   * no Latin letter or digit of its own: Ctrl+C on Dvorak must stay the key marked C.
   * `shifted` is the character that Shift gives on the key, such as $ for 4 on a US keyboard.
   */
  private unicodeKey(code: number, mods: Modifiers, base = 0, shifted = 0): void {
    if (code === 27) {
      if (this.raw) this.emit([key('Escape')]);
      else this.escapeHeld = true;
      return;
    }
    if (code === 9 && mods.shift) return this.emit([key('BackTab')]);
    if (code < 0x20 || code === 0x7f) return this.emit(code === 0x7f || !this.raw ? controlKey(code) : this.control(code));
    if (code >= 57376 && code <= 57387) return this.emit(functionKey(code - 57376 + 13));
    if (code === 57414) return this.emit([key('Enter')]);
    if (code >= 57399 && code <= 57416) {
      return this.emit([{ type: 'text', text: '0123456789./*-+ =,'.charAt(code - 57399) }]);
    }
    const keypad = KITTY_KEYPAD[code - 57417];
    if (keypad) return this.emit([key(keypad, mods.shift)]);
    if (code >= 0xe000 && code <= 0xf8ff) return;
    if (mods.ctrl) {
      const letter = String.fromCharCode(code > 0x7f && base ? base : code).toLowerCase();
      if (this.raw && !mods.command) {
        // Ctrl+Shift+C and V are copy and paste in terminal windows.
        if (mods.shift && letter === 'c') this.emit([{ type: 'edit', action: 'copy' }]);
        else if (mods.shift && letter === 'v') this.emit([{ type: 'pasteClipboard' }]);
        else if (letter === ' ') this.emit(this.control(0));
        else if (letter >= '@' && letter <= 'z') this.emit(this.control(letter.charCodeAt(0) & 0x1f));
        return;
      }
      // Ctrl+0 and Ctrl+$ go to the ends of the line. $ needs Shift on most layouts.
      const typed = mods.shift && shifted ? String.fromCharCode(shifted) : letter;
      if (typed === '$' || (letter === '4' && mods.shift && !shifted)) this.emit([key('LineEnd')]);
      else if (typed === '0') this.emit([key('LineStart')]);
      else if (letter === 'z' && mods.shift) this.emit([{ type: 'edit', action: 'redo' }]);
      else if (letter >= 'a' && letter <= 'z') this.emit(controlKey(letter.charCodeAt(0) & 0x1f));
      return;
    }
    if (mods.alt && this.raw) this.emit([key('Escape')]);
    else if (mods.alt) {
      const own = DIGIT_ROW.indexOf(String.fromCharCode(code));
      const digit = own >= 0 || !base ? own : DIGIT_ROW.indexOf(String.fromCharCode(base));
      if (digit >= 0) this.emit(functionKey(digit + 1, mods.shift));
      else this.emit(prefixKey(code < 0x80 ? code : undefined));
      return;
    }
    if (code >= 0xa0 ? code > 0x10ffff : code > 0x7e) return;
    const text = String.fromCodePoint(code);
    this.emit([{ type: 'text', text: mods.shift ? text.toUpperCase() : text }]);
  }
}

/** Which terminal family sends the keys. ISPF_KEYS overrides it, for example over SSH. */
export function detectFlavor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): KeyFlavor {
  const wanted = env['ISPF_KEYS']?.toLowerCase();
  if (wanted === 'xterm' || wanted === 'apple' || wanted === 'rxvt') return wanted;
  if (env['TERM_PROGRAM'] === 'Apple_Terminal') return 'apple';
  return platform === 'win32' || env['TERM']?.startsWith('rxvt') ? 'rxvt' : 'xterm';
}
