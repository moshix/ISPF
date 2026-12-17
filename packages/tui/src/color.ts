import { resolveStyle, type Color, type Style, type Theme } from '@ispf/core';

export type ColorLevel = 'truecolor' | '256' | '16' | 'none';

const TRUECOLOR_PROGRAMS = new Set(['iTerm.app', 'WezTerm', 'vscode', 'ghostty', 'Hyper', 'WarpTerminal', 'rio', 'Tabby']);

export function detectColor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): ColorLevel {
  if (env['NO_COLOR']) return 'none';
  const term = env['TERM'] ?? '';
  if (term === 'dumb') return 'none';
  // GNU screen passes on the variables of the terminal outside, but it does not
  // understand truecolor itself and would show those sequences as other attributes.
  if (env['STY']) return term.includes('256') ? '256' : '16';
  if (/^(truecolor|24bit)$/i.test(env['COLORTERM'] ?? '')) return 'truecolor';
  if (TRUECOLOR_PROGRAMS.has(env['TERM_PROGRAM'] ?? '') || env['WT_SESSION'] || platform === 'win32') return 'truecolor';
  if (/kitty|ghostty|alacritty|wezterm|^foot|-direct/.test(term)) return 'truecolor';
  return term.includes('256') || env['TERM_PROGRAM'] === 'Apple_Terminal' ? '256' : '16';
}

type Rgb = readonly [number, number, number];

function rgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

/** Squared distance with the usual weights for how strongly the eye sees each channel. */
function distance(a: Rgb, b: Rgb): number {
  return 2 * (a[0] - b[0]) ** 2 + 4 * (a[1] - b[1]) ** 2 + 3 * (a[2] - b[2]) ** 2;
}

function nearest(color: Rgb, palette: readonly (readonly [number, Rgb])[]): number {
  let best = 0;
  let least = Infinity;
  for (const [index, entry] of palette) {
    const d = distance(color, entry);
    if (d < least) [best, least] = [index, d];
  }
  return best;
}

/** Colors 16 to 255 are the same everywhere; users often change the first 16. */
const XTERM_256: readonly (readonly [number, Rgb])[] = Array.from({ length: 240 }, (_, i) => {
  if (i >= 216) {
    const gray = 8 + (i - 216) * 10;
    return [i + 16, [gray, gray, gray]] as const;
  }
  const level = (n: number): number => (n ? 55 + n * 40 : 0);
  return [i + 16, [level(Math.floor(i / 36)), level(Math.floor(i / 6) % 6), level(i % 6)]] as const;
});

const ANSI_16: readonly (readonly [number, Rgb])[] = [
  '#000000', '#aa0000', '#00aa00', '#aa5500', '#0000aa', '#aa00aa', '#00aaaa', '#aaaaaa',
  '#555555', '#ff5555', '#55ff55', '#ffff55', '#5555ff', '#ff55ff', '#55ffff', '#ffffff',
].map((hex, i) => [i, rgb(hex)] as const);

const BY_NAME: Readonly<Record<Color, number>> = {
  white: 7, red: 1, green: 2, yellow: 3, blue: 4, pink: 5, turquoise: 6,
};

/**
 * With 16 colors, nearest RGB values would turn ISPF's light blue into gray. So
 * themes that have a real blue use the color names: bright on a dark
 * background, normal on a light one. One-color themes stay within their color
 * and white.
 */
function ansiColor(theme: Theme, color: Color): number {
  const [red, , blue] = rgb(theme.background);
  if (red + blue > 255) return color === 'white' ? 0 : BY_NAME[color];
  const sample = rgb(theme.colors.blue);
  if (sample[2] > sample[0] && sample[2] > sample[1]) return BY_NAME[color] + 8;
  const family = nearest(rgb(theme.colors.green), ANSI_16.slice(1)) % 8;
  return nearest(rgb(theme.colors[color]), ANSI_16.filter(([i]) => i === 15 || i % 8 === family));
}

const assigned = new WeakMap<Theme, ReadonlyMap<Color, number>>();

/**
 * The 256-color palette has few dark colors, so two colors of a theme can have
 * the same nearest entry. The closest pair wins and the other takes its next best.
 */
function indexedColors(theme: Theme): ReadonlyMap<Color, number> {
  const known = assigned.get(theme);
  if (known) return known;
  const pairs = (Object.keys(theme.colors) as Color[]).flatMap((color) => {
    const value = rgb(theme.colors[color]);
    return XTERM_256.map(([index, entry]) => ({ color, index, distance: distance(value, entry) }));
  }).sort((a, b) => a.distance - b.distance);
  const result = new Map<Color, number>();
  const used = new Set<number>();
  for (const { color, index } of pairs) {
    if (result.has(color) || used.has(index)) continue;
    result.set(color, index);
    used.add(index);
  }
  assigned.set(theme, result);
  return result;
}

const ansiCode = (index: number, base: number): number => (index < 8 ? base + index : base + 52 + index);

/** The complete SGR sequence for a style, independent of what was set before. */
export function sgr(theme: Theme, style: Style, level: ColorLevel): string {
  const plain = colorSgr(theme, style, level);
  // Underscore is an attribute of its own, added to whatever the colors are.
  return style.underline ? `${plain.slice(0, -1)};4m` : plain;
}

function colorSgr(theme: Theme, style: Style, level: ColorLevel): string {
  if (level === 'none') return style.reverse ? '\x1b[0;7m' : '\x1b[0m';
  if (level === '16') {
    const text = ansiColor(theme, style.fg);
    const back = nearest(rgb(theme.background), ANSI_16);
    const [fg, bg] = style.reverse ? [back, text] : [text, back];
    return `\x1b[0;${ansiCode(fg, 30)};${ansiCode(bg, 40)}m`;
  }
  if (level === '256') {
    const text = indexedColors(theme).get(style.fg) ?? 15;
    const back = nearest(rgb(style.reverse || !style.input ? theme.background : theme.input), XTERM_256);
    const [fg, bg] = style.reverse ? [back, text] : [text, back];
    return `\x1b[0;38;5;${fg};48;5;${bg}m`;
  }
  const { fg, bg } = resolveStyle(theme, style);
  return `\x1b[0;38;2;${rgb(fg).join(';')};48;2;${rgb(bg).join(';')}m`;
}
