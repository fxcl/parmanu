import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { Session as SessionFile } from '../agent/agent';
import { HeadlessAsker, type Asker, type ToolAnswer, type ToolRequest } from '../ask/asker';
import type { McpServerConfig } from '../mcp/config';
import { MODE_LABEL, MODES, isMode, type Mode } from '../perm/policy';
import type { PlanAnswer } from '../perm/plan-tool';
import { buildSession, type SessionSetup } from '../session/build';
import type { ChatRuntimeApi } from '../runtime/chat-api';
import type { AskAnswer, AskTrigger } from '../signals/types';
import { newRunId } from '../ledger/ledger';
import { VERSION } from '../version';

export interface AcpOptions {
  setup: SessionSetup;
  /** JSON-RPC lines from the client (stdin). */
  lines: AsyncIterable<string>;
  /** Writes JSON-RPC lines to the client (stdout). */
  out(s: string): void;
  err(s: string): void;
}

type Frame = Record<string, unknown>;
type Send = (frame: Frame) => void;

/** The run-id shape newRunId generates; a load id outside it never reaches the filesystem. */
const RUN_ID = /^\d{8}T\d{6}-[0-9a-z]{4}$/;

class AcpError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

/** The ACP tool kind for a parmanu tool name (rule names from describeCall, plus raw tool names). */
export function toolKind(name: string): string {
  switch (name) {
    case 'Bash':
      return 'execute';
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return 'edit';
    case 'Read':
      return 'read';
    case 'Grep':
    case 'Glob':
    case 'Lookup':
      return 'search';
    case 'WebFetch':
    case 'WebSearch':
      return 'fetch';
    default:
      return 'other';
  }
}

const PERMISSION_OPTIONS = (always: boolean) => [
  { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
  ...(always ? [{ optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' }] : []),
  { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
];

/**
 * Bridges parmanu's permission questions to ACP `session/request_permission`. The runtime only asks when its
 * permission rules say ask, so ACP becomes a front end of the existing system, never a way around it. A client
 * that errors, cancels or never answers gets a refusal, not a silent allow.
 */
export class AcpAsker implements Asker {
  private next = 0;
  private waiting = new Map<string, (a: ToolAnswer) => void>();

  constructor(
    private send: Send,
    private sessionId: () => string,
  ) {}

  /** A response frame from the client; true when it answered one of our permission requests. */
  handle(frame: Frame): boolean {
    const id = frame.id;
    if (typeof id !== 'string') return false;
    const resolve = this.waiting.get(id);
    if (!resolve) return false;
    this.waiting.delete(id);
    if (frame.error) {
      resolve({ no: 'The editor did not answer the permission request.' });
      return true;
    }
    const outcome = (frame.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
    if (outcome?.outcome === 'selected' && outcome.optionId === 'allow-once') resolve('yes');
    else if (outcome?.outcome === 'selected' && outcome.optionId === 'allow-always') resolve('always');
    else resolve({ no: 'The editor rejected it.' });
    return true;
  }

  cancelAll(): void {
    for (const resolve of this.waiting.values()) resolve({ no: 'The session ended before the request was answered.' });
    this.waiting.clear();
  }

  private requestPermission(toolCall: Frame, always: boolean): Promise<ToolAnswer> {
    // The session id is part of the request id: the dispatcher routes a response by id alone, so two
    // sessions waiting at once must never share an id (an answer for one could settle the other's ask).
    const id = `acp-perm-${this.sessionId()}-${++this.next}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: { sessionId: this.sessionId(), toolCall, options: PERMISSION_OPTIONS(always) },
      });
    });
  }

  async ask(t: AskTrigger): Promise<AskAnswer> {
    // ACP has no free-form question for the agent; take the documented default and say so in the answer text.
    return new HeadlessAsker().ask(t);
  }

  async approveDestructive(cmd: string): Promise<boolean> {
    const a = await this.requestPermission(
      { toolCallId: `acp-destructive-${++this.next}`, title: `Run: ${cmd}`, kind: 'execute', rawInput: { command: cmd } },
      false,
    );
    return a === 'yes' || a === 'always';
  }

  async approveTool(r: ToolRequest): Promise<ToolAnswer> {
    return this.requestPermission(
      { toolCallId: `acp-tool-${++this.next}`, title: `${r.tool}: ${r.detail}`, kind: toolKind(r.tool), rawInput: { detail: r.detail }, _meta: { rule: r.rule ?? null, always: r.always ?? null } },
      r.always !== undefined,
    );
  }

  async approvePlan(_plan: string, _back: Mode): Promise<PlanAnswer> {
    return { keep: 'Plan approval over ACP is not supported yet; revise the plan and continue in your next message.' };
  }
}

/** An HTTP header name as RFC 9110 defines a field name: the token charset, nothing else. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** ACP session MCP servers (`{name, command, args, env}` or `{name, url, headers}`) as parmanu configs. */
export function acpMcpServers(raw: unknown): McpServerConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new AcpError(-32602, 'mcpServers must be an array');
  if (raw.length > 64) throw new AcpError(-32602, 'mcpServers may hold at most 64 servers');
  // These values reach fetch headers and child environments, so they are validated here rather than trusted:
  // a CR or LF in a header value injects headers, a URL's user info carries credentials past every check.
  const pairs = (v: unknown, what: string): Record<string, string> => {
    const out: Record<string, string> = {};
    // Braced on purpose: an unbraced dangling else would bind to the inner name check, and the object
    // form would silently drop every entry (that is exactly what it used to do).
    if (Array.isArray(v)) {
      for (const e of v as Array<Record<string, unknown>>) if (typeof e?.name === 'string' && typeof e?.value === 'string') out[e.name] = e.value;
    } else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v as unknown as Record<string, unknown>)) if (typeof val === 'string') out[k] = val;
    }
    for (const [k, val] of Object.entries(out)) {
      if (val.includes('\0')) throw new AcpError(-32602, `MCP server ${what} "${k}" must not contain NUL`);
      if (what === 'header') {
        if (!HEADER_NAME.test(k)) throw new AcpError(-32602, `MCP server header name "${k}" is not a valid header name`);
        if (/[\r\n]/.test(val)) throw new AcpError(-32602, `MCP server header "${k}" must not contain CR or LF`);
      }
    }
    return out;
  };
  return raw.map((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new AcpError(-32602, `MCP server name "${name}" may only use letters, digits, _ . - and must not start with one.`);
    if (typeof o.url === 'string' && o.url) {
      let u: URL;
      try {
        u = new URL(o.url);
      } catch {
        throw new AcpError(-32602, `MCP server "${name}" has an invalid url`);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new AcpError(-32602, `MCP server "${name}" url must be http or https`);
      if (u.username || u.password || u.hash) throw new AcpError(-32602, `MCP server "${name}" url must not carry credentials or a fragment`);
      return { name, type: 'http', url: o.url, headers: pairs(o.headers, 'header'), source: 'acp session' } as McpServerConfig;
    }
    if (typeof o.command !== 'string' || !o.command) throw new AcpError(-32602, `MCP server "${name}" needs a command or a url.`);
    return {
      name,
      type: 'stdio',
      command: o.command,
      args: Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : [],
      env: pairs(o.env, 'env var'),
      source: 'acp session',
    } as McpServerConfig;
  });
}

interface AcpSession {
  id: string;
  runtime: ChatRuntimeApi;
  asker: AcpAsker;
  off: () => void;
  closeMcp: () => Promise<void>;
  cancelled: boolean;
  pendingTools: Array<{ id: string; name: string }>;
  toolSeq: number;
  /** Text already streamed for the assistant message currently arriving, so its final event only sends the rest. */
  streamedText: string;
  streamedReasoning: string;
}

/**
 * `anu acp`: the Agent Client Protocol (v1) over stdio, one chat session per ACP session. Streaming text and
 * tool events become `session/update` notifications; permission questions go to the client as
 * `session/request_permission` through the same Asker the chat screen answers. `session/load` replays the
 * stored conversation without executing anything.
 */
export async function runAcp(o: AcpOptions): Promise<number> {
  const send: Send = (f) => o.out(`${JSON.stringify(f)}\n`);
  const sessions = new Map<string, AcpSession>();
  const pending = new Set<Promise<void>>();

  const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result });
  const replyError = (id: unknown, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
  // An unexpected error's message may quote a provider or MCP value, and such values can carry secrets;
  // the protocol answer stays fixed wording and the detail goes to stderr, which stays on this machine.
  const internalError = (id: unknown, e: unknown) => {
    o.err(`acp: ${e instanceof Error ? e.message : String(e)}`);
    replyError(id, -32603, 'parmanu could not complete the request.');
  };

  const update = (sess: AcpSession, u: Frame) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sess.id, update: u } });

  async function createSession(sessionId: string, extraMcp: McpServerConfig[]): Promise<AcpSession> {
    const asker = new AcpAsker(send, () => sessionId);
    const built = await buildSession({ ...o.setup, runId: sessionId, ...(extraMcp.length ? { extraMcpServers: extraMcp } : {}) }, asker);
    const sess: AcpSession = {
      id: sessionId,
      runtime: built.runtime,
      asker,
      off: () => {},
      closeMcp: async () => {
        await built.mcp?.close();
      },
      cancelled: false,
      pendingTools: [],
      toolSeq: 0,
      streamedText: '',
      streamedReasoning: '',
    };
    sess.off = built.runtime.subscribe((e) => {
      if (e.t === 'delta') {
        if (e.content) {
          sess.streamedText += e.content;
          update(sess, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: e.content } });
        }
        if (e.reasoning) {
          sess.streamedReasoning += e.reasoning;
          update(sess, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: e.reasoning } });
        }
      } else if (e.t === 'assistant') {
        // A non-streaming model never deltas: send whatever of the finished message has not gone out yet.
        if (e.text) {
          const rest = e.text.startsWith(sess.streamedText) ? e.text.slice(sess.streamedText.length) : e.text;
          if (rest) update(sess, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: rest } });
        }
        sess.streamedText = '';
        sess.streamedReasoning = '';
        for (const tc of e.toolCalls) {
          const id = tc.id || `acp-call-${++sess.toolSeq}`;
          sess.pendingTools.push({ id, name: tc.name });
          update(sess, { sessionUpdate: 'tool_call', toolCallId: id, title: tc.name, kind: toolKind(tc.name), status: 'pending', rawInput: tc.args });
        }
      } else if (e.t === 'ledger' && e.r.t === 'tool_call') {
        const at = sess.pendingTools.findIndex((p) => p.name === e.r.name);
        const done = at >= 0 ? sess.pendingTools.splice(at, 1)[0] : undefined;
        if (done) {
          update(sess, {
            sessionUpdate: 'tool_call_update',
            toolCallId: done.id,
            status: e.r.ok ? 'completed' : 'failed',
            content: [{ type: 'content', content: { type: 'text', text: String(e.r.output ?? '').slice(0, 4000) } }],
          });
        }
      }
    });
    sessions.set(sessionId, sess);
    return sess;
  }

  async function dropSession(sess: AcpSession): Promise<void> {
    // Abort first: a busy prompt would otherwise keep running against the closed runtime (and, on a
    // load-replace, the same session file the new session now owns).
    sess.runtime.abort();
    sess.asker.cancelAll();
    sess.off();
    sessions.delete(sess.id);
    try {
      await sess.runtime.endSession('prompt_input_exit');
    } catch {
      // A session that never ran has nothing to flush.
    }
    sess.runtime.close();
    await sess.closeMcp().catch(() => {});
  }

  function replay(sess: AcpSession): void {
    const runsDir = resolve(sess.runtime.runsDir);
    const path = join(runsDir, sess.id, 'session.jsonl');
    if (!resolve(path).startsWith(runsDir + sep)) throw new AcpError(-32602, `invalid session id ${sess.id}`);
    if (!existsSync(path)) throw new AcpError(-32602, `no session ${sess.id}`);
    for (const m of SessionFile.load(path).messages) {
      if (m.role === 'user') {
        update(sess, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: m.content } });
      } else if (m.role === 'assistant') {
        if (m.content) update(sess, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: m.content } });
        for (const tc of m.toolCalls ?? []) {
          update(sess, { sessionUpdate: 'tool_call', toolCallId: tc.id, title: tc.name, kind: toolKind(tc.name), status: 'completed', rawInput: tc.args });
        }
      }
    }
  }

  const promptText = (params: Frame): string =>
    ((params.prompt as Array<Record<string, unknown>> | undefined) ?? [])
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');

  const stopReason = (sess: AcpSession, status: string | undefined): string =>
    sess.cancelled ? 'cancelled' : status === 'done' ? 'end_turn' : status === 'stopped' ? 'cancelled' : 'refusal';

  for await (const raw of o.lines) {
    const text = raw.trim();
    if (!text) continue;
    let msg: Frame;
    try {
      msg = JSON.parse(text) as Frame;
    } catch {
      replyError(null, -32700, 'Parse error');
      continue;
    }
    // A response to one of our permission requests goes to that session's asker.
    if (typeof msg.method !== 'string') {
      for (const sess of sessions.values()) if (sess.asker.handle(msg)) break;
      continue;
    }
    const id = msg.id;
    const hasId = id !== undefined && id !== null;
    const method = msg.method;
    const params = (msg.params ?? {}) as Frame;
    try {
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false },
          },
          agentInfo: { name: 'parmanu', title: 'parmanu', version: VERSION },
        });
      } else if (method === 'notifications/initialized') {
        // Nothing to answer.
      } else if (method === 'session/new' || method === 'session/load') {
        const load = method === 'session/load';
        const sessionId = load ? String(params.sessionId ?? '') : newRunId();
        if (load && !sessionId) throw new AcpError(-32602, 'session/load needs a sessionId');
        if (load && !RUN_ID.test(sessionId)) throw new AcpError(-32602, `invalid session id ${sessionId}`);
        // A load of an already-open session replaces it; the old runtime is dropped first so its
        // connections and subscriptions are closed rather than orphaned in the map.
        if (load) {
          const existing = sessions.get(sessionId);
          if (existing) await dropSession(existing);
        }
        const sess = await createSession(sessionId, acpMcpServers(params.mcpServers));
        if (load) {
          try {
            replay(sess);
          } catch (e) {
            await dropSession(sess);
            throw e;
          }
        }
        reply(id, {
          sessionId,
          modes: {
            currentModeId: sess.runtime.permissionMode() ?? 'auto',
            availableModes: MODES.map((m) => ({ id: m, name: MODE_LABEL[m] || m, description: m })),
          },
        });
      } else if (method === 'session/prompt') {
        const sess = sessions.get(String(params.sessionId ?? ''));
        if (!sess) throw new AcpError(-32602, `unknown session ${String(params.sessionId ?? '')}`);
        const textIn = promptText(params);
        if (!textIn) throw new AcpError(-32602, 'session/prompt needs a text prompt');
        if (sess.runtime.busy) throw new AcpError(-32602, `session ${sess.id} is busy: a prompt is already running`);
        sess.cancelled = false;
        const p = (async () => {
          try {
            const res = await sess.runtime.prompt(textIn);
            reply(id, { stopReason: stopReason(sess, res?.status) });
          } catch (e) {
            internalError(id, e);
          }
        })().finally(() => pending.delete(p));
        pending.add(p);
        continue;
      } else if (method === 'session/cancel') {
        const sess = sessions.get(String(params.sessionId ?? ''));
        if (sess) {
          sess.cancelled = true;
          sess.runtime.abort();
          // Aborting the runtime does not settle a permission request the turn is waiting on; refuse it here.
          sess.asker.cancelAll();
        }
        if (hasId) reply(id, null);
      } else if (method === 'session/set_mode') {
        const sess = sessions.get(String(params.sessionId ?? ''));
        if (!sess) throw new AcpError(-32602, `unknown session ${String(params.sessionId ?? '')}`);
        const mode = String(params.modeId ?? '');
        if (!isMode(mode)) throw new AcpError(-32602, `unknown mode ${mode}`);
        sess.runtime.setMode(mode);
        reply(id, null);
      } else if (hasId) {
        replyError(id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      if (!hasId) {
        o.err(`acp: ${method}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (e instanceof AcpError) replyError(id, e.code, e.message);
      else internalError(id, e);
    }
  }

  // Settle unanswered permission requests and stop the turns first: a prompt waiting on the editor would
  // otherwise hold this loop open forever after the client has gone.
  for (const sess of [...sessions.values()]) {
    sess.asker.cancelAll();
    sess.runtime.abort();
  }
  await Promise.all([...pending]);
  for (const sess of [...sessions.values()]) await dropSession(sess);
  return 0;
}
