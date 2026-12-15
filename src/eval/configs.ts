import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const CONFIGS = ['parmanu', 'parmanu-loose', 'parmanu-agent', 'aider', 'opencode', 'pi', 'claude-code'] as const;
export type Config = (typeof CONFIGS)[number];

type Env = Record<string, string | undefined>;

export interface AgentRun {
  config: Config;
  model: string;
  baseUrl: string;
  /** Never written to a file or put in argv; only passed through the agent's env. */
  apiKey: string | undefined;
  /** The exercise repo the agent works in. */
  repo: string;
  /** Prompt and agent config files live here, outside the repo. */
  runDir: string;
  promptFile: string;
  prompt: string;
  verify: string;
  /** Solution files, relative to the repo. */
  files: string[];
  wallMin: number;
  /** The sandbox image the tests run in; parmanu indexes its installed libraries through it. */
  image?: string;
  env: Env;
}

export interface AgentCommand {
  argv: string[];
  env: Env;
}

export interface AgentOutcome {
  /** parmanu only: it exited 0, which means it said "done and verified". null for other agents. */
  claimed: boolean | null;
  promptTokens: number | null;
  completionTokens: number | null;
  asks: number | null;
  falseClaimsCaught: number | null;
  parseFailures: number | null;
  /** Ledger event counts. null means there was no complete event stream to count. */
  llmReplies: number | null;
  emptyReplyRetries: number | null;
  compactions: number | null;
  argAliases: number | null;
  argCoercions: number | null;
}

const ANU_CLI = resolve(import.meta.dir, '..', 'cli.ts');
// Match what parmanu gets: LlamaForge serves 65536 tokens of context, and parmanu's output limit grows to 16384.
// At 4096, claude-code stopped with "exceeded the output token maximum" on 12 of 45 dev exercises.
const CONTEXT = 65536;
const OUTPUT = 16384;
const TEMPERATURE = 0.2;
const isGemma = (model: string) => /^gemma/i.test(model);
const isParmanu = (c: Config) => c === 'parmanu' || c === 'parmanu-loose' || c === 'parmanu-agent';

/** Claude Code reads these from a host session (this eval may run inside one) and would use its login or cloud. */
function withoutClaudeSession(env: Env): Env {
  const e = { ...env };
  for (const k of Object.keys(e)) {
    if (k === 'CLAUDECODE' || k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_') || k.startsWith('CLAUDE_AGENT_SDK_')) delete e[k];
  }
  return e;
}

/** Other agents must not find parmanu's key settings in their environment. */
function withoutParmanuKeys(env: Env): Env {
  const e = { ...env };
  delete e.ANU_API_KEY;
  delete e.ANU_LLAMAFORGE_CONFIG;
  return e;
}

/**
 * The library index reads the sandbox image's installed dependencies (jars, crates, modules), which is where the tests
 * build, not the host. ANU_LIBINDEX=0 in the eval's environment runs parmanu without it, for an A/B.
 */
function libEnv(run: AgentRun): Env {
  if (!run.image || run.env.ANU_LIBINDEX === '0' || run.env.ANU_LIB_EXEC) return run.env;
  return { ...run.env, ANU_LIB_EXEC: `docker run --rm --network none ${run.image}` };
}

export function writeAgentFiles(run: AgentRun): void {
  mkdirSync(run.runDir, { recursive: true });
  writeFileSync(run.promptFile, run.prompt);
  if (run.config === 'aider') {
    const name = `openai/${run.model}`;
    // aider sends no max_tokens on its own; cap output like the other agents.
    const extra: Record<string, unknown> = { max_tokens: OUTPUT };
    if (isGemma(run.model)) extra.extra_body = { chat_template_kwargs: { enable_thinking: false } };
    const settings: Record<string, unknown> = { name, edit_format: 'diff', use_temperature: TEMPERATURE, extra_params: extra };
    // YAML is a superset of JSON, so aider reads this .yml file as written.
    writeFileSync(join(run.runDir, 'aider.model.settings.yml'), JSON.stringify([settings], null, 2));
    const metadata = {
      [name]: { max_input_tokens: CONTEXT, max_output_tokens: OUTPUT, input_cost_per_token: 0, output_cost_per_token: 0, litellm_provider: 'openai', mode: 'chat' },
    };
    writeFileSync(join(run.runDir, 'aider.model.metadata.json'), JSON.stringify(metadata, null, 2));
  }
  if (run.config === 'opencode') {
    const cfg = {
      $schema: 'https://opencode.ai/config.json',
      provider: {
        lfrouter: {
          npm: '@ai-sdk/openai-compatible',
          name: 'LlamaForge router',
          options: { baseURL: run.baseUrl, apiKey: '{env:LFROUTER_API_KEY}' },
          models: { [run.model]: { name: run.model, limit: { context: CONTEXT, output: OUTPUT } } },
        },
      },
      agent: { build: { temperature: TEMPERATURE } },
      permission: { webfetch: 'deny' },
      autoupdate: false,
      share: 'disabled',
    };
    writeFileSync(join(run.runDir, 'opencode.json'), JSON.stringify(cfg, null, 2));
  }
  if (run.config === 'claude-code') {
    // An empty config dir: no user CLAUDE.md, settings, hooks, plugins, MCP servers or login.
    mkdirSync(join(run.runDir, 'claude-config'), { recursive: true });
  }
  if (run.config === 'pi') {
    // A private agent dir, so pi never reads the user's ~/.pi settings, extensions or stored keys.
    const dir = join(run.runDir, 'pi-agent');
    mkdirSync(dir, { recursive: true });
    const model: Record<string, unknown> = {
      id: run.model, name: run.model, reasoning: false, input: ['text'],
      contextWindow: CONTEXT, maxTokens: OUTPUT, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const models = {
      providers: {
        lfrouter: { baseUrl: run.baseUrl, api: 'openai-completions', apiKey: '$LFROUTER_API_KEY', models: [model] },
      },
    };
    writeFileSync(join(dir, 'models.json'), JSON.stringify(models, null, 2));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enableInstallTelemetry: false }, null, 2));
    // pi never sends a temperature, so the server default (1.0 for some models) would apply. Match the other agents.
    const extra: Record<string, unknown> = { temperature: TEMPERATURE };
    if (isGemma(run.model)) extra.chat_template_kwargs = { enable_thinking: false };
    writeFileSync(
      join(run.runDir, 'pi-sampling.ts'),
      `export default function (pi: any) {
  pi.on('before_provider_request', (event: any) => ({ ...event.payload, ...${JSON.stringify(extra)} }));
}
`,
    );
  }
}

/** A Claude model id (claude-haiku-4-5, ...): claude-code then talks to Anthropic itself, not the local shim. */
export const isAnthropicModel = (model: string) => /^claude-/i.test(model);

/**
 * claude-code on an Anthropic model, as bare as the local runs: the same empty config dir (no CLAUDE.md, settings,
 * hooks, plugins, skills or MCP servers) and the same output limit. The only credential is one set for the eval
 * (ANU_EVAL_ANTHROPIC_API_KEY or ANU_EVAL_CLAUDE_OAUTH_TOKEN), never the host session's login.
 */
function claudeCloudCommand(run: AgentRun): AgentCommand {
  const auth: Env = {};
  if (run.env.ANU_EVAL_ANTHROPIC_API_KEY) auth.ANTHROPIC_API_KEY = run.env.ANU_EVAL_ANTHROPIC_API_KEY;
  else if (run.env.ANU_EVAL_CLAUDE_OAUTH_TOKEN) auth.CLAUDE_CODE_OAUTH_TOKEN = run.env.ANU_EVAL_CLAUDE_OAUTH_TOKEN;
  const env = withoutClaudeSession(withoutParmanuKeys(run.env));
  delete env.ANU_EVAL_ANTHROPIC_API_KEY;
  delete env.ANU_EVAL_CLAUDE_OAUTH_TOKEN;
  return {
    argv: [
      run.env.ANU_CLAUDE_BIN ?? 'claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions',
      '--model', run.model, '--strict-mcp-config', run.prompt,
    ],
    env: {
      ...env,
      ...auth,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(OUTPUT),
      CLAUDE_CONFIG_DIR: join(run.runDir, 'claude-config'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
    },
  };
}

export function agentCommand(run: AgentRun): AgentCommand {
  const key = run.apiKey ?? '';
  switch (run.config) {
    case 'parmanu':
    case 'parmanu-loose':
    case 'parmanu-agent':
      return {
        argv: [
          process.execPath, ANU_CLI, 'run', ...(run.config === 'parmanu-loose' ? ['--loose'] : run.config === 'parmanu-agent' ? ['--agent'] : []),
          '--headless', '--json', '--no-global', '--model', run.model, '--base-url', run.baseUrl,
          '--wall-min', String(run.wallMin), '--task-file', run.promptFile,
        ],
        env: libEnv(run),
      };
    case 'aider':
      return {
        argv: [
          run.env.ANU_AIDER_BIN ?? 'aider', '--model', `openai/${run.model}`, '--openai-api-base', run.baseUrl,
          '--model-settings-file', join(run.runDir, 'aider.model.settings.yml'),
          '--model-metadata-file', join(run.runDir, 'aider.model.metadata.json'),
          '--edit-format', 'diff', '--yes-always', '--no-git', '--no-auto-commits', '--no-show-model-warnings',
          '--no-check-update', '--no-analytics', '--no-pretty', '--no-detect-urls', '--chat-language', 'English',
          // aider's tree-sitter lint flags valid C++ declarations with no message and then never runs --test-cmd; the tests are the judge.
          '--no-auto-lint', '--no-suggest-shell-commands', '--test-cmd', run.verify, '--auto-test',
          '--message-file', run.promptFile, ...run.files,
        ],
        // Piped stdout makes Windows Python fall back to cp1252, and aider crashes printing lint output; force UTF-8.
        env: { ...withoutParmanuKeys(run.env), OPENAI_API_KEY: key || 'none', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      };
    case 'opencode':
      return {
        argv: [run.env.ANU_OPENCODE_BIN ?? 'opencode', 'run', '--model', `lfrouter/${run.model}`, '--format', 'json', run.prompt],
        env: {
          ...withoutParmanuKeys(run.env),
          OPENCODE_CONFIG: join(run.runDir, 'opencode.json'),
          LFROUTER_API_KEY: key,
          OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
        },
      };
    case 'pi':
      return {
        argv: [
          ...(run.env.ANU_PI_CMD ?? 'pi').split(' '), '-p', '--mode', 'json', '--no-session',
          '--provider', 'lfrouter', '--model', run.model, '--thinking', 'off',
          '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--offline',
          '--extension', join(run.runDir, 'pi-sampling.ts'), run.prompt,
        ],
        env: {
          ...withoutParmanuKeys(run.env),
          PI_CODING_AGENT_DIR: join(run.runDir, 'pi-agent'),
          LFROUTER_API_KEY: key,
          PI_OFFLINE: '1',
          PI_TELEMETRY: '0',
        },
      };
    case 'claude-code':
      if (isAnthropicModel(run.model)) return claudeCloudCommand(run);
      return {
        argv: [
          run.env.ANU_CLAUDE_BIN ?? 'claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions',
          '--model', run.model, '--strict-mcp-config', run.prompt,
        ],
        env: {
          ...withoutClaudeSession(withoutParmanuKeys(run.env)),
          // LlamaForge's panel serves /v1/messages and translates it to the router's chat endpoint.
          ANTHROPIC_BASE_URL: run.env.ANU_ANTHROPIC_BASE_URL ?? 'http://localhost:8090',
          ANTHROPIC_AUTH_TOKEN: key || 'none',
          ANTHROPIC_MODEL: run.model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: run.model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: run.model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: run.model,
          ANTHROPIC_SMALL_FAST_MODEL: run.model,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(OUTPUT),
          CLAUDE_CONFIG_DIR: join(run.runDir, 'claude-config'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_ERROR_REPORTING: '1',
          // A long local prefill is not a hang.
          API_TIMEOUT_MS: '1800000',
        },
      };
  }
}

function diagnosticsFromLedger(source: string) {
  if (!source.trim()) return null;
  const records: Record<string, unknown>[] = [];
  let aliases = 0;
  let coercions = 0;
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (typeof r.t !== 'string') return null;
      records.push(r);
      if (r.t === 'arg_coerced') {
        if (!Array.isArray(r.adjustments)) return null;
        for (const adjustment of r.adjustments) {
          if (!adjustment || typeof adjustment !== 'object') return null;
          const kind = (adjustment as { kind?: unknown }).kind;
          if (kind === 'alias') aliases++;
          else if (kind === 'coerce') coercions++;
          else return null;
        }
      }
    } catch {
      return null;
    }
  }
  const hasMainLoopEvidence = records.some((r) => r.t === 'run_start' && r.mode === 'agent') || records.some((r) => r.t === 'llm');
  if (!records.length || !hasMainLoopEvidence || !records.some((r) => r.t === 'run_start') || !records.some((r) => r.t === 'final')) return null;
  return {
    llmReplies: records.filter((r) => r.t === 'llm').length,
    emptyReplyRetries: records.filter((r) => r.t === 'empty_reply_retry').length,
    compactions: records.filter((r) => r.t === 'compact').length,
    argAliases: aliases,
    argCoercions: coercions,
  };
}

function isAgentLedger(source: string): boolean {
  for (const raw of source.split('\n')) {
    try {
      const r = JSON.parse(raw) as Record<string, unknown>;
      if (r.t === 'llm' || r.t === 'empty_reply_retry' || r.t === 'arg_coerced' || r.t === 'compact' || r.t === 'compact_start') return true;
    } catch {
      // A damaged row does not make token totals trustworthy, but a later diagnostic event still identifies this as a ledger stream.
    }
  }
  return false;
}

export function readOutcome(config: Config, stdout: string, code: number | null, ledger?: string): AgentOutcome {
  const unknownDiagnostics = {
    llmReplies: null,
    emptyReplyRetries: null,
    compactions: null,
    argAliases: null,
    argCoercions: null,
  };
  if (!isParmanu(config)) {
    return { claimed: null, promptTokens: null, completionTokens: null, asks: null, falseClaimsCaught: null, parseFailures: null, ...unknownDiagnostics };
  }
  const agentLedger = ledger !== undefined || isAgentLedger(stdout);
  const diagnostics = (ledger === undefined ? null : diagnosticsFromLedger(ledger)) ?? diagnosticsFromLedger(stdout) ?? unknownDiagnostics;
  let prompt = 0;
  let completion = 0;
  let parse = 0;
  let final: Record<string, unknown> | undefined;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (r.t === 'capsule_end') {
      const u = r.usage as { prompt?: number; completion?: number } | undefined;
      prompt += u?.prompt ?? 0;
      completion += u?.completion ?? 0;
      parse += Number(r.parseFailures ?? 0);
    } else if (r.t === 'final') final = r;
  }
  return {
    claimed: code === 0,
    promptTokens: agentLedger ? null : prompt,
    completionTokens: agentLedger ? null : completion,
    asks: final ? Number(final.asks ?? 0) : null,
    falseClaimsCaught: final ? Number(final.falseClaims ?? 0) : null,
    parseFailures: parse,
    ...diagnostics,
  };
}
