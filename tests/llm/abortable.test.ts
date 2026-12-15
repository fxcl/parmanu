import { describe, expect, test } from 'bun:test';
import { AbortableLLM, Interrupted } from '../../src/llm/abortable';
import { InfraError } from '../../src/llm/client';
import { LevelLLM } from '../../src/models/thinking';
import type { ChatRequest, ChatResult, LLM, Message } from '../../src/llm/types';

class Slow implements LLM {
  calls = 0;
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.calls++;
    await new Promise<void>((res, rej) => {
      const t = setTimeout(res, 5000);
      req.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        rej(new Error('aborted'));
      });
    });
    return { content: 'late', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 0 } };
  }
}

describe('AbortableLLM', () => {
  test('abort turns the request in flight into Interrupted; later requests fail at once until reset', async () => {
    const s = new Slow();
    const llm = new AbortableLLM(s);
    const p = llm.chat({ messages: [] });
    setTimeout(() => llm.abort(), 50);
    await expect(p).rejects.toBeInstanceOf(Interrupted);
    await expect(llm.chat({ messages: [] })).rejects.toBeInstanceOf(Interrupted);
    expect(s.calls).toBe(1);
    expect(llm.aborted).toBe(true);
    llm.reset();
    expect(llm.aborted).toBe(false);
  });

  test('errors that are not an abort pass through unchanged', async () => {
    const llm = new AbortableLLM({
      chat: async () => {
        throw new InfraError('server down');
      },
    });
    await expect(llm.chat({ messages: [] })).rejects.toBeInstanceOf(InfraError);
  });

  test('hasCarriedReasoning reaches the inner client through chat\'s wrappers, and is false when it has none', () => {
    const held: LLM = {
      chat: async () => ({ content: '', toolCalls: [], usage: { prompt: 0, completion: 0 }, parseFailures: 0 }),
      hasCarriedReasoning: (msgs) => msgs.some((m) => m.toolCalls?.some((c) => c.id === 'c1')),
    };
    const withCall: Message[] = [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', args: {} }] }];
    // The stack chat builds around the bare client (chat.ts wraps it in LevelLLM, then AbortableLLM).
    const llm = new AbortableLLM(new LevelLLM(held, () => 'medium'));
    expect(llm.hasCarriedReasoning(withCall)).toBe(true);
    expect(llm.hasCarriedReasoning([])).toBe(false);
    const bare = new AbortableLLM({ chat: held.chat });
    expect(bare.hasCarriedReasoning(withCall)).toBe(false);
  });
});
