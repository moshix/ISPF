/** Draws frames as a grid of rows and turns keyboard, mouse and clipboard events into InputEvents. */
import { resolveStyle, type InputEvent, type Position, type Run } from '@ispf/core';
import { clampSize, DEFAULT_SIZE, nextSize, segments } from './geometry.ts';
import { keyAction } from './keys.ts';
import type { Bridge } from './preload.ts';
import { isFrameMessage, type FrameMessage, type Zoom } from './protocol.ts';

declare global {
  interface Window { readonly ispf: Bridge }
}
interface Metrics {
  readonly font: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  /** Added to each character so that a cell is a whole number of device pixels. */
  readonly spacing: number;
}

const byId = (id: string): HTMLElement => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element ${id}`);
  return found;
};
const view = byId('view');
const screenBox = byId('screen');
const rowsBox = byId('rows');
const cursorBox = byId('cursor');
const messages = byId('messages');
const probe = byId('probe');
const typed = byId('input') as HTMLTextAreaElement;

const mac = window.ispf.platform === 'darwin';
const MARGIN = 4;
const LINE_HEIGHT = 1.25;
/** The smallest grid of the editor. */
const MIN_ROWS = 4;
const MIN_COLS = 20;
const MIN_FONT = 4;
const PROBE_LENGTH = 100;
probe.textContent = 'M'.repeat(PROBE_LENGTH);

let port: MessagePort | undefined;
let shown: FrameMessage | undefined;
let metrics: Metrics;
/** Font size in pixels; kept between starts. */
let textSize = clampSize(Number(localStorage.getItem('textSize')) || DEFAULT_SIZE);
/** Rows and columns that fit into the window, as last reported to the editor. */
let room = { rows: 0, cols: 0 };
/** What each row shows now; a row with the same content is not touched. */
let drawn: string[] = [];

const send = (event: InputEvent): void => port?.postMessage(event);

// ---- Size -----------------------------------------------------------------

function measure(font: number): Metrics {
  probe.style.fontSize = `${font}px`;
  const natural = probe.getBoundingClientRect().width / PROBE_LENGTH;
  const dpr = window.devicePixelRatio;
  // Whole device pixels avoid thin gaps between neighbouring backgrounds.
  const cellWidth = Math.max(1, Math.round(natural * dpr)) / dpr;
  return { font, cellWidth, cellHeight: Math.ceil(font * LINE_HEIGHT * dpr) / dpr, spacing: cellWidth - natural };
}

/**
 * Normally the grid follows the window: the rows and columns that fit completely.
 * In a very small window the text shrinks until the smallest grid fits. A frame of fixed size is centered; the editor makes it smaller when the window has less room.
 */
function layout(): void {
  const width = window.innerWidth - 2 * MARGIN;
  const height = window.innerHeight - 2 * MARGIN;
  const count = (space: number, cell: number): number => Math.max(1, Math.min(1000, Math.floor(space / cell)));
  metrics = measure(textSize);
  while (!shown?.fixed && metrics.font > MIN_FONT && (metrics.cellHeight * MIN_ROWS > height || metrics.cellWidth * MIN_COLS > width)) {
    metrics = measure(metrics.font - 0.5);
  }
  const rows = count(height, metrics.cellHeight);
  const cols = count(width, metrics.cellWidth);
  if (port && (rows !== room.rows || cols !== room.cols)) {
    room = { rows, cols };
    send({ type: 'resize', rows, cols });
  }
  if (!shown) return;
  const { frame, fixed } = shown;
  const box = { width: frame.cols * metrics.cellWidth, height: frame.rows * metrics.cellHeight };
  screenBox.style.left = `${MARGIN + (fixed ? Math.max(0, Math.floor((width - box.width) / 2)) : 0)}px`;
  screenBox.style.top = `${MARGIN + (fixed ? Math.max(0, Math.floor((height - box.height) / 2)) : 0)}px`;
  screenBox.style.width = `${box.width}px`;
  screenBox.style.height = `${box.height}px`;
  for (const style of [screenBox.style, typed.style]) {
    style.fontSize = `${metrics.font}px`;
    style.lineHeight = `${metrics.cellHeight}px`;
    style.letterSpacing = `${metrics.spacing}px`;
  }
  drawn = [];
  paint(shown);
}

/** With a fixed screen size the window takes that size, also while the frame is still smaller. */
function fitWindow(): void {
  if (!shown?.fixed) return;
  const { rows, cols } = shown.fixed;
  // One pixel more, so that rounding never costs a row or a column.
  window.ispf.fitWindow(Math.ceil(cols * metrics.cellWidth) + 2 * MARGIN + 1, Math.ceil(rows * metrics.cellHeight) + 2 * MARGIN + 1);
}

function zoom(how: Zoom): void {
  textSize = nextSize(textSize, metrics.font, how);
  localStorage.setItem('textSize', String(textSize));
  layout();
  fitWindow();
}

// ---- Drawing --------------------------------------------------------------

const ruler = document.createElement('canvas').getContext('2d');
if (ruler) ruler.font = `100px ${getComputedStyle(document.body).fontFamily}`;
const normalWidth = ruler?.measureText('M').width ?? 0;
const widths = new Map<string, number>();

/** Width in normal characters. Measuring is slow, so every character is measured only once. */
function widthOf(text: string): number {
  let width = widths.get(text);
  if (width === undefined) {
    width = ruler && normalWidth ? ruler.measureText(text).width / normalWidth : 1;
    if (widths.size >= 10_000) widths.clear();
    widths.set(text, width);
  }
  return width;
}

/** Letters that are written from right to left. Side by side in one box the browser would turn them around. */
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;

function hasNormalWidth(ch: string): boolean {
  if (ch >= ' ' && ch <= '~') return true;
  return !RIGHT_TO_LEFT.test(ch) && Math.abs(widthOf(ch) - 1) < 0.0002;
}

/**
 * A character from another font can have another width. It gets its own box, so
 * the characters after it stay in their columns.
 */
function drawRow(row: HTMLElement, runs: readonly Run[], message: FrameMessage): void {
  const parts: HTMLElement[] = [];
  let col = 0;
  for (const run of runs) {
    const { fg, bg } = resolveStyle(message.theme, run);
    for (const { text, cols, alone } of segments(run, hasNormalWidth)) {
      // An empty field can have the color of the window, and then only its line shows it.
      if (text.trim() || run.underline || bg !== message.theme.background) {
        const part = document.createElement('span');
        part.textContent = text;
        part.style.left = `${col * metrics.cellWidth}px`;
        part.style.width = `${cols * metrics.cellWidth}px`;
        if (alone) {
          part.className = 'alone';
          // A picture or letter of another font that is too large for its columns becomes smaller.
          const natural = widthOf(text);
          if (natural > cols) part.style.fontSize = `${(metrics.font * cols) / natural}px`;
        }
        part.style.color = fg;
        if (bg !== message.theme.background) part.style.backgroundColor = bg;
        if (run.underline) part.style.textDecoration = 'underline';
        parts.push(part);
      }
      col += cols;
    }
  }
  row.replaceChildren(...parts);
}

function paint(message: FrameMessage): void {
  const { frame, theme } = message;
  view.style.backgroundColor = theme.background;
  while (rowsBox.childElementCount > frame.rows) rowsBox.lastElementChild?.remove();
  while (rowsBox.childElementCount < frame.rows) {
    const row = document.createElement('div');
    row.className = 'row';
    rowsBox.append(row);
  }
  frame.lines.forEach((runs, i) => {
    const key = JSON.stringify(runs);
    const row = rowsBox.children[i];
    if (drawn[i] === key || !(row instanceof HTMLElement)) return;
    if (drawn[i] === undefined) {
      row.style.top = `${i * metrics.cellHeight}px`;
      row.style.height = `${metrics.cellHeight}px`;
    }
    drawRow(row, runs, message);
    drawn[i] = key;
  });
  drawn.length = frame.rows;
  paintCursor(message);
}

/** The content of one column, or undefined outside the row. */
function cellText(runs: readonly Run[] | undefined, col: number): string | undefined {
  let first = 0;
  for (const run of runs ?? []) {
    const length = run.cells?.length ?? run.text.length;
    if (col < first + length) return run.cells ? run.cells[col - first] : run.text.charAt(col - first);
    first += length;
  }
  return undefined;
}

function paintCursor({ frame, theme }: FrameMessage): void {
  const left = `${frame.cursor.col * metrics.cellWidth}px`;
  const top = `${frame.cursor.row * metrics.cellHeight}px`;
  // Insert mode shows a bar between characters, overtype mode a full block.
  const onWide = cellText(frame.lines[frame.cursor.row], frame.cursor.col + 1) === '';
  const width = `${frame.insertMode ? Math.max(2, Math.round(metrics.cellWidth / 5)) : metrics.cellWidth * (onWide ? 2 : 1)}px`;
  const moved = cursorBox.style.left !== left || cursorBox.style.top !== top;
  Object.assign(cursorBox.style, { left, top, width, height: `${metrics.cellHeight}px` });
  if (moved) {
    // A moving cursor must stay visible, so the blinking starts again.
    for (const animation of cursorBox.getAnimations()) animation.currentTime = 0;
    cursorBox.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // The text area follows the cursor, because the system opens input method windows next to it.
  Object.assign(typed.style, {
    left, top, height: `${metrics.cellHeight}px`, width: `${Math.max(1, frame.cols - frame.cursor.col) * metrics.cellWidth}px`,
    color: theme.colors.green, backgroundColor: theme.input,
  });
}

// ---- Screen readers -------------------------------------------------------

const textOf = (runs: readonly Run[] | undefined): string => (runs ?? []).map((r) => r.text).join('').trim();
/** Rows at the top of a panel that can hold a short or long message. */
const MESSAGE_ROWS = 3;
let labelTimer: number | undefined;

function announce(before: FrameMessage | undefined, { frame }: FrameMessage): void {
  // A frame does not mark its message. New emphasized text near the top is the best sign of one.
  const old = new Set(before?.frame.lines.slice(0, MESSAGE_ROWS).flat().map((r) => r.text.trim()));
  const fresh = frame.lines.slice(0, MESSAGE_ROWS).flat()
    .filter((r) => !r.input && (r.fg === 'white' || r.fg === 'yellow' || r.fg === 'red') && /\w{2}/.test(r.text) && !old.has(r.text.trim()))
    .map((r) => r.text.trim());
  if (before && fresh.length) messages.textContent = fresh.join('. ');
  else if (frame.alarm && !before?.frame.alarm) messages.textContent = 'Alarm';
  clearTimeout(labelTimer);
  labelTimer = window.setTimeout(() => {
    const { row, col } = frame.cursor;
    typed.setAttribute('aria-label', `${textOf(frame.lines[row]) || 'blank'}, row ${row + 1}, column ${col + 1}`);
  }, 120);
}

// ---- Connection to the editor ---------------------------------------------

let newest: FrameMessage | undefined;

/** Frames can arrive faster than the display shows them; only the newest one is drawn. */
function receive(message: FrameMessage): void {
  if (!newest) requestAnimationFrame(() => {
    const next = newest;
    newest = undefined;
    if (next) show(next);
  });
  newest = message;
}

function show(message: FrameMessage): void {
  const before = shown;
  shown = message;
  const { frame, fixed, theme } = message;
  view.classList.toggle('scrolls', frame.rows > room.rows || frame.cols > room.cols);
  const sameSize = before?.fixed?.rows === fixed?.rows && before?.fixed?.cols === fixed?.cols;
  const sameGrid = before !== undefined && sameSize && before.frame.rows === frame.rows && before.frame.cols === frame.cols;
  if (sameGrid && JSON.stringify(before.theme) === JSON.stringify(theme)) paint(message);
  else layout();
  // Only a new setting changes the window. Otherwise it would jump back whenever the user makes it smaller.
  if (!sameSize) fitWindow();
  announce(before, message);
}

window.addEventListener('message', (event) => {
  const next = event.ports[0];
  if (event.source !== window || event.data !== 'ispf-port' || !next) return;
  port?.close();
  port = next;
  port.onmessage = ({ data }: MessageEvent<unknown>) => { if (isFrameMessage(data)) receive(data); };
  room = { rows: 0, cols: 0 };
  layout();
});

// ---- Keyboard, input methods and paste ------------------------------------

let composing = false;
let lastZoomKey = -Infinity;

function takeText(): void {
  const text = typed.value;
  typed.value = '';
  if (text) send(/[\r\n]/.test(text) ? { type: 'paste', text } : { type: 'text', text });
}

window.addEventListener('keydown', (event) => {
  // While an input method is open, its keys (also Enter and the arrows) belong to it.
  if (composing || event.isComposing || event.key === 'Process') {
    // The shortcuts of the menu would change the text under the unfinished word.
    if (mac ? event.metaKey : event.ctrlKey) event.preventDefault();
    return;
  }
  const action = keyAction(event, mac, shown?.frame.rawKeys);
  if (!action) return;
  // This also keeps the menu from running the same shortcut a second time.
  event.preventDefault();
  if (action.type === 'zoom') {
    lastZoomKey = event.timeStamp;
    zoom(action.zoom);
  } else send(action);
});
// Some key combinations, such as Ctrl+O on macOS, mean a line break to the system.
typed.addEventListener('beforeinput', (event) => {
  if (!composing && (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph')) event.preventDefault();
});
typed.addEventListener('input', (event) => {
  if (!composing && !(event instanceof globalThis.InputEvent && event.isComposing)) takeText();
});
typed.addEventListener('compositionstart', () => {
  composing = true;
  typed.classList.add('composing');
});
typed.addEventListener('compositionend', () => {
  composing = false;
  typed.classList.remove('composing');
  takeText();
});
window.addEventListener('paste', (event) => {
  event.preventDefault();
  const text = event.clipboardData?.getData('text/plain');
  if (text) send({ type: 'paste', text });
});

// ---- Mouse ----------------------------------------------------------------

let dragFrom: Position | undefined;

function cellAt(event: MouseEvent): Position | undefined {
  if (!shown) return undefined;
  const box = screenBox.getBoundingClientRect();
  const clamp = (v: number, max: number): number => Math.max(0, Math.min(max - 1, Math.floor(v)));
  return {
    row: clamp((event.clientY - box.top) / metrics.cellHeight, shown.frame.rows),
    col: clamp((event.clientX - box.left) / metrics.cellWidth, shown.frame.cols),
  };
}

const onScrollbar = (event: MouseEvent): boolean => event.clientX >= view.clientWidth || event.clientY >= view.clientHeight;

window.addEventListener('pointerdown', (event) => {
  if (onScrollbar(event)) return;
  const at = cellAt(event);
  if (event.button !== 0 || (mac && event.ctrlKey) || !at) return;
  document.body.setPointerCapture(event.pointerId);
  dragFrom = at;
  send({ type: 'mouse', action: 'down', at });
});
// The default action would take the focus away from the text area.
window.addEventListener('mousedown', (event) => { if (!onScrollbar(event)) event.preventDefault(); });
window.addEventListener('pointermove', (event) => {
  const at = cellAt(event);
  if (!dragFrom || !at || (at.row === dragFrom.row && at.col === dragFrom.col)) return;
  dragFrom = at;
  send({ type: 'mouse', action: 'drag', at });
});
for (const type of ['pointerup', 'pointercancel'] as const) window.addEventListener(type, () => { dragFrom = undefined; });

let wheelRest = 0;
let wheelTimer: number | undefined;

/** Touchpads send many small steps. They add up here until they make a whole line. */
window.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (event.ctrlKey || !metrics) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? shown?.frame.rows ?? 1 : 1 / metrics.cellHeight;
  const before = view.scrollTop;
  view.scrollLeft += event.deltaX;
  view.scrollTop += event.deltaY * unit * metrics.cellHeight;
  // A screen larger than the window scrolls itself first, then the data in it.
  if (view.scrollTop !== before) return;
  const step = event.deltaY * unit;
  if (step * wheelRest < 0) wheelRest = 0;
  wheelRest += step;
  clearTimeout(wheelTimer);
  wheelTimer = window.setTimeout(() => { wheelRest = 0; }, 300);
  const lines = Math.max(-1000, Math.min(1000, Math.trunc(wheelRest)));
  if (!lines) return;
  wheelRest -= lines;
  send({ type: 'wheel', lines });
}, { passive: false });

// ---- Window ---------------------------------------------------------------

for (const type of ['dragover', 'drop'] as const) window.addEventListener(type, (event) => event.preventDefault());
window.addEventListener('resize', layout);
/** Moving to a display with another scale changes the pixels of a cell, but not always the window size. */
function watchScale(): void {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => { layout(); watchScale(); }, { once: true });
}
watchScale();
window.addEventListener('focus', () => { cursorBox.classList.remove('inactive'); typed.focus({ preventScroll: true }); });
window.addEventListener('blur', () => cursorBox.classList.add('inactive'));
// Some systems run the menu shortcut although the page has handled the key. One key press is one step.
window.ispf.onZoom((how) => { if (performance.now() - lastZoomKey > 100) zoom(how); });
typed.focus();
if (!document.hasFocus()) cursorBox.classList.add('inactive');
