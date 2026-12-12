import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { HookTable } from '../../src/ext/hook-config';
import { Hooks } from '../../src/ext/hooks';
import { ExtHost } from '../../src/ext/host';
import type { LLM } from '../../src/llm/types';
import { type ChatEvent, ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM, call, lastUser, say } from '../helpers/fake-llm';
import { hookScript } from '../helpers/hooks';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function runtime(llm: LLM, o: { table?: HookTable; ext?: ExtHost } = {}) {
  const root = makeRepo(fixtureFiles('js-add'));
  const notes: string[] = [];
  const hooks = o.table ? new Hooks(o.table, root, () => 'run', (t) => notes.push(t)) : undefined;
  const rt = new ChatRuntime({
    root,
    env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => llm,
    ...(hooks ? { hooks } : {}),
    ...(o.ext ? { ext: o.ext } : {}),
  });
  const events: ChatEvent[] = [];
  rt.subscribe((e) => events.push(e));
  return { rt, events, notes };
}

const one = (command: string) => [{ matcher: '', hooks: [{ command, timeoutMs: 10_000, source: 'test.json' }] }];

describe('ChatRuntime with hooks and extensions', () => {
  test('an extension tool is offered to the model and runs; agent_end fires after the turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'parmanu-chatext-'));
    const file = join(dir, 'shout.ts');
    writeFileSync(
      file,
      `export const ends = [];
export default function (parmanu) {
  parmanu.registerTool({ name: 'shout', description: 'Upper-cases text.', run: (a) => String(a.text).toUpperCase() });
  parmanu.on('agent_end', (e) => { ends.push(e.summary); });
}`,
    );
    const ext = new ExtHost({ cwd: dir, note: () => {}, send: () => {} });
    await ext.load(file);
    const fake = new FakeLLM([call('shout', { text: 'hi' }), say('it said HI')]);
    const { rt } = runtime(fake, { ext });
    expect((await rt.prompt('shout hi'))?.summary).toBe('it said HI');
    expect(fake.requests[0].tools?.some((t) => t.name === 'shout')).toBe(true);
    expect(fake.requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('HI'))).toBe(true);
    expect((await import(file)).ends).toEqual(['it said HI']);
  });

  test('a UserPromptSubmit block stops the message before the model; it is not a turn', async () => {
    const fake = new FakeLLM([say('never')]);
    const block = hookScript('if (input.prompt.includes("deploy")) { process.stderr.write("no deploys"); process.exit(2); }');
    const { rt, events } = runtime(fake, { table: { UserPromptSubmit: one(block) } });
    const res = await rt.prompt('deploy now');
    expect(res?.status).toBe('stopped');
    expect(fake.requests).toHaveLength(0);
    expect(rt.state().turns).toBe(0);
    expect(res?.summary).toBe('Blocked by a UserPromptSubmit hook: no deploys');
    expect(events.some((e) => e.t === 'user' && e.text === 'deploy now')).toBe(true);
  });

  test('SessionStart and UserPromptSubmit context goes below the message', async () => {
    const fake = new FakeLLM([say('ok')]);
    const start = hookScript('process.stdout.write("source=" + input.source);');
    const ctx = hookScript('process.stdout.write("branch is main");');
    const { rt } = runtime(fake, { table: { SessionStart: one(start), UserPromptSubmit: one(ctx) } });
    await rt.prompt('hello');
    expect(lastUser(fake.requests[0])).toContain('hello\n\nsource=startup\n\nbranch is main');
  });

  test('a Stop hook that blocks sends the agent back once, then lets it stop', async () => {
    const fake = new FakeLLM([say('done early'), say('done for real')]);
    const stop = hookScript('if (!input.stop_hook_active) { process.stderr.write("run the tests first"); process.exit(2); }');
    const { rt, events } = runtime(fake, { table: { Stop: one(stop) } });
    await rt.prompt('fix it');
    while (rt.busy || events.filter((e) => e.t === 'done').length < 2) await Bun.sleep(20);
    expect(events.filter((e) => e.t === 'user').map((e) => (e as { text: string }).text)).toEqual(['fix it', 'run the tests first']);
    expect(rt.state().turns).toBe(2);
  });
});
