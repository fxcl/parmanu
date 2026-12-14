import { describe, expect, test } from 'bun:test';
import { compact, elapsed, renderFooter } from '../../src/tui/footer';
import { stripAnsi, width } from '../../src/tui/width';

const BASE = { cwd: 'D:/work/project', model: 'qwen3.5-9b', runId: 'run-1', ctxUsed: 12_345, window: 65_536, tokensIn: 40_000, tokensOut: 950, busy: false };

describe('footer', () => {
  test('compact and elapsed', () => {
    expect(compact(950)).toBe('950');
    expect(compact(12_345)).toBe('12k');
    expect(compact(1_500)).toBe('1.5k');
    expect(compact(2_500_000)).toBe('2.5M');
    expect(elapsed(9_000)).toBe('9s');
    expect(elapsed(65_000)).toBe('1m05s');
  });

  test('idle: cwd, run, context, tokens, model', () => {
    expect(stripAnsi(renderFooter(BASE, 100))).toBe('D:/work/project  run-1  ctx 12k/66k  ↑40k ↓950  qwen3.5-9b');
    expect(stripAnsi(renderFooter({ ...BASE, mode: '⏸ plan mode' }, 100))).toBe('D:/work/project  ⏸ plan mode  run-1  ctx 12k/66k  ↑40k ↓950  qwen3.5-9b');
    expect(stripAnsi(renderFooter({ ...BASE, mode: '' }, 100))).toBe('D:/work/project  run-1  ctx 12k/66k  ↑40k ↓950  qwen3.5-9b');
  });

  test('busy: spinner, elapsed and phase come first', () => {
    const line = stripAnsi(renderFooter({ ...BASE, busy: true, startedAt: 0, phase: 'bash' }, 120, 65_000));
    expect(line).toMatch(/^. 1m05s bash {2}D:\/work/);
  });

  test('busy: the tokens written in the turn so far follow the phase', () => {
    const line = stripAnsi(renderFooter({ ...BASE, busy: true, startedAt: 0, phase: 'thinking', turnTokens: 1234 }, 120, 12_000));
    expect(line).toMatch(/^. 12s thinking \(1\.2k tokens\) {2}D:\/work/);
    expect(stripAnsi(renderFooter({ ...BASE, busy: true, startedAt: 0, phase: 'thinking', turnTokens: 0 }, 120, 0))).not.toContain('tokens');
  });

  test('no middle dots: parts are two spaces apart', () => {
    expect(stripAnsi(renderFooter(BASE, 100))).not.toContain('·');
  });

  test('narrow: the cwd is cut first, then pieces are given up whole, and the line never overflows', () => {
    for (const w of [20, 40, 60]) expect(width(renderFooter({ ...BASE, busy: true, startedAt: 0 }, w, 1000))).toBeLessThanOrEqual(w);
    // at 56 the cwd is shortened and the whole right side fits
    expect(stripAnsi(renderFooter(BASE, 56))).toStartWith('D:/work/proj…  run-1');
    // at 34 the run id and context are gone, but tokens and model are whole
    const at34 = stripAnsi(renderFooter(BASE, 34));
    expect(at34).toBe('D:/work/pr…  ↑40k ↓950  qwen3.5-9b');
    // narrower still: the model is the piece kept to the end
    const at14 = stripAnsi(renderFooter(BASE, 14));
    expect(at14).toBe('qwen3.5-9b');
  });

  test('a cost line is the first piece given up', () => {
    const withCost = { ...BASE, cost: '$0.42' };
    expect(stripAnsi(renderFooter(withCost, 100))).toContain('$0.42');
    expect(stripAnsi(renderFooter(withCost, 56))).not.toContain('$0.42');
    expect(stripAnsi(renderFooter(withCost, 56))).toContain('run-1');
  });

  test('a custom status line is never given up', () => {
    const custom = { ...BASE, custom: 'MY STATUS' };
    for (const w of [12, 20, 40, 100]) {
      const line = stripAnsi(renderFooter(custom, w));
      expect(line).toContain('MY STATUS');
      expect(width(line)).toBeLessThanOrEqual(w);
    }
  });
});
