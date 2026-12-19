import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Grid, THEMES } from '@ispf/core';
import { clampSize, nextSize, placeIn, segments } from '../../apps/desktop/src/geometry.ts';
import { keyAction, type KeyPress } from '../../apps/desktop/src/keys.ts';
import { isEngineCommand, isEngineNotice, isFrameMessage, isInputEvent, isPixels } from '../../apps/desktop/src/protocol.ts';
import { findRequest, requestArgument, type OpenRequest } from '../../apps/desktop/src/request.ts';
import { closeQuestion, CrashCounter, findFile } from '../../apps/desktop/src/shown.ts';
import { namedFile } from '../../packages/cli/src/window.ts';

const press = (key: string, more: Partial<KeyPress> = {}): KeyPress =>
  ({ key, code: '', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...more });

describe('keys', () => {
  it('sends F1 to F24', () => {
    for (let n = 1; n <= 12; n++) {
      expect(keyAction(press(`F${n}`), true)).toEqual({ type: 'function', number: n });
      expect(keyAction(press(`F${n}`, { shiftKey: true }), false)).toEqual({ type: 'function', number: n + 12 });
    }
    expect(keyAction(press('F4', { altKey: true }), false)).toBeUndefined();
  });

  it('treats Enter with any modifier as Enter', () => {
    for (const mac of [true, false]) {
      for (const more of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, {}]) {
        expect(keyAction(press('Enter', more), mac)).toEqual({ type: 'key', key: 'Enter' });
      }
    }
  });

  it('knows the shortcuts of each system', () => {
    const undo = { type: 'edit', action: 'undo' };
    expect(keyAction(press('z', { metaKey: true }), true)).toEqual(undo);
    expect(keyAction(press('z', { ctrlKey: true }), false)).toEqual(undo);
    // Ctrl+Z undoes on a Mac too, like Ctrl+C, X and V.
    expect(keyAction(press('z', { ctrlKey: true }), true)).toEqual(undo);
    expect(keyAction(press('Z', { ctrlKey: true, shiftKey: true }), true)).toEqual({ type: 'edit', action: 'redo' });
    expect(keyAction(press('Z', { metaKey: true, shiftKey: true }), true)).toEqual({ type: 'edit', action: 'redo' });
    expect(keyAction(press('я', { code: 'KeyZ', ctrlKey: true }), false)).toEqual(undo);
    expect(['c', 'x', 'v', 'a'].map((k) => keyAction(press(k, { ctrlKey: true }), true))).toEqual([{ type: 'edit', action: 'copy' }, { type: 'edit', action: 'cut' }, { type: 'pasteClipboard' }, undefined]);
    // AltGr types a character, and paste belongs to the system.
    expect(keyAction(press('z', { ctrlKey: true, altKey: true }), false)).toBeUndefined();
    expect(keyAction(press('v', { metaKey: true }), true)).toBeUndefined();
    expect(keyAction(press('e', { ctrlKey: true }), true)).toEqual({ type: 'key', key: 'EraseEof' });
  });

  it('gives Ctrl keys to a terminal panel', () => {
    const raw = (key: string, mac: boolean, more: Partial<KeyPress> = {}): unknown => keyAction(press(key, { ctrlKey: true, ...more }), mac, true);
    for (const mac of [true, false]) {
      for (const letter of 'cdzrelwoax[\\]') expect(raw(letter, mac)).toEqual({ type: 'control', letter });
      expect(raw(' ', mac)).toEqual({ type: 'control', letter: '@' });
      expect(raw('с', mac, { code: 'KeyC' })).toEqual({ type: 'control', letter: 'c' });
      expect(raw('Enter', mac)).toEqual({ type: 'key', key: 'Enter' });
    }
    expect(raw('v', true)).toEqual({ type: 'control', letter: 'v' });
    expect(raw('v', false)).toBeUndefined();
    expect(raw('C', false, { shiftKey: true })).toEqual({ type: 'edit', action: 'copy' });
    expect(raw('-', false)).toEqual({ type: 'zoom', zoom: 'out' });
    expect(keyAction(press('c', { metaKey: true }), true, true)).toEqual({ type: 'edit', action: 'copy' });
    expect(isInputEvent({ type: 'control', letter: 'c' })).toBe(true);
    for (const letter of ['C', 'cc', '', 3]) expect(isInputEvent({ type: 'control', letter })).toBe(false);
  });

  it('changes the text size on every layout', () => {
    const size = (key: string, code: string, shiftKey = false): unknown => keyAction(press(key, { code, shiftKey, ctrlKey: true }), false);
    for (const [key, code] of [['=', 'Equal'], ['+', 'Equal'], ['+', 'Minus'], ['+', 'NumpadAdd']] as const) expect(size(key, code)).toEqual({ type: 'zoom', zoom: 'in' });
    for (const [key, code] of [['-', 'Minus'], ['-', 'Digit6'], ['-', 'NumpadSubtract']] as const) expect(size(key, code)).toEqual({ type: 'zoom', zoom: 'out' });
    // Ctrl+0 of the digit row goes to the start of the line; the keypad and other layouts keep the text size.
    for (const [key, code] of [['0', 'Numpad0'], ['à', 'Digit0'], ['Insert', 'Numpad0']] as const) expect(size(key, code)).toEqual({ type: 'zoom', zoom: 'reset' });
    expect(size('0', 'Digit0')).toEqual({ type: 'key', key: 'LineStart' });
    expect(keyAction(press('0', { code: 'Digit0', metaKey: true }), true)).toEqual({ type: 'zoom', zoom: 'reset' });
  });

  it('sends the word, line and top keys of the editor', () => {
    const ctrl = (key: string, mac: boolean, more: Partial<KeyPress> = {}): unknown => keyAction(press(key, { ctrlKey: true, ...more }), mac);
    const k = (name: string, shift = false): unknown => (shift ? { type: 'key', key: name, shift } : { type: 'key', key: name });
    for (const mac of [true, false]) {
      expect(ctrl('ArrowLeft', mac)).toEqual(k('WordLeft'));
      expect(ctrl('ArrowRight', mac)).toEqual(k('WordRight'));
      expect(ctrl('ArrowRight', mac, { shiftKey: true })).toEqual(k('WordRight', true));
      expect(ctrl('ArrowUp', mac)).toBeUndefined();
      expect(ctrl('g', mac, { code: 'KeyG' })).toEqual(k('Top'));
      expect(ctrl('G', mac, { code: 'KeyG', shiftKey: true })).toEqual(k('Top'));
      expect(ctrl('п', mac, { code: 'KeyG' })).toEqual(k('Top'));
      expect(ctrl('$', mac, { code: 'Digit4', shiftKey: true })).toEqual(k('LineEnd'));
      // French: $ has its own key and needs no Shift.
      expect(ctrl('$', mac, { code: 'BracketRight' })).toEqual(k('LineEnd'));
      // Where `key` still says 4 with Shift.
      expect(ctrl('4', mac, { code: 'Digit4', shiftKey: true })).toEqual(k('LineEnd'));
      expect(ctrl('0', mac, { code: 'Digit0' })).toEqual(k('LineStart'));
      // Ctrl+Alt is AltGr on Windows, and Cmd belongs to the system.
      expect(ctrl('ArrowLeft', mac, { altKey: true })).toBeUndefined();
      expect(ctrl('g', mac, { code: 'KeyG', altKey: true })).toBeUndefined();
      expect(ctrl('$', mac, { code: 'Digit4', shiftKey: true, altKey: true })).toBeUndefined();
      expect(keyAction(press('ArrowLeft', { metaKey: true }), mac)).toBeUndefined();
      expect(keyAction(press('ArrowLeft', { ctrlKey: true, metaKey: true }), mac)).toBeUndefined();
      // Without Ctrl the keys are what they were.
      expect(keyAction(press('ArrowLeft'), mac)).toEqual(k('Left'));
      expect(keyAction(press('$', { shiftKey: true, code: 'Digit4' }), mac)).toBeUndefined();
      expect(keyAction(press('g', { code: 'KeyG' }), mac)).toBeUndefined();
      expect(keyAction(press('0', { code: 'Digit0' }), mac)).toBeUndefined();
    }
    // Option with Left and Right moves by words on a Mac only.
    expect(keyAction(press('ArrowLeft', { altKey: true }), true)).toEqual(k('WordLeft'));
    expect(keyAction(press('ArrowRight', { altKey: true, shiftKey: true }), true)).toEqual(k('WordRight', true));
    expect(keyAction(press('ArrowLeft', { altKey: true }), false)).toBeUndefined();
    expect(isInputEvent({ type: 'key', key: 'WordLeft' })).toBe(true);
    for (const key of ['WordRight', 'LineStart', 'LineEnd', 'Top']) expect(isInputEvent({ type: 'key', key })).toBe(true);
    expect(isInputEvent({ type: 'key', key: 'Bottom' })).toBe(false);
  });

  it('leaves the editor keys to a terminal panel', () => {
    const raw = (key: string, mac: boolean, more: Partial<KeyPress> = {}): unknown => keyAction(press(key, more), mac, true);
    for (const mac of [true, false]) {
      expect(raw('ArrowLeft', mac, { ctrlKey: true })).toBeUndefined();
      expect(raw('ArrowRight', mac, { ctrlKey: true })).toBeUndefined();
      expect(raw('g', mac, { code: 'KeyG', ctrlKey: true })).toEqual({ type: 'control', letter: 'g' });
      expect(raw('$', mac, { code: 'Digit4', ctrlKey: true, shiftKey: true })).toBeUndefined();
      expect(raw('ArrowLeft', mac)).toEqual({ type: 'key', key: 'Left' });
    }
    expect(raw('ArrowLeft', true, { altKey: true })).toBeUndefined();
    expect(raw('0', true, { code: 'Digit0', ctrlKey: true })).toBeUndefined();
    expect(raw('0', false, { code: 'Digit0', ctrlKey: true })).toEqual({ type: 'zoom', zoom: 'reset' });
    expect(raw('z', true, { ctrlKey: true })).toEqual({ type: 'control', letter: 'z' });
  });
});

describe('sizes', () => {
  const area = { x: 0, y: 30, width: 1200, height: 700 };
  it('keeps windows on the display', () => {
    expect(placeIn(area, { x: 100, y: 100, width: 1000, height: 760 })).toEqual({ x: 100, y: 30, width: 1000, height: 700 });
    expect(placeIn(area, { x: 900, y: -50, width: 500, height: 300 })).toEqual({ x: 700, y: 30, width: 500, height: 300 });
    expect(placeIn({ x: -800, y: 0, width: 800, height: 600 }, { x: -10, y: 10, width: 1000, height: 760 })).toEqual({ x: -800, y: 0, width: 800, height: 600 });
  });

  it('makes every step of the text size visible', () => {
    expect(nextSize(15, 15, 'in')).toBe(16);
    expect(nextSize(20, 12.5, 'in')).toBe(20);
    expect(nextSize(20, 12.5, 'out')).toBe(12);
    expect(nextSize(20, 12.5, 'reset')).toBe(15);
    expect(clampSize(99)).toBe(40);
    expect(nextSize(7, 7, 'out')).toBe(7);
  });

  it('separates only characters of unusual width', () => {
    const normal = (ch: string): boolean => ch !== '▯';
    const parts = (text: string, cells?: string[]): unknown[] => segments({ text, ...(cells ? { cells } : {}) }, normal).map((p) => [p.text, p.cols, p.alone]);
    expect(segments({ text: 'plain' }, () => false)).toEqual([{ text: 'plain', cols: 5, alone: false }]);
    expect(parts('é│ab▯▯c')).toEqual([['é│ab', 4, false], ['▯', 1, true], ['▯', 1, true], ['c', 1, false]]);
    expect(parts('')).toEqual([]);
    expect(parts('a日👨‍👩‍👧be\u0301', ['a', '日', '', '👨‍👩‍👧', '', 'b', 'e\u0301'])).toEqual([['a', 1, false], ['日', 2, true], ['👨‍👩‍👧', 2, true], ['b', 1, false], ['e\u0301', 1, true]]);
  });
});

describe('open files', () => {
  const same = (a: string, b: string): boolean => a === b;
  it('finds the window that has a file', () => {
    const editing = { current: { path: '/a', browse: false }, open: ['/a'] };
    expect(findFile(editing, '/a', false, same)).toBe('visible');
    expect(findFile(editing, '/a', true, same)).toBeUndefined();
    expect(findFile({ current: { path: '/b', browse: false }, open: ['/a', '/b'] }, '/a', false, same)).toBe('hidden');
    // The file was closed and the window shows something else now.
    expect(findFile({ open: [] }, '/a', false, same)).toBeUndefined();
    expect(findFile({ current: { path: '/a', browse: true }, open: [] }, '/a', false, same)).toBeUndefined();
  });

  it('asks before a window with work or a running command closes', () => {
    const idle = { unsaved: false, busy: false, running: false };
    expect(closeQuestion(idle)).toBeUndefined();
    expect(closeQuestion({ ...idle, running: true })).toMatchObject({ message: 'A command is still running in this window.', button: 'End Command and Close' });
    expect(closeQuestion({ ...idle, unsaved: true })?.detail).not.toContain('command');
    expect(closeQuestion({ ...idle, unsaved: true, running: true })).toMatchObject({ message: 'This window has unsaved changes.', detail: expect.stringContaining('command is still running') as string });
    expect(closeQuestion(undefined)?.message).toContain('busy');
  });

  it('asks after the third crash within a minute', () => {
    const crashes = new CrashCounter();
    expect([0, 1000, 2000].map((t) => crashes.mayReload(t))).toEqual([true, true, false]);
    crashes.reset();
    expect([3000, 4000, 70_000, 71_000].map((t) => crashes.mayReload(t))).toEqual([true, true, true, true]);
  });
});

describe('messages', () => {
  const request: OpenRequest = { file: "/tmp/a 'b' é.jcl", exact: true, cwd: '/tmp', browse: false, newWindow: false, line: 3 };
  it('carries a request in one plain argument', () => {
    const argument = requestArgument(request);
    expect(argument).toMatch(/^--ispf-request=[\w-]+$/);
    expect(findRequest(['program', argument])).toEqual(request);
    expect(findRequest(['program', '--ispf-request=%%%'])).toBeUndefined();
    expect(findRequest(['program', `--ispf-request=${Buffer.from('{"cwd":1}').toString('base64url')}`])).toBeUndefined();
  });

  it('rejects messages of the wrong shape', () => {
    expect(isInputEvent({ type: 'key', key: 'Enter' })).toBe(true);
    for (const bad of [null, [], { type: 'key', key: 'toString' }, { type: 'function', number: 25 }, { type: 'resize', rows: 0, cols: 80 }, { type: 'mouse', action: 'down', at: { row: -1, col: 0 } }, { type: 'wheel', lines: 0.5 }]) expect(isInputEvent(bad)).toBe(false);
    expect(isEngineCommand({ type: 'query' })).toBe(false);
    expect(isEngineCommand({ type: 'init', request, helper: '/h' })).toBe(true);
    expect(isEngineNotice({ type: 'answer', id: 1, unsaved: false, busy: true, running: false })).toBe(true);
    expect(isEngineNotice({ type: 'status', title: '', unsaved: false, busy: false, shown: { open: [] } })).toBe(true);
    expect(isEngineNotice({ type: 'status', title: '', unsaved: false, busy: false, shown: { open: [1] } })).toBe(false);
    expect(isFrameMessage({ fixed: false })).toBe(false);
    const g = new Grid(2, 10);
    g.put(0, 0, '日本 e\u0301', { fg: 'green' });
    const frame = g.frame({ row: 0, col: 0 }, 'T');
    const withCells = (cells: unknown): unknown => ({ theme: THEMES[0], frame: { ...frame, lines: [[{ text: 'x', fg: 'green', cells }]] } });
    expect([undefined, { rows: 24, cols: 80 }, true, { rows: 24 }].map((fixed) => isFrameMessage({ fixed, theme: THEMES[0], frame }))).toEqual([true, true, false, false]);
    expect([['x'], ['日', ''], undefined].map((c) => isFrameMessage(withCells(c)))).toEqual([true, true, true]);
    expect([['', 'x'], ['日', '', ''], [1], 'x'].map((c) => isFrameMessage(withCells(c)))).toEqual([false, false, false, false]);
    expect([1, 0, -1, 1.5, '5'].map(isPixels)).toEqual([true, false, false, false, false]);
  });
});

describe('file names of the ispf command', () => {
  let folder = '';
  beforeAll(() => { folder = mkdtempSync(join(tmpdir(), 'ispf-desktop-')); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('keeps data set names and takes existing files literally', () => {
    writeFileSync(join(folder, " 'odd' "), '');
    expect(namedFile(undefined, folder)).toEqual({});
    expect(namedFile('P53.WORK.JCL(TEST)', folder)).toEqual({ file: 'P53.WORK.JCL(TEST)' });
    expect(namedFile(" 'odd' ", folder)).toEqual({ file: join(folder, " 'odd' "), exact: true });
    expect(namedFile('new.jcl', folder)).toEqual({ file: join(folder, 'new.jcl'), exact: true });
    expect(namedFile(join(folder, 'x '), '/')).toEqual({ file: join(folder, 'x '), exact: true });
  });
});
