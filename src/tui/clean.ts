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

/** Cut at the end of a piece: an escape sequence without its last byte (CSI, an OSC string not closed, any other escape, such as a charset selection), or a carriage return that may be the start of CRLF. */
const CUT = /(?:\x1b(?:\[[0-?]*[ -/]*|[ -/]+|\][^\x07\x1b]*)?|\r)$/;

/**
 * clean() over text that arrives in pieces (streamed deltas). An escape sequence cut between two pieces is held back
 * until a piece completes it and goes whole: cleaned piece by piece, its tail would show as text ('31m' after '\x1b[').
 */
export class Cleaner {
  private held = '';

  push(s: string): string {
    const all = this.held + s;
    this.held = '';
    const m = CUT.exec(all);
    if (!m) return clean(all);
    this.held = m[0];
    return clean(all.slice(0, m.index));
  }

  reset(): void {
    this.held = '';
  }
}

/**
 * write, for output that may reach a terminal: cleaned when a person is looking (tty), as written when it is piped or
 * redirected and a program reads it.
 */
export function forTerminal(write: (s: string) => void, tty: boolean | undefined): (s: string) => void {
  return tty ? (s) => write(clean(s)) : write;
}
