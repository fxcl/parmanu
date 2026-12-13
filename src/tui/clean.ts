/**
 * Text from the model, a tool, a server or a hook, made safe for the terminal. Written raw, an escape sequence in a
 * file the model read, in a web page or in the reply itself could clear the screen, draw over the interface, set the
 * clipboard (OSC 52), hide where a link goes (OSC 8) or leave the alternate screen. Styles go too: what reaches the
 * screen is coloured by parmanu, never by the text itself.
 */

// An escape sequence: CSI; OSC and the other strings ended by BEL or ST, cut at the end of the text when never
// closed; any other escape (charset selection); or a lone ESC. width.ts measures by it too, so what clean() removes
// never takes a column.
export const SEQ = String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|\x1b`;
/** Control characters other than tab and newline, DEL and C1. */
const CTRL = String.raw`[\x00-\x08\x0b-\x1f\x7f-\x9f]`;

const UNSAFE = new RegExp(`${SEQ}|${CTRL}`, 'g');
const ESCAPE = new RegExp(`^(?:${SEQ})`);
const ANY = new RegExp(CTRL);
/** What the styles in style.ts look like: nothing else that starts with ESC is kept at the width boundary. */
const STYLE = /^\x1b\[[0-9;]*m$/;

export function clean(s: string): string {
  if (!ANY.test(s)) return s;
  // A carriage return would send the cursor back over what is already on the line; it starts a new line instead.
  return s.replace(/\r\n?/g, '\n').replace(UNSAFE, '');
}

/** The escape sequence that starts s, when there is one, and whether parmanu could have written it (a style). */
export function escapeAt(s: string): { seq: string; sgr: boolean } | null {
  const m = ESCAPE.exec(s);
  return m ? { seq: m[0], sgr: STYLE.test(m[0]) } : null;
}

/** Cut at the end of a piece: an escape sequence without its last byte (CSI, OSC/DCS/SOS/PM/APC strings not closed, another escape such as a charset selection), or a carriage return that may start CRLF. */
const CUT = /(?:\x1b(?:\[[0-?]*[ -/]*|[ -/]+|[\]PX^_][^\x07\x1b]*)?|\r)$/;

/** The kind of a cut sequence: CSI ends on a final byte, the string forms on BEL or ST, the rest on a final byte. */
const kindOf = (seq: string): 'csi' | 'string' | 'intermediate' =>
  seq[1] === '[' ? 'csi' : seq[1] === ']' || 'PX^_'.includes(seq[1] ?? '') ? 'string' : 'intermediate';

/** Past this much held back, the sequence is cleaned away rather than buffered without bound. */
const MAX_HELD = 8192;

/**
 * clean() over text that arrives in pieces (streamed deltas). An escape sequence cut between two pieces is held back
 * until a piece completes it and goes whole: cleaned piece by piece, its tail would show as text ('31m' after '\x1b[').
 * Past the bound the sequence is dropped and its later pieces keep being dropped until it ends: clearing the held
 * text alone would show the next piece of an OSC payload or CSI parameters as ordinary text.
 */
export class Cleaner {
  private held = '';
  /** The kind of over-limit sequence being dropped, until its terminator arrives in a later piece. */
  private discard: 'csi' | 'string' | 'intermediate' | null = null;
  /** An ESC seen inside a dropped sequence: the next character ends it (ST) or starts the next sequence. */
  private discardEsc = false;

  push(s: string): string {
    if (this.discard) {
      s = this.dropDiscarded(s);
      if (this.discard) return '';
    }
    const all = this.held + s;
    this.held = '';
    const m = CUT.exec(all);
    if (!m) return clean(all);
    // Past the bound the held sequence is dropped whole, not cleaned: an unterminated CSI cleaned piecemeal
    // would leave its parameter bytes showing as text.
    if (m[0].length > MAX_HELD) {
      this.discard = kindOf(m[0]);
      this.discardEsc = false;
      return clean(all.slice(0, m.index));
    }
    this.held = m[0];
    return clean(all.slice(0, m.index));
  }

  /** Drops one piece of an over-limit sequence; returns what follows its terminator, or '' while it continues. */
  private dropDiscarded(s: string): string {
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (this.discardEsc) {
        if (ch === '\x1b') continue;
        this.discardEsc = false;
        if (this.discard === 'string' && ch === '\\') {
          this.discard = null;
          return s.slice(i + 1);
        }
        // The ESC aborted the dropped sequence and starts another: by its second character.
        if (ch === '[') this.discard = 'csi';
        else if (ch === ']' || 'PX^_'.includes(ch)) this.discard = 'string';
        else if (ch >= ' ' && ch <= '/') this.discard = 'intermediate';
        else {
          this.discard = null;
          return s.slice(i + 1);
        }
        continue;
      }
      if (ch === '\x1b') {
        this.discardEsc = true;
        continue;
      }
      if (this.discard === 'string') {
        if (ch === '\x07') {
          this.discard = null;
          return s.slice(i + 1);
        }
        continue;
      }
      if (this.discard === 'csi') {
        if (ch >= '@' && ch <= '~') {
          this.discard = null;
          return s.slice(i + 1);
        }
        continue;
      }
      if (ch >= '0' && ch <= '~') {
        this.discard = null;
        return s.slice(i + 1);
      }
    }
    return '';
  }

  reset(): void {
    this.held = '';
    this.discard = null;
    this.discardEsc = false;
  }
}

/**
 * write, for output that may reach a terminal: cleaned when a person is looking (tty), as written when it is piped or
 * redirected and a program reads it.
 */
export function forTerminal(write: (s: string) => void, tty: boolean | undefined): (s: string) => void {
  return tty ? (s) => write(clean(s)) : write;
}
