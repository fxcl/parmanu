import { expect, test } from 'bun:test';
import { collapseOld, estTokens, spillName, trimOutput } from '../../src/capsule/trim';
import type { Message } from '../../src/llm/types';

test('spillName keeps long names distinct past the cut', () => {
  const a = spillName(`${'x'.repeat(90)}-alpha.txt`);
  const b = spillName(`${'x'.repeat(90)}-beta.txt`);
  expect(a).not.toBe(b);
  expect(a.length).toBeLessThanOrEqual(80);
  expect(spillName('short name?.txt')).toBe('short_name_.txt');
});

test('estTokens is chars/4 rounded up', () => {
  expect(estTokens('abcde')).toBe(2);
});

test('short output is unchanged', () => {
  expect(trimOutput('hello', 10)).toBe('hello');
});

test('long output keeps head and tail with an elision note', () => {
  const text = 'H'.repeat(1000) + 'M'.repeat(5000) + 'T'.repeat(1000);
  const out = trimOutput(text, 500); // 2000 chars
  expect(out.startsWith('H'.repeat(800))).toBe(true);
  expect(out.endsWith('T'.repeat(1000))).toBe(true);
  expect(out).toContain('characters elided');
  expect(out.length).toBeLessThan(2100);
});

test('collapseOld shrinks old tool results only when over 75% of the target', () => {
  const big = 'x'.repeat(4000);
  const msgs: Message[] = [
    { role: 'system', content: 's' },
    { role: 'tool', content: `first line\n${big}`, toolCallId: '1' },
    { role: 'tool', content: big, toolCallId: '2' },
    { role: 'tool', content: big, toolCallId: '3' },
  ];
  expect(collapseOld(msgs, 100_000)).toBe(msgs);
  const out = collapseOld(msgs, 2000);
  expect(out[1].content).toStartWith('[old tool output collapsed: first line');
  expect(out[2].content).toBe(big);
  expect(out[3].content).toBe(big);
});

test('an elided output names its filed copy, and the copy holds the whole text', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spillOutput } = await import('../../src/capsule/trim');
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-spill-'));
  const text = 'H'.repeat(1000) + 'M'.repeat(5000) + 'T'.repeat(1000);
  const out = trimOutput(text, 500, (body) => spillOutput(dir, 't1_c1.txt', body, 'outputs/t1_c1.txt'));
  expect(out).toContain('full output: outputs/t1_c1.txt');
  expect(readFileSync(join(dir, 't1_c1.txt'), 'utf8')).toBe(text);
});

test('short output never calls the spill', () => {
  let calls = 0;
  expect(trimOutput('small', 500, () => { calls++; return 'x'; })).toBe('small');
  expect(calls).toBe(0);
});
