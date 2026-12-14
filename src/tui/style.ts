import { type Depth, detectDepth, LIGHT, sgrFor, type Token } from './theme';
import type { Palette } from './themes';

/** SGR text styles. Off when NO_COLOR is set (https://no-color.org) or setColor(false) was called. */

let enabled = !process.env.NO_COLOR;
let depth: Depth = detectDepth(process.env);
let palette: Palette = LIGHT;

export function setColor(on: boolean): void {
  enabled = on;
}

/** The theme's colours (loadTheme); light until set. */
export function setPalette(p: Palette): void {
  palette = p;
}

/** Overrides the detected colour depth (tests; a theme setting later). */
export function setDepth(d: Depth): void {
  depth = d;
}

const sgr =
  (on: number, off: number) =>
  (s: string): string =>
    enabled ? `\x1b[${on}m${s}\x1b[${off}m` : s;

export const bold = sgr(1, 22);
export const dim = sgr(2, 22);
export const italic = sgr(3, 23);
export const underline = sgr(4, 24);
export const inverse = sgr(7, 27);
export const red = sgr(31, 39);
export const green = sgr(32, 39);
export const yellow = sgr(33, 39);
export const blue = sgr(34, 39);

/** Token t as the foreground; a no-op when colours are off. */
const fg =
  (t: Token) =>
  (s: string): string => {
    const p = enabled ? sgrFor(t, depth, false, palette) : '';
    return p ? `\x1b[${p}m${s}\x1b[39m` : s;
  };

/** Any token as the foreground (the thinking-level border picks its token at run time). */
export const paint = (t: Token, s: string): string => fg(t)(s);

/** The identity's roles (see theme.ts). Ink is the terminal's own foreground, so it has no style. */
export const cite = fg('cite');
export const pass = fg('pass');
export const fail = fg('void');
export const muted = fg('ink3');

/** The highlighter: dark ink on yellow. One claim per view, never decoration. */
export function highlight(s: string): string {
  const b = enabled ? sgrFor('highlight', depth, true, palette) : '';
  // The ink stays dark on every theme: light ink on yellow cannot be read.
  return b ? `\x1b[${b};${sgrFor('ink', depth)}m${s}\x1b[39;49m` : s;
}
