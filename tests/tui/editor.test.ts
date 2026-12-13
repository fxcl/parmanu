import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Editor } from '../../src/tui/editor';
import { addHistory, historyPath, loadHistory } from '../../src/tui/history';
import { decode } from '../../src/tui/keys';
import { stripAnsi, width } from '../../src/tui/width';

/** Types raw terminal input into the editor; returns the last result. */
function type(e: Editor, s: string) {
  let last = 'none';
  for (const k of decode(s, true).keys) last = e.handle(k);
  return last;
}

describe('Editor', () => {
  test('typing, enter submits, value is the text', () => {
    const e = new Editor();
    type(e, 'hello');
    expect(e.text()).toBe('hello');
    expect(type(e, '\r')).toBe('submit');
    expect(e.value()).toBe('hello');
  });

  test('shift+enter and a trailing backslash make new lines', () => {
    const e = new Editor();
    type(e, 'a\x1b[13;2ub');
    expect(e.text()).toBe('a\nb');
    type(e, 'c\\');
    expect(type(e, '\r')).toBe('changed');
    type(e, 'd');
    expect(e.text()).toBe('a\nbc\nd');
  });

  test('backspace joins lines; left and right move across them', () => {
    const e = new Editor();
    type(e, 'ab\ncd');
    expect(e.row).toBe(1);
    type(e, '\x1b[D\x1b[D\x7f');
    expect(e.text()).toBe('abcd');
    expect(e.col).toBe(2);
  });

  test('word deletion and movement', () => {
    const e = new Editor();
    type(e, 'one two three');
    type(e, '\x17');
    expect(e.text()).toBe('one two ');
    type(e, '\x1b[1;5D');
    expect(e.col).toBe(4);
    type(e, '\x1bb');
    expect(e.col).toBe(0);
  });

  test('kill and yank', () => {
    const e = new Editor();
    type(e, 'hello world');
    type(e, '\x01\x1bf');
    type(e, '\x0b');
    expect(e.text()).toBe('hello');
    type(e, '\x05\x19');
    expect(e.text()).toBe('hello world');
    type(e, '\x15');
    expect(e.text()).toBe('');
  });

  test('history: up shows older messages, down returns to the draft', () => {
    const e = new Editor(['first', 'second']);
    type(e, 'draft');
    type(e, '\x1b[A');
    expect(e.text()).toBe('second');
    type(e, '\x1b[A');
    expect(e.text()).toBe('first');
    expect(type(e, '\x1b[A')).toBe('none');
    type(e, '\x1b[B\x1b[B');
    expect(e.text()).toBe('draft');
  });

  test('a long paste becomes a chip that value() expands', () => {
    const e = new Editor();
    const big = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
    type(e, `see \x1b[200~${big}\x1b[201~ ok`);
    expect(e.text()).toBe('see [pasted 12 lines #1] ok');
    expect(e.value()).toBe(`see ${big} ok`);
    type(e, '\x1b[200~short\npaste\x1b[201~');
    expect(e.text()).toContain('short\npaste');
  });

  test('tokenAt and replaceRange, for completion', () => {
    const e = new Editor();
    type(e, 'look at @src/ma');
    expect(e.tokenAt()).toEqual({ start: 8, text: '@src/ma' });
    e.replaceRange(8, '@src/main.ts ');
    expect(e.text()).toBe('look at @src/main.ts ');
  });

  test('render draws a box with a prompt and stays within the width', () => {
    const e = new Editor();
    type(e, 'some text that is long enough to wrap around the box');
    const lines = e.render(24, 'parmanu');
    for (const l of lines) expect(width(l)).toBe(24);
    expect(stripAnsi(lines[0]!)).toStartWith('╭─ parmanu ');
    expect(stripAnsi(lines[1]!)).toStartWith('│ > some');
    expect(stripAnsi(lines.at(-1)!)).toStartWith('╰');
  });

  test('render shows at most 8 rows and keeps the cursor row visible', () => {
    const e = new Editor();
    type(e, Array.from({ length: 20 }, (_, i) => `r${i}`).join('\x1b[13;2u'));
    const lines = e.render(30).map(stripAnsi);
    expect(lines.length).toBe(10);
    expect(lines.at(-2)).toContain('r19');
  });
});

describe('history file', () => {
  test('other projects first, this project last (found first walking up), oldest first, no repeats in a row', () => {
    const home = mkdtempSync(join(tmpdir(), 'parmanu-hist-'));
    const p = historyPath({ ANU_HOME: home });
    addHistory(p, '/a', 'one');
    addHistory(p, '/a', 'one');
    addHistory(p, '/b', 'other');
    addHistory(p, '/a', 'two');
    expect(loadHistory(p, '/a')).toEqual(['other', 'one', 'two']);
    expect(loadHistory(join(home, 'missing.jsonl'), '/a')).toEqual([]);
  });
});
