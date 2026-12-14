import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import { ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM } from '../helpers/fake-llm';
import { makeRepo } from '../helpers/repo';

function runtime(fake: FakeLLM, root: string) {
  return new ChatRuntime({
    root,
    env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => fake,
  });
}

test('a prompt marks its turn and the pre-turn checkpoint lands in the background, holding the contents from the mark tick', async () => {
  const root = makeRepo({ 'a.txt': 'a0\n' });
  writeFileSync(join(root, 'a.txt'), 'a1\n');
  // The model writes after the mark (a fast reply, a background shell): that write must not enter the
  // pre-turn checkpoint, which was captured in the tick the message was marked.
  const fake = new FakeLLM([
    () => {
      writeFileSync(join(root, 'a.txt'), 'a2-after-mark\n');
      return { content: 'hi' };
    },
  ]);
  const rt = runtime(fake, root);
  await rt.prompt('fix it');

  const turns = rt.turnList();
  expect(turns).toHaveLength(1);
  expect(turns[0]!.text).toBe('fix it');
  expect(turns[0]!.cp).toBeDefined();
  const runDir = join(root, '.anu', 'runs', readdirSync(join(root, '.anu', 'runs'))[0]!);
  const cp = JSON.parse(readFileSync(join(runDir, 'checkpoints', turns[0]!.cp!), 'utf8'));
  expect(cp.base).toBeTruthy();
  expect(cp.files['a.txt']).toBe('a1\n');
});

test('outside a git repo a prompt attempts no snapshot: the turn is marked without a checkpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'parmanu-nogit-'));
  const fake = new FakeLLM([() => ({ content: 'hi' })]);
  const rt = runtime(fake, root);
  await rt.prompt('hi');
  expect(rt.turnList()).toHaveLength(1);
  expect(rt.turnList()[0]!.cp).toBeUndefined();
});
