export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Vendor fields the endpoint attached to this call (e.g. Gemini's extra_content thought signature):
   * replayed verbatim on the next request, because dropping them makes the next call a 400 there. */
  extra?: Record<string, unknown>;
}

/** An image sent with a user message: its MIME type and the file's bytes in base64. */
export interface ImagePart {
  mime: string;
  data: string;
}

export interface Message {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** A refused, invalid, failed or interrupted tool call; providers that support it get a distinct error result. */
  isError?: boolean;
  /** Only on user messages the chat sends with pictures; unset everywhere else, so other requests are unchanged. */
  images?: ImagePart[];
  /** Vendor reasoning details attached to an assistant reply, replayed verbatim where the endpoint expects them. */
  reasoningDetails?: unknown;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: Message[];
  tools?: ToolSchema[];
  temperature?: number;
  /** A fixed output limit. When unset, the client starts at the profile's limit and raises it if replies get cut off. */
  maxTokens?: number;
  /**
   * false asks the model not to think, for short calls where a long hidden monologue would use up the output limit.
   * true asks it to think even when the server was started with reasoning off (adaptive thinking).
   */
  think?: boolean;
  /** Hidden-reasoning tokens allowed for this reply; overrides the profile's budget. */
  thinkBudget?: number;
  /** Cancels the request, so a reply nobody needs any more stops holding a server slot. */
  signal?: AbortSignal;
  /** Overrides the profile's request timeout, for replies known to be long. */
  timeoutMs?: number;
  /** Replaces the default end-of-thinking message, for requests whose answer is not a tool call (race samples). */
  budgetMessage?: string;
  /** Send without any carried-over reasoning (thinking blocks, vendor reasoning details): set after the
   * endpoint rejected a request over reasoning it cannot read, the usual sign of a moved endpoint/model. */
  stripReasoning?: boolean;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage: { prompt: number; completion: number; cost?: number };
  parseFailures: number;
  /** The reply stopped at the output limit and carries no tool call. */
  truncated?: boolean;
  /** Prompt tokens served from llama-server's prefix cache, when the server reports timings. */
  cache?: { hit: number; prompt: number };
  /** Vendor reasoning details from the reply, to store on the assistant message and replay. */
  reasoningDetails?: unknown;
}

export interface LLM {
  chat(req: ChatRequest): Promise<ChatResult>;
  /** True when this client replays reasoning it holds outside the session messages (Anthropic thinking
   * blocks), so a rejection naming reasoning has something to strip even when the messages carry none. */
  hasCarriedReasoning?(messages: Message[]): boolean;
}
