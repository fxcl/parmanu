import { HeadlessAsker } from '../ask/asker';
import type { ChatEvent } from '../runtime/chat-api';
import { buildSession, type SessionSetup } from '../session/build';
import { VERSION } from '../version';
import { slashPrompt } from './slash';

export type OutputFormat = 'text' | 'json' | 'stream-json';

export interface PrintOptions {
  setup: SessionSetup;
  prompt: string;
  format: OutputFormat;
  /** --include-partial-messages: stream-json also prints the model's deltas. */
  partial?: boolean;
  out(s: string): void;
  err(s: string): void;
}

/** A chat event as a JSON line for stream-json and `--mode rpc`: `{t, ...}` becomes `{type, ...}`. */
export function wireEvent(e: ChatEvent): Record<string, unknown> {
  const { t, ...rest } = e;
  return { type: t, ...rest };
}

/**
 * The stream-json / json output schema version. Additive fields never bump it; a changed meaning does, and the
 * bump is documented in docs/headless.md with the release that changed it.
 */
export const SCHEMA_VERSION = 1;

/**
 * `anu -p` on the chat engine: builds a session, sends one message and prints the answer as text, one JSON result
 * or a stream of JSON lines. Returns the exit code: 0 done, 2 an infrastructure error, 130 interrupted, else 1.
 */
export async function runPrint(o: PrintOptions): Promise<number> {
  const started = Date.now();
  const session = await buildSession(o.setup, new HeadlessAsker());
  const { runtime, mcp } = session;
  for (const w of session.warnings) o.err(w);
  const line = (v: unknown) => o.out(`${JSON.stringify(v)}\n`);
  let error = '';
  const off = runtime.subscribe((e) => {
    if (e.t === 'error') error = e.message;
    if (e.t === 'note' && o.format !== 'stream-json') o.err(e.text);
    if (o.format !== 'stream-json') return;
    if (e.t === 'delta' && !o.partial) return;
    line(wireEvent(e));
  });
  // Ctrl-C stops the turn (through the runtime's abort) instead of killing the process mid-write; the exit
  // code then reports the interruption the way a signal death would.
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    runtime.abort();
  };
  process.on('SIGINT', onSigint);
  let res = null;
  try {
    // Inside the try: a failed init write (a closed pipe downstream) must not leak the handler or the
    // subscription, which sit outside any cleanup the caller can reach once this rejects.
    if (o.format === 'stream-json') {
      line({
        schema: SCHEMA_VERSION,
        type: 'system',
        subtype: 'init',
        session_id: runtime.state().runId,
        model: runtime.state().model,
        cwd: o.setup.root,
        mcp_servers: (mcp?.servers() ?? []).map((s) => ({ name: s.name, status: s.status })),
        permission_mode: runtime.permissionMode() ?? 'auto',
        version: VERSION,
      });
    }
    const slash = slashPrompt(o.prompt, session.resources);
    if ('error' in slash) error = slash.error;
    else res = await runtime.prompt(slash.text);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    off();
    process.off('SIGINT', onSigint);
  }
  const ok = res?.status === 'done';
  const code = interrupted ? 130 : ok ? 0 : res?.status === 'infra_error' || !res ? 2 : 1;
  const result = {
    schema: SCHEMA_VERSION,
    type: 'result',
    subtype: ok ? 'success' : 'error',
    is_error: !ok,
    result: res?.summary ?? error,
    status: res?.status ?? 'error',
    verified: res?.verified ?? false,
    session_id: runtime.state().runId,
    duration_ms: Date.now() - started,
    num_turns: runtime.state().turns,
  };
  try {
    if (o.format === 'text') {
      if (res) o.out(`${res.summary}\n`);
      else o.err(`${error || 'No answer.'}\n`);
    } else line(result);
  } finally {
    await runtime.endSession('prompt_input_exit');
    runtime.close();
    await mcp?.close();
  }
  return code;
}
