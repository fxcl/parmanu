import { describe, expect, test } from 'bun:test';
import { clean, Cleaner, forTerminal } from '../../src/tui/clean';

describe('forTerminal', () => {
  test('a person at a terminal gets the text cleaned; a pipe or a file gets it as it was written', () => {
    const got: string[] = [];
    forTerminal((s) => got.push(s), true)('a\x1b[2Jb');
    forTerminal((s) => got.push(s), false)('a\x1b[2Jb');
    forTerminal((s) => got.push(s), undefined)('a\x1b[2Jb');
    expect(got).toEqual(['ab', 'a\x1b[2Jb', 'a\x1b[2Jb']);
  });
});

describe('Cleaner', () => {
  test('holds an escape cut between two pieces and removes it whole; ordinary pieces go through', () => {
    const c = new Cleaner();
    expect(c.push('be\x1b[')).toBe('be');
    expect(c.push('31mfore')).toBe('fore');
    expect(c.push(' and \x1b]')).toBe(' and ');
    expect(c.push('52;c;aGk=\x07after')).toBe('after');
    expect(c.push(' plain')).toBe(' plain');
  });

  test('a carriage return held at the end of a piece makes one line break with the newline that follows it', () => {
    const c = new Cleaner();
    expect(c.push('one\r')).toBe('one');
    expect(c.push('\ntwo')).toBe('\ntwo');
    expect(c.push('\rthree')).toBe('\nthree');
    expect(c.push(' four')).toBe(' four');
  });

  test('a piece held at the end of a stream is dropped by reset, not put before the next stream', () => {
    const c = new Cleaner();
    expect(c.push('a\x1b[')).toBe('a');
    c.reset();
    expect(c.push('b')).toBe('b');
  });

  test('holds a two-byte escape that arrives between its two bytes', () => {
    const c = new Cleaner();
    expect(c.push('be\x1b(')).toBe('be');
    expect(c.push('Bfore')).toBe('fore');
  });

  test('DCS/SOS/PM/APC strings split between pieces are held until their BEL', () => {
    for (const kind of ['P', 'X', '^', '_']) {
      const c = new Cleaner();
      expect(c.push(`a\x1b${kind}`)).toBe('a');
      expect(c.push('payload\x07after')).toBe('after');
    }
  });

  test('DCS/SOS/PM/APC strings split between pieces end on ST too', () => {
    for (const kind of ['P', 'X', '^', '_']) {
      const c = new Cleaner();
      expect(c.push(`a\x1b${kind}payload\x1b`)).toBe('a');
      expect(c.push('\\after')).toBe('after');
    }
  });

  test('an escape that never ends is cleaned away past a bound instead of buffered whole', () => {
    const c = new Cleaner();
    expect(c.push(`a\x1b]52;c;${'x'.repeat(9000)}`)).toBe('a');
    // The sequence has not ended, so the next piece is still its payload, not new text.
    expect(c.push('after')).toBe('');
    expect(c.push('tail\x07after')).toBe('after');
  });

  test('an unterminated CSI past the bound is dropped whole, parameters and all', () => {
    const c = new Cleaner();
    expect(c.push(`a\x1b[${'3'.repeat(9000)}`)).toBe('a');
    // The next piece's first final byte ends the dropped sequence; only what follows it is text.
    expect(c.push('mafter')).toBe('after');
    // Grown piece by piece past the bound, the held sequence goes the same way.
    const d = new Cleaner();
    expect(d.push('b\x1b[')).toBe('b');
    expect(d.push('3'.repeat(9000))).toBe('');
    expect(d.push('mafter')).toBe('after');
  });

  test('an over-limit sequence keeps discarding its continuation in later pieces until it ends', () => {
    const c = new Cleaner();
    expect(c.push(`a\x1b]52;c;${'x'.repeat(9000)}`)).toBe('a');
    expect(c.push('still-the-payload')).toBe('');
    expect(c.push('more\x07after')).toBe('after');

    const d = new Cleaner();
    expect(d.push('b\x1b[')).toBe('b');
    expect(d.push('3'.repeat(9000))).toBe('');
    expect(d.push('999')).toBe('');
    expect(d.push('mseed')).toBe('seed');

    // The ST form of ending an OSC, split across pieces.
    const e = new Cleaner();
    expect(e.push(`a\x1b]52;c;${'x'.repeat(9000)}`)).toBe('a');
    expect(e.push('payload\x1b')).toBe('');
    expect(e.push('\\after')).toBe('after');
  });
});

describe('clean', () => {
  test('keeps ordinary text, wide characters, tabs and line breaks', () => {
    expect(clean('hello 世界\t!')).toBe('hello 世界\t!');
  });

  test('removes the escapes that can clear the screen, leave it, set the title, write the clipboard or fake a link', () => {
    expect(clean('\x1b[2Jcleared')).toBe('cleared');
    expect(clean('\x1b[?1049l\x1b(Bgone')).toBe('gone');
    expect(clean('\x1b]52;c;aGVsbG8=\x07after')).toBe('after');
    expect(clean('\x1b]0;new title\x1b\\after')).toBe('after');
    expect(clean('\x1b]8;;http://example.invalid\x07click me\x1b]8;;\x07')).toBe('click me');
  });

  test('removes styles too: text is coloured by parmanu, never by what it says', () => {
    expect(clean('\x1b[1;31mred\x1b[0m')).toBe('red');
  });

  test('removes control characters other than tab and newline, DEL and C1; a carriage return starts a new line', () => {
    expect(clean('a\x00b\x08c\x7fd\u009be')).toBe('abcde');
    expect(clean('a\r\nb\rc')).toBe('a\nb\nc');
  });

  test('an escape cut off at the end takes nothing before it with it', () => {
    expect(clean('ok\x1b')).toBe('ok');
    expect(clean('ok\x1b[12')).toBe('ok12');
  });
});
