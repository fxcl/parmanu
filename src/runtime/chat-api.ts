import type { Todo } from '../agents/tools';
import type { LedgerRecord } from '../ledger/ledger';
import type { ImagePart, ToolCall } from '../llm/types';
import type { Mode } from '../perm/policy';
import type { RunResult } from '../run/types';

/**
 * The session surface the headless modes share — print, RPC, ACP and the SDK — plus the events a
 * session reports. Only what at least two modes (or the SDK) actually call belongs here; the TUI
 * calls far more and picks its subset from the ChatRuntime class instead. chat.ts implements this
 * interface, and a fake can too, which is what the mode tests use.
 */

/** A subagent the task tool started, as the TUI and /agents show it. */
export interface AgentRun {
  id: string;
  agent: string;
  description: string;
  background: boolean;
  state: 'running' | 'done' | 'failed' | 'stopped';
  started: number;
  /** How long it ran, once it ended. */
  ms?: number;
}

export type ChatEvent =
  | { t: 'user'; text: string }
  | { t: 'delta'; content?: string; reasoning?: string; tool?: string; toolArgs?: string }
  | { t: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { t: 'ledger'; r: LedgerRecord }
  | { t: 'busy'; busy: boolean }
  | { t: 'done'; res: RunResult }
  | { t: 'todos'; todos: Todo[] }
  | { t: 'agent'; run: AgentRun }
  | { t: 'error'; message: string }
  | { t: 'note'; text: string; tone?: 'dim' | 'red' | 'yellow' }
  | { t: 'session'; runId: string; model: string }
  | { t: 'mode'; mode: Mode }
  | { t: 'queue'; steer: string[]; followUp: string[] };

export interface ChatState {
  runId: string;
  model: string;
  busy: boolean;
  /** Messages answered in this session since it was opened here. */
  turns: number;
}

/** /context: estimated tokens of what the next request sends, using the agent's request budget. */
export interface ContextUsage {
  window?: number;
  system: number;
  tools: number;
  toolCount: number;
  messages: number;
  messageCount: number;
  /** Request-only state, rebuilt every turn and not stored in the conversation. */
  harness: number;
  files: Array<{ path: string; tokens: number }>;
}

/** The shared headless surface. The TUI picks a wider subset from the class; see commands.ts. */
export interface ChatRuntimeApi {
  /** Runs one message. Resolves with the turn's result, or null if it failed (an 'error' event says why). */
  prompt(text: string, shown?: string, images?: ImagePart[]): Promise<RunResult | null>;
  subscribe(fn: (e: ChatEvent) => void): () => void;
  /** Queues a message for the running turn: the agent reads it after its current step. Idle, it is sent now. */
  steer(text: string): void;
  /** Queues a message to send when the running turn ends. Idle, it is sent now. */
  followUp(text: string): void;
  /** Stops the running turn: the model request is cancelled and every running shell tree is killed by PID. */
  abort(): void;
  /** Switches the model now, or when the running turn ends. */
  setModel(model: string): void;
  setMode(mode: Mode): void;
  /** The permission mode, or undefined when this chat has no permissions. */
  permissionMode(): Mode | undefined;
  state(): ChatState;
  readonly busy: boolean;
  readonly runsDir: string;
  /** SessionEnd hooks for a run that started here: reason "clear" (/new) or "prompt_input_exit" (the chat closed). */
  endSession(reason: 'clear' | 'prompt_input_exit'): Promise<void>;
  close(): void;
}
