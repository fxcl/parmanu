import { describe, expect, test } from 'bun:test';
import { copyToClipboard, osc52 } from '../../src/tui/clipboard';

const first = process.platform === 'darwin' ? ['pbcopy'] : ['wl-copy'];
const count = process.platform === 'darwin' ? 1 : 2;

describe('clipboard', () => {
  test('a local tool is tried first and wins when it works', () => {
    const calls: string[][] = [];
    const how = copyToClipboard('hello', {}, (cmd, input) => {
      expect(input).toBe('hello');
      calls.push(cmd);
      return true;
    });
    expect(how).toBe('local');
    expect(calls).toEqual([first]);
  });

  test('every local tool failing falls back to osc52', () => {
    const calls: string[][] = [];
    expect(copyToClipboard('x', {}, (cmd) => (calls.push(cmd), false))).toBe('osc52');
    expect(calls.length).toBe(count);
  });

  test('a tool that cannot be spawned falls back to osc52', () => {
    expect(copyToClipboard('x', {}, () => {
      throw new Error('not installed');
    })).toBe('osc52');
  });

  test('over ssh no local tool is tried: the clipboard is on the user machine', () => {
    let calls = 0;
    expect(copyToClipboard('x', { SSH_CONNECTION: 'host' }, () => (calls++, true))).toBe('osc52');
    expect(copyToClipboard('x', { SSH_TTY: '/dev/pts/1' }, () => (calls++, true))).toBe('osc52');
    expect(calls).toBe(0);
  });

  test('osc52 carries the utf8 bytes as base64', () => {
    expect(osc52('你好')).toBe(`\x1b]52;c;${Buffer.from('你好', 'utf8').toString('base64')}\x07`);
  });
});
