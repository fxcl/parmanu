/**
 * A lossless record of what was sent to the model, for offline debugging (small-model evals, prompt-cache
 * prefix checks): every distinct message and response, once, by content hash in blobs.jsonl; each request
 * as the count of its messages already seen plus the fresh hashes in requests.jsonl, with the rest of the
 * body inline and a hash of the whole. Rebuilding is prefix + fresh against the blob table, verified by
 * that hash. Headers are never recorded — the body carries no credentials. Opt-in (ANU_CALLTRACE=1):
 * a trace is a diary nobody asked for by default, and it duplicates the prompt in a second place.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { settingsHome, type Env } from '../config/settings';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * Where a run's trace lives: under the user's home, never inside the project. A trace holds the full system
 * prompt and the context compaction removed, so a model with bash or read access could otherwise read back
 * exactly what the harness took away (or another run's prompt).
 */
export function traceDirFor(env: Env, runId: string): string {
  return join(settingsHome(env), 'trace', runId);
}

export interface TraceRecord {
  ts: number;
  keep: number;
  fresh: string[];
  keys: string[];
  rest: Record<string, unknown>;
  bodySha: string;
  resp: string;
}

export class WireTrace {
  private seen = new Set<string>();
  private last: string[] = [];

  constructor(readonly dir: string) {
    // 0700: a trace holds full prompts, so other local users should not even list its run ids.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const blobs = join(dir, 'blobs.jsonl');
    if (existsSync(blobs)) {
      for (const line of readFileSync(blobs, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          this.seen.add((JSON.parse(line) as { h: string }).h);
        } catch {
          // a torn last line: its blob is simply rewritten next time
        }
      }
    }
  }

  private blob(text: string): string {
    const h = sha(text);
    if (!this.seen.has(h)) {
      appendFileSync(join(this.dir, 'blobs.jsonl'), `${JSON.stringify({ h, text })}\n`, { mode: 0o600 });
      this.seen.add(h);
    }
    return h;
  }

  /** Records one successful round trip. Never throws: tracing must not break the request it watches. */
  record(body: Record<string, unknown>, response: unknown): void {
    try {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const hashes = messages.map((m) => this.blob(JSON.stringify(m)));
      let keep = 0;
      while (keep < hashes.length && keep < this.last.length && hashes[keep] === this.last[keep]) keep++;
      const { messages: _drop, ...rest } = body;
      const rec: TraceRecord = {
        ts: Date.now(),
        keep,
        fresh: hashes.slice(keep),
        keys: Object.keys(body),
        rest,
        bodySha: sha(JSON.stringify(body)),
        resp: this.blob(JSON.stringify(response ?? null)),
      };
      appendFileSync(join(this.dir, 'requests.jsonl'), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
      this.last = hashes;
    } catch {
      // a full disk or a read-only run dir loses the trace, not the turn
    }
  }
}

/** Every blob in a trace directory, by hash. */
export function readBlobs(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const file = join(dir, 'blobs.jsonl');
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const b = JSON.parse(line) as { h: string; text: string };
      out.set(b.h, b.text);
    } catch {
      // torn line: that blob cannot be rebuilt, and reconstructAll says so
    }
  }
  return out;
}

/** Rebuilds each recorded request and response, oldest first, checking the body hash of each. */
export function reconstructAll(dir: string): Array<{ body: Record<string, unknown>; response: unknown }> {
  const blobs = readBlobs(dir);
  const file = join(dir, 'requests.jsonl');
  if (!existsSync(file)) return [];
  const out: Array<{ body: Record<string, unknown>; response: unknown }> = [];
  let prefix: string[] = [];
  const text = (h: string): string => {
    const t = blobs.get(h);
    if (t === undefined) throw new Error(`trace blob ${h} is missing from ${dir}`);
    return t;
  };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as TraceRecord;
    prefix = [...prefix.slice(0, rec.keep), ...rec.fresh];
    const messages = prefix.map((h) => JSON.parse(text(h)) as unknown);
    const body: Record<string, unknown> = {};
    for (const k of rec.keys) body[k] = k === 'messages' ? messages : rec.rest[k];
    if (sha(JSON.stringify(body)) !== rec.bodySha) throw new Error('trace reconstruction does not match its recorded hash');
    out.push({ body, response: JSON.parse(text(rec.resp)) as unknown });
  }
  return out;
}
