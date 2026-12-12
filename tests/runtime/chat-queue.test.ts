import { describe, expect, test } from 'bun:test';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { Resources } from '../../src/resources/load';
import { type ChatEvent, ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM, call, lastUser, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function runtime(fake: FakeLLM, resources?: Resources) {
  const rt = new ChatRuntime({
    root: makeRepo(fixtureFiles('js-add')),
    env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => fake,
    resources,
  });
  const events: ChatEvent[] = [];
  rt.subscribe((e) => events.push(e));
  return { rt, events };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

const users = (events: ChatEvent[]) => events.flatMap((e) => (e.t === 'user' ? [e.text] : []));

describe('ChatRuntime queue', () => {
  test('steering typed during a step reaches the model before its next request', async () => {
    let rt!: ChatRuntime;
    const fake = new FakeLLM([
      () => {
        rt.steer('use a loop instead');
        return call('read', { path: 'math.js' });
      },
      say('done'),
    ]);
    const r = runtime(fake);
    rt = r.rt;
    await rt.prompt('fix add');
    expect(lastUser(fake.requests[1])).toBe('use a loop instead');
    expect(users(r.events)).toEqual(['fix add', 'use a loop instead']);
    expect(rt.queued()).toEqual({ steer: [], followUp: [] });
    expect(fake.remaining).toBe(0);
  });

  test('a follow-up waits for the turn to end, then goes as the next message', async () => {
    let rt!: ChatRuntime;
    const fake = new FakeLLM([
      () => {
        rt.followUp('now add tests');
        expect(rt.queued()).toEqual({ steer: [], followUp: ['now add tests'] });
        return say('fixed');
      },
      say('tests added'),
    ]);
    const r = runtime(fake);
    rt = r.rt;
    await rt.prompt('fix add');
    await until(() => r.events.filter((e) => e.t === 'done').length === 2);
    expect(users(r.events)).toEqual(['fix add', 'now add tests']);
    expect(lastUser(fake.requests[1])).toContain('now add tests');
    expect(r.events.some((e) => e.t === 'queue' && e.followUp[0] === 'now add tests')).toBe(true);
  });

  test('steering the agent never read is sent after the turn, with the follow-ups', async () => {
    let rt!: ChatRuntime;
    const fake = new FakeLLM([
      () => {
        rt.steer('one');
        rt.followUp('two');
        return say('answer');
      },
      say('again'),
    ]);
    const r = runtime(fake);
    rt = r.rt;
    await rt.prompt('hi');
    await until(() => r.events.filter((e) => e.t === 'done').length === 2);
    expect(users(r.events)).toEqual(['hi', 'one\n\ntwo']);
  });

  test('clearQueue empties the queue and returns its messages, steering first', async () => {
    let rt!: ChatRuntime;
    let cleared: string[] = [];
    const fake = new FakeLLM([
      () => {
        rt.followUp('later');
        rt.steer('now');
        cleared = rt.clearQueue();
        return say('ok');
      },
    ]);
    const r = runtime(fake);
    rt = r.rt;
    await rt.prompt('hi');
    expect(cleared).toEqual(['now', 'later']);
    expect(rt.queued()).toEqual({ steer: [], followUp: [] });
    expect(rt.busy).toBe(false);
  });

  test('idle, steer and followUp send at once', async () => {
    const fake = new FakeLLM([say('a'), say('b')]);
    const r = runtime(fake);
    r.rt.steer('first');
    await until(() => r.events.some((e) => e.t === 'done'));
    await until(() => !r.rt.busy);
    r.rt.followUp('second');
    await until(() => r.events.filter((e) => e.t === 'done').length === 2);
    expect(users(r.events)).toEqual(['first', 'second']);
  });

  test('remember puts text in front of the next message', async () => {
    const fake = new FakeLLM([say('ok')]);
    const { rt } = runtime(fake);
    rt.remember('$ ls\nmath.js');
    await rt.prompt('what is here?');
    expect(lastUser(fake.requests[0])).toContain('$ ls\nmath.js\n\nwhat is here?');
  });

  test('setResources: the next message is built with the new resources; not while a turn runs', async () => {
    const fake = new FakeLLM([say('one'), say('two')]);
    const { rt } = runtime(fake);
    await rt.prompt('hi');
    expect(fake.requests[0].tools!.map((t) => t.name)).not.toContain('docs');
    rt.setResources({ skills: [], prompts: [], contextFiles: true, warnings: [], untrusted: [] });
    await rt.prompt('again');
    expect(fake.requests[1].tools!.map((t) => t.name)).toContain('docs');
  });
});
