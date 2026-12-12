import { escapeAt, SEQ } from './clean';

/** Terminal display width of text: ANSI escapes take no columns, wide (CJK, emoji) graphemes take two. */

// One account of what an escape sequence is, shared with clean(): each goes whole, none of it is measured as text.
const ANSI = new RegExp(SEQ, 'g');
export const RESET = '\x1b[0m';
/**
 * Text that could move the cursor or change the screen: a control character (tab and newline excepted), or an escape
 * that is not a style. The styles parmanu wrote are the common case and do not match, so most lines take the fast path.
 */
const UNSAFE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]|\x1b(?!\[[0-9;]*m)/;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

function wideCode(c: number): boolean {
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0x303e) ||
    (c >= 0x3041 && c <= 0x33ff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0xa000 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1f64f) ||
    (c >= 0x1f680 && c <= 0x1f6ff) ||
    (c >= 0x1f900 && c <= 0x1f9ff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  );
}

function zeroCode(c: number): boolean {
  return (
    c < 0x20 ||
    (c >= 0x7f && c < 0xa0) ||
    (c >= 0x300 && c <= 0x36f) ||
    c === 0x200b ||
    c === 0x200c ||
    c === 0x200d ||
    (c >= 0xfe00 && c <= 0xfe0f)
  );
}

/** Columns one grapheme cluster takes. */
export function graphemeWidth(g: string): number {
  const first = g.codePointAt(0) ?? 0;
  if (zeroCode(first)) return 0;
  if (g.includes('\uFE0F') || wideCode(first)) return 2;
  return 1;
}

export function width(s: string): number {
  let w = 0;
  for (const { segment } of segmenter.segment(stripAnsi(s))) w += graphemeWidth(segment);
  return w;
}

interface Token {
  esc: boolean;
  text: string;
}

/** Splits s into ANSI escapes and grapheme clusters, in order. Only styles survive (escapeAt says which are styles). */
function tokens(s: string): Token[] {
  const out: Token[] = [];
  let plain = '';
  const flush = () => {
    for (const { segment } of segmenter.segment(plain)) out.push({ esc: false, text: segment });
    plain = '';
  };
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x1b) {
      const e = escapeAt(s.slice(i));
      if (e?.sgr) {
        flush();
        out.push({ esc: true, text: e.seq });
      }
      i += e?.seq.length ?? 1;
      continue;
    }
    if ((c < 0x20 && c !== 9 && c !== 10) || (c >= 0x7f && c <= 0x9f)) {
      i++;
      continue;
    }
    plain += s[i]!;
    i++;
  }
  flush();
  return out;
}

/** s without what UNSAFE names. Every line goes through wrap, truncate or pad before it reaches the terminal. */
function safe(s: string): string {
  return UNSAFE.test(s) ? tokens(s).map((t) => t.text).join('') : s;
}

/** Cuts s to at most max columns, ending with the ellipsis when cut. Styles are reset before the ellipsis. */
export function truncate(s: string, max: number, ellipsis = '…'): string {
  s = safe(s);
  if (width(s) <= max) return s;
  const room = max - width(ellipsis);
  if (room < 0) return '';
  let w = 0;
  let out = '';
  for (const t of tokens(s)) {
    if (t.esc) {
      out += t.text;
      continue;
    }
    const gw = graphemeWidth(t.text);
    if (w + gw > room) break;
    out += t.text;
    w += gw;
  }
  return out + RESET + ellipsis;
}

/** Pads s with spaces to exactly n columns, cutting it when it is wider. */
export function pad(s: string, n: number): string {
  s = safe(s);
  const w = width(s);
  if (w > n) return truncate(s, n);
  return s + ' '.repeat(n - w);
}

/** Punctuation that stays on the line of the character before it, and punctuation that stays with the one after. */
const CLOSING = '，。、；：！？）」』】》〉〕］｝”’…—·％';
const OPENING = '（「『【《〈〔［｛“‘';

/** Whether a line may break between two characters: next to a wide one, as Chinese and Japanese are written without spaces. */
function canBreak(a: string, b: string): boolean {
  return (graphemeWidth(a) === 2 || graphemeWidth(b) === 2) && !CLOSING.includes(b) && !OPENING.includes(a);
}

/** The last text token (not an escape) before index i in ts; -1 when there is none. */
function textBefore(ts: Token[], i: number): number {
  for (let j = i - 1; j >= 0; j--) if (!ts[j]!.esc) return j;
  return -1;
}

/**
 * Wraps one line (no newlines) into lines of at most max columns. Breaks at the last space that fits, between a wide
 * character and its neighbour, or inside a word that is longer than a line. A style still open at a break is closed
 * there and reopened on the next line.
 */
export function wrap(s: string, max: number): string[] {
  s = safe(s);
  if (max < 1 || width(s) <= max) return [s];
  const lines: string[] = [];
  let cur: Token[] = [];
  let curW = 0;
  let style = '';
  const emit = (ts: Token[], open: string) => {
    if (!ts.some((t) => !t.esc)) return;
    const text = ts.map((t) => t.text).join('');
    lines.push(open ? text + RESET : text);
  };
  for (const t of tokens(s)) {
    if (t.esc) {
      cur.push(t);
      style = t.text === RESET || t.text === '\x1b[m' ? '' : style + t.text;
      continue;
    }
    const gw = graphemeWidth(t.text);
    if (curW + gw > max) {
      if (t.text === ' ') {
        emit(cur, style);
        cur = style ? [{ esc: true, text: style }] : [];
        curW = 0;
        continue;
      }
      // Where the line breaks: right before the character that does not fit when canBreak allows it there; else
      // after the last space in the line (the space goes), or at the last place canBreak allows. A line of one long
      // word has none, and breaks where it is full.
      const last = textBefore(cur, cur.length);
      let space = -1;
      let from = -1;
      if (last < 0 || !canBreak(cur[last]!.text, t.text)) {
        for (let i = last; i > 0; i--) {
          if (cur[i]!.esc) continue;
          const j = textBefore(cur, i);
          if (j < 0) break;
          if (cur[i]!.text === ' ') {
            space = i;
            break;
          }
          if (canBreak(cur[j]!.text, cur[i]!.text)) {
            from = i;
            break;
          }
        }
        // A closing mark that would start the next line takes the character before it along, unless that is a closing
        // mark too: a row of them cannot be kept off a line start, and carrying them only makes short lines.
        if (space < 0 && from < 0 && CLOSING.includes(t.text) && last > 0 && !CLOSING.includes(cur[last]!.text)) from = last;
      }
      let head = space > 0 ? cur.slice(0, space) : from > 0 ? cur.slice(0, from) : cur;
      let tail = space > 0 ? cur.slice(space + 1) : from > 0 ? cur.slice(from) : [];
      // What moves to the next line shares it with this character. When keeping a closing mark off a line start would
      // leave no room for it, the mark starts the line after all: a line past the width is the worse break.
      if (space < 0 && tail.reduce((n, x) => n + (x.esc ? 0 : graphemeWidth(x.text)), 0) + gw > max) {
        head = cur;
        tail = [];
      }
      const styleAtBreak = style;
      emit(head, styleAtBreak);
      cur = [...(styleAtBreak ? [{ esc: true, text: styleAtBreak }] : []), ...tail];
      curW = tail.reduce((n, x) => n + (x.esc ? 0 : graphemeWidth(x.text)), 0);
    }
    cur.push(t);
    curW += gw;
  }
  if (cur.some((t) => !t.esc)) lines.push(cur.map((t) => t.text).join(''));
  return lines;
}
