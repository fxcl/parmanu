import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import { isTrusted } from '../../src/config/trust';
import type { Resources } from '../../src/resources/load';
import { ChatRuntime } from '../../src/runtime/chat';
import { App } from '../../src/tui/app';
import { FakeLLM, say } from '../helpers/fake-llm';
import { FakeTerminal } from '../helpers/fake-term';
import { fixtureFiles, makeRepo } from '../helpers/repo';

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

const RES: Resources = {
  skills: [{ name: 'tidy', description: 'Tidy the code', path: '/x/tidy/SKILL.md', body: 'Remove dead code.' }],
  prompts: [{ name: 'review', description: 'Review a file', argumentHint: '<file>', path: '/x/review.md', body: 'Review $1 carefully.' }],
  contextFiles: true,
  warnings: [],
  untrusted: [],
};

function setup(fake: FakeLLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-appres-')) };
  const rt = new ChatRuntime({
    root,
    env,
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => fake,
    resources: RES,
  });
  const term = new FakeTerminal(100, 30);
  const app = new App(rt, term, {
    root,
    version: '0.1.0',
    env,
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    history: [],
    saveHistory: () => {},
    listModels: async () => [],
    resources: RES,
  });
  app.start();
  return { app, term, root, env };
}

describe('App resources', () => {
  test('a template expands for the model; the transcript shows what was typed', async () => {
    const fake = new FakeLLM([say('Looks fine.')]);
    const { app, term } = setup(fake);
    term.send('/review math.js\r');
    await until(() => term.text().includes('Looks fine.'));
    expect(term.text()).toContain('> /review math.js');
    expect(fake.requests[0].messages[1].content).toContain('Review math.js carefully.');
    app.quit();
  });

  test('/skill:name sends the skill', async () => {
    const fake = new FakeLLM([say('Tidied.')]);
    const { app, term } = setup(fake);
    term.send('/skill:tidy now\r');
    await until(() => term.text().includes('Tidied.'));
    expect(fake.requests[0].messages[1].content).toContain('Remove dead code.');
    app.quit();
  });

  test('the slash menu lists templates and skills', async () => {
    const { app, term } = setup(new FakeLLM([]));
    term.send('/rev');
    await until(() => term.text().includes('Review a file'));
    term.send('\x15');
    term.send('/skill');
    await until(() => term.text().includes('Tidy the code'));
    app.quit();
  });

  test('/trust trusts the project', async () => {
    const { app, term, root, env } = setup(new FakeLLM([]));
    expect(isTrusted(env, root)).toBe(false);
    term.send('/trust\r');
    await until(() => term.text().includes('Trusted'));
    expect(isTrusted(env, root)).toBe(true);
    app.quit();
  });
});
