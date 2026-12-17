import { Menu, type MenuItemConstructorOptions } from 'electron';
import type { InputEvent } from '@ispf/core';
import type { Zoom } from './protocol.ts';

export interface MenuActions {
  newWindow(): void;
  openFile(): void;
  input(event: InputEvent): void;
  zoom(zoom: Zoom): void;
}

const separator: MenuItemConstructorOptions = { type: 'separator' };

/**
 * The page handles the editing shortcuts itself, so here they are only shown
 * (registerAccelerator: false). No entry uses a function key: F1-F24 all
 * belong to the editor. That is also why the standard View roles are not used.
 */
function editItems(actions: MenuActions): MenuItemConstructorOptions[] {
  const edit = (label: string, accelerator: string, action: Extract<InputEvent, { type: 'edit' }>['action']): MenuItemConstructorOptions =>
    ({ label, accelerator, registerAccelerator: false, click: () => actions.input({ type: 'edit', action }) });
  return [
    edit('Undo', 'CmdOrCtrl+Z', 'undo'),
    edit('Redo', 'CmdOrCtrl+Shift+Z', 'redo'),
    separator,
    edit('Cut', 'CmdOrCtrl+X', 'cut'),
    edit('Copy', 'CmdOrCtrl+C', 'copy'),
    // The role makes the page receive a normal paste event.
    { role: 'paste', registerAccelerator: false },
    separator,
    edit('Select All', 'CmdOrCtrl+A', 'selectAll'),
  ];
}

export function contextMenu(actions: MenuActions): Menu {
  return Menu.buildFromTemplate(editItems(actions));
}

export function installMenu(actions: MenuActions): void {
  const mac = process.platform === 'darwin';
  // The page sees these keys first. The menu only gets a key that the page did not recognise.
  const zoom = (label: string, accelerator: string, how: Zoom): MenuItemConstructorOptions =>
    ({ label, accelerator, click: () => actions.zoom(how) });
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: 'appMenu' } satisfies MenuItemConstructorOptions] : []),
    {
      label: '&File',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => actions.newWindow() },
        { label: 'Open...', accelerator: 'CmdOrCtrl+O', click: () => actions.openFile() },
        separator,
        { label: 'Close', accelerator: 'CmdOrCtrl+W', role: 'close' },
        ...(mac ? [] : [separator, { label: 'Exit', role: 'quit' } satisfies MenuItemConstructorOptions]),
      ],
    },
    { label: '&Edit', submenu: editItems(actions) },
    {
      label: '&View',
      submenu: [
        zoom('Larger Text', 'CmdOrCtrl+Plus', 'in'),
        zoom('Smaller Text', 'CmdOrCtrl+-', 'out'),
        zoom('Actual Size', 'CmdOrCtrl+0', 'reset'),
      ],
    },
    ...(mac ? [{ role: 'windowMenu' } satisfies MenuItemConstructorOptions] : []),
    {
      label: '&Help', role: 'help',
      submenu: [
        { label: 'Help for This Panel (F1)', click: () => actions.input({ type: 'function', number: 1 }) },
        ...(mac ? [] : [{ role: 'about' } satisfies MenuItemConstructorOptions]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
