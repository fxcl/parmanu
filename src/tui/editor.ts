import type { Key } from './keys';
import { inverse, muted } from './style';
import { pad, wrap } from './width';

export type EditResult = 'submit' | 'changed' | 'none';

/** Pastes longer than this many lines are shown as a chip and expanded by value(). */
const CHIP_LINES = 10;
const CHIP = /\[pasted \d+ lines #(\d+)\]/g;
/** At most this many rows of input are shown; the view scrolls to the cursor. */
const MAX_ROWS = 8;

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

/** The index of the code point before / after i in s. */
const prevIdx = (s: string, i: number) => (i <= 0 ? 0 : i - (i >= 2 && /[\uDC00-\uDFFF]/.test(s[i - 1]!) ? 2 : 1));
const nextIdx = (s: string, i: number) => (i >= s.length ? s.length : i + ((s.codePointAt(i) ?? 0) > 0xffff ? 2 : 1));

/** The multi-line input box: editing keys, history, kill and yank, paste chips. */
export class Editor {
  lines: string[] = [''];
  row = 0;
  col = 0;
  private hIdx = -1;
  private draft = '';
  private kill = '';
  private pastes = new Map<number, string>();
  private pasteN = 0;

  constructor(private history: string[] = []) {}

  setHistory(h: string[]): void {
    this.history = h;
    this.hIdx = -1;
  }

  /** The text as shown, chips included. */
  text(): string {
    return this.lines.join('\n');
  }

  /** The text to send: chips expanded to what was pasted. */
  value(): string {
    return this.text().replace(CHIP, (m, n: string) => this.pastes.get(Number(n)) ?? m);
  }

  isEmpty(): boolean {
    return this.lines.length === 1 && this.lines[0] === '';
  }

  setText(s: string): void {
    this.lines = s.split('\n');
    this.row = this.lines.length - 1;
    this.col = this.lines[this.row]!.length;
  }

  clear(): void {
    this.lines = [''];
    this.row = 0;
    this.col = 0;
    this.hIdx = -1;
    this.pastes.clear();
  }

  private get line(): string {
    return this.lines[this.row]!;
  }

  private set line(s: string) {
    this.lines[this.row] = s;
  }

  /** [start, end) of every chip on the line: an edit may take a chip whole, never a piece of one. */
  private chips(line: string): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    for (const m of line.matchAll(CHIP)) spans.push([m.index!, m.index! + m[0].length]);
    return spans;
  }

  insert(s: string): void {
    // Typing into the middle of a chip would break its placeholder, and value() could no longer expand
    // it: the cursor moves to the chip's end instead.
    const inside = this.chips(this.line).find(([st, e]) => this.col > st && this.col < e);
    if (inside) this.col = inside[1];
    const parts = s.split('\n');
    const before = this.line.slice(0, this.col);
    const after = this.line.slice(this.col);
    if (parts.length === 1) {
      this.line = before + s + after;
      this.col += s.length;
      return;
    }
    const last = parts.at(-1)!;
    this.lines.splice(this.row, 1, before + parts[0], ...parts.slice(1, -1), last + after);
    this.row += parts.length - 1;
    this.col = last.length;
  }

  private newline(): void {
    this.insert('\n');
  }

  /** One cursor step left, over a chip whole: the cursor never rests inside a chip. */
  private stepLeft(): number {
    const chip = this.chips(this.line).find(([st, e]) => this.col > st && this.col <= e);
    if (chip) return chip[0];
    return prevIdx(this.line, this.col);
  }

  private stepRight(): number {
    const chip = this.chips(this.line).find(([st, e]) => this.col >= st && this.col < e);
    if (chip) return chip[1];
    return nextIdx(this.line, this.col);
  }

  /** After the row or its text changed, a column that would sit inside a chip moves to its end. */
  private snapCol(): void {
    const chip = this.chips(this.line).find(([st, e]) => this.col > st && this.col < e);
    if (chip) this.col = chip[1];
  }

  private backspace(): void {
    if (this.col > 0) {
      // A backspace at a chip's end takes the whole chip: a half one would not match value()'s
      // placeholder any more, and the pasted text would be silently lost.
      const chip = this.chips(this.line).find(([, e]) => e === this.col);
      if (chip) {
        this.kill = this.line.slice(chip[0], chip[1]);
        this.line = this.line.slice(0, chip[0]) + this.line.slice(chip[1]);
        this.col = chip[0];
        return;
      }
      const p = prevIdx(this.line, this.col);
      this.line = this.line.slice(0, p) + this.line.slice(this.col);
      this.col = p;
    } else if (this.row > 0) {
      const prev = this.lines[this.row - 1]!;
      this.lines.splice(this.row - 1, 2, prev + this.line);
      this.row--;
      this.col = prev.length;
    }
  }

  private del(): void {
    const chip = this.chips(this.line).find(([st]) => st === this.col);
    if (chip) {
      this.kill = this.line.slice(chip[0], chip[1]);
      this.line = this.line.slice(0, chip[0]) + this.line.slice(chip[1]);
      return;
    }
    if (this.col < this.line.length) {
      this.line = this.line.slice(0, this.col) + this.line.slice(nextIdx(this.line, this.col));
    } else if (this.row < this.lines.length - 1) {
      this.lines.splice(this.row, 2, this.line + this.lines[this.row + 1]);
    }
  }

  /** Where the word before the cursor starts; a chip counts as one word. */
  private wordLeft(): number {
    const chip = this.chips(this.line).find(([st, e]) => this.col > st && this.col <= e);
    if (chip) return chip[0];
    let i = this.col;
    while (i > 0 && !isWordChar(this.line[i - 1])) i--;
    while (i > 0 && isWordChar(this.line[i - 1])) i--;
    return i;
  }

  private wordRight(): number {
    const chip = this.chips(this.line).find(([st, e]) => this.col >= st && this.col < e);
    if (chip) return chip[1];
    let i = this.col;
    while (i < this.line.length && !isWordChar(this.line[i])) i++;
    while (i < this.line.length && isWordChar(this.line[i])) i++;
    return i;
  }

  private deleteWordBack(): void {
    if (this.col === 0) return this.backspace();
    const start = this.wordLeft();
    this.kill = this.line.slice(start, this.col);
    this.line = this.line.slice(0, start) + this.line.slice(this.col);
    this.col = start;
  }

  private historyUp(): boolean {
    if (this.hIdx + 1 >= this.history.length) return false;
    if (this.hIdx === -1) this.draft = this.text();
    this.hIdx++;
    this.setText(this.history[this.history.length - 1 - this.hIdx]!);
    return true;
  }

  private historyDown(): boolean {
    if (this.hIdx < 0) return false;
    this.hIdx--;
    this.setText(this.hIdx === -1 ? this.draft : this.history[this.history.length - 1 - this.hIdx]!);
    return true;
  }

  private paste(text: string): void {
    const n = text.split('\n').length;
    if (n > CHIP_LINES) {
      this.pasteN++;
      this.pastes.set(this.pasteN, text);
      this.insert(`[pasted ${n} lines #${this.pasteN}]`);
    } else this.insert(text);
  }

  handle(k: Key): EditResult {
    const plain = !k.ctrl && !k.alt;
    switch (k.name) {
      case 'enter':
        if (k.shift || k.ctrl || k.alt) {
          this.newline();
          return 'changed';
        }
        if (this.line.endsWith('\\') && this.col === this.line.length) {
          this.line = this.line.slice(0, -1);
          this.col--;
          this.newline();
          return 'changed';
        }
        return 'submit';
      case 'paste':
        this.paste(k.text ?? '');
        return 'changed';
      case 'backspace':
        if (k.ctrl || k.alt) this.deleteWordBack();
        else this.backspace();
        return 'changed';
      case 'delete':
        this.del();
        return 'changed';
      case 'left':
        if (k.ctrl || k.alt) this.col = this.wordLeft();
        else if (this.col > 0) this.col = this.stepLeft();
        else if (this.row > 0) {
          this.row--;
          this.col = this.line.length;
        }
        return 'changed';
      case 'right':
        if (k.ctrl || k.alt) this.col = this.wordRight();
        else if (this.col < this.line.length) this.col = this.stepRight();
        else if (this.row < this.lines.length - 1) {
          this.row++;
          this.col = 0;
        }
        return 'changed';
      case 'up':
        if (k.shift) return 'none';
        if (this.row > 0) {
          this.row--;
          this.col = Math.min(this.col, this.line.length);
          this.snapCol();
          return 'changed';
        }
        return this.historyUp() ? 'changed' : 'none';
      case 'down':
        if (k.shift) return 'none';
        if (this.row < this.lines.length - 1) {
          this.row++;
          this.col = Math.min(this.col, this.line.length);
          this.snapCol();
          return 'changed';
        }
        return this.historyDown() ? 'changed' : 'none';
      case 'home':
        this.col = 0;
        return 'changed';
      case 'end':
        this.col = this.line.length;
        return 'changed';
      case 'space':
        if (k.ctrl) return 'none';
        this.insert(' ');
        return 'changed';
    }
    if (k.ctrl) {
      switch (k.name) {
        case 'a':
          this.col = 0;
          return 'changed';
        case 'e':
          this.col = this.line.length;
          return 'changed';
        case 'w':
          this.deleteWordBack();
          return 'changed';
        case 'k':
          this.kill = this.line.slice(this.col);
          this.line = this.line.slice(0, this.col);
          return 'changed';
        case 'u':
          this.kill = this.line.slice(0, this.col);
          this.line = this.line.slice(this.col);
          this.col = 0;
          return 'changed';
        case 'y':
          if (this.kill) this.insert(this.kill);
          return 'changed';
        case 'd':
          this.del();
          return 'changed';
      }
      return 'none';
    }
    if (k.alt) {
      if (k.name === 'b') this.col = this.wordLeft();
      else if (k.name === 'f') this.col = this.wordRight();
      else return 'none';
      return 'changed';
    }
    if (plain && k.text) {
      this.insert(k.text);
      return 'changed';
    }
    return 'none';
  }

  /** The token the cursor is at the end of (non-space run on this line), for completion. */
  tokenAt(): { start: number; text: string } {
    let start = this.col;
    while (start > 0 && !/\s/.test(this.line[start - 1]!)) start--;
    return { start, text: this.line.slice(start, this.col) };
  }

  /** Replaces this line's text from start to the cursor. */
  replaceRange(start: number, text: string): void {
    this.line = this.line.slice(0, start) + text + this.line.slice(this.col);
    this.col = start + text.length;
  }

  /** The box: a rounded frame, `> ` before the first line, the cursor in inverse. At most MAX_ROWS rows of text. */
  render(width: number, title = '', border: (s: string) => string = muted): string[] {
    const inner = Math.max(4, width - 4);
    const textW = inner - 2;
    const rows: string[] = [];
    let cursorRow = 0;
    this.lines.forEach((l, r) => {
      let shown = l;
      if (r === this.row) {
        const at = this.line.slice(this.col, nextIdx(this.line, this.col)) || ' ';
        shown = l.slice(0, this.col) + inverse(at) + l.slice(this.col + (at === ' ' && this.col >= l.length ? 0 : at.length));
      }
      const wrapped = wrap(shown, textW);
      wrapped.forEach((w, i) => {
        if (r === this.row && w.includes('\x1b[7m')) cursorRow = rows.length;
        rows.push((r === 0 && i === 0 ? '> ' : '  ') + w);
      });
      if (r === this.row && !wrapped.some((w) => w.includes('\x1b[7m'))) cursorRow = rows.length - 1;
    });
    const first = Math.max(0, Math.min(cursorRow - MAX_ROWS + 1, rows.length - MAX_ROWS));
    const view = rows.slice(first, first + MAX_ROWS);
    const head = title ? `─ ${title} ` : '';
    const top = border(`╭${head}${'─'.repeat(Math.max(0, inner + 2 - head.length))}╮`);
    const bottom = border(`╰${'─'.repeat(inner + 2)}╯`);
    return [top, ...view.map((v) => `${border('│')} ${pad(v, inner)} ${border('│')}`), bottom];
  }
}
