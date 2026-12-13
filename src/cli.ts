#!/usr/bin/env bun
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { OPTIONS } from './cli-options';
import { HeadlessAsker, TtyAsker } from './ask/asker';
import { resumeAgent, runAgent } from './agent/agent';
import { applySettings } from './config/settings';
import { EVAL_USAGE, evalMain } from './eval/cli';
import { runForeman } from './foreman/foreman';
import { runLoose } from './foreman/loose';
import type { RunDeps, RunResult } from './run/types';
import { Ledger, newRunId } from './ledger/ledger';
import { LIBINDEX_USAGE } from './libindex/command';
import { formatProgress } from './progress';
import { listSessions, resolveSession } from './sessions/index';
import { copyRun, readTurns, writeInfo } from './sessions/turns';
import { OpenAIClient } from './llm/client';
import { resolveApiKey } from './llm/key';
import { LEVELS, loadRegistry, parseLevel, resolveModel } from './models';
import { isMode, MODES } from './perm/policy';
import { profileFor, withEnvTemperature } from './llm/profiles';
import { buildAgentDeps, type Env } from './runtime/deps';
import type { SessionSetup } from './session/build';
import { forTerminal } from './tui/clean';
import { VERSION } from './version';
import { learnNew } from './learn/candidates';
import { PACKAGE_COMMANDS, packagesMain } from './packages/cli';
import { configMain, docsCmd, learnCmd, libindexCmd, showLedger, trustCmd } from './modes/utility';
import { listModelsCmd, modelsCmd } from './modes/models-cmd';
import { exportCmd, gcCmd, importCmd, statsCmd } from './modes/sessions-cmd';
import type { CliIO, RunFlags } from './modes/types';

export type { CliIO, RunFlags } from './modes/types';

const USAGE = `Usage:
  parmanu ["<first message>"] [--model <id>] [--base-url <url>] [--thinking <level>]   the chat (in a terminal)
  parmanu [...] [--no-context-files] [--system-prompt <text|file>] [--append-system-prompt <text|file>]   chat system prompt
  parmanu [...] [--extension <file>]... [--no-extensions] [--no-hooks]   chat extensions and Claude Code hooks
  parmanu [...] [--mcp-config <file>]... [--strict-mcp-config]   MCP servers besides .mcp.json, .anu/mcp.json, ~/.anu/mcp.json
  parmanu [...] [--permission-mode auto|default|acceptEdits|plan|bypassPermissions]   when the chat asks before a tool runs
  anu --list-models [query]              the models you can pick: the server's, models.json's, the providers'
  anu trust                              read this repo's .anu models, skills, prompts and system prompt from now on
  anu docs [topic]                       read parmanu's documentation (quickstart, settings)
  anu install <source> [-l] | remove <name> | update [name] | list   packages and Claude Code plugins
  anu marketplace add <source> | list | update [name] | remove <name>   Claude Code plugin marketplaces
  anu -p "<task>"                        one headless agent run, then exit
  anu -p --output-format text|json|stream-json [--include-partial-messages] [-c | --session <id>] "<message>"
                                           one chat message on the chat engine, then exit
  parmanu [...] [--allowedTools <rules>]... [--disallowedTools <rules>]...   allow or deny rules for this session
  anu --mode rpc                         a chat session driven by JSON lines on stdin and stdout
  anu run [--loose] [--headless] [--json] [--model <id>] [--base-url <url>] [--wall-min <n>] [--no-global] "<task>"
  anu run [options] --task-file <path>
  anu run --agent [options] "<task>"     one append-only conversation, with a registered check, compaction and resume
  anu resume [run-id] [--model <id>]     continue an interrupted --agent run (the latest one by default)
  anu ledger [run-id]
  anu learn [show|approve|reject <name>]   skills learned from past sessions' ledgers, for you to approve
  anu -c | -r | --session <id> | --fork <id> [--name <n>] [--session-dir <dir>] [--no-session]
                                           continue the newest session, pick one, open one, or copy one
  anu export <id|dir> [--html|--jsonl|--md] [-o <file>]   save a session as a web page, JSONL or Markdown
  anu import <file>                      import a JSONL export into this repo
  anu gc [--days <n>] [--dry-run|--yes]  recycle sessions untouched for at least n days (default 30; dry run unless --yes)
  anu stats [--days <n>]                 token use and outcomes of this machine's sessions (default: last 7 days)
  ${LIBINDEX_USAGE.replace('Usage: ', '')}
${EVAL_USAGE}
  anu -p [--model <id>] "<task>"        one headless agent run with your settings (defaults: the 45/45 switches)
  anu config                             show the settings in effect
  anu config set [--project] <model|baseUrl|env.NAME> <value>
  anu --version

Environment: ANU_MODEL, ANU_BASE_URL (default http://localhost:8080/v1),
ANU_API_KEY or ANU_LLAMAFORGE_CONFIG (path to a LlamaForge config.json),
ANU_CTX (context window per server slot, in tokens; measured from the server when unset),
ANU_EXEC (prefix for shell commands, e.g. "docker exec -w /testbed box"),
ANU_THINK (agent thinking budgets "deep,routine", default 4096,384; wins over --thinking),
ANU_SCOPED_MODELS (the models Ctrl+P cycles, comma-separated).
Thinking levels: off, minimal, low, medium (default), high, xhigh, max.
API keys: /login in the chat (~/.anu/auth.json), or OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, …`;

/** Kept here so existing importers of cli.ts still find it. */
export { formatProgress };

export interface TaskOpts {
  root: string;
  cmd: 'run' | 'resume';
  /** The positionals after the command: the task words, or the run id to resume. */
  rest: string[];
  v: RunFlags;
  /** The environment the run reads: io.env for run/resume, io.env with the settings applied for -p. */
  env: Env;
  /** Hand the agent its harness switches from `env` (see AgentSetup.explicit). */
  explicit: boolean;
}

export async function main(argv: string[], io: CliIO): Promise<number> {
  if (argv[0] === 'eval') return evalMain(argv.slice(1), io);
  if (argv[0] === 'config') return configMain(argv.slice(1), io);
  if (argv[0] === 'libindex') return libindexCmd(argv.slice(1), io);
  if (argv[0] === 'gc') return gcCmd(argv.slice(1), io);
  if (argv[0] === 'stats') return statsCmd(argv.slice(1), io);
  if (argv[0] === 'models') return modelsCmd(argv.slice(1), io);
  if (argv[0] === 'export') return exportCmd(argv.slice(1), io);
  if (argv[0] === 'import') return importCmd(argv.slice(1), io);
  if (argv[0] === 'trust') return trustCmd(io);
  if (argv[0] === 'docs') return docsCmd(argv.slice(1), io);
  if (argv[0] === 'learn') return learnCmd(argv.slice(1), io);
  if (argv[0] && PACKAGE_COMMANDS.includes(argv[0])) return packagesMain(argv[0], argv.slice(1), io);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (e) {
    io.err(`${(e as Error).message}\n${USAGE}`);
    return 1;
  }
  const v = parsed.values;
  const [cmd, ...rest] = parsed.positionals;
  if (v.version) {
    io.out(VERSION);
    return 0;
  }
  if (v.help) {
    io.out(USAGE);
    return 0;
  }
  const root = resolve(io.cwd);
  if (v['list-models']) return listModelsCmd(root, parsed.positionals.join(' '), v, io);
  if (v.mode !== undefined) {
    if (v.mode !== 'rpc') {
      io.err('--mode must be rpc');
      return 1;
    }
    return rpc(root, v, io);
  }
  if (cmd === 'acp') return acp(root, v, io);
  // -p runs the chat engine when a flag only it understands is given; plain -p stays the agent run.
  const chatPrint =
    v['output-format'] !== undefined ||
    v['include-partial-messages'] ||
    v.continue ||
    v.session !== undefined ||
    [v.allowedTools, v['allowed-tools'], v.disallowedTools, v['disallowed-tools']].some((l) => l?.length) ||
    providerModel(v.model, io.env, root);
  if (v.print && chatPrint) return headless(root, parsed.positionals.join(' ').trim(), v, io);
  if (v.print) {
    let env: Env;
    try {
      env = applySettings(io.env, root).env;
    } catch (e) {
      io.err(`parmanu: ${(e as Error).message}`);
      return 1;
    }
    return runTask({ root, cmd: 'run', rest: parsed.positionals, v: { ...v, agent: true, headless: true }, env, explicit: true }, io);
  }
  if (cmd === 'ledger') return showLedger(root, rest[0], io);
  if (cmd !== 'run' && cmd !== 'resume') {
    if (io.isTTY) return chat(root, parsed.positionals.join(' '), v, io);
    io.err(cmd ? `unknown command: ${cmd}\n${USAGE}` : USAGE);
    return 1;
  }
  return runTask({ root, cmd, rest, v, env: io.env, explicit: false }, io);
}

/** Splits rule lists the way Claude Code takes them: `--allowedTools "Bash(git *),Read" Edit`. */
export function splitRules(lists: (string[] | undefined)[]): string[] {
  const out: string[] = [];
  for (const s of lists.flatMap((l) => l ?? [])) {
    let cur = '';
    let depth = 0;
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth = Math.max(0, depth - 1);
      if (depth === 0 && (ch === ',' || ch === ' ')) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out;
}

/** A line writer for CliIO, whose out and err add the newline themselves. */
const lineOf = (f: (s: string) => void) => (s: string) => f(s.replace(/\n$/, ''));

/** `anu -p` on the chat engine: one message, printed as text, json or stream-json. */
async function headless(root: string, prompt: string, v: RunFlags, io: CliIO): Promise<number> {
  const format = v['output-format'] ?? 'text';
  if (format !== 'text' && format !== 'json' && format !== 'stream-json') {
    io.err('--output-format must be one of: text, json, stream-json');
    return 1;
  }
  if (!prompt) {
    io.err('anu -p: missing message');
    return 1;
  }
  const s = sessionSetup(root, v, io);
  if (typeof s === 'number') return s;
  const { runPrint } = await import('./headless/print');
  try {
    return await runPrint({ setup: s.setup, prompt, format, partial: Boolean(v['include-partial-messages']), out: lineOf(io.out), err: lineOf(io.err) });
  } finally {
    if (s.temp) rmSync(s.temp, { recursive: true, force: true });
  }
}

/** `anu --mode rpc`: a chat session driven by JSON lines on stdin. */
async function rpc(root: string, v: RunFlags, io: CliIO): Promise<number> {
  const s = sessionSetup(root, v, io);
  if (typeof s === 'number') return s;
  const { runRpc } = await import('./headless/rpc');
  const { createInterface } = await import('node:readline');
  try {
    return await runRpc({ setup: s.setup, lines: io.lines ?? createInterface({ input: process.stdin }), out: lineOf(io.out), err: lineOf(io.err) });
  } finally {
    if (s.temp) rmSync(s.temp, { recursive: true, force: true });
  }
}

/** `anu acp`: an Agent Client Protocol agent over stdio (JSON-RPC lines), for ACP editors. */
async function acp(root: string, v: RunFlags, io: CliIO): Promise<number> {
  const s = sessionSetup(root, v, io);
  if (typeof s === 'number') return s;
  const { runAcp } = await import('./acp/acp');
  const { createInterface } = await import('node:readline');
  try {
    return await runAcp({ setup: s.setup, lines: io.lines ?? createInterface({ input: process.stdin }), out: lineOf(io.out), err: lineOf(io.err) });
  } finally {
    if (s.temp) rmSync(s.temp, { recursive: true, force: true });
  }
}

/** The fullscreen chat. Loaded on demand, so `anu run` (the eval path) never loads the TUI. */
async function chat(root: string, first: string, v: RunFlags, io: CliIO): Promise<number> {
  const s = sessionSetup(root, v, io);
  if (typeof s === 'number') return s;
  const { runChat } = await import('./tui/main');
  try {
    return await runChat({
      ...s.setup,
      first,
      terminal: io.terminal,
      out: io.out,
      pickFirst: Boolean(v.resume),
      name: v.name,
      ephemeral: Boolean(s.temp),
    });
  } finally {
    if (s.temp) rmSync(s.temp, { recursive: true, force: true });
    else learnNotice(root, io);
  }
}

/** After a chat: when the runs teach something new, say so once (ANU_LEARN=0 turns it off). */
export function learnNotice(root: string, io: CliIO): void {
  if (io.env.ANU_LEARN === '0') return;
  try {
    const n = learnNew(root);
    if (n) io.err(`parmanu learned ${n} new thing${n === 1 ? '' : 's'} from your sessions; review with: anu learn`);
  } catch {
    // Learning is a bonus; a bad ledger never fails the chat's exit.
  }
}

/**
 * The session the chat, `-p` on the chat engine and `--mode rpc` open, from the flags and settings: or the exit code
 * of a bad flag. `temp` is --no-session's runs dir, to delete when the session ends.
 */
function sessionSetup(root: string, v: RunFlags, io: CliIO): { setup: SessionSetup; temp?: string } | number {
  let env: Env;
  try {
    env = applySettings(io.env, root).env;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  const model = v.model ?? env.ANU_MODEL;
  if (!model) {
    io.err('no model: pass --model <id>, set ANU_MODEL, or run: anu config set model <id>');
    return 1;
  }
  const wallMin = Number(v['wall-min'] ?? 30);
  if (!(wallMin > 0)) {
    io.err('--wall-min must be a positive number');
    return 1;
  }
  const thinking = v.thinking === undefined ? undefined : parseLevel(v.thinking);
  if (thinking === null) {
    io.err(`--thinking must be one of: ${LEVELS.join(', ')}`);
    return 1;
  }
  const permissionMode = v['permission-mode'];
  if (permissionMode !== undefined && !isMode(permissionMode)) {
    io.err(`--permission-mode must be one of: ${MODES.join(', ')}`);
    return 1;
  }
  let runsDir = v['session-dir'] ? resolve(root, v['session-dir']) : join(root, '.anu', 'runs');
  let runId: string | undefined;
  let temp: string | undefined;
  try {
    if (v['no-session']) {
      temp = mkdtempSync(join(tmpdir(), 'parmanu-session-'));
      runsDir = temp;
    } else if (v.session) {
      ({ runsDir, id: runId } = resolveSession(env, v.session));
    } else if (v.fork) {
      const src = resolveSession(env, v.fork);
      runId = newRunId();
      copyRun(join(src.runsDir, src.id), join(runsDir, runId), null);
      writeInfo(join(runsDir, runId), { parent: { run: src.id, turn: readTurns(join(src.runsDir, src.id)).length } });
    } else if (v.continue) {
      runId = listSessions(env, { runsDir })[0]?.id;
      if (!runId) {
        io.err('parmanu: no earlier session in this repo to continue');
        return 1;
      }
    }
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  const allowedTools = splitRules([v.allowedTools, v['allowed-tools']]);
  const disallowedTools = splitRules([v.disallowedTools, v['disallowed-tools']]);
  return {
    setup: {
      root,
      env,
      model,
      baseUrl: v['base-url'] ?? env.ANU_BASE_URL ?? 'http://localhost:8080/v1',
      apiKey: resolveApiKey(env),
      includeGlobal: !v['no-global'],
      wallMs: wallMin * 60_000,
      makeLLM: io.makeLLM,
      runsDir,
      runId,
      thinking,
      resourceFlags: { contextFiles: !v['no-context-files'], systemPrompt: v['system-prompt'], appendSystemPrompt: v['append-system-prompt'] },
      extensions: v.extension ?? [],
      noExtensions: Boolean(v['no-extensions']),
      noHooks: Boolean(v['no-hooks']),
      mcpConfig: (v['mcp-config'] ?? []).map((f) => resolve(f)),
      strictMcp: Boolean(v['strict-mcp-config']),
      ...(permissionMode ? { permissionMode } : {}),
      ...(allowedTools.length ? { allowedTools } : {}),
      ...(disallowedTools.length ? { disallowedTools } : {}),
    },
    ...(temp ? { temp } : {}),
  };
}

/** One headless or TTY run: `anu run`, `anu resume`, and `anu -p`. */
export async function runTask(o: TaskOpts, io: CliIO): Promise<number> {
  const { root, cmd, rest, v, env } = o;
  const resuming = cmd === 'resume';
  let resumeId: string | undefined;
  if (resuming) {
    const dir = join(root, '.anu', 'runs');
    const ids = existsSync(dir) ? readdirSync(dir).filter((d) => existsSync(join(dir, d, 'session.jsonl'))).sort() : [];
    resumeId = rest[0] ?? ids.at(-1);
    if (!resumeId || !existsSync(join(dir, resumeId, 'session.jsonl'))) {
      io.err(rest[0] ? `no agent session in run ${rest[0]}` : 'no agent run to resume');
      return 1;
    }
  }
  let task = resuming ? 'resume' : rest.join(' ').trim();
  const taskFile = v['task-file'];
  if (taskFile) {
    const p = resolve(root, taskFile);
    if (!existsSync(p)) {
      io.err(`no such task file: ${p}`);
      return 1;
    }
    task = readFileSync(p, 'utf8').trim();
  }
  if (!task) {
    io.err(`missing task\n${USAGE}`);
    return 1;
  }
  const model = v.model ?? env.ANU_MODEL;
  if (!model) {
    io.err('no model: pass --model <id> or set ANU_MODEL');
    return 1;
  }
  const wallMin = Number(v['wall-min'] ?? 30);
  if (!(wallMin > 0)) {
    io.err('--wall-min must be a positive number');
    return 1;
  }

  const baseUrl = v['base-url'] ?? env.ANU_BASE_URL ?? 'http://localhost:8080/v1';
  const profile = withEnvTemperature(profileFor(model), env);
  const apiKey = resolveApiKey(env);
  const llm = io.makeLLM ? io.makeLLM(profile, baseUrl, apiKey) : new OpenAIClient({ baseUrl, apiKey, profile });
  const headless = Boolean(v.headless) || !io.isTTY;
  const asker = io.asker ?? (headless ? new HeadlessAsker() : new TtyAsker());
  const runId = resumeId ?? newRunId();
  const ledger = new Ledger(join(root, '.anu', 'runs', runId, 'ledger.jsonl'));
  ledger.onAppend((r) => {
    if (v.json) io.out(JSON.stringify(r));
    else {
      const line = formatProgress(r);
      if (line && r.t !== 'infra_error') io.err(line);
    }
  });

  const deps: RunDeps = { root, llm, profile, asker, ledger, wallMs: wallMin * 60_000, includeGlobal: !v['no-global'] };
  let res: RunResult;
  try {
    if (v.agent || resuming) {
      const built = await buildAgentDeps({ base: deps, baseUrl, model, apiKey, env, runId, explicit: o.explicit, err: io.err });
      try {
        res = resuming ? await resumeAgent(built.deps) : await runAgent(built.deps, task);
      } finally {
        built.close();
      }
    } else res = await (v.loose ? runLoose : runForeman)(deps, task);
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  if (!v.json) {
    const summary = res.status === 'infra_error' ? `${res.summary} Resume it with: anu resume.` : res.summary;
    io.out(`${summary}\nRun: ${runId} (see it with: anu ledger ${runId})`);
  }
  if (res.status === 'infra_error') return 2;
  return res.status === 'done' && res.verified ? 0 : 1;
}

if (import.meta.main) {
  const code = await main(Bun.argv.slice(2), {
    // At a terminal, what the model, a tool or a config file wrote is cleaned of escape sequences; a pipe or a file
    // is read by a program and gets the text as it was written.
    out: forTerminal((s) => console.log(s), process.stdout.isTTY),
    err: forTerminal((s) => console.error(s), process.stderr.isTTY),
    env: process.env,
    cwd: process.cwd(),
    isTTY: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  });
  process.exit(code);
}

/** --model <provider>/<id> names a models.json provider, which only the chat engine can reach. */
function providerModel(model: string | undefined, env: Env, root: string): boolean {
  if (!model?.includes('/')) return false;
  try {
    return resolveModel(loadRegistry(applySettings(env, root).env, root), model).providerName !== 'local';
  } catch {
    return false;
  }
}
