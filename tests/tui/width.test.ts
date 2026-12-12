import { describe, expect, test } from 'bun:test';
import { pad, stripAnsi, truncate, width, wrap } from '../../src/tui/width';

const RED = '\x1b[31m';
const RESET = '\x1b[0m';

describe('width', () => {
  test('counts columns, not code units', () => {
    expect(width('abc')).toBe(3);
    expect(width(`${RED}abc${RESET}`)).toBe(3);
    expect(width('日本')).toBe(4);
    expect(width('\u{1F44D}')).toBe(2);
    expect(width('e\u0301')).toBe(1);
    expect(width('\u2764\uFE0F')).toBe(2);
    expect(width('\x1b]8;;http://x\x07link\x1b]8;;\x07')).toBe(4);
  });

  test('every escape sequence takes no column, the same ones clean() removes: another escape, a string never closed, a lone ESC', () => {
    expect(width('\x1b(Bab')).toBe(2);
    expect(width('\x1b]0;title\x1b[31m!')).toBe(1);
    expect(stripAnsi('ok\x1b')).toBe('ok');
    expect(stripAnsi('\x1b7日')).toBe('日');
  });

  test('truncate cuts to the width, with an ellipsis, and resets styles', () => {
    expect(truncate('hello world', 20)).toBe('hello world');
    expect(truncate('hello world', 8)).toBe(`hello w${RESET}…`);
    expect(width(truncate('日本語テキスト', 7))).toBeLessThanOrEqual(7);
    expect(stripAnsi(truncate(`${RED}hello world${RESET}`, 6))).toBe('hello…');
  });

  test('pad fills to the width and cuts when longer', () => {
    expect(pad('ab', 4)).toBe('ab  ');
    expect(width(pad('abcdef', 4))).toBe(4);
  });

  test('wrap breaks at spaces and inside words that are too long', () => {
    expect(wrap('the quick brown fox', 10)).toEqual(['the quick', 'brown fox']);
    expect(wrap('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrap('short', 10)).toEqual(['short']);
    for (const l of wrap('a long line of words that keeps going and going', 12)) expect(width(l)).toBeLessThanOrEqual(12);
  });

  test('wrap carries a style across a break', () => {
    const lines = wrap(`${RED}aaaa bbbb${RESET}`, 5);
    expect(lines.map(stripAnsi)).toEqual(['aaaa', 'bbbb']);
    expect(lines[0]!.endsWith(RESET)).toBe(true);
    expect(lines[1]!.startsWith(RED)).toBe(true);
  });
});

describe('the width boundary', () => {
  test('drops an escape that is not a style, even when the line fits, and control characters with it', () => {
    expect(wrap('\x1b[2Jclear\x1b]52;c;aGk=\x07 ok', 80)).toEqual(['clear ok']);
    expect(truncate('\x1b[?1049l\x1b]8;;http://x\x07link\x1b]8;;\x07', 80)).toBe('link');
    expect(pad('a\x00b\rc', 10)).toBe('abc       ');
    expect(wrap('\x1b(B\x1b', 80)).toEqual(['']);
  });

  test('a carriage return or another control character on its own cannot move the cursor back over the line', () => {
    expect(truncate('ok\rPWNED', 80)).toBe('okPWNED');
    expect(wrap('ok\rPWNED', 80)).toEqual(['okPWNED']);
    expect(pad('a\x0cb\x0ec\x1ad', 10)).toBe('abcd      ');
    expect(truncate('tab\tstay', 80)).toBe('tab\tstay');
  });

  test('keeps the styles parmanu itself wrote', () => {
    expect(wrap(`${RED}red${RESET}`, 80)).toEqual([`${RED}red${RESET}`]);
    expect(truncate(`${RED}red${RESET}`, 80)).toBe(`${RED}red${RESET}`);
  });
});

describe('wrapping Chinese and Japanese', () => {
  const CLOSE = /^[，。、；：！？）」』】》〉〕］｝”’…—·％]/u;
  const OPEN = /[（「『【《〈〔［｛“‘]$/u;

  test('a sentence without spaces fills the line instead of moving to the next one whole', () => {
    const run = '今天天气很好'.repeat(6);
    const lines = wrap(`foo ${run} bar`, 40);
    expect(lines[0]!.startsWith('foo 今天')).toBe(true);
    expect(lines.join('')).toBe(`foo ${run} bar`);
    for (const l of lines) expect(width(l)).toBeLessThanOrEqual(40);
  });

  test('no line starts with closing punctuation or ends with opening punctuation, at any width', () => {
    const text = '这是一段没有任何空格的中文句子，用来测试换行。标点（括号）不应出现在行首，比如这里的逗号和句号。再加一些字让它超过一行宽度，看看效果如何。「引用」与【方头】同理。abc，拉丁字母后面也可能跟上标点。';
    for (let w = 6; w <= 44; w += 2) {
      const lines = wrap(text, w);
      expect(lines.join('')).toBe(text);
      for (const l of lines) {
        expect(width(l)).toBeLessThanOrEqual(w);
        expect(l).not.toMatch(CLOSE);
        expect(l).not.toMatch(OPEN);
      }
    }
  });

  test('a Latin word next to Chinese stays whole, and every line fills up', () => {
    const lines = wrap('使用parmanu测试一下换行的效果', 8);
    expect(lines).toEqual(['使用', 'parmanu', '测试一下', '换行的效', '果']);
  });

  test('no line grows past the width, even where closing marks cannot all be kept off a line start; no empty line leads', () => {
    expect(wrap('a中」」', 5)).toEqual(['a中」', '」']);
    expect(wrap('中文', 1)).toEqual(['中', '文']);
    expect(wrap('」」」」', 4)).toEqual(['」」', '」」']);
    expect(wrap('中」」」', 4)).toEqual(['中」', '」」']);
    expect(wrap('a中」」中', 5)).toEqual(['a中」', '」中']);
    // From two columns up, no line is wider than the width and none is empty; in one column a wide character cannot fit.
    for (let w = 1; w <= 14; w++) {
      for (const s of ['a中」」', '」」」」', '中文中文', 'a（中）b', '「a」', 'ab（（cd））ef', '！中？']) {
        const lines = wrap(s, w);
        expect(lines.join('')).toBe(s);
        expect(lines.every((l) => l !== '')).toBe(true);
        if (w === 1) continue;
        for (const l of lines) expect(width(l)).toBeLessThanOrEqual(w);
      }
    }
  });
});
