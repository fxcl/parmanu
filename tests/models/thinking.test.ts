import { describe, expect, test } from 'bun:test';
import { DEFAULT_THINK } from '../../src/agent/agent';
import { budgetsFor, LevelLLM, LEVELS, nextLevel, parseLevel, thinkingFor } from '../../src/models/thinking';
import type { ChatRequest, LLM } from '../../src/llm/types';

describe('thinking levels', () => {
  test('medium is the harness default, so the default requests do not change', () => {
    expect(budgetsFor('medium')).toEqual(DEFAULT_THINK);
  });

  test('levels grow, a model can override one, and off is zero', () => {
    const deep = LEVELS.map((l) => budgetsFor(l).deep);
    expect([...deep].sort((a, b) => a - b)).toEqual(deep);
    expect(budgetsFor('off')).toEqual({ deep: 0, routine: 0 });
    expect(budgetsFor('high', { id: 'm', thinkingLevels: { high: { deep: 9, routine: 3 } } })).toEqual({ deep: 9, routine: 3 });
    expect(budgetsFor('low', { id: 'm', thinkingLevels: { high: { deep: 9, routine: 3 } } })).toEqual(budgetsFor('low'));
  });

  test('parse and cycle', () => {
    expect(parseLevel('HIGH')).toBe('high');
    expect(parseLevel('nope')).toBeNull();
    expect(nextLevel('off')).toBe('minimal');
    expect(nextLevel('max')).toBe('off');
  });

  test('an explicit ANU_THINK wins over the level', () => {
    expect(thinkingFor({ ANU_THINK: '100,10' }, 'high')).toEqual({ deep: 100, routine: 10 });
    expect(thinkingFor({}, 'high')).toEqual(budgetsFor('high'));
    expect(thinkingFor({ ANU_THINK: 'garbage' }, 'low')).toEqual(budgetsFor('low'));
  });

  test('LevelLLM sends think:false while the level is off, and passes requests through otherwise', async () => {
    const seen: ChatRequest[] = [];
    const inner: LLM = {
      chat: async (r) => {
        seen.push(r);
        return { content: '', toolCalls: [], usage: { prompt: 0, completion: 0 }, parseFailures: 0 };
      },
    };
    let level: 'off' | 'medium' = 'off';
    const llm = new LevelLLM(inner, () => level);
    await llm.chat({ messages: [], thinkBudget: 384, think: true });
    level = 'medium';
    await llm.chat({ messages: [], thinkBudget: 384 });
    expect(seen[0]).toEqual({ messages: [], think: false });
    expect(seen[1]).toEqual({ messages: [], thinkBudget: 384 });
  });

  test('LevelLLM forwards hasCarriedReasoning at every level, and reports false when the inner client has none', () => {
    const held: LLM = {
      chat: async () => ({ content: '', toolCalls: [], usage: { prompt: 0, completion: 0 }, parseFailures: 0 }),
      hasCarriedReasoning: (msgs) => msgs.length > 0,
    };
    const msgs: ChatRequest['messages'] = [{ role: 'user', content: 'fix it' }];
    expect(new LevelLLM(held, () => 'off').hasCarriedReasoning(msgs)).toBe(true);
    expect(new LevelLLM(held, () => 'medium').hasCarriedReasoning(msgs)).toBe(true);
    expect(new LevelLLM(held, () => 'medium').hasCarriedReasoning([])).toBe(false);
    expect(new LevelLLM({ chat: held.chat }, () => 'medium').hasCarriedReasoning(msgs)).toBe(false);
  });
});
