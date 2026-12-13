import type { Level } from '../models';
import { paint } from './style';
import type { Token } from './theme';

/**
 * The input box border says how hard the model will think. The default (medium) keeps the quiet ink3 border; levels
 * above it climb through the identity's accents, off is the faint rule colour.
 */
export const LEVEL_TOKEN: Readonly<Record<Level, Token>> = {
  off: 'rule',
  minimal: 'ink3',
  low: 'ink3',
  medium: 'ink3',
  high: 'cite',
  xhigh: 'pass',
  max: 'highlight',
};

export const levelBorder =
  (l: Level) =>
  (s: string): string =>
    paint(LEVEL_TOKEN[l], s);
