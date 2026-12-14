import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { ChatRequest, ChatResult, LLM } from '../../src/llm/types';
import type { Resources } from '../../src/resources/load';
import { ChatRuntime } from '../../src/runtime/chat';
import { App, type AppOptions } from '../../src/tui/app';
import { keybindingsPath } from '../../src/tui/keybindings';
import { setPalette } from '../../src/tui/style';
import { LIGHT } from '../../src/tui/theme';
import { call, lastUser, say } from '../helpers/fake-llm';
import { FakeTerminal } from '../helpers/fake-term';
import { fixtureFiles, makeRepo } from '../helpers/repo';

afterEach(() => setPalette(LIGHT));

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

/** Scripted replies; the first request waits for release() (or the turn's abort), so a test can type meanwhile. */
function gated(turns: Partial<ChatResult>[]) {
  const requests: ChatRequest[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const llm: LLM = {
    async chat(req) {
      const { signal, ...rest } = req;
      requests.push(structuredClone(rest));
      if (requests.length === 1) {
        await new Promise<void>((resolve, reject) => {
          void gate.then(resolve);
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      const t = turns.shift();
      if (!t) throw new Error(`no scripted reply for request ${requests.length}`);
      return { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 10, completion: 5 }, ...t };
    },
  };
  return { llm, requests, release: () => open() };
}

function setup(llm: LLM, opts: { env?: Record<string, string>; app?: Partial<AppOptions> } = {}) {
  const root = makeRepo(fixtureFiles('js-add'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-appq-')), ...opts.env };
  const rt = new ChatRuntime({
    root,
    env,
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => llm,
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
    ...opts.app,
  });
  return { app, term, rt, env };
}

describe('App: messages typed while a turn runs', () => {
  test('Enter steers: the message shows as queued and reaches the model after the step', async () => {
    const g = gated([call('read', { path: 'math.js' }), say('done')]);
    const { app, term, rt } = setup(g.llm);
    app.start();
    term.send('fix add\r');
    await until(() => rt.busy && g.requests.length === 1);
    term.send('use a loop\r');
    await until(() => term.text().includes('steer: use a loop'));
    expect(term.text()).toContain('Enter steers');
    g.release();
    await until(() => !rt.busy && term.text().includes('done'));
    expect(lastUser(g.requests[1]!)).toBe('use a loop');
    expect(term.text()).toContain('> use a loop');
    expect(term.text()).not.toContain('steer: use a loop');
    app.quit();
  });

  test('Alt+Enter queues a follow-up that is sent when the turn ends', async () => {
    const g = gated([say('first'), say('second')]);
    const { app, term, rt } = setup(g.llm);
    app.start();
    term.send('hi\r');
    await until(() => rt.busy && g.requests.length === 1);
    term.send('next');
    term.send('\x1b\r');
    await until(() => term.text().includes('after this turn: next'));
    expect(app.editor.isEmpty()).toBe(true);
    g.release();
    await until(() => g.requests.length === 2 && !rt.busy && term.text().includes('second'));
    expect(lastUser(g.requests[1]!)).toBe('next');
    app.quit();
  });

  test('idle, Alt+Enter is a new line in the box', async () => {
    const g = gated([]);
    const { app, term } = setup(g.llm);
    app.start();
    term.send('a');
    term.send('\x1b\r');
    term.send('b');
    await until(() => app.editor.value() === 'a\nb');
    expect(g.requests.length).toBe(0);
    app.quit();
  });

  test('Esc stops the turn and puts the queued messages back in the box', async () => {
    const g = gated([]);
    const { app, term, rt } = setup(g.llm);
    app.start();
    term.send('long job\r');
    await until(() => rt.busy && g.requests.length === 1);
    term.send('one\r');
    term.send('two');
    term.send('\x1b\r');
    await until(() => term.text().includes('after this turn: two'));
    term.send('\x1b');
    await until(() => term.text().includes('stopped: Interrupted.'));
    expect(app.editor.value()).toBe('one\ntwo');
    expect(rt.queued()).toEqual({ steer: [], followUp: [] });
    await Bun.sleep(50);
    expect(g.requests.length).toBe(1);
    app.quit();
  });
});

describe('App: !commands, copy, external editor', () => {
  test('!cmd shows the output and sends it with the next message', async () => {
    const g = gated([say('ok')]);
    g.release();
    const { app, term } = setup(g.llm);
    app.start();
    term.send('!echo hello-from-shell\r');
    await until(() => term.text().split('\n').some((l) => l.trim() === 'hello-from-shell'));
    term.send('what did it say?\r');
    await until(() => g.requests.length === 1);
    // The first message of a session goes in the agent's # Task block.
    expect(lastUser(g.requests[0]!)).toStartWith('# Task\n$ echo hello-from-shell\nhello-from-shell\n\nwhat did it say?\n');
    app.quit();
  });

  test('!!cmd only shows the output', async () => {
    const g = gated([say('ok')]);
    g.release();
    const { app, term } = setup(g.llm);
    app.start();
    term.send('!!echo quiet-one\r');
    await until(() => term.text().includes('$ echo quiet-one'));
    await until(() => term.text().split('\n').some((l) => l.trim() === 'quiet-one'));
    term.send('next\r');
    await until(() => g.requests.length === 1);
    expect(lastUser(g.requests[0]!)).toStartWith('# Task\nnext\n');
    app.quit();
  });

  test('Ctrl+X copies the last answer through the terminal over ssh', async () => {
    const g = gated([say('copy me')]);
    g.release();
    const { app, term } = setup(g.llm);
    // Over ssh only the terminal is used, which makes this assertion independent of pbcopy being installed.
    const ssh = process.env.SSH_CONNECTION;
    process.env.SSH_CONNECTION = 'test-host';
    try {
      app.start();
      term.send('\x18');
      await until(() => term.text().includes('Nothing to copy yet.'));
      term.send('hi\r');
      await until(() => term.text().includes('copy me'));
      term.send('\x18');
      await until(() => term.text().includes('Copied the last answer'));
      expect(term.written).toContain(`\x1b]52;c;${Buffer.from('copy me').toString('base64')}\x07`);
    } finally {
      if (ssh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = ssh;
      app.quit();
    }
  });

  test('Ctrl+G puts what the external editor saved in the box; a failed editor leaves it', async () => {
    const seen: string[] = [];
    let reply: string | null = 'draft, edited\nsecond line';
    const g = gated([]);
    const { app, term } = setup(g.llm, {
      app: {
        editExternal: async (t) => {
          seen.push(t);
          return reply;
        },
      },
    });
    app.start();
    term.send('draft');
    term.send('\x07');
    await until(() => app.editor.value() === 'draft, edited\nsecond line');
    expect(seen).toEqual(['draft']);
    reply = null;
    term.send('\x07');
    await until(() => term.text().includes('the message is unchanged'));
    expect(app.editor.value()).toBe('draft, edited\nsecond line');
    app.quit();
  });
});

describe('App: keybindings and /reload', () => {
  test('keybindings.json moves an action to another key; bad entries warn at start', async () => {
    const home = mkdtempSync(join(tmpdir(), 'parmanu-appq-'));
    writeFileSync(keybindingsPath({ ANU_HOME: home }), JSON.stringify({ 'parmanu.copy': 'ctrl+y', 'parmanu.nope': 'ctrl+k' }));
    const g = gated([]);
    const { app, term } = setup(g.llm, { env: { ANU_HOME: home } });
    app.start();
    await until(() => term.text().includes('parmanu.nope'));
    term.send('\x19');
    await until(() => term.text().includes('Nothing to copy yet.'));
    app.quit();
  });

  test('/reload reads keybindings, theme and resources again', async () => {
    const g = gated([]);
    let reads = 0;
    const resources: Resources = { skills: [], prompts: [], contextFiles: true, warnings: ['a resource warning'], untrusted: [] };
    const { app, term, env } = setup(g.llm, {
      env: { ANU_THEME: 'nope' },
      app: {
        reloadResources: () => {
          reads++;
          return resources;
        },
      },
    });
    app.start();
    writeFileSync(keybindingsPath(env), JSON.stringify({ 'parmanu.copy': 'ctrl+y' }));
    term.send('/reload\r');
    await until(() => term.text().includes('Reloaded keybindings, theme, skills and prompts.'));
    expect(reads).toBe(1);
    expect(term.text()).toContain('theme nope: no file');
    expect(term.text()).toContain('a resource warning');
    term.send('\x19');
    await until(() => term.text().includes('Nothing to copy yet.'));
    app.quit();
  });

  test('/reload while a turn runs says to wait', async () => {
    const g = gated([]);
    const { app, term, rt } = setup(g.llm);
    app.start();
    term.send('long job\r');
    await until(() => rt.busy);
    term.send('/reload\r');
    await until(() => term.text().includes('A turn is running: /reload when it ends.'));
    app.quit();
  });
});
