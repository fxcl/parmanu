import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { compact, maybeCompact } from '../../src/agent/compaction';
import { harnessFacts } from '../../src/agent/facts';
import { snapshotBaseline } from '../../src/git/git';
import { Ledger } from '../../src/ledger/ledger';
import { ContextOverflowError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import type { ChatRequest, ChatResult, LLM, Message } from '../../src/llm/types';
import { Session, estimate } from '../../src/agent/session';
import { newState } from '../../src/agent/state';
import { estimateTotalTokens, estimateTurnRequest } from '../../src/agent/request';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const MARK = '# Handover note from earlier in this run\n';
const FACTS = '## Facts recorded by the harness (authoritative)';
const NOTE = '## Task status\nadd() subtracts.\n## Next steps\nEdit math.js line 2.';
const NO_NOTE = '(No handover note was written; rely on the facts below and re-read the files you need.)';
const FACT = 'The tests are run with node --test; add() is in math.js line 2.\n';
/** A note near the limit of what travels to the next compaction: about 1,250 tokens. */
const LONG_NOTE = `## Task status\nadd() subtracts.\n## What I learned\n${FACT.repeat(56)}## Next steps\nEdit math.js line 2.`;
const sys: Message = { role: 'system', content: 'sys' };
const asst = (id: string): Message => ({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read', args: { path: 'a' } }] });
const tool = (id: string, content = 'ok'): Message => ({ role: 'tool', toolCallId: id, content });
/** What a compacted conversation's head looks like: the task, the marker and the note, then the harness facts. */
const head = (task: string, note: string): Message => ({
  role: 'user',
  content: `${task}\n\n${MARK}${note}\n\n${FACTS}\n- Files changed: none\n\nContinue the work from here.`,
});
/**
 * A compacted conversation: its head carries `note`, then an old turn whose tool result is `size` characters, then a
 * short last turn (the one a compaction keeps, so it is never cut down).
 */
const compacted = (note: string, size: number): Message[] => [sys, head('Fix add in math.js', note), asst('1'), tool('1', 'x'.repeat(size)), asst('2'), tool('2')];
const tokens = (ms: Message[]) => ms.reduce((n, m) => n + estimate(m), 0);
const NEW_NOTE: ChatResult = { content: '## Task status\nnew note\n## Next steps\nEdit math.js.', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };

/** One compaction of a conversation built by hand; `ask` is the request for the note. */
async function compactOnce(window: number, messages: Message[], reply: () => Promise<ChatResult>, reason: 'manual' | 'soft' | 'hard' | 'overflow' = 'manual', expose?: (s: Session) => void) {
  const root = makeRepo(fixtureFiles('js-add'));
  const dir = join(root, '.anu', 'runs', 'r1');
  const asks: ChatRequest[] = [];
  const llm: LLM = {
    async chat(req) {
      asks.push(structuredClone(req));
      return reply();
    },
  };
  const deps: AgentDeps = {
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger: new Ledger(join(dir, 'ledger.jsonl')),
    wallMs: 120_000,
    includeGlobal: false,
    window,
    sessionPath: join(dir, 'session.jsonl'),
  };
  const base = snapshotBaseline(root);
  const session = new Session(deps.sessionPath);
  session.start({ task: 'Fix add in math.js', model: deps.profile.model, base, window }, messages);
  const a = newState(deps, session, 'Fix add in math.js', base);
  expose?.(session);
  await compact(a, reason);
  return { ask: asks[0]!, asks, session, ledger: deps.ledger, state: a };
}

describe('compaction', () => {
  test('the request makes room for the previous note it carries: the conversation, the note and the reply fit the window', async () => {
    // A window the cut-down conversation fits in only while the previous note is left out of the count.
    const { ask } = await compactOnce(8100, compacted(LONG_NOTE, 30_000), async () => NEW_NOTE);
    expect(ask.messages.at(-1)!.content).toContain('previous handover note');
    expect(ask.messages.at(-1)!.content.endsWith(`:\n\n${LONG_NOTE}`)).toBe(true);
    expect(estimateTotalTokens(ask)).toBeLessThanOrEqual(8100);
  });

  test('when the old tool results cannot be cut down far enough for the previous note, the request goes without it and still fits', async () => {
    const { ask } = await compactOnce(6000, compacted(LONG_NOTE, 30_000), async () => NEW_NOTE);
    expect(ask.messages.at(-1)!.content).not.toContain('previous handover note');
    expect(estimateTotalTokens(ask)).toBeLessThanOrEqual(6000);
  });

  test('when the request does not fit either way, the previous note is still carried', async () => {
    const { ask } = await compactOnce(5000, compacted(LONG_NOTE, 30_000), async () => NEW_NOTE);
    expect(ask.messages.at(-1)!.content).toContain('previous handover note');
  });

  test('when the request for a new note is turned away, the previous note stays in the head, marked as old', async () => {
    const { session } = await compactOnce(32_768, compacted(NOTE, 10), async () => {
      throw new ContextOverflowError('too long for the note');
    });
    const text = session.messages[1]!.content;
    expect(text).toContain('not summarized');
    expect(text).toContain(NOTE);
    expect(text).not.toContain('No handover note was written');
  });

  test('the placeholder written when there was no note is not carried forward as one', async () => {
    const { ask } = await compactOnce(32_768, compacted(NO_NOTE, 10), async () => NEW_NOTE);
    expect(ask.messages.at(-1)!.content).not.toContain('previous handover note');
  });

  test('a task that quotes the marker on a line of its own is not read as the note: the last marker in the head is', async () => {
    const task = `Fix the line that starts the note:\n${MARK}It should stay where it is; and then TASK TAIL`;
    const { ask } = await compactOnce(32_768, [sys, head(task, NOTE), asst('1'), tool('1', 'x')], async () => NEW_NOTE);
    const text = ask.messages.at(-1)!.content;
    expect(text).toContain('previous handover note');
    expect(text.endsWith(`:\n\n${NOTE}`)).toBe(true);
    expect(text).not.toContain('TASK TAIL');
  });

  test('a later message that quotes a whole head is not read as the note', async () => {
    const later: Message = { role: 'user', content: `Look at this old head:\n\n${MARK}## Task status\nQUOTED NOTE\n\n${FACTS}\n- Files changed: none` };
    const fresh: Message[] = [sys, { role: 'user', content: 'Fix add in math.js' }, asst('1'), tool('1', 'x'), later];
    const { ask } = await compactOnce(32_768, fresh, async () => NEW_NOTE);
    expect(ask.messages.at(-1)!.content).not.toContain('previous handover note');
    expect(ask.messages.at(-1)!.content).not.toContain('QUOTED NOTE');
  });

  test('an over-long automatic summary is rejected, the conversation kept, and the block remembered', async () => {
    const messages = compacted(NOTE, 10);
    const hugeNote: ChatResult = { content: FACT.repeat(400), toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    const { session, ledger, state } = await compactOnce(32_768, messages, async () => hugeNote, 'soft');
    expect(session.messages).toEqual(messages);
    expect(session.compactions).toBe(0);
    expect(state.compactBlocked).toBe(true);
    expect(ledger.ofType('compact_failed').filter((r) => r.reason === 'oversize').length).toBe(1);
    expect(ledger.ofType('compact_skipped').length).toBe(0);
  });

  test('a blocked automatic compaction is retried after the conversation grows materially', async () => {
    const messages = compacted(NOTE, 10);
    let reply: ChatResult = { content: FACT.repeat(400), toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    const { session, ledger, state } = await compactOnce(32_768, messages, async () => reply, 'soft');
    expect(state.compactBlocked).toBe(true);
    expect(ledger.ofType('compact_failed').filter((r) => r.reason === 'oversize').length).toBe(1);
    reply = NEW_NOTE;
    session.messages.push({ role: 'user', content: 'x'.repeat(120_000) });
    await maybeCompact(state, 'soft', estimateTurnRequest(state, {}));
    // The second attempt pays for a summary again; with the grown conversation it now shrinks and lands.
    expect(session.compactions).toBe(1);
    expect(state.compactBlocked).toBe(false);
  });

  test('an automatic compaction whose replacement would not shrink the conversation is skipped and remembered', async () => {
    const messages = compacted(NOTE, 10);
    // Under the note cap, so it reaches the shrinking check — and the rebuilt head is still no smaller.
    const bloatedNote: ChatResult = { content: FACT.repeat(100), toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    const { session, ledger } = await compactOnce(32_768, messages, async () => bloatedNote, 'soft');
    expect(session.messages).toEqual(messages);
    expect(session.compactions).toBe(0);
    expect(ledger.ofType('compact_skipped').length).toBe(1);
  });

  test('a previous note too long to carry whole is cut in the middle, so its next steps stay', async () => {
    const long = `## Task status\nadd() subtracts.\n## What I learned\n${FACT.repeat(200)}## Next steps\nEdit math.js line 2.`;
    const { ask } = await compactOnce(32_768, compacted(long, 10), async () => NEW_NOTE);
    const text = ask.messages.at(-1)!.content;
    expect(text).toContain('## Task status\nadd() subtracts.');
    expect(text.endsWith('## Next steps\nEdit math.js line 2.')).toBe(true);
    expect(text).toContain('was cut here');
    const carried = text.slice(text.indexOf('drop what is done:\n\n') + 'drop what is done:\n\n'.length);
    expect(carried.length).toBeLessThan(8200);
  });

  test('several complete turns are kept verbatim after the note, not only the last one', async () => {
    const msgs: Message[] = [
      sys,
      { role: 'user', content: 'Fix add in math.js' },
      asst('1'),
      tool('1', 'first-result'),
      asst('2'),
      tool('2', 'second-result'),
      asst('3'),
      tool('3', 'third-result'),
    ];
    const { session } = await compactOnce(32_768, msgs, async () => NEW_NOTE);
    const kept = session.messages.map((m) => m.content);
    expect(kept).toContain('first-result');
    expect(kept).toContain('second-result');
    expect(kept).toContain('third-result');
  });

  test('a dangling reply at the end is not kept verbatim', async () => {
    const msgs: Message[] = [
      sys,
      { role: 'user', content: 'Fix add in math.js' },
      asst('1'),
      tool('1', 'first-result'),
      asst('2'),
    ];
    const { session } = await compactOnce(32_768, msgs, async () => NEW_NOTE);
    expect(session.messages.map((m) => m.content)).not.toContain('first-result');
    expect(session.messages).toHaveLength(2);
  });

  const toolCalling: ChatResult = { content: 'partial note', toolCalls: [{ id: 'x', name: 'read', args: { path: 'a' } }], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
  const blank: ChatResult = { content: '   ', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };

  test('a summary reply that tries to call a tool is asked for again without tools, then rejected if it still does: the conversation is kept', async () => {
    const messages = compacted(NOTE, 10);
    const { asks, session, ledger } = await compactOnce(32_768, messages, async () => toolCalling);
    expect(asks.length).toBe(2);
    expect(asks[0]!.tools?.length).toBeGreaterThan(0);
    expect(asks[1]!.tools).toBeUndefined();
    // A manual compaction whose note cannot be written discards nothing: the original head, previous note
    // included, is still exactly the conversation the next step would have continued from.
    expect(session.messages).toEqual(messages);
    expect(session.compactions).toBe(0);
    const failed = ledger.ofType('compact_failed').filter((r) => r.reason === 'tool_calls');
    expect(failed.map((r) => r.retried)).toEqual([true, undefined]);
    expect(ledger.ofType('compact_start').length).toBe(1);
  });

  test('asked again without tools, the reply is a note and the conversation is compacted onto it', async () => {
    const messages = compacted(NOTE, 10);
    const replies = [toolCalling, NEW_NOTE];
    const { asks, session } = await compactOnce(32_768, messages, async () => replies.shift()!);
    expect(asks.length).toBe(2);
    expect(asks[1]!.tools).toBeUndefined();
    expect(asks[1]!.messages).toEqual(asks[0]!.messages);
    expect(session.compactions).toBe(1);
    expect(session.messages[1]!.content).toContain('new note');
  });

  test('an automatic compaction whose note cannot be written, with tools or without, is remembered so it is not retried every turn', async () => {
    let calls = 0;
    const { state, ledger } = await compactOnce(32_768, compacted(NOTE, 10), async () => {
      calls++;
      return toolCalling;
    }, 'soft');
    expect(calls).toBe(2);
    expect(state.compactBlocked).toBe(true);
    await maybeCompact(state, 'soft', estimateTurnRequest(state, {}));
    await maybeCompact(state, 'hard', estimateTurnRequest(state, {}));
    expect(calls).toBe(2);
    expect(ledger.ofType('compact_start').length).toBe(1);
  });

  test('a manual compaction whose note cannot be written is not remembered: the person may ask again', async () => {
    const { state } = await compactOnce(32_768, compacted(NOTE, 10), async () => toolCalling);
    expect(state.compactBlocked).toBe(false);
  });

  test('an empty summary reply is handled the same way', async () => {
    const messages = compacted(NOTE, 10);
    const { asks, session, ledger } = await compactOnce(32_768, messages, async () => blank);
    expect(asks.length).toBe(2);
    expect(asks[1]!.tools).toBeUndefined();
    expect(session.messages).toEqual(messages);
    expect(session.compactions).toBe(0);
    expect(ledger.ofType('compact_failed').filter((r) => r.reason === 'empty').map((r) => r.retried)).toEqual([true, undefined]);
  });

  test('an overflow compaction still falls back to the previous note when no summary can be written', async () => {
    const { session, ledger } = await compactOnce(32_768, compacted(NOTE, 10), async () => ({
      content: 'partial note',
      toolCalls: [{ id: 'x', name: 'read', args: { path: 'a' } }],
      parseFailures: 0,
      usage: { prompt: 0, completion: 5 },
    }), 'overflow');
    const text = session.messages[1]!.content;
    expect(text).toContain('not summarized');
    expect(text).toContain(NOTE);
    expect(text).not.toContain('partial note');
    expect(session.compactions).toBe(1);
    // Both requests for the note were refused: the first is recorded as retried, the second as the failure.
    expect(ledger.ofType('compact_failed').length).toBe(2);
  });

  test('a cut inside the current turn summarizes the older history and the turn prefix separately', async () => {
    const msgs: Message[] = [
      sys,
      { role: 'user', content: 'Fix add in math.js' },
      asst('1'),
      tool('1', 'old-result'),
      { role: 'user', content: 'current request' },
      asst('2'),
      tool('2', 'p'.repeat(5000)),
      asst('3'),
      tool('3', 'tail-result'),
    ];
    let call = 0;
    const notes = ['## Task status\nrolling note', '## Original request\ncurrent request, half done'];
    const { asks, session } = await compactOnce(6000, msgs, async () => {
      const content = notes[call++]!;
      return { content, toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    });
    expect(asks.length).toBe(2);
    expect(String(asks[0]!.messages.at(-1)!.content)).toContain('Your context is nearly full');
    expect(String(asks[1]!.messages.at(-1)!.content)).toContain('Summarize the beginning of the current user task');
    expect(asks[1]!.messages.some((m) => m.content.includes('current request'))).toBe(true);
    const text = session.messages[1]!.content;
    expect(text).toContain('rolling note');
    expect(text).toContain('## Current task (early messages)');
    expect(text).toContain('current request, half done');
    // The retained tail is still verbatim, and the long result the prefix summary read was truncated for it.
    expect(session.messages.map((m) => m.content)).toContain('tail-result');
    expect(String(asks[1]!.messages.find((m) => m.role === 'tool')!.content)).toContain('more characters truncated');
  });

  test('an edit made while the summary request runs wins over the note written about the old text', async () => {
    const messages = compacted(NOTE, 10);
    let live: Session | undefined;
    const { session, ledger } = await compactOnce(32_768, messages, async () => {
      live!.push({ role: 'user', content: 'typed while summarizing' });
      return NEW_NOTE;
    }, 'manual', (s) => { live = s; });
    expect(session.compactions).toBe(0);
    expect(session.messages.at(-1)!.content).toBe('typed while summarizing');
    expect(ledger.ofType('compact_failed').filter((r) => r.reason === 'stale').length).toBe(1);
  });

  test('harness facts list files read in this run, most recent last and capped', async () => {
    const { state, ledger } = await compactOnce(32_768, compacted(NOTE, 10), async () => NEW_NOTE);
    for (let i = 0; i < 10; i++) {
      ledger.append('tool_call', { name: 'read', path: `f${i}.ts`, args: { path: `f${i}.ts` }, ok: i !== 3 });
    }
    ledger.append('tool_call', { name: 'read', path: 'f9.ts', args: { path: 'f9.ts' }, ok: true });
    const facts = harnessFacts(state);
    expect(facts).toContain('- Files read: f1.ts, f2.ts, f4.ts, f5.ts, f6.ts, f7.ts, f8.ts, f9.ts');
    expect(facts).not.toContain('f0.ts');
    expect(facts).not.toContain('f3.ts');
  });

  test('the note budget grows with the window instead of stopping at a fixed size', async () => {
    const { ask } = await compactOnce(200_000, compacted(NOTE, 10), async () => NEW_NOTE);
    expect(ask.maxTokens).toBe(8000);
  });

  test('when part of the conversation is covered only by the note, the head says so and names the transcript', async () => {
    const { session } = await compactOnce(6000, compacted(LONG_NOTE, 30_000), async () => NEW_NOTE);
    const text = session.messages[1]!.content;
    expect(text).toContain('covered only by the handover note above');
    expect(text).toContain('.anu/runs/r1/session.jsonl');
  });
});
