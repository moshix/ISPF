import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { defaultProfile, type EditProfile } from '@ispf/core';
import { readSubmit, submitDefaults, type SubmitSettings } from './submit.ts';

export interface Settings {
  /** ADAPT follows the window; otherwise ROWSxCOLS. */
  screen: string;
  theme: string;
  /** Show a calendar on the menus. */
  calendar: boolean;
  pfKeys: 12 | 24;
  /** Changed function keys, by number. */
  keys: Record<string, string>;
  enterMode: 'ispf' | 'newline';
  insertMode: boolean;
  /** With AUTOSAVE OFF, ask what to do with unsaved changes when the user leaves a file. Otherwise END wants SAVE or CANCEL first. */
  confirmLeave: boolean;
  pad: string;
  delimiter: string;
  libraryRoot: string;
  extensions: Record<string, string>;
  /** "regina", or the full path of another engine program. */
  rexxEngine: string;
  /** Path of the engine's library; for Regina, empty searches the usual places. */
  rexxPath: string;
  /** Folders with REXX programs, searched from left to right and before those with CLISTs. */
  macroFolders: string[];
  /** Folders with CLISTs. A file in one of them is a CLIST, also without the extension .clist. */
  clistFolders: string[];
  /** Folders with panel definitions for ISPEXEC DISPLAY; the msgs folder in each one has the messages. */
  panelFolders: string[];
  /** Folders with ISPF tables. New tables go to the first one. */
  tableFolders: string[];
  /** Model for the AI command; empty uses the default one. */
  aiModel: string;
  /** Last values typed on the entry panels. */
  fields: Record<string, string>;
  /** Option 0.6: how SUBMIT reaches the host. Never a password. */
  submit: SubmitSettings;
}

export function stateFolder(): string {
  if (process.env['ISPF_HOME']) return resolve(process.env['ISPF_HOME']);
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'ispf-editor');
  if (platform() === 'win32') return join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'ispf-editor');
  return join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'ispf-editor');
}

export interface Recovery {
  readonly path: string;
  readonly saved: string;
  readonly lines: readonly string[];
  readonly pid: number;
  readonly host: string;
}
export interface FoundRecovery extends Recovery {
  /** Name to give to dropRecovery. */
  readonly file: string;
  /** The editor that wrote it may still be running, so the data is not ours to delete. */
  readonly alive: boolean;
}

/**
 * Processes of another computer cannot be checked, so only recent data counts as in use.
 * This computer looks like another one when its name changes, which happens on macOS.
 */
const OTHER_HOST_MS = 10 * 60_000;

/** Settings, edit profiles and recovery files, kept as JSON in the user's app data folder. */
export class StateStore {
  readonly settings: Settings;
  /** The settings as last read or written, to tell which ones this process changed. */
  private known: Settings;
  private profiles: Record<string, Partial<EditProfile>>;
  private knownVariables: Record<string, string> = {};

  constructor(readonly folder = stateFolder()) {
    const defaults: Settings = {
      screen: 'ADAPT', theme: 'CLASSIC', calendar: false, pfKeys: 24, keys: {}, enterMode: 'ispf', insertMode: true, confirmLeave: true, pad: ' ', delimiter: ';',
      libraryRoot: join(homedir(), 'ispf-data'), extensions: {}, rexxEngine: 'regina', rexxPath: '',
      macroFolders: [join(homedir(), '.rexx')], clistFolders: [join(homedir(), '.clist')], panelFolders: [join(folder, 'panels')], tableFolders: [join(folder, 'tables')], aiModel: '', fields: {}, submit: submitDefaults(folder),
    };
    const stored = this.read<Partial<Settings>>('settings.json', {});
    this.settings = { ...defaults, ...stored };
    // Up to 1.0 this folder was the default. Macros that are in it must go on working. A file with
    // CLIST folders is newer, so there the same folder is what the user chose.
    const old = join(folder, 'macros');
    const moved = !stored.clistFolders && (!stored.macroFolders || (stored.macroFolders.length === 1 && stored.macroFolders[0] === old));
    if (moved) this.settings.macroFolders = [...defaults.macroFolders, ...(existsSync(old) ? [old] : [])];
    // A file edited by hand can lack parts of it, or have values of the wrong type.
    this.settings.submit = readSubmit(this.settings.submit, folder);
    this.known = structuredClone(this.settings);
    // So that the next save writes the new folders: with the CLIST folders in the file they are not worked out again.
    if (moved) this.known.macroFolders = [];
    this.profiles = this.read('profiles.json', {});
  }

  private read<T>(name: string, fallback: T): T {
    const path = join(this.folder, name);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return fallback;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      // Keep a damaged file, so that writing defaults does not destroy it.
      try { renameSync(path, `${path}.bad`); } catch { /* read-only folder */ }
      return fallback;
    }
  }

  private write(name: string, value: unknown): void {
    const path = join(this.folder, name);
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value, null, 1), { mode: 0o600 });
    renameSync(temp, path);
  }

  saveSettings(): void {
    // Other editors may be running: keep their changes and write only our own.
    const now = this.read<Partial<Settings>>('settings.json', {});
    const changed = Object.entries(this.settings).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(this.known[k as keyof Settings]));
    this.write('settings.json', { ...this.known, ...now, ...Object.fromEntries(changed) });
    this.known = structuredClone(this.settings);
  }

  loadProfile(name: string): EditProfile {
    return { ...defaultProfile(name), ...this.profiles[name], name };
  }

  saveProfile(profile: EditProfile): void {
    this.profiles = { ...this.read<typeof this.profiles>('profiles.json', {}), [profile.name]: { ...profile } };
    this.write('profiles.json', this.profiles);
  }

  /** Variables that macros keep with VPUT ... PROFILE. */
  loadVariables(): Record<string, string> {
    this.knownVariables = this.read('variables.json', {});
    return { ...this.knownVariables };
  }

  saveVariables(values: Record<string, string>): void {
    // Write only what changed here: another editor may have stored other variables.
    const changed = Object.entries(values).filter(([k, v]) => this.knownVariables[k] !== v);
    // A variable that was deleted here goes from the file too, but not one that only the other editor knows.
    const kept = Object.entries(this.read<Record<string, string>>('variables.json', {})).filter(([k]) => Object.hasOwn(values, k) || !Object.hasOwn(this.knownVariables, k));
    this.write('variables.json', Object.fromEntries([...kept, ...changed]));
    this.knownVariables = { ...values };
  }

  /** Start of the names of all recovery files of one edited file. */
  private recoveryStem(path: string): string {
    // The real path, so that data saved through a link is found under both names.
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      try { real = join(realpathSync(dirname(path)), basename(path)); } catch { /* a new folder */ }
    }
    return createHash('sha256').update(real).digest('hex').slice(0, 24);
  }

  /** Each process has its own file, so that two editors cannot destroy each other's data. */
  private recoveryName(path: string): string {
    return join('recovery', `${this.recoveryStem(path)}.${process.pid}.json`);
  }

  writeRecovery(path: string, lines: readonly string[]): void {
    this.write(this.recoveryName(path), { path, saved: new Date().toISOString(), lines, pid: process.pid, host: hostname() } satisfies Recovery);
  }

  clearRecovery(path: string): void {
    this.dropRecovery(this.recoveryName(path));
  }

  /** Recovery data that other processes left for this file, newest first. */
  findRecovery(path: string): FoundRecovery[] {
    const stem = this.recoveryStem(path);
    let names: string[];
    try {
      names = readdirSync(join(this.folder, 'recovery')).filter((n) => n.startsWith(`${stem}.`) && n.endsWith('.json'));
    } catch {
      return [];
    }
    const found: FoundRecovery[] = [];
    for (const n of names) {
      let file = join('recovery', n);
      const data = this.read<Recovery | undefined>(file, undefined);
      // Skip a file that something else damaged; it must not keep the user from editing.
      if (!data || typeof data.saved !== 'string' || !Array.isArray(data.lines)) continue;
      if (file === this.recoveryName(path)) {
        // An earlier process had our number. Move its data away from the name that we write to.
        const kept = join('recovery', `${stem}.${process.pid}-${Date.now()}.json`);
        try { renameSync(join(this.folder, file), join(this.folder, kept)); file = kept; } catch { /* read-only folder */ }
      }
      found.push({ ...data, file, alive: data.pid !== process.pid && (data.host === hostname() ? isRunning(data.pid) : Date.now() - Date.parse(data.saved) < OTHER_HOST_MS) });
    }
    return found.sort((a, b) => b.saved.localeCompare(a.saved));
  }

  dropRecovery(file: string): void {
    // A file that cannot be removed must not stop a save or END.
    try { rmSync(join(this.folder, file), { force: true }); } catch { /* read-only folder */ }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return e instanceof Error && 'code' in e && e.code === 'EPERM';
  }
}
