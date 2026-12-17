import type { Color, Style } from './frame.ts';

/** One palette drives both the desktop window and the terminal. */
export interface Theme {
  readonly id: string;
  readonly name: string;
  readonly background: string;
  /** Background of input fields. */
  readonly input: string;
  readonly colors: Readonly<Record<Color, string>>;
}

export const THEMES: readonly Theme[] = [
  {
    id: 'CLASSIC', name: 'ISPF Classic', background: '#000000', input: '#000000',
    // The colors of a 3279 screen as x3270 shows them; input fields have no background there.
    colors: { white: '#ffffff', blue: '#00bfff', green: '#00ff00', red: '#ff0000', yellow: '#ffff00', pink: '#ff69b4', turquoise: '#40e0d0' },
  },
  {
    id: 'GREEN', name: 'Green Screen', background: '#020a04', input: '#08190d',
    colors: { white: '#c9ffd5', blue: '#2fa552', green: '#41e06f', red: '#8dffab', yellow: '#e2ffe9', pink: '#5fc97f', turquoise: '#35bd62' },
  },
  {
    id: 'AMBER', name: 'Amber', background: '#0d0700', input: '#1d1204',
    colors: { white: '#ffe9bf', blue: '#c8841b', green: '#ffb52e', red: '#ffd27a', yellow: '#fff3d6', pink: '#dd9838', turquoise: '#d08c24' },
  },
  {
    id: 'LIGHT', name: 'Light', background: '#fbfbf8', input: '#eeeee8',
    colors: { white: '#16181d', blue: '#2447b8', green: '#13653a', red: '#b3261e', yellow: '#7a5200', pink: '#9c2780', turquoise: '#0b6470' },
  },
];

export function themeById(id: string): Theme {
  return THEMES.find((t) => t.id === id.toUpperCase()) ?? THEMES[0]!;
}

/** Final colors of a style. Reversed text swaps foreground and background. */
export function resolveStyle(theme: Theme, s: Style): { fg: string; bg: string } {
  const fg = theme.colors[s.fg];
  const bg = s.input ? theme.input : theme.background;
  return s.reverse ? { fg: theme.background, bg: fg } : { fg, bg };
}
