import type { InputEvent, NamedKey } from '@ispf/core';
import type { Zoom } from './protocol.ts';

/** The parts of a KeyboardEvent that matter here. */
export interface KeyPress {
  readonly key: string;
  readonly code: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}
export type KeyAction = InputEvent | { readonly type: 'zoom'; readonly zoom: Zoom };

const NAMED: Readonly<Record<string, NamedKey>> = {
  Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  // Older Mac keyboards send Help where others have Insert.
  Insert: 'Insert', Help: 'Insert',
};

function shortcut(e: KeyPress, letter: string): KeyAction | undefined {
  switch (letter) {
    case 'z': return { type: 'edit', action: e.shiftKey ? 'redo' : 'undo' };
    case 'y': return { type: 'edit', action: 'redo' };
    case 'x': return { type: 'edit', action: 'cut' };
    case 'c': return { type: 'edit', action: 'copy' };
    case 'a': return { type: 'edit', action: 'selectAll' };
    case '+': case '=': return { type: 'zoom', zoom: 'in' };
    case '-': case '_': return { type: 'zoom', zoom: 'out' };
    case '0': return { type: 'zoom', zoom: 'reset' };
    default: break;
  }
  // The place of the key helps where the digit needs Shift (French) or Num Lock is off.
  switch (e.code) {
    case 'NumpadAdd': return { type: 'zoom', zoom: 'in' };
    case 'NumpadSubtract': return { type: 'zoom', zoom: 'out' };
    case 'Numpad0': case 'Digit0': return { type: 'zoom', zoom: 'reset' };
    default: return undefined;
  }
}

/**
 * Ctrl keys while a terminal panel is active. All of them belong to the program in it,
 * except the ones that terminal windows use themselves on Windows and Linux: Ctrl+V,
 * Ctrl+Shift+C and the text size. macOS has Cmd for those.
 */
function terminalKey(e: KeyPress, letter: string, mac: boolean): KeyAction | undefined {
  if (!mac) {
    if (letter === 'v') return undefined;
    if (letter === 'c' && e.shiftKey) return { type: 'edit', action: 'copy' };
    const other = shortcut(e, letter);
    if (other?.type === 'zoom') return other;
  }
  const code = letter === ' ' ? '@' : letter;
  return /^[a-z@[\\\]^_]$/.test(code) ? { type: 'control', letter: code } : undefined;
}

/**
 * The editor's moves with Ctrl: word by word, to the ends of the line, and to the top
 * (twice for the bottom). On a Mac Option with Left and Right moves by words too, because
 * macOS keeps Ctrl with the arrows for its own spaces unless that is turned off.
 */
function editorKey(e: KeyPress, letter: string, mac: boolean): KeyAction | undefined {
  const arrow = e.key === 'ArrowLeft' ? 'WordLeft' : e.key === 'ArrowRight' ? 'WordRight' : undefined;
  const wordMod = (e.ctrlKey && !e.altKey) || (mac && e.altKey && !e.ctrlKey);
  if (arrow && wordMod && !e.metaKey) return { type: 'key', key: arrow, ...(e.shiftKey ? { shift: true } : {}) };
  if (!e.ctrlKey || e.altKey || e.metaKey) return undefined;
  if (letter === 'g') return { type: 'key', key: 'Top' };
  // $ needs Shift on most layouts; the place of the key helps where `key` is still the digit.
  if (e.key === '$' || (e.shiftKey && e.code === 'Digit4' && e.key === '4')) return { type: 'key', key: 'LineEnd' };
  // The digit row only: Ctrl with the 0 of the keypad stays the normal text size.
  if (e.key === '0' && e.code === 'Digit0') return { type: 'key', key: 'LineStart' };
  return undefined;
}

/**
 * Undefined leaves the key to the system: plain text, paste and window shortcuts.
 * `raw` is the frame's `rawKeys`.
 */
export function keyAction(e: KeyPress, mac: boolean, raw = false): KeyAction | undefined {
  // On a Cyrillic or Greek layout `key` is not a Latin letter, so the key's place decides.
  const letter = e.key.length === 1 && e.key > '~' && e.code.startsWith('Key') ? e.code.slice(3).toLowerCase() : e.key.toLowerCase();
  if (raw && e.ctrlKey && !e.altKey && !e.metaKey) {
    const action = terminalKey(e, letter, mac);
    if (action || letter === 'v') return action;
  }
  if (e.ctrlKey && !e.altKey && !e.metaKey && letter === 'e') return { type: 'key', key: 'EraseEof' };
  const editor = raw ? undefined : editorKey(e, letter, mac);
  if (editor) return editor;
  // Enter with Option or Ctrl would otherwise put a line break into the text.
  if (e.key === 'Enter') return { type: 'key', key: 'Enter', ...(e.shiftKey ? { shift: true } : {}) };
  // AltGr reports Ctrl+Alt on Windows and types a character, so Alt rules a shortcut out.
  const command = mac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && !e.metaKey && !e.altKey;
  if (command) return shortcut(e, letter);
  // Ctrl+C, X and V work on a Mac too, for hands that are used to other systems.
  if (mac && e.ctrlKey && !e.metaKey && !e.altKey) {
    if (letter === 'v') return { type: 'pasteClipboard' };
    if (letter === 'c' || letter === 'x' || letter === 'z') return shortcut(e, letter);
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return undefined;

  const fn = /^F(\d{1,2})$/.exec(e.key);
  if (fn) {
    const number = Number(fn[1]) + (e.shiftKey && Number(fn[1]) <= 12 ? 12 : 0);
    return number >= 1 && number <= 24 ? { type: 'function', number } : undefined;
  }
  if (e.key === 'Tab') return { type: 'key', key: e.shiftKey ? 'BackTab' : 'Tab' };
  // Shift+Insert is the old paste shortcut of Windows and Linux.
  if (e.key === 'Insert' && e.shiftKey) return undefined;
  const key = Object.hasOwn(NAMED, e.key) ? NAMED[e.key] : undefined;
  return key && { type: 'key', key, ...(e.shiftKey ? { shift: true } : {}) };
}
