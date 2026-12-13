import type { LedgerRecord } from '../ledger/ledger';
import { formatProgress } from '../progress';
import type { ChatEvent } from '../runtime/chat-api';
import { Cleaner, clean } from './clean';
import { renderMarkdown } from './markdown';
import { bold, fail, highlight, italic, muted, pass } from './style';
import { truncate, wrap } from './width';

export type Tone = 'dim' | 'red' | 'yellow';

export type Entry =
  | { k: 'user'; text: string }
  | { k: 'assistant'; text: string; live: boolean }
  | { k: 'thinking'; text: string; live: boolean }
  | { k: 'tool'; name: string; args: unknown; ok: boolean; output: string }
  /** A tool call while the model is still writing its arguments; replaced by the tool entry when it has run. */
  | { k: 'calling'; name: string; args: string }
  | { k: 'note'; text: string; tone: Tone }
  /** Lines drawn as they are (the startup banner). */
  | { k: 'raw'; lines: string[] };

/** Ledger records that are already shown some other way, or are noise in a chat. */
const SKIP = new Set(['run_start', 'user_message', 'llm', 'final', 'tool_call']);
/** A collapsed tool shows nothing below its header; expanded, at most this many output lines. */
const TOOL_LINES = 20;

/** Text with line breaks, wrapped: each line on its own, so no '\n' ever reaches the screen. */
const wrapText = (text: string, width: number): string[] => text.split('\n').flatMap((l) => wrap(l, width));

/** The most telling argument of a tool call, for its one-line header. */
export function argSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  // The ledger cuts long arguments to a JSON prefix ({_truncated}); the path comes first, so it is still there.
  if (typeof a._truncated === 'string') return partialArgs(a._truncated).path || '';
  // A bash call carries the model's own one-line description of the command; it reads better than the raw
  // command as a header, with the command kept after it so nothing is hidden.
  if (typeof a.cmd === 'string' && typeof a.description === 'string' && a.description.trim())
    return `${a.description.split('\n')[0]!.trim()} · ${a.cmd.split('\n')[0]!}`;
  for (const k of ['path', 'cmd', 'pattern', 'text']) if (typeof a[k] === 'string') return String(a[k]).split('\n')[0]!;
  return JSON.stringify(args);
}

/**
 * The path and the longest string value written so far in a tool call's unfinished JSON arguments: what a write is
 * putting into the file, shown while it streams.
 */
export function partialArgs(json: string): { path: string; body: string } {
  let path = '';
  let body = '';
  for (const m of json.matchAll(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    const raw = m[2]!.replace(/\\(u[0-9a-fA-F]{0,3})?$/, ''); // drop an escape cut off mid-way
    let v: string;
    try {
      v = JSON.parse(`"${raw}"`);
    } catch {
      v = raw;
    }
    if (m[1] === 'path') path = v;
    else if (v.length >= body.length) body = v;
  }
  return { path, body };
}

/** The conversation as the screen shows it: built from chat events, drawn as lines. */
export class Transcript {
  entries: Entry[] = [];
  /** Ctrl-O: show thinking and tool output in full. */
  expanded = false;
  private lastAnswer = '';
  /** What the model streams: each piece cleaned on arrival, an escape cut between two pieces held until it is whole. */
  private streams = { reasoning: new Cleaner(), content: new Cleaner(), args: new Cleaner() };

  /** Applies one event; returns false when nothing visible changed. */
  apply(e: ChatEvent): boolean {
    switch (e.t) {
      case 'user':
        this.entries.push({ k: 'user', text: clean(e.text) });
        return true;
      case 'delta': {
        if (e.reasoning) this.live('thinking').text += this.streams.reasoning.push(e.reasoning);
        if (e.content) this.live('assistant').text += this.streams.content.push(e.content);
        if (e.toolArgs) {
          const args = this.streams.args.push(e.toolArgs);
          const last = this.entries.at(-1);
          if (last?.k === 'calling' && last.name === (e.tool ?? '')) last.args += args;
          else this.entries.push({ k: 'calling', name: clean(e.tool ?? ''), args });
        }
        return Boolean(e.reasoning || e.content || e.toolArgs);
      }
      case 'assistant': {
        this.endStreams();
        for (const x of this.entries) if ((x.k === 'thinking' || x.k === 'assistant') && x.live) x.live = false;
        const i = this.lastLiveIdx;
        const raw = clean(e.text);
        const text = raw.trim();
        const streamed = i >= 0 ? (this.entries[i] as Extract<Entry, { k: 'assistant' }>) : null;
        this.lastLiveIdx = -1;
        if (streamed) {
          if (text) streamed.text = raw;
          else this.entries.splice(i, 1);
        } else if (text) this.entries.push({ k: 'assistant', text: raw, live: false });
        if (text) this.lastAnswer = text;
        return true;
      }
      case 'ledger': {
        const r = e.r;
        if (r.t === 'tool_call') {
          this.dropCalling();
          this.entries.push({ k: 'tool', name: clean(String(r.name)), args: r.args, ok: Boolean(r.ok), output: clean(String(r.output ?? '')) });
          return true;
        }
        if (r.t === 'infra_error' || SKIP.has(r.t)) return false;
        const line = formatProgress(r);
        if (!line) return false;
        this.note(line.trim());
        return true;
      }
      case 'done': {
        this.endStreams();
        this.dropCalling();
        const s = clean(e.res.summary).trim();
        if (e.res.status !== 'done') {
          const why = e.res.status === 'infra_error' ? `${s} Send a message to continue.`.trim() : s;
          this.note(`${e.res.status}: ${why}`, 'yellow');
        }
        else if (s && s !== this.lastAnswer) {
          this.entries.push({ k: 'assistant', text: s, live: false });
          this.lastAnswer = s;
        }
        return true;
      }
      case 'note':
        this.note(e.text, e.tone);
        return true;
      case 'error':
        this.endStreams();
        this.dropCalling();
        this.note(`${e.message}. The session is saved; send a message to continue.`, 'red');
        return true;
      default:
        return false;
    }
  }

  private lastLiveIdx = -1;

  /** A reply is over: an escape sequence it cut off at its end is dropped, not held for the next reply. */
  private endStreams(): void {
    for (const s of Object.values(this.streams)) s.reset();
  }

  /** Removes the first call still being written: its tool entry takes its place (calls run in order). */
  private dropCalling(): void {
    const i = this.entries.findIndex((x) => x.k === 'calling');
    if (i < 0) return;
    this.entries.splice(i, 1);
    if (this.lastLiveIdx > i) this.lastLiveIdx--;
  }

  /** The live entry of kind k at the end of the transcript, created if needed. */
  private live(k: 'thinking' | 'assistant'): { text: string } {
    const last = this.entries.at(-1);
    if (last && last.k === k && last.live) return last;
    const x = { k, text: '', live: true } as Extract<Entry, { k: typeof k }>;
    this.entries.push(x);
    if (k === 'assistant') this.lastLiveIdx = this.entries.length - 1;
    return x;
  }

  note(text: string, tone: Tone = 'dim'): void {
    this.entries.push({ k: 'note', text: clean(text), tone });
  }

  raw(lines: string[]): void {
    this.entries.push({ k: 'raw', lines });
  }

  clear(): void {
    this.entries = [];
    this.lastAnswer = '';
    this.lastLiveIdx = -1;
    this.endStreams();
  }

  /** Rebuilds the conversation from a run's ledger: what the user sent, the tools run, each turn's summary. */
  replay(records: LedgerRecord[]): void {
    this.clear();
    for (const r of records) {
      if (r.t === 'user_message') this.entries.push({ k: 'user', text: clean(String(r.text)) });
      else if (r.t === 'run_start' && r.mode !== 'continue') this.entries.push({ k: 'user', text: clean(String(r.task)) });
      else if (r.t === 'tool_call') this.apply({ t: 'ledger', r });
      else if (r.t === 'final') {
        const summary = clean(String(r.summary ?? ''));
        if (summary.trim()) {
          this.entries.push({ k: 'assistant', text: summary, live: false });
          this.lastAnswer = summary.trim();
        }
      }
    }
  }

  /** The last answer the model gave: printed when the chat closes. */
  answer(): string {
    return this.lastAnswer;
  }

  render(width: number): string[] {
    const out: string[] = [];
    let prev: Entry['k'] | null = null;
    for (const e of this.entries) {
      const quiet = (k: Entry['k'] | null) => k === 'tool' || k === 'note' || k === 'calling';
      const grouped = quiet(e.k) && quiet(prev);
      if (prev !== null && !grouped) out.push('');
      out.push(...this.entry(e, width));
      prev = e.k;
    }
    return out;
  }

  private entry(e: Entry, width: number): string[] {
    switch (e.k) {
      case 'user':
        return wrapText(e.text, width - 2).map((l, i) => (i === 0 ? bold('> ') : '  ') + l);
      case 'assistant':
        return renderMarkdown(e.text, width);
      case 'thinking': {
        const lines = e.text.trim().split('\n').flatMap((l) => wrap(l, width - 2));
        if (this.expanded) return lines.map((l) => muted(italic(`  ${l}`)));
        if (e.live) return lines.slice(-3).map((l) => muted(italic(`  ${l}`)));
        return [muted(`  ▸ thought for ${lines.length} line${lines.length === 1 ? '' : 's'} (ctrl+o to show)`)];
      }
      case 'tool': {
        const head = truncate(`${e.ok ? pass('✓') : fail('✗')} ${bold(e.name)} ${muted(clean(argSummary(e.args)))}`, width);
        const lines = e.output.split('\n').filter((l) => l.trim());
        if (this.expanded) {
          const shown = lines.slice(0, TOOL_LINES).map((l) => muted(truncate(`  ${l}`, width)));
          if (lines.length > TOOL_LINES) shown.push(muted(`  … ${lines.length - TOOL_LINES} more lines`));
          return [head, ...shown];
        }
        return e.ok || !lines.length ? [head] : [head, fail(truncate(`  ${lines[0]}`, width))];
      }
      case 'calling': {
        const { path, body } = partialArgs(e.args);
        const shown = clean(body);
        const size = body.length ? ` · ${body.length} chars` : '';
        const head = truncate(`${highlight('…')} ${bold(e.name || 'tool')} ${muted(clean(path) + size)}`, width);
        const lines = shown.split('\n').slice(-3).filter((l) => l.trim());
        return [head, ...lines.map((l) => muted(truncate(`  ${l}`, width)))];
      }
      case 'raw':
        return e.lines.map((l) => truncate(l, width));
      case 'note': {
        const color = e.tone === 'red' ? fail : e.tone === 'yellow' ? highlight : muted;
        return wrapText(e.text, width).map((l) => color(l));
      }
    }
  }
}
