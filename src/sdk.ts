/**
 * The parmanu SDK: run a chat session in-process (createSession) or drive `anu --mode rpc` from another program
 * (RpcClient). Import it from `parmanu/sdk`: under bun that is this file; under Node it is dist/sdk.js, built from
 * sdk-node.ts, which has RpcClient only.
 */
import { type Asker, HeadlessAsker } from './ask/asker';
import { applySettings, type Env } from './config/settings';
import type { RunResult } from './run/types';
import { wireEvent } from './headless/print';
import { resolveApiKey } from './llm/key';
import type { Profile } from './llm/profiles';
import type { LLM } from './llm/types';
import { DEFAULT_BASE_URL } from './models';
import type { Mode } from './perm/policy';
import type { ChatEvent } from './runtime/chat-api';
import type { ChatRuntime } from './runtime/chat';
import { buildSession } from './session/build';

export type { Asker, ToolAnswer, ToolRequest } from './ask/asker';
export type { RunResult } from './run/types';
export type { ChatEvent } from './runtime/chat-api';
export { RpcClient, type RpcRunResult, type RpcTransport } from './sdk-rpc';

export interface SessionOptions {
  /** The repo to work in (default: the current directory). */
  cwd?: string;
  /** The environment (default: process.env); parmanu's settings files are applied on top. */
  env?: Env;
  /** The model id (default: ANU_MODEL from the environment or settings). */
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  permissionMode?: Mode;
  allowedTools?: string[];
  disallowedTools?: string[];
  mcpConfig?: string[];
  strictMcp?: boolean;
  /** Read ~/.anu and ~/.claude too (default true). */
  includeGlobal?: boolean;
  /** The clock for one message's turn in ms (default 30 minutes). */
  wallMs?: number;
  /** Continue this session id. */
  sessionId?: string;
  /** Who answers questions and permission requests (default: nobody; tools that need permission are refused). */
  asker?: Asker;
  /** Tests inject a fake model here. */
  makeLLM?(profile: Profile, baseUrl: string, apiKey: string | undefined): LLM;
}

/** A chat session running in this process. */
export class ParmanuSession {
  constructor(
    /** The runtime underneath, for what this class does not wrap. The class, not ChatRuntimeApi: this is a published type, and callers may use more of the runtime than the wrapper covers. */
    readonly runtime: ChatRuntime,
    private closeMcp: () => Promise<void>,
  ) {}

  /** Sends a message and resolves when its turn ends (null when the turn failed; the error came as an event). */
  prompt(text: string): Promise<RunResult | null> {
    return this.runtime.prompt(text);
  }

  /** Every event of the session as `{type, ...}`, the shape stream-json and rpc print. Returns an unsubscribe. */
  subscribe(fn: (e: Record<string, unknown>) => void): () => void {
    return this.runtime.subscribe((e: ChatEvent) => fn(wireEvent(e)));
  }

  steer(text: string): void {
    this.runtime.steer(text);
  }

  followUp(text: string): void {
    this.runtime.followUp(text);
  }

  abort(): void {
    this.runtime.abort();
  }

  setModel(model: string): void {
    this.runtime.setModel(model);
  }

  setMode(mode: Mode): void {
    this.runtime.setMode(mode);
  }

  state() {
    return { ...this.runtime.state(), mode: this.runtime.permissionMode() ?? 'auto' };
  }

  /** Ends the session: SessionEnd hooks run and the MCP servers stop. */
  async close(): Promise<void> {
    await this.runtime.endSession('prompt_input_exit');
    this.runtime.close();
    await this.closeMcp();
  }
}

/** Builds a chat session in this process, the same one `anu` and `anu -p` run. */
export async function createSession(o: SessionOptions = {}): Promise<ParmanuSession> {
  const root = o.cwd ?? process.cwd();
  const env = applySettings(o.env ?? (process.env as Env), root).env;
  const model = o.model ?? env.ANU_MODEL;
  if (!model) throw new Error('no model: pass model, or set ANU_MODEL');
  const s = await buildSession(
    {
      root,
      env,
      model,
      baseUrl: o.baseUrl ?? env.ANU_BASE_URL ?? DEFAULT_BASE_URL,
      apiKey: o.apiKey ?? resolveApiKey(env),
      includeGlobal: o.includeGlobal ?? true,
      wallMs: o.wallMs ?? 30 * 60_000,
      ...(o.sessionId ? { runId: o.sessionId } : {}),
      ...(o.permissionMode ? { permissionMode: o.permissionMode } : {}),
      allowedTools: o.allowedTools,
      disallowedTools: o.disallowedTools,
      mcpConfig: o.mcpConfig,
      strictMcp: o.strictMcp,
      makeLLM: o.makeLLM,
    },
    o.asker ?? new HeadlessAsker(),
  );
  return new ParmanuSession(s.runtime, async () => {
    await s.mcp?.close();
  });
}
