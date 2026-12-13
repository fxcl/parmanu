import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Message } from '../llm/types';

/**
 * The conversation, kept append-only so the server's prompt cache stays warm (on a hybrid model a cache can't be
 * rolled back, so editing old messages costs a full re-prefill). Every message goes to disk as it is added, so a run
 * can be resumed after a crash. A compaction or a fresh-start pass writes a small `rebase` record — the kept head and
 * where it took over — instead of the whole array again, so the file keeps every message of the run and does not grow
 * with every compaction; the live view is rebuilt on load. v1 files, whose `base` records carry the whole array, are
 * read the same way (a dangling reply found on load is completed with error results for the calls that never
 * answered, so the answers it did get stay); nothing writes `base` any more.
 */
export type SessionRecord =
  | { k: 'meta'; task: string; model: string; base: string; window: number }
  | { k: 'start'; messages: Message[] }
  | { k: 'msg'; m: Message }
  | { k: 'rebase'; head: Message[]; keepFrom: number; reason: string; tokensBefore: number }
  | { k: 'truncate'; count: number; reason: string }
  | { k: 'usage'; prompt: number; count: number; unpersisted?: number; prefix?: string; request?: string }
  | { k: 'state'; data: Record<string, unknown> }
  | { k: 'base'; messages: Message[]; reason: string; tokensBefore: number };

/** Short hash of a value's JSON form: the identity a counted prefix or a request's stable parts are checked against. */
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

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
  /** Fingerprints of the counted prefix and of the request that counted it; a mismatch makes the count stale. */
  private measuredPrefix?: string;
  private measuredRequest?: string;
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
    this.measuredPrefix = undefined;
    this.measuredRequest = undefined;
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
      this.measuredPrefix = undefined;
      this.measuredRequest = undefined;
    }
  }

  /**
   * Records the server's prompt-token count for the request that was just sent. `unpersistedTokens` is the part the
   * request added outside the stored messages (tool schemas and current harness state); Session.tokens stays a measure
   * of the conversation, while the request budget accounts for the whole call.
   */
  observe(promptTokens: number, count: number, unpersistedTokens?: number, requestHash?: string): void {
    if (promptTokens <= 0) return;
    this.measured = promptTokens;
    this.unpersisted = unpersistedTokens;
    this.measuredCount = count;
    // The count describes this exact prefix sent under this exact request shape; if either is edited or
    // replaced later (a head rewrite, a resumed run on another model or tool set) the count no longer
    // describes the conversation and tokens() falls back to estimates instead of trusting it.
    this.measuredPrefix = fingerprint(this.messages.slice(0, count));
    this.measuredRequest = requestHash;
    this.write({
      k: 'usage', prompt: promptTokens, count,
      ...(unpersistedTokens !== undefined ? { unpersisted: unpersistedTokens } : {}),
      prefix: this.measuredPrefix,
      ...(requestHash !== undefined ? { request: requestHash } : {}),
    });
  }

  setState(data: Record<string, unknown>): void {
    this.state = { ...this.state, ...data };
    this.write({ k: 'state', data });
  }

  /** Prompt tokens the current conversation would take: the server's last count plus an estimate of what was added. */
  tokens(requestOnly?: RequestOnly, requestHash?: string): number {
    // Old usage records include the tools but do not break out their cost. Do not add them twice.
    const extra = (requestOnly?.tools ?? 0) + (requestOnly?.harness ?? 0);
    const prefixStale = this.measuredPrefix !== undefined && fingerprint(this.messages.slice(0, this.measuredCount)) !== this.measuredPrefix;
    const requestStale = requestHash !== undefined && this.measuredRequest !== undefined && requestHash !== this.measuredRequest;
    const known = this.measuredCount <= this.messages.length && !prefixStale && !requestStale
      ? Math.max(0, this.measured - (this.unpersisted ?? requestOnly?.tools ?? 0)) : 0;
    const from = known ? this.measuredCount : 0;
    let n = known + extra;
    for (let i = from; i < this.messages.length; i++) n += estimate(this.messages[i]);
    return n;
  }

  /** Rebuilds a session from its file. A reply whose tool calls never got results (a crash mid-turn) is completed with error results for the calls that never answered. */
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
        s.measuredPrefix = undefined;
        s.measuredRequest = undefined;
        if (r.k === 'base' && r.reason !== 'start') s.compactions++;
      } else if (r.k === 'msg') s.messages.push(r.m);
      else if (r.k === 'rebase') {
        s.messages = [...r.head, ...s.messages.slice(r.keepFrom)];
        s.measured = 0;
        s.measuredCount = 0;
        s.measuredPrefix = undefined;
        s.measuredRequest = undefined;
        s.compactions++;
      } else if (r.k === 'truncate') {
        s.messages = s.messages.slice(0, r.count);
        if (s.measuredCount > r.count) {
          s.measured = 0;
          s.measuredCount = 0;
          s.measuredPrefix = undefined;
          s.measuredRequest = undefined;
        }
      } else if (r.k === 'usage') {
        s.measured = r.prompt;
        s.unpersisted = r.unpersisted;
        s.measuredCount = r.count;
        s.measuredPrefix = r.prefix;
        s.measuredRequest = r.request;
      } else if (r.k === 'state') s.state = { ...s.state, ...r.data };
    }
    s.repairDangling();
    return s;
  }

  /**
   * A run stopped inside a tool batch leaves the last reply partly answered. Cutting the reply would throw the
   * answers away with it; instead the calls that never answered get an error result, written like any other
   * message, so the resumed conversation is legal for every provider and reloads the same way.
   */
  private repairDangling(): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
      // Only the results right after the reply belong to it; anything later answers a newer reply.
      const answered = new Set<string>();
      for (const x of this.messages.slice(i + 1)) {
        if (x.role !== 'tool') break;
        if (x.toolCallId) answered.add(x.toolCallId);
      }
      for (const c of m.toolCalls) {
        if (answered.has(c.id)) continue;
        this.push({
          role: 'tool',
          toolCallId: c.id,
          isError: true,
          content: '[interrupted: the run stopped before this tool call finished, so it produced no result. Treat the call as not completed; check the files before relying on anything it was meant to change.]',
        });
      }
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
  return messages.slice(tailStart(messages, maxTokens, minIndex));
}

/** The index `recentTail` starts at: the newest clean cut whose suffix fits, never inside a tool group. */
function tailStart(messages: Message[], maxTokens: number, minIndex: number): number {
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
  return start;
}

/**
 * How a compaction splits the conversation at the retained tail's cut.
 *
 * When the cut lands inside a turn that is still in progress, that turn's early messages (`prefix`, from its
 * user message up to the cut) are reported separately from the older `history` before them: the prefix is what
 * the next steps act on, so it gets its own summary instead of being paraphrased into the rolling one or, worse,
 * kept only as the tail's leftovers. `kept` is exactly the suffix starting at `cut`, a legal conversation suffix.
 */
export interface PreparedCompaction {
  /** Index of the first kept message. */
  cut: number;
  /** Index of the current turn's user message when the cut splits a turn, else the end of the history range. */
  turnStart: number;
  split: boolean;
  /** Messages from `minIndex` up to the turn start (or the cut), summarized by the rolling summary. */
  history: Message[];
  /** The in-progress turn's messages before the cut, summarized separately; empty when not split. */
  prefix: Message[];
  /** The verbatim suffix from `cut` on. */
  kept: Message[];
}

export function prepareCompaction(messages: Message[], maxTokens: number, minIndex = 2): PreparedCompaction {
  const cut = tailStart(messages, maxTokens, minIndex);
  const userAt = (i: number) => i >= minIndex && i < messages.length && messages[i].role === 'user';
  let turnStart = minIndex;
  for (let i = minIndex; i < cut; i++) if (userAt(i)) turnStart = i;
  const split = turnStart < cut && !userAt(cut);
  return {
    cut,
    turnStart,
    split,
    history: messages.slice(minIndex, split ? turnStart : cut),
    prefix: split ? messages.slice(turnStart, cut) : [],
    kept: messages.slice(cut),
  };
}
