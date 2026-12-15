/**
 * RpcClient: drives `anu --mode rpc` from another program over JSON lines. It imports only Node built-ins, so
 * scripts/release.ts can bundle it for Node (dist/sdk.js) without the rest of the agent, which needs bun.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** What a prompt's turn ends with: the same shape as RunResult in src/run/types.ts (a test keeps them equal). */
export interface RpcRunResult {
  status: 'done' | 'failed' | 'stopped' | 'infra_error';
  verified: boolean;
  changed: string[];
  falseClaims: number;
  asks: number;
  assumptions: number;
  summary: string;
  /** The provider's rejection detail, for display to the person, not reuse as model instructions. */
  detail?: string;
}

/** Two ends of a line protocol: what RpcClient writes to and reads from. */
export interface RpcTransport {
  write(line: string): void;
  lines: AsyncIterable<string>;
  /** Called by close() after the close command (a child process: end its stdin). */
  end?(): void;
}

type Msg = Record<string, unknown>;

/** Drives `anu --mode rpc`: commands go out as JSON lines, responses, events and questions come back. */
export class RpcClient {
  private next = 0;
  private waiting = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>();
  private listeners: ((e: Msg) => void)[] = [];
  /** Answers the session's questions; with none, every question gets no answer (a refusal). */
  onAsk: (q: Msg) => unknown | Promise<unknown> = () => null;
  /** Resolves with the session id once the session is ready. */
  readonly ready: Promise<string>;
  readonly finished: Promise<void>;

  constructor(private t: RpcTransport) {
    let ready!: (id: string) => void;
    this.ready = new Promise((r) => (ready = r));
    this.finished = this.read(ready);
  }

  /** Spawns `anu --mode rpc` (or `command`) in `cwd` and connects to it. */
  static spawn(o: { cwd?: string; command?: string[]; env?: NodeJS.ProcessEnv } = {}): RpcClient {
    const [cmd, ...args] = o.command ?? ['anu', '--mode', 'rpc'];
    const child = spawn(cmd!, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'inherit'] });
    return new RpcClient({
      write: (l) => child.stdin.write(l),
      lines: createInterface({ input: child.stdout }),
      end: () => child.stdin.end(),
    });
  }

  private async read(ready: (id: string) => void): Promise<void> {
    for await (const raw of this.t.lines) {
      if (!raw.trim()) continue;
      const m = JSON.parse(raw) as Msg;
      if (m.type === 'ready') ready(String(m.session_id));
      else if (m.type === 'event') for (const f of this.listeners) f(m.event as Msg);
      else if (m.type === 'ask') void this.answerAsk(m);
      else if (m.type === 'response' && m.id !== undefined) {
        const w = this.waiting.get(String(m.id));
        if (!w) continue;
        this.waiting.delete(String(m.id));
        if (m.ok) w.resolve(m.result);
        else w.reject(new Error(String(m.error)));
      }
    }
    for (const w of this.waiting.values()) w.reject(new Error('the rpc session ended'));
    this.waiting.clear();
  }

  private async answerAsk(q: Msg): Promise<void> {
    const answer = await this.onAsk(q);
    this.t.write(`${JSON.stringify({ type: 'answer', id: q.id, answer })}\n`);
  }

  /** Sends a command and resolves with its result (rejects with its error). */
  command(type: string, body: Msg = {}): Promise<unknown> {
    const id = `c${++this.next}`;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.t.write(`${JSON.stringify({ type, id, ...body })}\n`);
    });
  }

  /** Every event as `{type, ...}`. Returns an unsubscribe. */
  subscribe(fn: (e: Msg) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((f) => f !== fn);
    };
  }

  prompt(text: string): Promise<RpcRunResult> {
    return this.command('prompt', { text }) as Promise<RpcRunResult>;
  }

  steer(text: string): Promise<unknown> {
    return this.command('steer', { text });
  }

  followUp(text: string): Promise<unknown> {
    return this.command('follow_up', { text });
  }

  abort(): Promise<unknown> {
    return this.command('abort');
  }

  state(): Promise<Msg> {
    return this.command('state') as Promise<Msg>;
  }

  /** Ends the session and waits for the other side to finish. */
  async close(): Promise<void> {
    this.t.write(`${JSON.stringify({ type: 'close' })}\n`);
    this.t.end?.();
    await this.finished;
  }
}
