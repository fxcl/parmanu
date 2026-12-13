import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LedgerRecord {
  t: string;
  ts: number;
  [k: string]: unknown;
}

export class Ledger {
  private recs: LedgerRecord[] = [];
  private listeners: Array<(r: LedgerRecord) => void> = [];

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      // A line cut off mid-append by a crash is skipped, as a torn session line is on load: one bad
      // line must not make every reader of the file (resume, stats) fail with it.
      this.recs = readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as LedgerRecord];
          } catch {
            return [];
          }
        });
    }
  }

  append(t: string, data: Record<string, unknown> = {}): LedgerRecord {
    const r: LedgerRecord = { ...data, t, ts: Date.now() };
    appendFileSync(this.path, JSON.stringify(r) + '\n');
    this.recs.push(r);
    for (const l of this.listeners) l(r);
    return r;
  }

  onAppend(fn: (r: LedgerRecord) => void): void {
    this.listeners.push(fn);
  }

  all(): readonly LedgerRecord[] {
    return this.recs;
  }

  ofType(t: string): LedgerRecord[] {
    return this.recs.filter((r) => r.t === t);
  }
}

export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
  return `${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}
