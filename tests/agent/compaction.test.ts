import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { compact } from '../../src/agent/compaction';
import { snapshotBaseline } from '../../src/git/git';
import { Ledger } from '../../src/ledger/ledger';
import { ContextOverflowError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import type { ChatRequest, ChatResult, LLM, Message } from '../../src/llm/types';
import { Session, estimate } from '../../src/agent/session';
import { newState } from '../../src/agent/state';
import { estimateTotalTokens } from '../../src/agent/request';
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
async function compactOnce(window: number, messages: Message[], reply: () => Promise<ChatResult>) {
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
  await compact(newState(deps, session, 'Fix add in math.js', base), 'manual');
  return { ask: asks[0]!, session };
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

  test('a previous note too long to carry whole is cut in the middle, so its next steps stay', async () => {
    const long = `## Task status\nadd() subtracts.\n## What I learned\n${FACT.repeat(200)}## Next steps\nEdit math.js line 2.`;
    const { ask } = await compactOnce(32_768, compacted(long, 10), async () => NEW_NOTE);
    const text = ask.messages.at(-1)!.content;
    expect(text).toContain('## Task status\nadd() subtracts.');
    expect(text.endsWith('## Next steps\nEdit math.js line 2.')).toBe(true);
    expect(text).toContain('was cut here');
    const carried = text.slice(text.indexOf('drop what is done:\n\n') + 'drop what is done:\n\n'.length);
    expect(carried.length).toBeLessThan(4200);
  });
});
