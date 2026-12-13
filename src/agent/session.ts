import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Message } from '../llm/types';

/**
 * The conversation, kept append-only so the server's prompt cache stays warm (on a hybrid model a cache can't be
 * rolled back, so editing old messages costs a full re-prefill). Every message goes to disk as it is added, so a run
 * can be resumed after a crash. A compaction or a fresh-start pass writes a small `rebase` record — the kept head and
 * where it took over — instead of the whole array again, so the file keeps every message of the run and does not grow
 * with every compaction; the live view is rebuilt on load. v1 files, whose `base` records carry the whole array, are
 * read the same way (a dangling reply found on load is cut, with a `truncate` record); nothing writes `base` any more.
 */
export type SessionRecord =
  | { k: 'meta'; task: string; model: string; base: string; window: number }
  | { k: 'start'; messages: Message[] }
  | { k: 'msg'; m: Message }
  | { k: 'rebase'; head: Message[]; keepFrom: number; reason: string; tokensBefore: number }
  | { k: 'truncate'; count: number; reason: string }
  | { k: 'usage'; prompt: number; count: number; unpersisted?: number }
  | { k: 'state'; data: Record<string, unknown> }
  | { k: 'base'; messages: Message[]; reason: string; tokensBefore: number };

/** About 3.2 characters per token for code and logs; slightly high on purpose, so budgets err on the safe side. */
export const estimate = (m: Message) =>
  Math.ceil((m.content.length + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0)) / 3.2) + 6 + 1024 * (m.images?.length ?? 0);

/** Input tokens a request carries outside the stored messages: the tool schemas and the current harness state. */
export interface RequestOnly {
  tools: number;
  harness: number;
}

export class Session {
  messages: Message[] = [];
  /** Prompt tokens the server counted for the first `measuredCount` messages. */
  private measured = 0;
  private measuredCount = 0;
  private unpersisted?: number;
  meta: Extract<SessionRecord, { k: 'meta' }> | null = null;
  state: Record<string, unknown> = {};
  compactions = 0;
  /** Sees every record as it is written (the chat transcript). Read-only: it must not change the record. */
  onWrite?: (r: SessionRecord) => void;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  private write(r: SessionRecord): void {
    appendFileSync(this.path, JSON.stringify(r) + '\n');
    this.onWrite?.(r);
  }

  start(meta: Omit<Extract<SessionRecord, { k: 'meta' }>, 'k'>, messages: Message[]): void {
    this.meta = { k: 'meta', ...meta };
    this.write(this.meta);
    this.write({ k: 'start', messages });
    this.messages = [...messages];
  }

  push(m: Message): void {
    this.messages.push(m);
    this.write({ k: 'msg', m });
  }

  /**
   * Replaces the conversation with `head` plus the kept tail `keep` (a suffix of the current view) and records the
   * switch as the new starting point for a resume. The messages of `keep` stay in the file as the `msg` records they
   * already are; only the head is written here.
   */
  rebase(head: Message[], keep: Message[], reason: string, tokensBefore: number): void {
    // The file records only where the kept messages start, so what is kept has to be what the conversation ends with,
    // as the file holds it. Anything else would make a resumed run differ from the live one, and a record cannot be
    // taken back.
    const keepFrom = this.messages.length - keep.length;
    for (let i = 0; i < keep.length; i++) {
      if (JSON.stringify(this.messages[keepFrom + i]) !== JSON.stringify(keep[i])) throw new Error('cannot rebase: the messages to keep are not what the conversation ends with');
    }
    this.compactions++;
    this.write({ k: 'rebase', head, keepFrom, reason, tokensBefore });
    this.measured = 0;
    this.measuredCount = 0;
    this.messages = [...head, ...keep];
  }

  /** Drops the messages from `count` on, without counting a compaction: a repeated reply left in the history invites the next. */
  truncate(count: number, reason: string): void {
    if (count >= this.messages.length) return;
    this.write({ k: 'truncate', count, reason });
    this.messages = this.messages.slice(0, count);
    if (this.measuredCount > count) {
      this.measured = 0;
      this.measuredCount = 0;
    }
  }

  /**
   * Records the server's prompt-token count for the request that was just sent. `unpersistedTokens` is the part the
   * request added outside the stored messages (tool schemas and current harness state); Session.tokens stays a measure
   * of the conversation, while the request budget accounts for the whole call.
   */
  observe(promptTokens: number, count: number, unpersistedTokens?: number): void {
    if (promptTokens <= 0) return;
    this.measured = promptTokens;
    this.unpersisted = unpersistedTokens;
    this.measuredCount = count;
    this.write({ k: 'usage', prompt: promptTokens, count, ...(unpersistedTokens !== undefined ? { unpersisted: unpersistedTokens } : {}) });
  }

  setState(data: Record<string, unknown>): void {
    this.state = { ...this.state, ...data };
    this.write({ k: 'state', data });
  }

  /** Prompt tokens the current conversation would take: the server's last count plus an estimate of what was added. */
  tokens(requestOnly?: RequestOnly): number {
    // Old usage records include the tools but do not break out their cost. Do not add them twice.
    const extra = (requestOnly?.tools ?? 0) + (requestOnly?.harness ?? 0);
    const known = this.measuredCount <= this.messages.length ? Math.max(0, this.measured - (this.unpersisted ?? requestOnly?.tools ?? 0)) : 0;
    const from = known ? this.measuredCount : 0;
    let n = known + extra;
    for (let i = from; i < this.messages.length; i++) n += estimate(this.messages[i]);
    return n;
  }

  /** Rebuilds a session from its file. A reply whose tool calls never got results (a crash mid-turn) is dropped. */
  static load(path: string): Session {
    if (!existsSync(path)) throw new Error(`no session at ${path}`);
    const s = new Session(path);
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r: SessionRecord;
      try {
        r = JSON.parse(line);
      } catch {
        continue; // a line cut off by the crash
      }
      if (r.k === 'meta') s.meta = r;
      // 'base' is v1: a compaction that wrote the whole array. 'rebase'/'truncate' are v2 deltas.
      else if (r.k === 'start' || r.k === 'base') {
        s.messages = [...r.messages];
        s.measured = 0;
        s.measuredCount = 0;
        if (r.k === 'base' && r.reason !== 'start') s.compactions++;
      } else if (r.k === 'msg') s.messages.push(r.m);
      else if (r.k === 'rebase') {
        s.messages = [...r.head, ...s.messages.slice(r.keepFrom)];
        s.measured = 0;
        s.measuredCount = 0;
        s.compactions++;
      } else if (r.k === 'truncate') {
        s.messages = s.messages.slice(0, r.count);
        if (s.measuredCount > r.count) {
          s.measured = 0;
          s.measuredCount = 0;
        }
      } else if (r.k === 'usage') {
        s.measured = r.prompt;
        s.unpersisted = r.unpersisted;
        s.measuredCount = r.count;
      } else if (r.k === 'state') s.state = { ...s.state, ...r.data };
    }
    s.dropDangling();
    return s;
  }

  private dropDangling(): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
      const answered = new Set(this.messages.slice(i + 1).filter((x) => x.role === 'tool').map((x) => x.toolCallId));
      if (m.toolCalls.every((c) => answered.has(c.id))) return;
      this.write({ k: 'truncate', count: i, reason: 'resume' });
      this.messages = this.messages.slice(0, i);
      return;
    }
  }
}

/** Cuts long old tool results down to their start and end, so a compaction request itself always fits. */
export function shrinkToolResults(messages: Message[], maxChars: number, keepLast = 2): Message[] {
  const toolIdx = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
  const keep = new Set(toolIdx.slice(-keepLast));
  return messages.map((m, i) => {
    if (m.role !== 'tool' || keep.has(i) || m.content.length <= maxChars) return m;
    const head = m.content.slice(0, Math.floor(maxChars * 0.4));
    const tail = m.content.slice(-Math.floor(maxChars * 0.5));
    return { ...m, content: `${head}\n[... ${m.content.length - head.length - tail.length} characters cut ...]\n${tail}` };
  });
}

/**
 * The newest suffix of complete turns that fits `maxTokens`: several turns stay verbatim when they fit, because
 * recent tool results are usually what the next steps act on. A cut never lands inside a tool group and never
 * keeps a reply whose tool calls were not all answered, so the kept tail is always a legal conversation suffix.
 * Indexes below `minIndex` (the system message and the task head) are never kept.
 */
export function recentTail(messages: Message[], maxTokens: number, minIndex = 2): Message[] {
  const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId));
  let danglingBefore = -1;
  // A cut inside an assistant reply's tool group crosses that group; every other cut is clean.
  const crosses = new Array<boolean>(messages.length + 1).fill(false);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    if (m.toolCalls.some((c) => !answered.has(c.id))) danglingBefore = i;
    let end = i + 1;
    while (end < messages.length && messages[end].role === 'tool') end++;
    for (let j = i + 1; j < end; j++) crosses[j] = true;
  }
  let start = messages.length;
  let tokens = 0;
  for (let i = messages.length - 1; i >= minIndex; i--) {
    tokens += estimate(messages[i]);
    if (tokens > maxTokens) break;
    if (i > danglingBefore && !crosses[i]) start = i;
  }
  return messages.slice(start);
}
