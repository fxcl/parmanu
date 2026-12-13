import { describe, expect, test } from 'bun:test';
import { ParmanuSession } from '../../src/sdk';
import type { ChatEvent, ChatRuntimeApi } from '../../src/runtime/chat-api';
import type { RunResult } from '../../src/run/types';
import type { ChatRuntime } from '../../src/runtime/chat';

/**
 * A fake mode-facing runtime: enough of ChatRuntimeApi for the SDK wrapper, nothing of the class.
 * The wrapper only calls the interface; its `runtime` field is typed as the class because that is the
 * published type, so the construction sites cast.
 */
function fakeRuntime(result: RunResult) {
  const calls: string[] = [];
  const listeners = new Set<(e: ChatEvent) => void>();
  const emit = (e: ChatEvent) => {
    for (const fn of listeners) fn(e);
  };
  const api: ChatRuntimeApi = {
    busy: false,
    runsDir: '/fake/runs',
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    state: () => ({ runId: 'fake-run', model: 'fake-model', busy: false, turns: 1 }),
    permissionMode: () => undefined,
    prompt: async (text) => {
      calls.push(`prompt:${text}`);
      emit({ t: 'assistant', text: result.summary, toolCalls: [] });
      emit({ t: 'done', res: result });
      return result;
    },
    steer: (text) => calls.push(`steer:${text}`),
    followUp: (text) => calls.push(`followUp:${text}`),
    abort: () => calls.push('abort'),
    setModel: (m) => calls.push(`setModel:${m}`),
    setMode: (m) => calls.push(`setMode:${m}`),
    endSession: async (reason) => {
      calls.push(`endSession:${reason}`);
    },
    close: () => calls.push('close'),
  };
  return { api, calls };
}

const done: RunResult = { status: 'done', verified: true, changed: [], falseClaims: 0, asks: 0, assumptions: 0, summary: 'fake answer' };

describe('ChatRuntimeApi seam', () => {
  test('the SDK session drives a fake runtime through the interface alone', async () => {
    const { api, calls } = fakeRuntime(done);
    let mcpClosed = false;
    const s = new ParmanuSession(api as ChatRuntime, async () => {
      mcpClosed = true;
    });
    const seen: Array<Record<string, unknown>> = [];
    const off = s.subscribe((e) => seen.push(e));
    expect((await s.prompt('hi'))?.summary).toBe('fake answer');
    expect(seen.map((e) => e.type)).toEqual(['assistant', 'done']);
    s.steer('wait');
    s.followUp('then');
    s.abort();
    s.setModel('other-model');
    s.setMode('plan');
    expect(s.state()).toMatchObject({ runId: 'fake-run', model: 'fake-model', mode: 'auto' });
    off();
    await s.close();
    expect(calls).toEqual(['prompt:hi', 'steer:wait', 'followUp:then', 'abort', 'setModel:other-model', 'setMode:plan', 'endSession:prompt_input_exit', 'close']);
    expect(mcpClosed).toBe(true);
  });

  test('a null result (failed turn) passes through unchanged', async () => {
    const { api } = fakeRuntime(done);
    api.prompt = async () => null;
    const s = new ParmanuSession(api as ChatRuntime, async () => {});
    expect(await s.prompt('hi')).toBeNull();
  });
});
