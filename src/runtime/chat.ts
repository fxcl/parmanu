import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { type AgentDeps, compactNow, contextParts, continueAgent, runAgent } from '../agent/agent';
import { checkpointProblem, type Checkpoint, damagedCheckpoint, fileStates, filesProblem, restoreCheckpoint, takeCheckpoint, writeFiles } from '../agent/checkpoint';
import { Session, type SessionRecord } from '../agent/session';
import { estTokens } from '../capsule/trim';
import { loadRules } from '../context/files';
import type { Asker } from '../ask/asker';
import type { RunResult } from '../foreman/shared';
import { Ledger, type LedgerRecord, newRunId } from '../ledger/ledger';
import { AbortableLLM } from '../llm/abortable';
import { AnthropicClient } from '../llm/anthropic';
import { OpenAIClient } from '../llm/client';
import { type Profile, withEnvTemperature } from '../llm/profiles';
import { listLocal, unloadLocal } from '../models/local';
import { makeClient, profileForModel } from '../models/make';
import { keyFor, loadRegistry, type ModelDef, type Registry, resolveModel } from '../models/registry';
import { type Level, LevelLLM, thinkingFor } from '../models/thinking';
import type { ImagePart, LLM, ToolCall } from '../llm/types';
import { git } from '../git/git';
import { addTurn, copyRun, lineCount, readInfo, readTurns, type RunInfo, type TurnMark, setTurnEnd, writeInfo } from '../sessions/turns';
import { planExact, planUndo, pathsOf, type RestoreResult, wholeChanges } from '../sessions/restore';
import { killAll } from '../tools/procs';
import { buildAgentDeps, type Env } from './deps';
import { type Resources, systemFor, toolsFor } from '../resources/load';
import { discoverStyles, findStyle, type OutputStyle, styleSection } from '../resources/styles';
import type { ExtHost } from '../ext/host';
import type { Hooks } from '../ext/hooks';
import { chainHooks } from '../ext/types';
import { EDIT_TOOLS } from '../perm/rules';
import { exitPlanTool } from '../perm/plan-tool';
import { describeCall, type Mode, type Permissions, suggestRule } from '../perm/policy';
import { type AgentDef, BUILTIN_AGENTS } from '../agents/defs';
import { type TaskRequest, type Todo, taskTool, todoTool } from '../agents/tools';
import type { McpManager } from '../mcp/manager';
import { BackgroundShells, backgroundTools, type Job, type Spawn } from '../tools/background';
import { LspManager } from '../lsp/manager';
import { parseServers } from '../lsp/servers';
import { lspEditHook, lspTool } from '../tools/lsp';
import { BrowserError, findBrowser } from '../browser/launch';
import { BrowserPage } from '../browser/page';
import { BrowserHolder, browserTool } from '../tools/browser';
import { settingsHome } from '../config/settings';
import { notebookEditTool, notebookReadTool } from '../tools/notebook';
import { webSearchTool } from '../tools/search';
import { type Fetch, webFetchTool } from '../tools/web';

/** A subagent the task tool started, as the TUI and /agents show it. */
export interface AgentRun {
  id: string;
  agent: string;
  description: string;
  background: boolean;
  state: 'running' | 'done' | 'failed' | 'stopped';
  started: number;
  /** How long it ran, once it ended. */
  ms?: number;
}

/** What undoing a message's file changes would do now; nothing is written. */
export interface RestorePreview extends RestoreResult {
  /** The message's turn ended without a checkpoint of the files (an earlier version, or a turn cut off): the tree goes back whole. */
  whole: boolean;
  /** Why nothing can be written as the tree is now. */
  refused?: string;
}

/** What the next message is told once files were put back: the conversation still shows the changes as made. */
function restoredNote(n: number, text: string, r: RestoreResult, how: string): string {
  const asked = text.split('\n')[0]!.slice(0, 80);
  return [
    `Note from the harness: at the user's request, the files were put back to how they were before message ${n} ("${asked}"). ${how}`,
    r.changes.length ? ` Changed on disk: ${r.changes.map((c) => c.path).join(', ')}.` : ' No file needed changing.',
    r.conflicts.length ? ` Left unchanged, because they were changed again since: ${r.conflicts.join(', ')}.` : '',
    ' The conversation above still shows those changes as made: read a file before you edit it.',
  ].join('');
}

/** A checkpoint file's name in the run directory. */
const CHECKPOINT_NAME = /^[\w.-]+$/;

/** The paths of a checkpoint as the plan sees them: every one of them is written. */
const pathsToFiles = (paths: string[]): Record<string, string> => Object.fromEntries(paths.map((p) => [p, '']));

interface RunEntry {
  run: AgentRun;
  llm: AbortableLLM;
  /** The session that started it: a background report goes only there. */
  runId: string;
  stop?: boolean;
}

/** Tools a subagent never gets: no subagents of its own, and the plan and the task list are the main chat's. */
const NOT_FOR_SUBAGENTS = ['task', 'todo_write', 'exit_plan_mode'];

/** Goes after the system prompt of every subagent, before the agent's own instructions. */
const SUBAGENT_NOTE =
  'You are a subagent: another agent gave you this job and gets only your final answer, as its tool result. Nobody sees your other messages. End with that answer: what you found or did, with file paths.';

/** Goes below each message while plan mode is on. */
const PLAN_REMINDER =
  'Plan mode is on: research with read-only tools only. Do not edit files or run commands that change anything. When you know what to do, call exit_plan_mode with your plan.';

export type ChatEvent =
  | { t: 'user'; text: string }
  | { t: 'delta'; content?: string; reasoning?: string; tool?: string; toolArgs?: string }
  | { t: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { t: 'ledger'; r: LedgerRecord }
  | { t: 'busy'; busy: boolean }
  | { t: 'done'; res: RunResult }
  | { t: 'todos'; todos: Todo[] }
  | { t: 'agent'; run: AgentRun }
  | { t: 'error'; message: string }
  | { t: 'note'; text: string; tone?: 'dim' | 'red' | 'yellow' }
  | { t: 'session'; runId: string; model: string }
  | { t: 'mode'; mode: Mode }
  | { t: 'queue'; steer: string[]; followUp: string[] };

export interface ChatOptions {
  root: string;
  /** The environment with the settings already applied (applySettings). */
  env: Env;
  /** Stands in for the global fetch in web_fetch and web_search (tests). */
  fetch?: Fetch;
  /** Starts the background shells (tests). */
  spawn?: Spawn;
  model: string;
  baseUrl: string;
  apiKey: string | undefined;
  asker: Asker;
  includeGlobal: boolean;
  /** The clock for one message's turn. */
  wallMs: number;
  /** Where run directories live; default <root>/.anu/runs (--session-dir). */
  runsDir?: string;
  /** Open this run instead of a new one (--session, -c, an imported or forked copy). */
  runId?: string;
  /** Tests inject a fake server for the model list and unload here. */
  fetchFn?: typeof fetch;
  /** Tests inject a fake model here. */
  makeLLM?(profile: Profile, baseUrl: string, apiKey: string | undefined): LLM;
  err?(s: string): void;
  /** Providers and models. Loaded from env and root when not given (tests with makeLLM get only the local provider). */
  registry?: Registry;
  /** The level the chat opens at; default medium, which sends the same budgets as `anu run`. */
  thinking?: Level;
  /** Skills, prompt templates and system prompt files (loadResources): the chat's extra tools and system prompt. */
  resources?: Resources;
  /** Claude Code hook commands: PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart. */
  hooks?: Hooks;
  /** Loaded extensions: their tools, events and commands. */
  ext?: ExtHost;
  /** The permission mode and rules (src/perm); undefined runs every tool, as before. */
  permissions?: Permissions;
  /** MCP servers (src/mcp): their tools join the chat's tools, and @server:uri mentions are read into the message. */
  mcp?: McpManager;
}

export interface ChatState {
  runId: string;
  model: string;
  busy: boolean;
  /** Messages answered in this session since it was opened here. */
  turns: number;
}

/** /context: estimated tokens (4 characters each) of what the next request sends. */
export interface ContextUsage {
  window?: number;
  system: number;
  tools: number;
  toolCount: number;
  messages: number;
  messageCount: number;
  files: Array<{ path: string; tokens: number }>;
}

/** The chat's system field with the output style appended. */
function withStyle(system: { replace?: string; append?: string }, style: OutputStyle): { replace?: string; append?: string } {
  return { ...system, append: [system.append, styleSection(style)].filter(Boolean).join('\n\n') };
}

interface Built {
  deps: AgentDeps;
  llm: AbortableLLM;
  close(): void;
}

/**
 * One chat session: each prompt is a turn of the agent on the same session file (runAgent first, continueAgent
 * after). The TUI renders the events and calls prompt/abort; it never touches the agent directly.
 */
export class ChatRuntime {
  private listeners: Array<(e: ChatEvent) => void> = [];
  private runId: string;
  private built: Built | null = null;
  private running: Promise<RunResult> | null = null;
  private turns = 0;
  /** A branch summary waiting to go in front of the next message (navigate with a summary). */
  private pendingNote: string | null = null;
  /** The message whose turn is running, with the checkpoint taken before it: its end checkpoint is attached to it. */
  private openTurn: { turn: number; base: string; cp: string } | null = null;
  private level: Level;
  /** ANU_OUTPUT_STYLE or /output-style: added to the system prompt of the next session. */
  private style: OutputStyle | undefined;
  /** Shells started with bash_background; they outlive turns and Esc, and die on close(). */
  private shells: BackgroundShells;
  /** The language servers behind the lsp tool; null with ANU_LSP=0. They stop on close(). */
  private lsp: LspManager | null = null;
  /** The browser behind the browser tool, started on first use; null with ANU_BROWSER_TOOL=0. It closes on close(). */
  private browser: BrowserHolder | null = null;
  private registry: Registry | null = null;
  /** The model definition the current build uses (for the level's budgets). */
  private def: ModelDef | null = null;
  /** A model picked while a turn ran: it takes over when the turn ends. */
  private queuedModel: string | null = null;
  /** A model change the next build writes to the ledger. */
  private changed: { from: string; to: string } | null = null;
  /** The local model the last build chatted with: unloaded before a switch to another local model. */
  private lastLocal: string | null = null;
  /** The current build talks to the local server (not a hosted provider). */
  private usingLocal = false;
  /** Typed while a turn ran: steering goes to the agent between its steps, follow-ups after the turn. */
  private steering: string[] = [];
  private followUps: string[] = [];
  /** The model's task list (todo_write), kept in the run's todos.json. */
  private todoList: Todo[] = [];
  /** Subagents started in this chat, with the model client each one talks through (to stop it). */
  private agentRuns = new Map<string, RunEntry>();
  private agentSeq = 0;
  /** Runs whose session_start (extensions and SessionStart hooks) has fired here. */
  private started = new Set<string>();
  /** Messages a Stop hook sent back in a row, and whether the next message is one of them. */
  private stopRounds = 0;
  private stopNext = false;
  /** The last message was blocked by an extension or a hook: it is not a turn. */
  private blocked = false;
  model: string;

  constructor(private o: ChatOptions) {
    this.shells = new BackgroundShells(o.spawn);
    if (o.env.ANU_LSP !== '0') {
      let servers: Record<string, string[]> = {};
      try {
        servers = parseServers(o.env.ANU_LSP_SERVERS);
      } catch (e) {
        o.err?.(`${(e as Error).message}; using the default language servers`);
      }
      this.lsp = new LspManager(o.root, { servers });
    }
    this.model = o.model;
    this.runId = o.runId ?? newRunId();
    this.level = o.thinking ?? 'medium';
    const name = o.env.ANU_OUTPUT_STYLE;
    if (name) this.style = findStyle(discoverStyles(o.root, o.env), name);
    if (o.env.ANU_BROWSER_TOOL !== '0') {
      const profileDir = join(settingsHome(o.env), 'browser');
      this.browser = new BrowserHolder(async () => {
        const bin = findBrowser(o.env);
        if (!bin) throw new BrowserError('no Chrome, Edge or Chromium found; install one or set ANU_BROWSER to its path');
        return BrowserPage.start({ bin, profileDir, visible: o.env.ANU_BROWSER_VISIBLE === '1' });
      });
    }
  }

  /** The output style's name ('default' when none is set). */
  outputStyle(): string {
    return this.style?.name ?? 'default';
  }

  /** Sets the output style. The system message is written when a session starts, so it applies from the next one. */
  setOutputStyle(style: OutputStyle | undefined): void {
    this.idle('change the output style');
    this.style = style?.text ? style : undefined;
    this.drop();
  }

  private reg(): Registry {
    this.registry ??=
      this.o.registry ??
      (this.o.makeLLM
        ? { warnings: [], providers: { local: { baseUrl: this.o.baseUrl, api: 'openai-completions', models: [] } } }
        : loadRegistry(this.o.env, this.o.root));
    return this.registry;
  }

  thinkingLevel(): Level {
    return this.level;
  }

  /** Takes effect on the next request; while off, every request asks the model not to think. */
  setThinking(level: Level): void {
    this.level = level;
    if (this.built) this.built.deps.think = thinkingFor(this.o.env, level, this.def ?? undefined);
  }

  /** US dollars per million tokens for the current model; undefined when free or unknown (local models). */
  costRates(): ModelDef['cost'] {
    return resolveModel(this.reg(), this.model).model.cost;
  }

  /** Whether the current model takes pictures: its models.json entry lists "image" in input. */
  takesImages(): boolean {
    return resolveModel(this.reg(), this.model).model.input?.includes('image') ?? false;
  }

  subscribe(fn: (e: ChatEvent) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((f) => f !== fn);
    };
  }

  private emit(e: ChatEvent): void {
    for (const f of this.listeners) f(e);
  }

  /** A note in the transcript (hooks and extensions). */
  notice(text: string, tone?: 'dim' | 'red' | 'yellow'): void {
    this.emit({ t: 'note', text, ...(tone ? { tone } : {}) });
  }

  get busy(): boolean {
    return this.running !== null;
  }

  get root(): string {
    return this.o.root;
  }

  state(): ChatState {
    return { runId: this.runId, model: this.model, busy: this.busy, turns: this.turns };
  }

  get runsDir(): string {
    return this.o.runsDir ?? join(this.o.root, '.anu', 'runs');
  }

  runDir(runId = this.runId): string {
    return join(this.runsDir, runId);
  }

  private sessionPath(runId: string): string {
    return join(this.runDir(runId), 'session.jsonl');
  }

  /** The messages sent in this session, oldest first (turn marks; empty for sessions written before 0.2.0). */
  turnList(): TurnMark[] {
    return readTurns(this.runDir());
  }

  info(): RunInfo {
    return readInfo(this.runDir());
  }

  /** Runs one message. Resolves with the turn's result, or null if it failed (an 'error' event says why). */
  async prompt(text: string, shown = text, images?: ImagePart[]): Promise<RunResult | null> {
    if (this.running) throw new Error('a turn is already running');
    // shown is what the user typed (a /template or /skill: command); text is its expansion, sent to the model.
    this.emit({ t: 'user', text: shown });
    this.emit({ t: 'busy', busy: true });
    const note = this.pendingNote;
    this.pendingNote = null;
    if (!this.stopNext) this.stopRounds = 0;
    this.stopNext = false;
    const run = this.turn(text, shown, images, note);
    this.running = run;
    try {
      const res = await run;
      if (this.blocked) {
        this.emit({ t: 'done', res });
        return res;
      }
      this.turns++;
      this.emit({ t: 'done', res: { ...res, summary: this.withKeyHint(res.summary) } });
      await this.afterTurn(res);
      return res;
    } catch (e) {
      this.emit({ t: 'error', message: this.withKeyHint((e as Error).message) });
      return null;
    } finally {
      // Before anything queued starts, which would be the next turn.
      this.closeTurn();
      this.running = null;
      this.emit({ t: 'busy', busy: false });
      if (this.queuedModel) {
        const m = this.queuedModel;
        this.queuedModel = null;
        this.applyModel(m);
      }
      this.sendQueued();
    }
  }

  /** Queues a message for the running turn: the agent reads it after its current step. Idle, it is sent now. */
  steer(text: string): void {
    if (!this.running) {
      void this.prompt(text);
      return;
    }
    this.steering.push(text);
    this.emitQueue();
  }

  /** Queues a message to send when the running turn ends. Idle, it is sent now. */
  followUp(text: string): void {
    if (!this.running) {
      void this.prompt(text);
      return;
    }
    this.followUps.push(text);
    this.emitQueue();
  }

  /** The messages waiting: steering first, then follow-ups. */
  queued(): { steer: string[]; followUp: string[] } {
    return { steer: [...this.steering], followUp: [...this.followUps] };
  }

  /** Empties the queue and returns its messages, steering first (Esc puts them back in the input box). */
  clearQueue(): string[] {
    const all = [...this.steering, ...this.followUps];
    this.steering = [];
    this.followUps = [];
    if (all.length) this.emitQueue();
    return all;
  }

  /** Text that goes in front of the next message: the output of a !command. */
  remember(text: string): void {
    this.pendingNote = this.pendingNote ? `${this.pendingNote}\n\n${text}` : text;
  }

  private emitQueue(): void {
    this.emit({ t: 'queue', ...this.queued() });
  }

  /** The agent's steer hook: hands over the steering messages and shows them in the transcript. */
  private takeSteering(): string[] {
    if (!this.steering.length) return [];
    const out = this.steering;
    this.steering = [];
    for (const text of out) this.emit({ t: 'user', text });
    this.emitQueue();
    return out;
  }

  /** After a turn: steering the agent never read, then the follow-ups, go together as the next message. */
  private sendQueued(): void {
    const next = [...this.steering, ...this.followUps];
    if (!next.length) return;
    this.steering = [];
    this.followUps = [];
    this.emitQueue();
    void this.prompt(next.join('\n\n'));
  }

  private async turn(text: string, typed: string, images: ImagePart[] | undefined, note: string | null): Promise<RunResult> {
    const g = await this.gate(text);
    this.blocked = g.block !== undefined;
    if (g.block !== undefined) {
      return { status: 'stopped', verified: false, changed: [], falseClaims: 0, asks: 0, assumptions: 0, summary: g.block };
    }
    const said = this.o.mcp ? await this.o.mcp.expandMentions(g.text) : g.text;
    const sent = note ? `${note}\n\n${said}` : said;
    const b = await this.build();
    b.llm.reset();
    this.mark(typed);
    const continuing = existsSync(b.deps.sessionPath);
    return continuing ? continueAgent(b.deps, sent, images) : runAgent(b.deps, sent, images);
  }

  /**
   * Before a message goes to the model: the extensions' input handlers, then (on this run's first message here) the
   * session_start event and SessionStart hooks, then UserPromptSubmit hooks. Hook context is added below the message.
   */
  private async gate(text: string): Promise<{ block?: string; text: string }> {
    const { ext, hooks } = this.o;
    let out = text;
    if (ext?.listens('input')) {
      const r = await ext.input(out);
      if (r.block !== undefined) return { block: `Blocked by an extension: ${r.block}`, text };
      out = r.text;
    }
    const extra: string[] = [];
    if (!this.started.has(this.runId)) {
      this.started.add(this.runId);
      const resumed = existsSync(this.sessionPath(this.runId));
      await ext?.emit('session_start', { runId: this.runId });
      if (hooks?.has('SessionStart')) {
        const r = await hooks.fire('SessionStart', { source: resumed ? 'resume' : 'startup' });
        if (r.context) extra.push(r.context);
      }
    }
    if (hooks?.has('UserPromptSubmit')) {
      const r = await hooks.fire('UserPromptSubmit', { prompt: out });
      if (r.block !== undefined) return { block: `Blocked by a UserPromptSubmit hook: ${r.block}`, text };
      if (r.context) extra.push(r.context);
    }
    if (this.o.permissions?.mode === 'plan') extra.push(PLAN_REMINDER);
    return { text: extra.length ? `${out}\n\n${extra.join('\n\n')}` : out };
  }

  /** After a turn: agent_end for extensions; a Stop hook that blocks sends its reason back as the next message, at most 3 in a row. */
  private async afterTurn(res: RunResult): Promise<void> {
    await this.o.ext?.emit('agent_end', { status: res.status, summary: res.summary });
    const hooks = this.o.hooks;
    if (!hooks?.has('Stop')) return;
    const r = await hooks.fire('Stop', { stop_hook_active: this.stopRounds > 0 });
    if (r.block === undefined) return;
    if (this.stopRounds >= 3) {
      this.emit({ t: 'note', text: `A Stop hook blocked again (${r.block}); parmanu stops after 3 rounds.` });
      return;
    }
    this.stopRounds++;
    this.stopNext = true;
    this.emit({ t: 'note', text: `A Stop hook sent the agent back: ${r.block}` });
    this.followUps.push(r.block);
  }

  /** PreCompact hooks, with the trigger as their matcher; they cannot stop a compaction (the window must shrink). */
  private async preCompact(trigger: 'manual' | 'auto', focus?: string): Promise<void> {
    await this.o.hooks?.fire('PreCompact', { trigger, custom_instructions: focus ?? '' }, trigger);
  }

  /** SessionEnd hooks for a run that started here: reason "clear" (/new) or "prompt_input_exit" (the chat closed). */
  async endSession(reason: 'clear' | 'prompt_input_exit'): Promise<void> {
    if (!this.started.has(this.runId) || !this.o.hooks?.has('SessionEnd')) return;
    await this.o.hooks.fire('SessionEnd', { reason }, reason);
  }

  /** The permission mode, or undefined when this chat has no permissions. */
  permissionMode(): Mode | undefined {
    return this.o.permissions?.mode;
  }

  /** The permission mode and rules, for /permissions. */
  permissions(): Permissions | undefined {
    return this.o.permissions;
  }

  setMode(mode: Mode): void {
    if (!this.o.permissions) return;
    this.o.permissions.setMode(mode);
    this.emitMode();
  }

  /** Shift+Tab: the next mode, or null when this chat has no permissions. */
  cycleMode(): Mode | null {
    if (!this.o.permissions) return null;
    const m = this.o.permissions.cycle();
    this.emitMode();
    return m;
  }

  private emitMode(): void {
    if (this.o.permissions) this.emit({ t: 'mode', mode: this.o.permissions.mode });
  }

  /**
   * Before a tool runs: null lets it run, a string refuses it. Deny rules and plan mode refuse; a call that needs the
   * user asks them, and "don't ask again" adds a rule for the command or switches to acceptEdits for an edit.
   */
  private async permit(perms: Permissions, name: string, args: Record<string, unknown>, readOnly: boolean): Promise<string | null> {
    const d = perms.decide({ name, args, readOnly });
    if (d.kind === 'allow') return null;
    if (d.kind === 'deny') return d.reason;
    const { tool, detail } = describeCall(name, args);
    const approve = this.o.asker.approveTool;
    if (!approve) return `Not run: ${tool} needs the user's permission, and nobody can give it here.`;
    const edit = EDIT_TOOLS.includes(name);
    const rule = suggestRule(name, args);
    // An ask rule asks every time: no "don't ask again" for it.
    const always = d.rule ? undefined : edit ? "don't ask again: accept edits" : `don't ask again for ${rule}`;
    const a = await approve.call(this.o.asker, { tool, detail, ...(d.rule ? { rule: d.rule.text } : {}), ...(always ? { always } : {}) });
    if (a === 'yes') return null;
    if (a === 'always') {
      if (edit) this.setMode('acceptEdits');
      else perms.add('allow', rule);
      return null;
    }
    return `The user did not allow this ${tool} call.${a.no ? ` They said: ${a.no}` : ''} Do not try it again as it was; change course or ask the user.`;
  }

  /** Model, ledger and deps for the current run id and model; built on the first prompt and kept. */
  private async build(): Promise<Built> {
    if (this.built) return this.built;
    const o = this.o;
    const r = resolveModel(this.reg(), this.model);
    // The local provider keeps the launch's --base-url and key, so a local chat sends what it sent before 0.3.0.
    const local = r.providerName === 'local';
    const baseUrl = local ? o.baseUrl : r.provider.baseUrl;
    const apiKey = local ? o.apiKey : (keyFor(o.env, this.reg(), r.providerName) ?? undefined);
    this.usingLocal = local;
    if (local) {
      if (this.lastLocal && this.lastLocal !== r.model.id && o.env.ANU_KEEP_LOADED !== '1') {
        await this.unloadPrevious(baseUrl, apiKey, this.lastLocal, r.model.id);
      }
      this.lastLocal = r.model.id;
    }
    const profile = withEnvTemperature(profileForModel(r.model), o.env);
    const inner = o.makeLLM
      ? o.makeLLM(profile, baseUrl, apiKey)
      : makeClient({ ...r.provider, baseUrl }, r.model, apiKey ?? null, profile, o.env);
    if (inner instanceof OpenAIClient || inner instanceof AnthropicClient) inner.onDelta = (d) => this.emit({ t: 'delta', ...d });
    const llm = new AbortableLLM(new LevelLLM(inner, () => this.level));
    const ledger = new Ledger(join(this.runDir(), 'ledger.jsonl'));
    ledger.onAppend((rec) => {
      this.emit({ t: 'ledger', r: rec });
      o.ext?.ledger(rec);
    });
    // A window from models.json (or Anthropic's 200k) saves probing a server that has no /props.
    const ctx = r.model.contextWindow ?? (r.provider.api === 'anthropic-messages' ? 200_000 : undefined);
    const env = ctx && !o.env.ANU_CTX ? { ...o.env, ANU_CTX: String(ctx) } : o.env;
    const { deps, close } = await buildAgentDeps({
      base: { root: o.root, llm, profile, asker: o.asker, ledger, wallMs: o.wallMs, includeGlobal: o.includeGlobal },
      baseUrl,
      model: r.model.id,
      apiKey,
      env,
      runId: this.runId,
      explicit: true,
      err: o.err ?? (() => {}),
    });
    // No race in chat: its lanes would hold the server's other slot while the user reads.
    const { race: _race, ...rest } = deps;
    const perms = o.permissions;
    const approve = o.asker.approvePlan?.bind(o.asker);
    const planTool = perms
      ? [exitPlanTool(perms, approve ? (plan) => approve(plan, perms.previousMode()) : undefined, () => this.emitMode())]
      : [];
    const agentTools = [todoTool((t) => this.setTodos(t)), taskTool(this.agents(), (req) => this.runTask(req))];
    // The first message waits for the MCP servers to connect, so their tools are there.
    if (o.mcp) await o.mcp.ready();
    const mcpTools = o.mcp?.tools() ?? [];
    // Web tools ask before they run (perm ASK_FIRST); ANU_WEB=0 leaves them out.
    const webTools = o.env.ANU_WEB === '0' ? [] : [webFetchTool({ fetch: o.fetch }), webSearchTool({ env: o.env, fetch: o.fetch })];
    const extraTools = [
      ...(o.resources ? toolsFor(o.resources) : []),
      ...(o.ext?.tools ?? []),
      ...mcpTools,
      ...webTools,
      notebookReadTool,
      notebookEditTool,
      ...(this.lsp ? [lspTool(this.lsp)] : []),
      ...(this.browser ? [browserTool(this.browser)] : []),
      ...backgroundTools(this.shells),
      ...planTool,
      ...agentTools,
    ];
    const lspHook = this.lsp && o.env.ANU_LSP_DIAGNOSTICS === '1' ? lspEditHook(this.lsp, o.root) : undefined;
    const toolHooks = chainHooks([o.ext?.toolHooks(), o.hooks?.toolHooks(), lspHook]);
    const chatDeps: AgentDeps = {
      ...rest,
      think: thinkingFor(o.env, this.level, r.model),
      sessionPath: this.sessionPath(this.runId),
      chat: true,
      observe: (rec) => this.observe(rec),
      steer: () => this.takeSteering(),
      ...(o.resources ? { system: systemFor(o.resources), contextFiles: o.resources.contextFiles } : {}),
      ...(this.style ? { system: withStyle(o.resources ? systemFor(o.resources) : {}, this.style) } : {}),
      ...(extraTools.length ? { extraTools } : {}),
      ...(toolHooks ? { toolHooks } : {}),
      ...(perms ? { permit: (name: string, args: Record<string, unknown>, readOnly: boolean) => this.permit(perms, name, args, readOnly) } : {}),
      ...(o.hooks?.has('PreCompact') ? { beforeCompact: (trigger, focus) => this.preCompact(trigger, focus) } : {}),
    };
    this.def = r.model;
    if (this.changed) {
      ledger.append('model_change', { ...this.changed, window: chatDeps.window });
      this.changed = null;
    }
    this.built = { deps: chatDeps, llm, close };
    return this.built;
  }

  /** A local server that answers 401 or 403 wants a key: say where parmanu looks for one (never the key itself). */
  private withKeyHint(msg: string): string {
    if (!/HTTP 40[13]\b/.test(msg) || !this.usingLocal) return msg;
    return `${msg}. The server wants a key: set ANU_API_KEY, or ANU_LLAMAFORGE_CONFIG to LlamaForge's config.json (anu config set env.ANU_LLAMAFORGE_CONFIG <path> keeps it)`;
  }

  /**
   * A router in multi-model mode loads a new model beside the old one, which can fill the GPU and the RAM. So before a
   * switch parmanu unloads the local model it was chatting with (only that one), and sends nothing if the unload fails.
   */
  private async unloadPrevious(baseUrl: string, apiKey: string | undefined, old: string, next: string): Promise<void> {
    const f = this.o.fetchFn ?? fetch;
    let loaded: boolean | undefined;
    try {
      loaded = (await listLocal(baseUrl, apiKey, f)).find((m) => m.id === old)?.loaded;
    } catch {
      return; // no model list (a plain server): nothing to unload
    }
    if (!loaded) return;
    try {
      await unloadLocal(baseUrl, apiKey, old, f);
    } catch (e) {
      throw new Error(
        `${old} is still loaded (${(e as Error).message}); unload it in LlamaForge before using ${next}, or set ANU_KEEP_LOADED=1 to keep both`,
      );
    }
    this.emit({ t: 'note', text: `Unloaded ${old} to make room for ${next}.` });
  }

  private observe(r: SessionRecord): void {
    if (r.k === 'msg' && r.m.role === 'assistant') this.emit({ t: 'assistant', text: r.m.content, toolCalls: r.m.toolCalls ?? [] });
  }

  /** Stops the running turn: the model request is cancelled and every running shell tree is killed by PID. */
  abort(): void {
    this.built?.llm.abort();
    // The subagents the turn waits on stop with it; background ones keep going (/agents stop ends them).
    for (const r of this.agentRuns.values()) if (!r.run.background && r.run.state === 'running') this.stopEntry(r);
    killAll();
  }

  /** The model's task list for this session. */
  todos(): Todo[] {
    return this.todoList;
  }

  private setTodos(todos: Todo[]): void {
    this.todoList = todos;
    mkdirSync(this.runDir(), { recursive: true });
    writeFileSync(join(this.runDir(), 'todos.json'), JSON.stringify(todos));
    this.emit({ t: 'todos', todos });
  }

  /** The task list saved with the session now open (none for a new one). */
  private loadTodos(): void {
    const p = join(this.runDir(), 'todos.json');
    try {
      this.todoList = existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Todo[]) : [];
    } catch {
      this.todoList = [];
    }
    this.emit({ t: 'todos', todos: this.todoList });
  }

  /** The subagents the task tool can start: agent files, then the built-in ones. */
  agents(): AgentDef[] {
    return this.o.resources?.agents ?? BUILTIN_AGENTS;
  }

  /** Subagents started in this chat, oldest first. */
  agentList(): AgentRun[] {
    return [...this.agentRuns.values()].map((r) => ({ ...r.run }));
  }

  /** Stops a running subagent; false when there is none with that id. */
  stopAgent(id: string): boolean {
    const r = this.agentRuns.get(id);
    if (!r || r.run.state !== 'running') return false;
    this.stopEntry(r);
    return true;
  }

  private stopEntry(r: RunEntry): void {
    r.stop = true;
    r.llm.abort();
  }

  /**
   * The task tool: a subagent with its own session in <run>/agents/<id>, the chat's tools (less NOT_FOR_SUBAGENTS, and
   * only the agent's own when its file lists them), permissions and hooks. In the foreground its report is the tool
   * result; in the background the tool returns at once and the report comes as the next message.
   */
  private async runTask(req: TaskRequest): Promise<string> {
    const parent = await this.build();
    const id = `${req.agent.name}-${++this.agentSeq}`;
    const dir = join(this.runDir(), 'agents', id);
    mkdirSync(dir, { recursive: true });
    const sub = this.subModel(req.agent);
    const { observe: _observe, steer: _steer, extraTools, system, think: _think, ...base } = parent.deps;
    const append = [system?.append, SUBAGENT_NOTE, req.agent.prompt].filter(Boolean).join('\n\n');
    const tools = (extraTools ?? []).filter((t) => !NOT_FOR_SUBAGENTS.includes(t.schema.name));
    const deps: AgentDeps = {
      ...base,
      llm: sub.llm,
      profile: sub.profile,
      think: sub.think,
      ...(sub.window ? { window: sub.window } : {}),
      ledger: new Ledger(join(dir, 'ledger.jsonl')),
      sessionPath: join(dir, 'session.jsonl'),
      loop: null,
      restart: null,
      design: null,
      system: { ...(system?.replace !== undefined ? { replace: system.replace } : {}), append },
      ...(tools.length ? { extraTools: tools } : {}),
      ...(req.agent.tools ? { only: req.agent.tools } : {}),
    };
    const run: AgentRun = { id, agent: req.agent.name, description: req.description, background: req.background, state: 'running', started: Date.now() };
    const entry: RunEntry = { run, llm: sub.llm, runId: this.runId };
    this.agentRuns.set(id, entry);
    this.emit({ t: 'agent', run: { ...run } });
    const work = this.subagentTurns(deps, req.prompt).then(
      (res) => this.endTask(entry, 'done', `${res.summary}${res.changed.length ? `\n\nFiles changed: ${res.changed.join(', ')}` : ''}`),
      (e) => this.endTask(entry, entry.stop ? 'stopped' : 'failed', `The ${req.agent.name} agent ${entry.stop ? 'was stopped by the user' : `failed: ${(e as Error).message}`}.`),
    );
    if (!req.background) return work;
    void work.then((text) => this.deliver(entry, text));
    return `Started ${id} in the background (${req.description}). Its report comes in a later message: go on with other work, and do not guess what it will find.`;
  }

  /** The subagent's run, then up to 3 more rounds while a SubagentStop hook sends it back. */
  private async subagentTurns(deps: AgentDeps, prompt: string): Promise<RunResult> {
    let res = await runAgent(deps, prompt);
    const hooks = this.o.hooks;
    for (let round = 0; hooks?.has('SubagentStop') && round < 3; round++) {
      const r = await hooks.fire('SubagentStop', { stop_hook_active: round > 0 });
      if (r.block === undefined) break;
      res = await continueAgent(deps, r.block);
    }
    return res;
  }

  private endTask(entry: RunEntry, state: AgentRun['state'], text: string): string {
    entry.run.state = state;
    entry.run.ms = Date.now() - entry.run.started;
    this.emit({ t: 'agent', run: { ...entry.run } });
    return text;
  }

  /** A background report goes to the model as the next message, in the session that started it. */
  private deliver(entry: RunEntry, text: string): void {
    if (entry.run.state === 'stopped' || entry.runId !== this.runId) return;
    const msg = `Background agent ${entry.run.id} (${entry.run.description}) ${entry.run.state === 'done' ? 'finished' : 'failed'}. Its report:\n\n${text}`;
    if (this.running) {
      this.followUps.push(msg);
      this.emitQueue();
    } else void this.prompt(msg, `[report from ${entry.run.id}]`);
  }

  /**
   * The model a subagent talks to: the agent's own when its file names a hosted model, else the chat's. A local model
   * other than the chat's would have to load beside it, so local agents use the chat's model. No live text: the
   * transcript shows only the main chat.
   */
  private subModel(agent: AgentDef): { llm: AbortableLLM; profile: Profile; think: AgentDeps['think']; window?: number } {
    const o = this.o;
    let r = resolveModel(this.reg(), this.model);
    if (agent.model) {
      try {
        const own = resolveModel(this.reg(), agent.model);
        if (own.providerName !== 'local') r = own;
      } catch {
        // An unknown model in an agent file: the chat's model does the job.
      }
    }
    const local = r.providerName === 'local';
    const baseUrl = local ? o.baseUrl : r.provider.baseUrl;
    const apiKey = local ? o.apiKey : (keyFor(o.env, this.reg(), r.providerName) ?? undefined);
    const profile = withEnvTemperature(profileForModel(r.model), o.env);
    const inner = o.makeLLM ? o.makeLLM(profile, baseUrl, apiKey) : makeClient({ ...r.provider, baseUrl }, r.model, apiKey ?? null, profile, o.env);
    const llm = new AbortableLLM(new LevelLLM(inner, () => this.level));
    return { llm, profile, think: thinkingFor(o.env, this.level, r.model), ...(r.model.contextWindow ? { window: r.model.contextWindow } : {}) };
  }

  /** The system prompt, tool schemas and conversation the next message would send, by estimate. */
  async contextUsage(): Promise<ContextUsage> {
    this.idle('measure the context');
    const { deps } = await this.build();
    const parts = contextParts(deps);
    const path = this.sessionPath(this.runId);
    const msgs = existsSync(path) ? Session.load(path).messages : [];
    const body = msgs.filter((m) => m.role !== 'system');
    const system = msgs.find((m) => m.role === 'system')?.content ?? parts.system;
    const rules = deps.contextFiles === false ? [] : loadRules(deps.root, deps.home ?? homedir(), deps.includeGlobal);
    return {
      ...(deps.window ? { window: deps.window } : {}),
      system: estTokens(system),
      tools: estTokens(JSON.stringify(parts.tools)),
      toolCount: parts.tools.length,
      messages: body.reduce((n, m) => n + estTokens(m.content) + (m.toolCalls ? estTokens(JSON.stringify(m.toolCalls)) : 0), 0),
      messageCount: body.length,
      files: rules.map((r) => ({ path: r.path, tokens: estTokens(r.text) })),
    };
  }

  private idle(what: string): void {
    if (this.running) throw new Error(`cannot ${what} while a turn is running`);
  }

  private drop(): void {
    this.built?.close();
    this.built = null;
  }

  /** An MCP server connected again (/mcp reconnect): the next message is built with its tools. */
  mcpChanged(): void {
    this.idle('reconnect an MCP server');
    this.drop();
  }

  /** New skills, prompt templates and system prompt (/reload): the next message is built with them. */
  setResources(resources: Resources): void {
    this.idle('reload');
    this.o.resources = resources;
    this.drop();
  }

  /** Switches the model now, or when the running turn ends. */
  setModel(model: string): void {
    if (this.running) {
      this.queuedModel = model;
      return;
    }
    this.applyModel(model);
  }

  private applyModel(model: string): void {
    this.changed = { from: this.changed?.from ?? this.model, to: model };
    this.model = model;
    this.drop();
    this.emit({ t: 'session', runId: this.runId, model });
  }

  newSession(): void {
    this.idle('start a new session');
    void this.endSession('clear');
    this.changed = null;
    this.drop();
    this.runId = newRunId();
    this.turns = 0;
    this.emit({ t: 'session', runId: this.runId, model: this.model });
    this.loadTodos();
  }

  resume(runId: string): void {
    this.idle('resume');
    if (!existsSync(this.sessionPath(runId))) throw new Error(`no session in run ${runId}`);
    this.drop();
    this.runId = runId;
    this.turns = 0;
    this.emit({ t: 'session', runId, model: this.model });
    this.loadTodos();
  }

  close(): void {
    this.drop();
    this.shells.killAll();
    void this.lsp?.close();
    void this.browser?.close();
  }

  /** The background shells of this chat (/bashes). */
  backgroundJobs(): Job[] {
    return this.shells.list();
  }

  killBackground(id: string): string {
    return this.shells.kill(id);
  }

  /** Leaves a turn mark (and a file checkpoint in a git repo) for the message about to be sent. */
  private mark(text: string): void {
    const dir = this.runDir();
    const n = readTurns(dir).length;
    const head = git(this.o.root, ['rev-parse', 'HEAD']);
    const base = head.code === 0 && head.out.trim() ? head.out.trim() : null;
    const cp = base ? this.saveCheckpoint(base, `${Date.now()}-${n}.json`) : null;
    this.openTurn = base && cp ? { turn: n, base, cp } : null;
    addTurn(dir, { line: lineCount(this.sessionPath(this.runId)), text, at: Date.now(), ...(cp ? { cp } : {}) });
  }

  /** The changed files as they are now, saved under the run for /rewind; null when they cannot be read. */
  private saveCheckpoint(base: string, name: string): string | null {
    try {
      const c: Checkpoint & { base: string } = { ...takeCheckpoint(this.o.root, base), base };
      mkdirSync(join(this.runDir(), 'checkpoints'), { recursive: true });
      writeFileSync(join(this.runDir(), 'checkpoints', name), JSON.stringify(c));
      return name;
    } catch {
      return null;
    }
  }

  /** The files as the turn left them, so that undoing the message can tell its changes from the ones made since. */
  private closeTurn(): void {
    const open = this.openTurn;
    this.openTurn = null;
    // Nothing here may keep the turn from being closed over, whatever is wrong with the run directory: without an end
    // checkpoint the message is undone whole.
    try {
      // The run or its marks may have changed under the turn: then there is no message to attach it to.
      if (!open || readTurns(this.runDir())[open.turn]?.cp !== open.cp) return;
      const end = this.saveCheckpoint(open.base, open.cp.replace(/\.json$/, '.end.json'));
      if (end) setTurnEnd(this.runDir(), open.turn, end);
    } catch {
      /* undone whole, then */
    }
  }

  private switchTo(runId: string): void {
    this.drop();
    this.runId = runId;
    this.turns = 0;
    this.emit({ t: 'session', runId, model: this.model });
    this.loadTodos();
  }

  /** A new session holding this one as it was before message `turn` (0-based); returns that message's text. */
  fork(turn: number): string {
    this.idle('fork');
    const text = readTurns(this.runDir())[turn]?.text;
    if (text === undefined) throw new Error(`no message ${turn + 1} in this session`);
    const from = this.runId;
    const id = newRunId();
    copyRun(this.runDir(from), this.runDir(id), turn);
    writeInfo(this.runDir(id), { parent: { run: from, turn } });
    this.switchTo(id);
    return text;
  }

  /** A new session with everything in this one; returns its run id. */
  clone(): string {
    this.idle('clone');
    const from = this.runId;
    if (!existsSync(this.sessionPath(from))) throw new Error('nothing to clone yet');
    const id = newRunId();
    copyRun(this.runDir(from), this.runDir(id), null);
    writeInfo(this.runDir(id), { parent: { run: from, turn: readTurns(this.runDir(from)).length } });
    this.switchTo(id);
    return id;
  }

  /**
   * Goes back to message `turn`: a fork taken just before it. summary goes in front of the next message, so the model
   * knows what the branch it left did. The files are undone by restoreFiles, before this is called.
   * Returns the message's text (the TUI puts it in the editor).
   */
  navigate(turn: number, opts: { summary?: string } = {}): string {
    this.idle('move in the tree');
    const t = readTurns(this.runDir())[turn];
    if (!t) throw new Error(`no message ${turn + 1} in this session`);
    const text = this.fork(turn);
    const summary = opts.summary?.trim() ? `Summary of a branch of this conversation that was left:\n${opts.summary.trim()}` : null;
    // What restoreFiles just said to the next message waits here with the summary for the new session's first one.
    this.pendingNote = [this.pendingNote, summary].filter(Boolean).join('\n\n') || null;
    return text;
  }

  /** The checkpoints around message `turn`: before it, and after its turn when it left one (else whole). */
  private checkpoints(turn: number): { start: Checkpoint & { base: string }; end?: Checkpoint; whole: boolean } {
    const t = readTurns(this.runDir())[turn];
    if (!t) throw new Error(`no message ${turn + 1} in this session`);
    if (!t.cp) throw new Error('no file checkpoint for that message (not a git repo, or written before 0.2.0)');
    // The run directory is the project's to write: a checkpoint is read as data and checked before any of it is used.
    const read = (name: string): Checkpoint & { base: string } => {
      let c: unknown = {};
      try {
        if (CHECKPOINT_NAME.test(name)) c = JSON.parse(readFileSync(join(this.runDir(), 'checkpoints', name), 'utf8'));
      } catch {
        /* unreadable: damaged */
      }
      const cp = c as Partial<Checkpoint & { base: string }>;
      if (!cp || typeof cp !== 'object' || typeof cp.base !== 'string' || damagedCheckpoint(cp as Checkpoint)) throw new Error('the file checkpoint is damaged');
      return cp as Checkpoint & { base: string };
    };
    const start = read(t.cp);
    return t.end ? { start, end: read(t.end), whole: false } : { start, whole: true };
  }

  /** What undoing message `turn`'s file changes would do now; nothing is written. */
  restorePreview(turn: number): RestorePreview {
    this.idle('preview a restore');
    let checkpoints: { start: Checkpoint & { base: string }; end?: Checkpoint; whole: boolean };
    try {
      checkpoints = this.checkpoints(turn);
    } catch (e) {
      // A checkpoint that cannot be read is named, not reported as a missing one.
      return { whole: false, changes: [], conflicts: [], refused: (e as Error).message };
    }
    const { start, end, whole } = checkpoints;
    if (whole) {
      const refused = checkpointProblem(this.o.root, start.base, start);
      try {
        return { whole, conflicts: [], changes: refused ? [] : wholeChanges(this.o.root, start.base, start), ...(refused ? { refused } : {}) };
      } catch (e) {
        return { whole, conflicts: [], changes: [], refused: refused ?? (e as Error).message };
      }
    }
    // The same rule the restore itself uses: a path that cannot be written is named before anything is read.
    const refused = filesProblem(this.o.root, pathsToFiles(pathsOf(start, end!)));
    if (refused) return { whole, changes: [], conflicts: [], refused };
    try {
      const plan = planUndo(this.o.root, start.base, start, end!);
      return { whole, changes: plan.changes, conflicts: plan.conflicts };
    } catch (e) {
      return { whole, changes: [], conflicts: [], refused: (e as Error).message };
    }
  }

  /**
   * Undoes message `turn`'s file changes; the conversation stays as it is. Files changed again since keep those
   * changes, except where they overlap the message's own (conflicts: left as they are; force puts those back exactly
   * as they were, after saving what is there). The next message tells the model. Throws, nothing written, when a
   * path is in the way.
   */
  restoreFiles(turn: number, opts: { force?: boolean } = {}): RestoreResult {
    this.idle('restore files');
    const { start, end, whole } = this.checkpoints(turn);
    const asked = readTurns(this.runDir())[turn]!.text;
    const n = turn + 1;
    if (whole) {
      const changes = wholeChanges(this.o.root, start.base, start);
      const refused = restoreCheckpoint(this.o.root, start.base, start);
      if (refused) throw new Error(`Nothing was restored: ${refused}`);
      const result = { changes, conflicts: [] };
      if (changes.length) this.remember(restoredNote(n, asked, result, 'The tree is exactly as it was then: files made since are gone.'));
      return result;
    }
    // A plan that cannot be made is a restore that writes nothing.
    const { plan, done } = this.undoPlan(() => {
      // The paths are checked before any of them is read: a checkpoint in the run directory is data, and its paths
      // may name a file outside the project.
      const paths = pathsOf(start, end!);
      const unreadable = filesProblem(this.o.root, pathsToFiles(paths));
      if (unreadable) throw new Error(unreadable);
      const plan = planUndo(this.o.root, start.base, start, end!);
      const done = opts.force ? planExact(this.o.root, start.base, start, plan.conflicts) : plan;
      const refused = filesProblem(this.o.root, done.writes);
      if (refused) throw new Error(refused);
      return { plan, done };
    });
    // What is replaced by force is kept: it is a version the user may want back.
    let saved = '';
    if (opts.force && plan.conflicts.length) {
      const name = `${readTurns(this.runDir())[turn]!.cp!.replace(/\.json$/, '')}.overwritten-${Date.now()}.json`;
      const { files, binary } = fileStates(this.o.root, plan.conflicts);
      mkdirSync(join(this.runDir(), 'checkpoints'), { recursive: true });
      writeFileSync(join(this.runDir(), 'checkpoints', name), JSON.stringify({ files, ...(binary ? { binary } : {}), base: start.base }));
      saved = ` What they had instead is saved as ${name} under checkpoints/ in the run directory.`;
    }
    const refused = writeFiles(this.o.root, done.writes);
    if (refused) throw new Error(`Nothing was restored: ${refused}`);
    const result = { changes: done.changes, conflicts: opts.force ? [] : plan.conflicts };
    if (result.changes.length) {
      const how = opts.force
        ? `Those files are exactly as they were then.${saved}`
        : `Later changes in them were kept: only the lines that message's turn put in or took out went back.`;
      this.remember(restoredNote(n, asked, result, how));
    }
    return result;
  }

  /** Runs what makes an undo plan; a plan that cannot be made is a restore that writes nothing. */
  private undoPlan<T>(make: () => T): T {
    try {
      return make();
    } catch (e) {
      throw new Error(`Nothing was restored: ${(e as Error).message}`);
    }
  }

  /** A short summary of what happened from message `turn` on, made by the session's model; focus says what to keep. */
  async branchSummary(turn: number, focus?: string): Promise<string> {
    this.idle('summarize');
    const t = readTurns(this.runDir())[turn];
    if (!t) throw new Error(`no message ${turn + 1} in this session`);
    const path = this.sessionPath(this.runId);
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(t.line) : [];
    const parts: string[] = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      let r: SessionRecord;
      try {
        r = JSON.parse(l);
      } catch {
        continue;
      }
      if (r.k !== 'msg') continue;
      const m = r.m;
      if (m.role === 'tool') parts.push(`[tool result] ${m.content.slice(0, 400)}`);
      else if (m.role === 'assistant')
        parts.push(`[assistant] ${m.content.slice(0, 1500)}${m.toolCalls?.length ? ` (tools: ${m.toolCalls.map((c) => c.name).join(', ')})` : ''}`);
      else parts.push(`[${m.role}] ${m.content.slice(0, 1500)}`);
    }
    if (!parts.length) return '';
    const transcript = parts.join('\n').slice(-24_000);
    const b = await this.build();
    b.llm.reset();
    const r = await b.llm.chat({
      messages: [
        {
          role: 'user',
          content: `Below is a branch of a coding conversation that the user is leaving to go back to an earlier point. Summarize it in under 150 words for whoever continues from that point: what was tried, what was decided, which files changed, what is still open. No preamble.${focus?.trim() ? `\nFocus on: ${focus.trim()}` : ''}\n\n${transcript}`,
        },
      ],
      maxTokens: 800,
      think: false,
    });
    return r.content.trim();
  }

  /** Compacts the session now; focus steers the handover note. */
  async compact(focus?: string): Promise<{ before: number; after: number }> {
    this.idle('compact');
    if (!existsSync(this.sessionPath(this.runId))) throw new Error('nothing to compact yet');
    const b = await this.build();
    b.llm.reset();
    const task = readTurns(this.runDir()).at(-1)?.text ?? 'Continue the work.';
    return compactNow(b.deps, task, focus);
  }

  name(name: string): void {
    writeInfo(this.runDir(), { name: name.trim() });
  }

  /** Labels message `turn`; an empty label removes it. */
  label(turn: number, label: string): void {
    const labels = { ...(readInfo(this.runDir()).labels ?? {}) };
    if (label.trim()) labels[String(turn)] = label.trim();
    else delete labels[String(turn)];
    writeInfo(this.runDir(), { labels });
  }
}
