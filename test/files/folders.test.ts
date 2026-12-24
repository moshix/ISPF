import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateStore } from '@ispf/files';

describe('the folders of macros, panels and tables', () => {
  const rexx = join(homedir(), '.rexx');
  const state = (settings?: object): string => {
    const folder = mkdtempSync(join(tmpdir(), 'ispf-folders-'));
    if (settings) writeFileSync(join(folder, 'settings.json'), JSON.stringify(settings));
    return folder;
  };

  it('are in the home folder and in the state folder at first', () => {
    const folder = state();
    expect(new StateStore(folder).settings).toMatchObject({
      macroFolders: [rexx], clistFolders: [join(homedir(), '.clist')], panelFolders: [join(folder, 'panels')], tableFolders: [join(folder, 'tables')],
    });
  });

  it('replace the default of 1.0, and keep that folder when it exists', () => {
    const folder = state();
    const old = join(folder, 'macros');
    writeFileSync(join(folder, 'settings.json'), JSON.stringify({ macroFolders: [old] }));
    expect(new StateStore(folder).settings.macroFolders).toEqual([rexx]);
    mkdirSync(old);
    const store = new StateStore(folder);
    expect(store.settings.macroFolders).toEqual([rexx, old]);
    // Saving something else and starting again does not add them twice.
    store.settings.pfKeys = 12;
    store.saveSettings();
    expect(new StateStore(folder).settings).toMatchObject({ pfKeys: 12, macroFolders: [rexx, old] });
  });

  it('keep the folder of 1.0 also when no settings were ever saved', () => {
    const folder = state();
    mkdirSync(join(folder, 'macros'));
    expect(new StateStore(folder).settings.macroFolders).toEqual([rexx, join(folder, 'macros')]);
  });

  it('stay when the user chooses the old default again', () => {
    const folder = state();
    const old = join(folder, 'macros');
    mkdirSync(old);
    const store = new StateStore(folder);
    store.settings.macroFolders = [old];
    store.saveSettings();
    expect(new StateStore(folder).settings.macroFolders).toEqual([old]);
  });

  it('that the user chose stay as they are', () => {
    const folder = state({ macroFolders: ['/work/rexx'], clistFolders: ['/work/clist', '/more'] });
    expect(new StateStore(folder).settings).toMatchObject({ macroFolders: ['/work/rexx'], clistFolders: ['/work/clist', '/more'] });
  });
});
