export type HiliteLanguage = 'AUTO' | 'OFF' | 'DEFAULT' | 'REXX' | 'JCL' | 'COBOL' | 'PLI' | 'C' | 'GO' | 'JS' | 'HTML' | 'SH';

/** Edit settings kept per file type. */
export interface EditProfile {
  name: string;
  recovery: boolean;
  caps: boolean;
  hex: boolean;
  nulls: boolean;
  tabs: boolean;
  autosave: boolean;
  autosavePrompt: boolean;
  locked: boolean;
  imacro: string;
  hilite: HiliteLanguage;
  /** Lines beside the text connect the start and end of each function or block. */
  showBlocks: boolean;
  /** Typing inserts or replaces text. Not set: as in option 0.1. */
  insert?: boolean;
  /** 1-based columns; right 0 means no right bound. */
  left: number;
  right: number;
  tabsLine: string;
  maskLine: string;
  /** Fixed record length, or 0 for ordinary variable-length lines. */
  lrecl: number;
}

/**
 * ISPF turns CAPS and NUMBER on for new profiles. That would change ordinary
 * source files, so they start off here. RECOVERY starts on for crash safety.
 */
export function defaultProfile(name: string): EditProfile {
  return {
    name, recovery: true, caps: false, hex: false, nulls: true, tabs: false, autosave: true,
    autosavePrompt: true, locked: false, imacro: '', hilite: 'AUTO', showBlocks: false, left: 1, right: 0,
    tabsLine: '', maskLine: '', lrecl: 0,
  };
}

/** `insert` is the insert setting that applies to this session. */
export function profileLines(p: EditProfile, insert: boolean): string[] {
  const row = (...parts: string[]): string => '....' + parts.join('....');
  const on = (b: boolean): string => (b ? 'ON' : 'OFF');
  return [
    row(`${p.name} (${p.lrecl ? `FIXED - ${p.lrecl}` : 'VARIABLE'})`, `RECOVERY ${on(p.recovery)}`, 'NUMBER OFF'),
    row(`CAPS ${on(p.caps)}`, `HEX ${on(p.hex)}`, `NULLS ${p.nulls ? 'ON STD' : 'OFF'}`, `TABS ${on(p.tabs)}`, 'SETUNDO STG'),
    row(`AUTOSAVE ${p.autosave ? 'ON' : p.autosavePrompt ? 'OFF PROMPT' : 'OFF NOPROMPT'}`, 'AUTONUM OFF', 'AUTOLIST OFF', 'STATS OFF'),
    row(`PROFILE ${p.locked ? 'LOCK' : 'UNLOCK'}`, `IMACRO ${p.imacro || 'NONE'}`, 'PACK OFF', 'NOTE ON'),
    row(`HILITE ${p.hilite}`, `INSERT ${on(insert)}`, `SHOWBLOCKS ${on(p.showBlocks)}`),
  ].map((l) => l.padEnd(72, '.'));
}
