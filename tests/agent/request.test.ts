import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps } from '../../src/agent/agent';
import { buildTurnRequest, estimateInputTokens, estimateTotalTokens, estimateTurnRequest, fitRequestToWindow } from '../../src/agent/request';
import { Session, estimate } from '../../src/agent/session';
import { newState } from '../../src/agent/state';
import { snapshotBaseline } from '../../src/git/git';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { ChatRequest, LLM } from '../../src/llm/types';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function state() {
  const root = makeRepo(fixtureFiles('js-add'));
  const dir = join(root, '.anu', 'runs', 'request');
  const llm: LLM = { async chat() { throw new Error('not used'); } };
  const deps: AgentDeps = {
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger: new Ledger(join(dir, 'ledger.jsonl')),
    wallMs: 120_000,
    includeGlobal: false,
    window: 32_768,
    sessionPath: join(dir, 'session.jsonl'),
    loop: null,
    restart: null,
    design: null,
  };
  const base = snapshotBaseline(root);
  const session = new Session(deps.sessionPath);
  session.start({ task: 'fix add', model: deps.profile.model, base, window: deps.window }, [
    { role: 'system', content: 'system instructions' },
    { role: 'user', content: 'fix add in math.js' },
  ]);
  const a = newState(deps, session, 'fix add', base);
  a.turn = 3;
  a.check = 'node --test test-math.js';
  a.lastCheck = { code: 1, output: 'not ok 1 - add', diff: 'diff' };
  a.ctx.edits = [{ path: 'math.js', ok: true }];
  return a;
}

describe('request budget', () => {
  test('input tokens include tools and images; total tokens include the larger output or thinking reserve', () => {
    const base: ChatRequest = { messages: [{ role: 'user', content: '12345678' }], maxTokens: 100 };
    const withTools: ChatRequest = { ...base, tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }] };
    const withImage: ChatRequest = { ...base, messages: [{ role: 'user', content: '12345678', images: [{ mime: 'image/png', data: 'x' }] }] };
    expect(estimateInputTokens(withTools)).toBeGreaterThan(estimateInputTokens(base));
    expect(estimateInputTokens(withImage)).toBe(estimateInputTokens(base) + 1024);
    expect(estimateTotalTokens(base)).toBe(estimateInputTokens(base) + 100);
    expect(estimateTotalTokens({ ...base, thinkBudget: 300 })).toBe(estimateInputTokens(base) + 1324);
    expect(estimateTotalTokens({ ...base, thinkBudget: 300, think: false })).toBe(estimateInputTokens(base) + 100);
  });

  test('fitting an auxiliary request shrinks old tool results without mutating the input', () => {
    const request: ChatRequest = {
      messages: [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read', args: {} }] },
        { role: 'tool', toolCallId: 'a', content: 'x'.repeat(30_000) },
        { role: 'assistant', content: '', toolCalls: [{ id: 'b', name: 'read', args: {} }] },
        { role: 'tool', toolCallId: 'b', content: 'latest' },
      ],
      maxTokens: 500,
    };
    const before = structuredClone(request);
    const fitted = fitRequestToWindow(request, 3000);
    expect(fitted.messages[2]!.content.length).toBeLessThan(before.messages[2]!.content.length);
    expect(fitted.messages[4]).toEqual(before.messages[4]);
    expect(request).toEqual(before);
    expect(estimateTotalTokens(fitted)).toBeLessThanOrEqual(3000);
  });

  test('a turn request appends current harness state without changing the stored prefix', () => {
    const a = state();
    const before = structuredClone(a.session.messages);
    const built = buildTurnRequest(a, { maxTokens: 500, thinkBudget: 100 });
    expect(built.request.messages.slice(0, before.length)).toEqual(before);
    expect(built.request.messages).toHaveLength(before.length + 1);
    const context = built.request.messages.at(-1)!;
    expect(context.role).toBe('user');
    expect(context.content).toContain('Harness context');
    expect(context.content).toContain('node --test test-math.js');
    expect(context.content).toContain('math.js');
    expect(a.session.messages).toEqual(before);
    expect(built.request.tools?.map((t) => t.name)).toContain('read');
    expect(built.unpersistedTokens).toBe(estimateInputTokens(built.request) - before.reduce((n, m) => n + estimate(m), 0));
  });

  test('a user quoting the harness heading is counted as conversation, not request-only state', () => {
    const a = state();
    const original = buildTurnRequest(a, { maxTokens: 500 });
    const quote = { ...original.request.messages.at(-1)!, content: original.request.messages.at(-1)!.content + 'x'.repeat(2000) };
    a.session.push(quote);
    const next = buildTurnRequest(a, { maxTokens: 500 });
    expect(next.metadata.sections.find((s) => s.id === 'history')!.tokens).toBe(estimateInputTokens({ messages: a.session.messages }));
  });

  test('the server can trigger compaction even when the character estimate is low', async () => {
    const { maybeCompact } = await import('../../src/agent/compaction');
    const a = state();
    a.deps.llm = { async chat() { return { content: '## Next action\nEdit math.js.', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } }; } };
    const built = buildTurnRequest(a, { maxTokens: 500 });
    a.session.observe(a.budget.window - 100, a.session.messages.length, built.unpersistedTokens, built.requestHash);
    await maybeCompact(a, 'hard', { requestOnly: built.requestOnly, outputTokens: built.metadata.outputTokens, requestHash: built.requestHash });
    expect(a.session.compactions).toBe(1);
  });

  test('the set of files written this run survives a persisted-state reload', async () => {
    const { persisted, restoreState } = await import('../../src/agent/state');
    const a = state();
    a.written.add('helper.js');
    const b = state();
    restoreState(b, persisted(a));
    expect([...b.written]).toEqual(['helper.js']);
  });

  test('sizing a request without building it gives the sizes building it would', () => {
    const a = state();
    for (const opts of [{ maxTokens: 500 }, { maxTokens: 500, think: false as const, thinkBudget: 100 }, { thinkBudget: 300 }]) {
      const built = buildTurnRequest(a, opts);
      const sized = estimateTurnRequest(a, opts);
      expect(sized.requestOnly.tools).toBe(built.requestOnly.tools);
      // The harness block carries the seconds left, which may tick over between the two calls.
      expect(Math.abs(sized.requestOnly.harness - built.requestOnly.harness)).toBeLessThanOrEqual(1);
      expect(sized.outputTokens).toBe(built.metadata.outputTokens);
    }
  });

  test('an old session rebuilds written files from its ledger, in the form the tools record', async () => {
    const { persisted, restoreState } = await import('../../src/agent/state');
    const a = state();
    const st = { ...persisted(a) };
    delete (st as { written?: unknown }).written;
    const b = state();
    b.deps.ledger.append('tool_call', { turn: 1, name: 'write', args: { path: './sub/../helper.js' }, ok: true });
    b.deps.ledger.append('tool_call', { turn: 1, name: 'edit', args: { path: join(b.deps.root, 'abs.js') }, ok: true });
    b.deps.ledger.append('tool_call', { turn: 1, name: 'write', path: 'direct.js', args: {}, ok: true });
    b.deps.ledger.append('tool_call', { turn: 1, name: 'write', args: { path: 'failed.js' }, ok: false });
    b.deps.ledger.append('tool_call', { turn: 1, name: 'read', args: { path: 'read.js' }, ok: true });
    const clipped = JSON.stringify({ path: 'src\\win.ts', content: 'x'.repeat(4000) }).slice(0, 1500);
    b.deps.ledger.append('tool_call', { turn: 1, name: 'notebook_edit', args: { _truncated: clipped }, ok: true });
    restoreState(b, st);
    expect([...b.written].sort()).toEqual(['abs.js', 'direct.js', 'helper.js', 'src/win.ts']);
  });

  test('open todos are current state, while completed todos stay out of the request', () => {
    const a = state();
    a.deps.todos = () => [
      { content: 'Fix add', status: 'in_progress', activeForm: 'Fixing add' },
      { content: 'Run tests', status: 'pending' },
      { content: 'Old work', status: 'completed' },
    ];
    const built = buildTurnRequest(a, { maxTokens: 500 });
    const text = built.request.messages.at(-1)!.content;
    expect(text).toContain('[~] Fixing add');
    expect(text).toContain('[ ] Run tests');
    expect(text).not.toContain('Old work');
  });

  test('harness context carries a meter line: context share of the window and elapsed minutes', () => {
    const a = state();
    const text = buildTurnRequest(a, { maxTokens: 500 }).request.messages.at(-1)!.content;
    expect(text).toMatch(/- Context: ~[\d.]+k of ~33k tokens \(\d+%\); elapsed \d+m\./);
  });

  test('request metadata keeps system and tools hashes stable when only harness state changes', () => {
    const a = state();
    const first = buildTurnRequest(a, { maxTokens: 500 }).metadata;
    a.turn++;
    a.lastCheck = { code: 0, output: 'ok', diff: 'diff' };
    const second = buildTurnRequest(a, { maxTokens: 500 }).metadata;
    expect(second.systemHash).toBe(first.systemHash);
    expect(second.toolsHash).toBe(first.toolsHash);
    expect(second.sections.some((s) => s.id === 'harness' && s.tokens > 0)).toBe(true);
  });
});
