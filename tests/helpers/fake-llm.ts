import type { ChatRequest, ChatResult, LLM } from '../../src/llm/types';

export type Turn = Partial<ChatResult> | ((req: ChatRequest) => Partial<ChatResult>);

/** Replays a fixed script of replies and records every request it received. */
export class FakeLLM implements LLM {
  requests: ChatRequest[] = [];

  constructor(private script: Turn[]) {}

  get remaining(): number {
    return this.script.length;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    // An AbortSignal cannot be cloned; chat wraps every model in AbortableLLM, which adds one.
    const { signal: _signal, ...rest } = req;
    this.requests.push(structuredClone(rest));
    const t = this.script.shift();
    if (!t) throw new Error(`FakeLLM ran out of scripted replies at request ${this.requests.length}`);
    const r = typeof t === 'function' ? t(req) : t;
    return { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 10, completion: 5 }, ...r };
  }
}

let n = 0;
export const call = (name: string, args: Record<string, unknown> = {}): Partial<ChatResult> => ({
  toolCalls: [{ id: `fake_${++n}`, name, args }],
});
export const say = (content: string): Partial<ChatResult> => ({ content });

/** The last user message that belongs to the conversation, not the request-only harness state. */
export const lastUser = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'user' && !m.content.startsWith('# Harness context'))!.content;
