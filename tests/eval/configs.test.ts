import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentRun, agentCommand, type Config, readOutcome, writeAgentFiles } from '../../src/eval/configs';

function run(config: Config, over: Partial<AgentRun> = {}): AgentRun {
  const runDir = mkdtempSync(join(tmpdir(), 'parmanu-cfg-'));
  return {
    config,
    model: 'qwen-test',
    baseUrl: 'http://localhost:8080/v1',
    apiKey: 'sk-test-123',
    repo: join(runDir, 'repo'),
    runDir,
    promptFile: join(runDir, 'prompt.md'),
    prompt: 'Do it.\nNow.',
    verify: 'docker run x',
    files: ['two_fer.py'],
    wallMin: 10,
    env: { PATH: 'p', ANU_LLAMAFORGE_CONFIG: 'c.json' },
    ...over,
  };
}

test('parmanu runs the CLI headless with the task file', () => {
  const r = run('parmanu-loose');
  const c = agentCommand(r);
  expect(c.argv[0]).toBe(process.execPath);
  expect(c.argv[1]).toEndWith('cli.ts');
  expect(c.argv.slice(2)).toEqual([
    'run', '--loose', '--headless', '--json', '--no-global', '--model', 'qwen-test', '--base-url', 'http://localhost:8080/v1', '--wall-min', '10', '--task-file', r.promptFile,
  ]);
  expect(c.env.ANU_LLAMAFORGE_CONFIG).toBe('c.json');
  expect(agentCommand(run('parmanu')).argv).not.toContain('--loose');
});

test('aider gets the key only through env, and its settings files are written', () => {
  const r = run('aider', { model: 'gemma-4-test' });
  writeAgentFiles(r);
  const c = agentCommand(r);
  expect(c.argv).not.toContain('sk-test-123');
  expect(c.env.OPENAI_API_KEY).toBe('sk-test-123');
  expect(c.env.PYTHONIOENCODING).toBe('utf-8');
  expect(c.env.ANU_LLAMAFORGE_CONFIG).toBeUndefined();
  expect(c.argv).toContain('--no-git');
  expect(c.argv).toContain('--no-detect-urls');
  // aider picks the reply language from the OS locale (English_Germany here gives German) unless told.
  expect(c.argv.join(' ')).toContain('--chat-language English');
  expect(c.argv).toContain('--no-auto-lint');
  expect(c.argv).toContain('--no-suggest-shell-commands');
  expect(c.argv.slice(-3)).toEqual(['--message-file', r.promptFile, 'two_fer.py']);
  const settings = JSON.parse(readFileSync(join(r.runDir, 'aider.model.settings.yml'), 'utf8'));
  expect(settings[0]).toMatchObject({
    name: 'openai/gemma-4-test',
    use_temperature: 0.2,
    extra_params: { max_tokens: 16384, extra_body: { chat_template_kwargs: { enable_thinking: false } } },
  });
  expect(readFileSync(r.promptFile, 'utf8')).toBe('Do it.\nNow.');
  for (const f of readdirSync(r.runDir)) expect(readFileSync(join(r.runDir, f), 'utf8')).not.toContain('sk-test-123');
});

test('opencode reads its config from the run dir and the key from env', () => {
  const r = run('opencode');
  writeAgentFiles(r);
  const c = agentCommand(r);
  expect(c.argv.slice(1)).toEqual(['run', '--model', 'lfrouter/qwen-test', '--format', 'json', 'Do it.\nNow.']);
  expect(c.env.OPENCODE_CONFIG).toBe(join(r.runDir, 'opencode.json'));
  expect(c.env.LFROUTER_API_KEY).toBe('sk-test-123');
  expect(c.env.ANU_LLAMAFORGE_CONFIG).toBeUndefined();
  const cfg = JSON.parse(readFileSync(join(r.runDir, 'opencode.json'), 'utf8'));
  expect(cfg.provider.lfrouter.options).toEqual({ baseURL: 'http://localhost:8080/v1', apiKey: '{env:LFROUTER_API_KEY}' });
  expect(cfg.agent.build.temperature).toBe(0.2);
  expect(cfg.permission).toEqual({ webfetch: 'deny' });
  expect(JSON.stringify(cfg)).not.toContain('sk-test-123');
});

test('pi uses a private agent dir and gets the key only through env', () => {
  const r = run('pi', { env: { PATH: 'p', ANU_LLAMAFORGE_CONFIG: 'c.json', ANU_PI_CMD: 'node C:/pi/cli.js' } });
  writeAgentFiles(r);
  const c = agentCommand(r);
  expect(c.argv.slice(0, 2)).toEqual(['node', 'C:/pi/cli.js']);
  expect(c.argv).toContain('--no-context-files');
  expect(c.argv.at(-1)).toBe(r.prompt);
  expect(c.argv).not.toContain('sk-test-123');
  expect(c.env.PI_CODING_AGENT_DIR).toBe(join(r.runDir, 'pi-agent'));
  expect(c.env.LFROUTER_API_KEY).toBe('sk-test-123');
  expect(c.env.ANU_LLAMAFORGE_CONFIG).toBeUndefined();
  const m = JSON.parse(readFileSync(join(r.runDir, 'pi-agent', 'models.json'), 'utf8'));
  expect(m.providers.lfrouter.apiKey).toBe('$LFROUTER_API_KEY');
  expect(m.providers.lfrouter.models[0]).toMatchObject({ id: 'qwen-test', contextWindow: 65536, maxTokens: 16384 });
  expect(JSON.stringify(m)).not.toContain('sk-test-123');
  expect(c.argv).toContain(join(r.runDir, 'pi-sampling.ts'));
  expect(readFileSync(join(r.runDir, 'pi-sampling.ts'), 'utf8')).toContain('{"temperature":0.2}');
});

test('claude-code talks to the Anthropic shim with an isolated config dir, and never sees the host session', () => {
  const r = run('claude-code', {
    env: {
      PATH: 'p', ANU_LLAMAFORGE_CONFIG: 'c.json', ANU_CLAUDE_BIN: 'C:/cc/claude.exe',
      CLAUDECODE: '1', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret', CLAUDE_CODE_ENTRYPOINT: 'desktop', ANTHROPIC_API_KEY: 'real-key',
    },
  });
  writeAgentFiles(r);
  const c = agentCommand(r);
  expect(c.argv[0]).toBe('C:/cc/claude.exe');
  expect(c.argv).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'qwen-test']));
  expect(c.argv.at(-1)).toBe(r.prompt);
  expect(c.argv).not.toContain('sk-test-123');
  expect(c.env).toMatchObject({
    ANTHROPIC_BASE_URL: 'http://localhost:8090',
    ANTHROPIC_AUTH_TOKEN: 'sk-test-123',
    ANTHROPIC_MODEL: 'qwen-test',
    ANTHROPIC_SMALL_FAST_MODEL: 'qwen-test',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384',
    CLAUDE_CONFIG_DIR: join(r.runDir, 'claude-config'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY', 'ANU_LLAMAFORGE_CONFIG']) expect(c.env[k]).toBeUndefined();
  expect(agentCommand(run('claude-code', { env: { ANU_ANTHROPIC_BASE_URL: 'http://h:1' } })).env.ANTHROPIC_BASE_URL).toBe('http://h:1');
  for (const f of readdirSync(r.runDir)) if (f !== 'claude-config') expect(readFileSync(join(r.runDir, f), 'utf8')).not.toContain('sk-test-123');
});

test('claude-code on a Claude model talks to Anthropic with the eval credential only, as bare as the local runs', () => {
  const r = run('claude-code', {
    model: 'claude-haiku-4-5',
    env: {
      PATH: 'p', ANU_LLAMAFORGE_CONFIG: 'c.json', ANU_CLAUDE_BIN: 'C:/cc/claude.exe', ANU_EVAL_CLAUDE_OAUTH_TOKEN: 'eval-oauth',
      CLAUDECODE: '1', CLAUDE_CODE_OAUTH_TOKEN: 'host-oauth', ANTHROPIC_API_KEY: 'host-key', ANTHROPIC_BASE_URL: 'http://shim',
    },
  });
  writeAgentFiles(r);
  const c = agentCommand(r);
  expect(c.argv).toEqual(expect.arrayContaining(['--model', 'claude-haiku-4-5', '--strict-mcp-config']));
  expect(c.env).toMatchObject({
    CLAUDE_CODE_OAUTH_TOKEN: 'eval-oauth',
    CLAUDE_CONFIG_DIR: join(r.runDir, 'claude-config'),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384',
  });
  for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_API_KEY', 'CLAUDECODE', 'ANU_EVAL_CLAUDE_OAUTH_TOKEN', 'ANU_LLAMAFORGE_CONFIG']) {
    expect(c.env[k]).toBeUndefined();
  }
  expect(readdirSync(join(r.runDir, 'claude-config'))).toEqual([]);
  const keyed = agentCommand(run('claude-code', { model: 'claude-haiku-4-5', env: { ANU_EVAL_ANTHROPIC_API_KEY: 'eval-key' } }));
  expect(keyed.env.ANTHROPIC_API_KEY).toBe('eval-key');
  expect(keyed.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
});

test('readOutcome uses the run ledger once for request and recovery diagnostics', () => {
  const ledger = [
    { t: 'run_start', task: 'x' },
    { t: 'llm', prompt: 10, completion: 2 },
    { t: 'empty_reply_retry', attempt: 1 },
    { t: 'llm', prompt: 20, completion: 3 },
    { t: 'compact_start' },
    { t: 'compact', reason: 'soft' },
    { t: 'arg_coerced', adjustments: [{ kind: 'alias' }, { kind: 'coerce' }, { kind: 'coerce' }] },
    { t: 'final', status: 'done', asks: 0, falseClaims: 0 },
  ].map((r) => JSON.stringify(r)).join('\n');
  const stdout = `${ledger}\n${JSON.stringify({ t: 'llm', prompt: 10, completion: 2 })}`;
  expect(readOutcome('parmanu-agent', stdout, 0, ledger)).toMatchObject({
    llmReplies: 2,
    emptyReplyRetries: 1,
    compactions: 1,
    argAliases: 1,
    argCoercions: 2,
  });
});

test('readOutcome falls back to the complete stdout event stream if the ledger is incomplete', () => {
  const stdout = [
    { t: 'run_start' },
    { t: 'llm', prompt: 1, completion: 1 },
    { t: 'final', status: 'done' },
  ].map((r) => JSON.stringify(r)).join('\n');
  expect(readOutcome('parmanu-agent', stdout, 0, '{torn').llmReplies).toBe(1);
});

test('readOutcome leaves new diagnostics unknown without a ledger event stream', () => {
  expect(readOutcome('parmanu', '', 0)).toMatchObject({
    llmReplies: null,
    emptyReplyRetries: null,
    compactions: null,
    argAliases: null,
    argCoercions: null,
  });
});

test('readOutcome sums parmanu usage and reads the final record', () => {
  const out = [
    JSON.stringify({ t: 'run_start', task: 'x' }),
    JSON.stringify({ t: 'capsule_end', usage: { prompt: 100, completion: 10 }, parseFailures: 1 }),
    'not json',
    JSON.stringify({ t: 'capsule_end', usage: { prompt: 50, completion: 5 }, parseFailures: 0 }),
    JSON.stringify({ t: 'final', status: 'done', verified: true, falseClaims: 2, asks: 1 }),
  ].join('\r\n');
  expect(readOutcome('parmanu', out, 0)).toEqual({ claimed: true, promptTokens: 150, completionTokens: 15, asks: 1, falseClaimsCaught: 2, parseFailures: 1, llmReplies: null, emptyReplyRetries: null, compactions: null, argAliases: null, argCoercions: null });
  expect(readOutcome('parmanu-loose', '', null)).toEqual({ claimed: false, promptTokens: 0, completionTokens: 0, asks: null, falseClaimsCaught: null, parseFailures: 0, llmReplies: null, emptyReplyRetries: null, compactions: null, argAliases: null, argCoercions: null });
  expect(readOutcome('aider', out, 0)).toEqual({ claimed: null, promptTokens: null, completionTokens: null, asks: null, falseClaimsCaught: null, parseFailures: null, llmReplies: null, emptyReplyRetries: null, compactions: null, argAliases: null, argCoercions: null });
});
