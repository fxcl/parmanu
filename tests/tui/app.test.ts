import { describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { ChatResult, LLM } from '../../src/llm/types';
import { ChatRuntime } from '../../src/runtime/chat';
import { HELP } from '../../src/tui/command-defs';
import { App } from '../../src/tui/app';
import type { RunStatus } from '../../src/tui/statusline';
import { call, FakeLLM, say } from '../helpers/fake-llm';
import { FakeTerminal } from '../helpers/fake-term';
import { fixtureFiles, makeRepo } from '../helpers/repo';

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

function setup(llm: LLM, opts: { cols?: number; rows?: number; models?: string[]; env?: Record<string, string>; runStatus?: RunStatus; history?: string[] } = {}) {
  const root = makeRepo(fixtureFiles('js-add'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ...opts.env };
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
  const term = new FakeTerminal(opts.cols ?? 80, opts.rows ?? 24);
  const saved: string[] = [];
  const app = new App(rt, term, {
    root,
    version: '0.1.0',
    env,
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    history: opts.history ?? [],
    saveHistory: (t) => saved.push(t),
    listModels: async () => opts.models ?? [],
    ...(opts.runStatus ? { runStatus: opts.runStatus } : {}),
  });
  app.start();
  return { app, term, rt, saved, root };
}

describe('App', () => {
  test('the receipt banner opens the chat; ANU_QUIET_STARTUP=1 hides it', () => {
    const a = setup(new FakeLLM([]));
    expect(a.term.text()).toContain('│ ▪  ▪ │ parmanu');
    expect(a.term.text()).toContain('fake-model, local');
    a.app.quit();
    const b = setup(new FakeLLM([]), { env: { ANU_QUIET_STARTUP: '1' } });
    expect(b.term.text()).not.toContain('▪  ▪');
    expect(b.term.text()).toContain('Type a message');
    b.app.quit();
  });

  test('a typed message is sent; the answer and the footer show', async () => {
    const { app, term, saved } = setup(new FakeLLM([say('The **add** function subtracts.')]));
    expect(term.started).toBe(true);
    expect(term.text()).toContain('parmanu 0.1.0');
    term.send('what does add do?\r');
    await until(() => term.text().includes('The add function subtracts.'));
    expect(term.text()).toContain('> what does add do?');
    await until(() => term.text().includes('fake-model'));
    expect(saved).toEqual(['what does add do?']);
    expect(app.lastAnswer()).toBe('The **add** function subtracts.');
    app.quit();
  });

  test('the footer cost sums the cost stored in the ledger record, not a repricing at current rates', async () => {
    // fake-model has no catalog price, so repricing by tokens reads $0; the server-reported cost stored
    // in the llm record at write time is what the footer must show.
    const llm = new FakeLLM([{ content: 'priced reply', usage: { prompt: 10, completion: 5, cost: 12.34 } }]);
    const { app, term } = setup(llm, { cols: 200 });
    term.send('hello?\r');
    await until(() => term.text().includes('priced reply'));
    await until(() => term.text().includes('$12.34'));
    app.quit();
  });

  test("escapes and styles in the model's reply and in a tool's arguments never reach the terminal; the text does", async () => {
    const { app, term } = setup(
      new FakeLLM([
        call('read', { path: 'a.ts\x1b[2J' }),
        say('before\x1b[2J\x1b]52;c;aGVsbG8=\x07\x1b[38;2;1;2;3mred\x1b[0m after'),
      ]),
    );
    term.send('go\r');
    await until(() => term.text().includes('a.ts') && term.text().includes('beforered after'));
    expect(term.written).not.toContain('aGVsbG8=');
    expect(term.written).not.toContain('\x1b[38;2;1;2;3m');
    expect(app.lastAnswer()).toBe('beforered after');
    app.quit();
  });

  test('a turn that ran for 30 seconds or more rings the bell when it ends; a short one and ANU_BELL=0 stay silent', async () => {
    // The clock jumps ahead inside the reply, so waiting is counted in ticks, not with Date.now.
    const settle = async (cond: () => boolean) => {
      for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(5);
    };
    const late = () => {
      setSystemTime(new Date(Date.now() + 31_000));
      return say('done at last');
    };
    try {
      const long = setup(new FakeLLM([late]));
      long.term.send('go\r');
      await settle(() => long.term.text().includes('done at last'));
      await Bun.sleep(50);
      expect(long.term.text()).toContain('done at last');
      expect(long.term.written).toContain('\x07');
      long.app.quit();

      const short = setup(new FakeLLM([say('quick')]));
      short.term.send('go\r');
      await settle(() => short.term.text().includes('quick'));
      await Bun.sleep(50);
      expect(short.term.text()).toContain('quick');
      expect(short.term.written).not.toContain('\x07');
      short.app.quit();

      const quiet = setup(new FakeLLM([late]), { env: { ANU_BELL: '0' } });
      quiet.term.send('go\r');
      await settle(() => quiet.term.text().includes('done at last'));
      await Bun.sleep(50);
      expect(quiet.term.text()).toContain('done at last');
      expect(quiet.term.written).not.toContain('\x07');
      quiet.app.quit();
    } finally {
      setSystemTime();
    }
  });

  test('Ctrl+F finds a line of the conversation, however far it has scrolled away, and shows it', async () => {
    const reply = ['the needle is here', ...Array.from({ length: 40 }, (_, i) => `filler ${i}`)].join('\n\n');
    const { app, term } = setup(new FakeLLM([say(reply)]));
    term.send('go\r');
    await until(() => term.text().includes('filler 39'));
    expect(term.text()).not.toContain('needle');
    term.send('\x06');
    await until(() => term.text().includes('Find in the conversation'));
    term.send('needle');
    await until(() => term.text().includes('filter: needle'));
    term.send('\r');
    await until(() => !term.text().includes('Find in the conversation'));
    expect(term.text()).toContain('the needle is here');
    app.quit();
  });

  test('Ctrl+F during a running turn still shows the line when the conversation has grown since the dialog opened', async () => {
    const fillers = Array.from({ length: 40 }, (_, i) => `filler ${i}`);
    const reply = (content: string): ChatResult => ({ content, toolCalls: [], parseFailures: 0, usage: { prompt: 10, completion: 5 } });
    let release!: (r: ChatResult) => void;
    let calls = 0;
    // The second reply waits until the test lets it go.
    const llm: LLM = {
      chat: () => (++calls === 1 ? Promise.resolve(reply(['the needle is here', ...fillers].join('\n\n'))) : new Promise<ChatResult>((resolve) => (release = resolve))),
    };
    const { app, term, rt } = setup(llm);
    term.send('go\r');
    await until(() => term.text().includes('filler 39'));
    term.send('more\r');
    await until(() => rt.busy);
    term.send('\x06');
    await until(() => term.text().includes('Find in the conversation'));
    term.send('needle');
    await until(() => term.text().includes('filter: needle'));
    release(reply(Array.from({ length: 30 }, (_, i) => `later ${i}`).join('\n\n')));
    await until(() => term.text().includes('later 29'));
    // The dialog still lists the match; the transcript above it has scrolled it away.
    expect(term.text().split('╭─ Find')[0]).not.toContain('the needle is here');
    term.send('\r');
    await until(() => !term.text().includes('Find in the conversation'));
    expect(term.text()).toContain('the needle is here');
    app.quit();
  });

  test('Ctrl+F with nothing matching leaves the conversation where it was; Esc closes it', async () => {
    const { app, term } = setup(new FakeLLM([say('only this')]));
    term.send('go\r');
    await until(() => term.text().includes('only this'));
    term.send('\x06');
    await until(() => term.text().includes('Find in the conversation'));
    term.send('zzz');
    await until(() => term.text().includes('no match'));
    term.send('\r');
    await Bun.sleep(50);
    expect(term.text()).toContain('Find in the conversation');
    term.send('\x1b');
    await until(() => !term.text().includes('Find in the conversation'));
    expect(term.text()).toContain('only this');
    app.quit();
  });

  test('Ctrl+R searches the messages sent in this project, newest first, and puts the chosen one in the box', async () => {
    const { app, term } = setup(new FakeLLM([]), { history: ['add the tests', 'fix the build\non a second line', 'add docs'] });
    term.send('half typed');
    term.send('\x12');
    await until(() => term.text().includes('Messages sent before'));
    expect(term.text()).toContain('fix the build on a second line');
    term.send('add');
    await until(() => term.text().includes('filter: add'));
    term.send('\r');
    await until(() => app.editor.value() === 'add docs');
    expect(app.editor.value()).toBe('add docs');
    app.quit();
  });

  test('typing a slash opens the command menu; Enter on it runs the command', async () => {
    const { app, term } = setup(new FakeLLM([]));
    term.send('/he');
    await until(() => term.text().includes('/help  commands and keys'));
    term.send('\r');
    // The screen shows the end of the help, which is longer than the screen.
    await until(() => term.text().includes(HELP.split('\n').at(-1)!));
    app.quit();
  });

  test('Esc stops a running turn; the screen says it stopped', async () => {
    let calls = 0;
    const llm: LLM = {
      chat: (req) => {
        calls++;
        return new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
      },
    };
    const { app, term, rt } = setup(llm);
    term.send('long job\r');
    await until(() => calls > 0 && rt.busy);
    await until(() => term.text().includes('Esc to stop'));
    term.send('\x1b');
    await until(() => term.text().includes('stopped: Interrupted.'));
    expect(rt.busy).toBe(false);
    app.quit();
  });

  test('Esc Esc on an empty box opens /rewind', async () => {
    const { app, term } = setup(new FakeLLM([say('done')]));
    term.send('first job\r');
    await until(() => term.text().includes('done'));
    term.send('\x1b');
    await Bun.sleep(60);
    expect(term.text()).not.toContain('Rewind to before which message?');
    term.send('\x1b');
    await until(() => term.text().includes('Rewind to before which message?'));
    expect(term.text()).toContain('1) first job');
    app.quit();
  });

  test('# text asks where to remember it and is not sent to the model', async () => {
    const fake = new FakeLLM([]);
    const { app, term, root } = setup(fake);
    void app.send('# the tests run with bun test');
    await until(() => term.text().includes('Remember: the tests run with bun test'));
    term.send('1');
    await until(() => existsSync(join(root, 'AGENTS.md')));
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('- the tests run with bun test\n');
    expect(fake.requests).toHaveLength(0);
    app.quit();
  });

  test('ANU_STATUS_LINE: the command output replaces the footer right side', async () => {
    const { app, term } = setup(new FakeLLM([]), {
      env: { ANU_STATUS_LINE: 'my-status' },
      runStatus: async (cmd, stdin) => `${cmd}: ${JSON.parse(stdin).model} on ${JSON.parse(stdin).session_id.length > 0 ? 'a run' : '?'}`,
    });
    await until(() => term.text().includes('my-status: fake-model on a run'));
    expect(term.text()).not.toContain('↑0 ↓0');
    app.quit();
  });

  test('/model picks from a dialog; digits choose', async () => {
    const { app, term, rt } = setup(new FakeLLM([]), { models: ['fake-model', 'other-model'] });
    term.send('/model\r');
    await until(() => term.text().includes('2) other-model'));
    term.send('2');
    await until(() => term.text().includes('Model: other-model'));
    expect(rt.state().model).toBe('other-model');
    app.quit();
  });

  test('Ctrl+C twice on an empty box quits and restores the terminal; Ctrl+D quits too', async () => {
    const a = setup(new FakeLLM([]));
    a.term.send('abc\x03');
    await until(() => !a.term.text().includes('abc'));
    a.term.send('\x03');
    await until(() => a.term.text().includes('Press Ctrl+C again to quit.'));
    a.term.send('\x03');
    await a.app.closed;
    expect(a.term.started).toBe(false);
    const b = setup(new FakeLLM([]));
    b.term.send('\x04');
    await b.app.closed;
  });

  test('a resize redraws at the new width; PgUp scrolls back', async () => {
    const { app, term } = setup(new FakeLLM([]), { cols: 60, rows: 12 });
    term.send('/help\r');
    await until(() => term.text().includes('PgUp/PgDn'));
    term.send('\x1b[5~');
    await until(() => term.text().includes('more lines (PgDn)'));
    term.resize(100, 30);
    await until(() => term.screen().length === 30 && term.text().includes('Keys:'));
    app.quit();
  });
});
