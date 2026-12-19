import type { InputEvent, NamedKey, Run, ScreenFrame, Theme } from '@ispf/core';
import type { Shown } from './shown.ts';
import { isCount, isOpenRequest, isRecord, type OpenRequest } from './request.ts';

/** Main process -> editor process. A message port comes along with `attach`. */
export type EngineCommand =
  | { readonly type: 'init'; readonly request: OpenRequest; readonly helper: string }
  | { readonly type: 'attach' }
  | { readonly type: 'input'; readonly event: InputEvent }
  | { readonly type: 'clipboard'; readonly id: number; readonly text?: string }
  | { readonly type: 'goto'; readonly line: number; readonly col?: number }
  /** Asks for an `answer` with the same id. */
  | { readonly type: 'query'; readonly id: number }
  | { readonly type: 'flush' }
  /** Writes recovery data, answers `stopped` and ends. */
  | { readonly type: 'stop' };

/** Editor process -> main process. */
export type EngineNotice =
  | { readonly type: 'status'; readonly title: string; readonly unsaved: boolean; readonly busy: boolean; readonly shown: Shown }
  | { readonly type: 'answer'; readonly id: number; readonly unsaved: boolean; readonly busy: boolean; readonly running: boolean }
  | { readonly type: 'beep' }
  | { readonly type: 'exit' }
  | { readonly type: 'stopped' }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'readClipboard'; readonly id: number }
  | { readonly type: 'writeClipboard'; readonly id: number; readonly text: string };

/** Editor process -> window. The window answers with plain InputEvents. */
export interface FrameMessage {
  readonly frame: ScreenFrame;
  readonly theme: Theme;
  /** The fixed screen size that the user chose: the window takes this size when the screen has room for it. */
  readonly fixed: { readonly rows: number; readonly cols: number } | undefined;
}

export const ZOOMS = ['in', 'out', 'reset'] as const;
export type Zoom = (typeof ZOOMS)[number];
export const isZoom = (v: unknown): v is Zoom => ZOOMS.some((z) => z === v);

// A Record forces this list to follow the NamedKey type.
const KEYS: Record<NamedKey, true> = {
  Enter: true, Tab: true, BackTab: true, Escape: true, Backspace: true, Delete: true, Insert: true, Home: true, End: true,
  PageUp: true, PageDown: true, Up: true, Down: true, Left: true, Right: true, EraseEof: true,
  WordLeft: true, WordRight: true, LineStart: true, LineEnd: true, Top: true,
};
const MAX_SIZE = 1000;
/** A width or height in pixels that the page asks for. */
export const isPixels = (v: unknown): v is number => isCount(v) && v >= 1 && v <= 100_000;
const isSize = (v: unknown): boolean => isCount(v) && v >= 1 && v <= MAX_SIZE;

export function isInputEvent(v: unknown): v is InputEvent {
  if (!isRecord(v)) return false;
  switch (v['type']) {
    case 'text': case 'paste': return typeof v['text'] === 'string';
    case 'pasteClipboard': return true;
    case 'key': return typeof v['key'] === 'string' && Object.hasOwn(KEYS, v['key']) && (v['shift'] === undefined || typeof v['shift'] === 'boolean');
    case 'function': return isCount(v['number']) && v['number'] >= 1 && v['number'] <= 24;
    case 'mouse': return (v['action'] === 'down' || v['action'] === 'drag') && isRecord(v['at']) && isCount(v['at']['row']) && isCount(v['at']['col']);
    case 'wheel': return typeof v['lines'] === 'number' && Number.isInteger(v['lines']) && Math.abs(v['lines']) <= MAX_SIZE;
    case 'edit': return ['undo', 'redo', 'cut', 'copy', 'selectAll'].some((a) => a === v['action']);
    case 'control': return typeof v['letter'] === 'string' && /^[a-z@[\\\]^_]$/.test(v['letter']);
    case 'resize': return isSize(v['rows']) && isSize(v['cols']);
    default: return false;
  }
}

export function isEngineCommand(v: unknown): v is EngineCommand {
  if (!isRecord(v)) return false;
  switch (v['type']) {
    case 'init': return isOpenRequest(v['request']) && typeof v['helper'] === 'string';
    case 'input': return isInputEvent(v['event']);
    case 'clipboard': return isCount(v['id']) && (v['text'] === undefined || typeof v['text'] === 'string');
    case 'goto': return isCount(v['line']) && (v['col'] === undefined || isCount(v['col']));
    case 'query': return isCount(v['id']);
    case 'attach': case 'flush': case 'stop': return true;
    default: return false;
  }
}

function isShown(v: unknown): v is Shown {
  if (!isRecord(v) || !Array.isArray(v['open']) || !v['open'].every((p) => typeof p === 'string')) return false;
  const current = v['current'];
  return current === undefined || (isRecord(current) && typeof current['path'] === 'string' && typeof current['browse'] === 'boolean');
}

export function isEngineNotice(v: unknown): v is EngineNotice {
  if (!isRecord(v)) return false;
  switch (v['type']) {
    case 'status': return typeof v['title'] === 'string' && typeof v['unsaved'] === 'boolean' && typeof v['busy'] === 'boolean' && isShown(v['shown']);
    case 'answer': return isCount(v['id']) && ['unsaved', 'busy', 'running'].every((k) => typeof v[k] === 'boolean');
    case 'failed': return typeof v['message'] === 'string';
    case 'readClipboard': return isCount(v['id']);
    case 'writeClipboard': return isCount(v['id']) && typeof v['text'] === 'string';
    case 'beep': case 'exit': case 'stopped': return true;
    default: return false;
  }
}

/** The empty second half of a wide character must follow its first half. */
function isRun(v: unknown): v is Run {
  if (!isRecord(v) || typeof v['text'] !== 'string' || typeof v['fg'] !== 'string') return false;
  const cells: unknown = v['cells'];
  return cells === undefined
    || (Array.isArray(cells) && cells.every((c, i) => typeof c === 'string' && (c !== '' || (i > 0 && cells[i - 1] !== ''))));
}

export function isFrameMessage(v: unknown): v is FrameMessage {
  if (!isRecord(v)) return false;
  const fixed = v['fixed'];
  if (fixed !== undefined && !(isRecord(fixed) && isSize(fixed['rows']) && isSize(fixed['cols']))) return false;
  const frame = v['frame'];
  const theme = v['theme'];
  return isRecord(frame) && isSize(frame['rows']) && isSize(frame['cols']) && Array.isArray(frame['lines'])
    && frame['lines'].every((runs) => Array.isArray(runs) && runs.every(isRun)) && isRecord(frame['cursor'])
    && isRecord(theme) && typeof theme['id'] === 'string' && typeof theme['background'] === 'string' && isRecord(theme['colors']);
}
