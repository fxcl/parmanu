import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Asker, withLedger } from '../ask/asker';
import { repoOverview } from '../brief/workingset';
import { trimOutput } from '../capsule/trim';
import { keywordsOf, loadRules, selectRuleSections } from '../context/files';
import type { ToolHooks } from '../ext/types';
import type { RunResult, RunStatus } from '../foreman/shared';
import { changedFiles, fileAtRef, git, isRepo, revertFiles, snapshotBaseline } from '../git/git';
import { ContextOverflowError, InfraError } from '../llm/client';
import { Interrupted } from '../llm/abortable';
import type { Ledger } from '../ledger/ledger';
import type { Profile } from '../llm/profiles';
import type { ChatResult, ImagePart, LLM, Message, ToolCall, ToolSchema } from '../llm/types';
import { ledgerHint, libraryNote } from '../libindex/hints';
import type { LibIndex } from '../libindex/index';
import { bashTool } from '../tools/bash';
import { lookupTool } from '../tools/lookup';
import { editTool, globTool, grepTool, readTool, writeTool } from '../tools/fs';
import { noteTool } from '../tools/meta';
import { pipefail, runShell } from '../tools/shell';
import type { Tool, ToolContext } from '../tools/types';
import { atCheckpoint, type Checkpoint, restoreCheckpoint, takeCheckpoint } from './checkpoint';
import { compareRuns } from './baseline';
import { addEntry, checkFiles, failingEntries, type RatchetEntry } from './ratchet';
import { AFTER_GREEN, COMPACT_REQUEST, DONE_NUDGE, systemPrompt, taskMessage } from './prompt';
import { assertGap, gapNote, scriptOf } from './checkgap';
import { siblingNote, siblingSites } from './siblings';
import { type Race, startRace } from './race';
import { estimate, lastTurn, Session, type SessionRecord, shrinkToolResults } from './session';
import { Loops, Repeats, stallNote } from './guards';
import { outputHeader } from './shape';
import { CallSiteTracker, callSiteFromEnv } from './callsite';
import { HangGuard, hangFromEnv } from './hang';
import { whyFromEnv, whyNote } from './why';
import { countLine, type TestCount, testAhead, testCount, testScore } from './testcount';
import { type Best, closeness, describeRun, Thrash, THRASH_NOTE } from './thrash';
import { clipNote, codeView, LOOP, LOOP_REQUEST, type LoopOpts, Looper, loopFromEnv, passMessage } from './looper';
import { type RestartOpts, Restarter, restartFromEnv, restartMessage } from './restart';
import { fullSchemas } from './fullprompt';
import { DESIGN, DESIGN_SYSTEM, type DesignOpts, Designer, designFromEnv, BUG_NOTE, designMessage, designRequest, parseDesigns } from './design';
import { BASELINE, FINISH, SET_CHECK } from './tools';
import { type Budget, budgetFor } from './window';

export interface AgentDeps {
  root: string;
  llm: LLM;
  profile: Profile;
  asker: Asker;
  ledger: Ledger;
  wallMs: number;
  includeGlobal: boolean;
  /** The installed-library index: the lookup tool, and notes under check output that names a missing symbol. */
  lib?: LibIndex;
  /** The measured context window of one server slot, in tokens. */
  window: number;
  sessionPath: string;
  home?: string;
  maxTurns?: number;
  shellTimeoutMs?: number;
  checkTimeoutMs?: number;
  /** Turns without a change to the diff, after the check passed, before the run is nudged and then ended. */
  doneAfter?: number;
  /** Thinking tokens: deep on the first turn and after a failure, routine otherwise. */
  think?: { deep: number; routine: number };
  /** Adaptive thinking: deep turns ask the model to think, routine turns ask it not to. Undefined reads ANU_ADAPTIVE_THINK. */
  adaptiveThink?: boolean;
  /** A check run longer than this gets one note asking for a faster check. */
  slowCheckMs?: number;
  /** The project's own test command (verify in anu.toml). A failing finish is sent back once with its output. */
  projectVerify?: string;
  /** Race whole-file samples, written from scratch on a second server slot, against the agent. Needs projectVerify. */
  race?: {
    thinkBudget?: number;
    /** Concurrent sampling lanes; one per server slot beyond the agent's. */
    lanes?: number;
    /** Agent turns without more tests passing before the race's best near-miss may replace the agent's code. */
    stallTurns?: number;
  };
  /** Looped episodes (looper.ts); null turns them off. Defaults to ANU_LOOP* from the environment. */
  loop?: LoopOpts | null;
  /** RestartSmart options; null turns it off, undefined reads ANU_RESTART. */
  restart?: RestartOpts | null;
  /** Design switch on stall (design.ts); null turns it off, undefined reads ANU_DESIGN. */
  design?: DesignOpts | null;
  /** Call-site hint on a repeated compile error (callsite.ts); undefined reads ANU_CALLSITE. */
  callsite?: boolean;
  /** Hang guard: scaled check timeout and a hang note (hang.ts); undefined reads ANU_HANG. */
  hang?: boolean;
  /** Failure reasons after the output tail (why.ts); undefined reads ANU_WHY. */
  why?: boolean;
  /** The longer standing guide (prompt.ts LONG_GUIDE) or the full one with long tool descriptions (fullprompt.ts). Undefined reads ANU_PROMPT. */
  promptMode?: PromptMode;
  /** Chat: a plain answer with no file edited this turn is the reply to the user, and ends the turn. */
  chat?: boolean;
  /** Sees every record written to the session file (the chat transcript). Read-only. */
  observe?: (r: SessionRecord) => void;
  /** Chat: more tools (docs, skill) offered after the built-in ones. Undefined in runs and evals. */
  extraTools?: Tool[];
  /** Chat: replace the system prompt, or add to its end (--system-prompt, SYSTEM.md, skills). */
  system?: { replace?: string; append?: string };
  /** Chat: false leaves AGENTS.md and CLAUDE.md out of the system prompt (--no-context-files). */
  contextFiles?: boolean;
  /** Chat: the messages the user typed while the turn ran; taken after each step, before the next model call. */
  steer?: () => string[];
  /** Chat: hook commands and extensions around every tool call (src/ext). Undefined in runs and evals. */
  toolHooks?: ToolHooks;
  /** Chat: may this call run (src/perm)? A string refuses it and goes back to the model. Undefined in runs and evals. */
  permit?: (name: string, args: Record<string, unknown>, readOnly: boolean) => Promise<string | null>;
  /** Chat: runs before every compaction (PreCompact hooks); manual is /compact, auto is the window filling up. */
  beforeCompact?: (trigger: 'manual' | 'auto', focus?: string) => Promise<void>;
  /** Chat subagents: only these tools are offered and run (finish always; set_check and baseline with bash). Undefined: all. */
  only?: string[];
}

const TOOLS: Tool[] = [readTool, editTool, writeTool, globTool, grepTool, bashTool, noteTool];
const SCHEMAS = [...TOOLS.map((t) => t.schema), SET_CHECK, BASELINE, FINISH];
const LIB_SCHEMAS = [...SCHEMAS.slice(0, TOOLS.length), lookupTool.schema, ...SCHEMAS.slice(TOOLS.length)];
/** lookup is offered only when the run has a library index. */
const FULL = { plain: fullSchemas(SCHEMAS), lib: fullSchemas(LIB_SCHEMAS) };
export type PromptMode = 'short' | 'long' | 'full';
export const promptModeFromEnv = (env: Record<string, string | undefined>): PromptMode =>
  env.ANU_PROMPT === 'full' ? 'full' : env.ANU_PROMPT === 'long' ? 'long' : 'short';
const modeOf = (deps: AgentDeps): PromptMode => deps.promptMode ?? promptModeFromEnv(process.env);
const baseSchemas = (deps: AgentDeps) =>
  modeOf(deps) === 'full' ? (deps.lib ? FULL.lib : FULL.plain) : deps.lib ? LIB_SCHEMAS : SCHEMAS;
const allSchemas = (deps: AgentDeps) =>
  deps.extraTools?.length ? [...baseSchemas(deps), ...deps.extraTools.map((t) => t.schema)] : baseSchemas(deps);
/** Whether a subagent limited to `only` may use the tool; the checks run commands, so they come with bash. */
const allowed = (only: string[] | undefined, name: string) =>
  !only || name === FINISH.name || only.includes(name) || ((name === SET_CHECK.name || name === BASELINE.name) && only.includes('bash'));
const schemasFor = (deps: AgentDeps) => (deps.only ? allSchemas(deps).filter((s) => allowed(deps.only, s.name)) : allSchemas(deps));
const BY_NAME = new Map([...TOOLS, lookupTool].map((t) => [t.schema.name, t]));
/** Chat: a reply with no text gets one nudge to answer in words. Runs and evals never send it. */
const CHAT_SAY_IT = 'Your reply had no text. Answer the user in plain words now: what you found or did. Do not call a tool.';

interface CheckRun {
  code: number;
  output: string;
  diff: string;
  /** Failure reasons pulled from the whole output (why.ts), shown after the tail; '' when off or none parse. */
  why?: string;
}

interface State {
  deps: AgentDeps;
  session: Session;
  budget: Budget;
  ctx: ToolContext;
  task: string;
  base: string;
  deadline: number;
  turn: number;
  check: string | null;
  lastCheck: CheckRun | null;
  green: Checkpoint | null;
  greenTurn: number;
  /** Turns in a row, after the check passed, in which the diff did not change. */
  idle: number;
  nudged: boolean;
  finishRejected: boolean;
  /** The server turned a prompt away as too long and the conversation was compacted for it. Once a run. */
  overflowed: boolean;
  ratchet: RatchetEntry[];
  ratchetWarned: boolean;
  deep: boolean;
  lastEditFailed: boolean;
  noCall: number;
  checkTurn: number | null;
  fixTurn: number | null;
  sent: string[];
  repeats: Repeats;
  /** The check command already told that it is slow. */
  slowWarned: string | null;
  race: Race | null;
  projectRejected: boolean;
  lastProject: { diff: string; code: number; output: string } | null;
  /** The best check result so far (testScore) and the turn it was reached: no gain for many turns is a stall. */
  progress: { score: number; turn: number };
  /** Test count of the last check run, for the change shown in the next one. */
  lastCount: TestCount | null;
  /** Score of the last race near-miss considered for adoption, so each is weighed once. */
  adopted: number;
  /** Turns in a row in which every command was refused as a repeat; a stuck model needs more than the refusal. */
  refusedTurns: number;
  loops: Loops;
  /** Whole-file rewrites that stopped getting closer (java/hangman): keeps the closest failing version. */
  thrash: Thrash;
  /**
   * The failing version that came closest over the whole run (crust go/forth peaked at 39/49, then ran out of time on
   * a worse one). Unlike thrash.best, restarts and design switches do not clear it: a run that ends on a limit hands it in.
   */
  handin: Best | null;
  /** Looped episodes: short passes that each start from the packet, the code and the loop note. */
  looper: Looper | null;
  /** RestartSmart: a rare fresh start from the closest code, with the stalled attempt kept on the side. */
  restarter: Restarter | null;
  /** Design switch: a rare from-scratch rewrite under a different design, named by a fresh-context call. */
  designer: Designer | null;
  /** Shows the test lines a repeated compile error points at. */
  callsites: CallSiteTracker | null;
  hang: HangGuard | null;
  why: boolean;
  /** testScore of the last check run. */
  lastScore: number;
  /** The task message as first sent (x): every pass starts from it, byte for byte. */
  packet: string;
}

const persisted = (a: State) => ({
  base: a.base,
  task: a.task,
  turn: a.turn,
  check: a.check,
  green: a.green,
  greenTurn: a.greenTurn,
  idle: a.idle,
  nudged: a.nudged,
  finishRejected: a.finishRejected,
  ratchet: a.ratchet,
  ratchetWarned: a.ratchetWarned,
  checkTurn: a.checkTurn,
  fixTurn: a.fixTurn,
  sent: a.sent,
  loopPass: a.looper?.pass,
  loopNote: a.looper?.note,
  packet: a.packet,
});

function makeCtx(deps: AgentDeps, asker: Asker): ToolContext {
  return {
    root: deps.root,
    ledger: deps.ledger,
    edits: [],
    shellTimeoutMs: deps.shellTimeoutMs ?? 300_000,
    ask: (t) => asker.ask(t),
    approveDestructive: (cmd) => asker.approveDestructive(cmd),
    lib: deps.lib,
  };
}

function rulesFor(deps: AgentDeps, task: string): string {
  if (deps.contextFiles === false) return '';
  const rules = loadRules(deps.root, deps.home ?? homedir(), deps.includeGlobal);
  return rules.length ? selectRuleSections(rules, keywordsOf(task), 1500) : '';
}

/** The system message: the built-in prompt or the chat's replacement, then anything the chat appends. */
function systemFor(deps: AgentDeps, task: string): string {
  const base =
    deps.system?.replace ??
    systemPrompt(rulesFor(deps, task), { lookup: Boolean(deps.lib), long: modeOf(deps) === 'long', full: modeOf(deps) === 'full' });
  return deps.system?.append ? `${base}\n\n${deps.system.append}` : base;
}

/** What the next request starts with, for /context: the system message and the tool schemas. */
export function contextParts(deps: AgentDeps): { system: string; tools: ToolSchema[] } {
  return { system: systemFor(deps, ''), tools: schemasFor(deps) };
}

function newState(deps: AgentDeps, session: Session, task: string, base: string): State {
  const asker = withLedger(deps.asker, deps.ledger);
  return {
    deps,
    session,
    budget: budgetFor(deps.window, deps.profile.maxOutputCeiling),
    ctx: makeCtx(deps, asker),
    task,
    base,
    deadline: Date.now() + deps.wallMs,
    turn: 0,
    check: null,
    lastCheck: null,
    green: null,
    greenTurn: 0,
    handin: null,
    idle: 0,
    nudged: false,
    finishRejected: false,
    overflowed: false,
    ratchet: [],
    ratchetWarned: false,
    deep: true,
    lastEditFailed: false,
    noCall: 0,
    checkTurn: null,
    fixTurn: null,
    sent: [],
    repeats: new Repeats(),
    slowWarned: null,
    race: null,
    projectRejected: false,
    lastProject: null,
    progress: { score: -1, turn: 0 },
    lastCount: null,
    adopted: 0,
    refusedTurns: 0,
    loops: new Loops(),
    thrash: new Thrash(),
    looper: (() => {
      const o = deps.loop !== undefined ? deps.loop : loopFromEnv(process.env);
      return o ? new Looper(o) : null;
    })(),
    restarter: (() => {
      const o = deps.restart !== undefined ? deps.restart : restartFromEnv(process.env);
      return o ? new Restarter(o) : null;
    })(),
    callsites: (deps.callsite ?? callSiteFromEnv(process.env)) ? new CallSiteTracker() : null,
    hang: (deps.hang ?? hangFromEnv(process.env)) ? new HangGuard() : null,
    why: deps.why ?? whyFromEnv(process.env),
    designer: (() => {
      const o = deps.design !== undefined ? deps.design : designFromEnv(process.env);
      return o ? new Designer(o) : null;
    })(),
    lastScore: -1,
    packet: '',
  };
}

const STUCK_NOTE = (turns: number, failing: string) =>
  `Stop probing. For ${turns} turns in a row every command you sent was one the harness had already run on this same code, so nothing new can come of it.${failing}Pick the most likely cause from what you have already seen and, in your next reply, edit the source file to fix it. If you cannot tell the cause, read the source file and the test that fails, then edit.`;

const projectCheckNote = (deps: AgentDeps) =>
  deps.projectVerify
    ? `\n\nThe project's tests are already registered as your check: \`${deps.projectVerify}\`. The harness runs them after every edit and shows you the result, so you do not need to run them yourself or call set_check.`
    : '';

/** images (chat only) go with the first user message; a later rebuild of that message from the packet leaves them out. */
export async function runAgent(deps: AgentDeps, task: string, images?: ImagePart[]): Promise<RunResult> {
  if (!isRepo(deps.root)) throw new Error(`${deps.root} is not inside a git repository`);
  const base = snapshotBaseline(deps.root);
  // Names only, in the background; the first model turn never waits for it.
  void deps.lib?.warm();
  const session = new Session(deps.sessionPath);
  session.onWrite = deps.observe;
  const a = newState(deps, session, task, base);
  a.packet = taskMessage(task, repoOverview(deps.root, 1500), deps.window) + projectCheckNote(deps);
  const messages: Message[] = [
    { role: 'system', content: systemFor(deps, task) },
    { role: 'user', content: a.packet, ...(images?.length ? { images } : {}) },
  ];
  // The project's own tests are the check from the start. A 9B ran them by hand for 115 turns and ignored twelve
  // nudges to register them (h2h cpp/binary-search-tree), so no edit got its result attached.
  if (deps.projectVerify) {
    a.check = deps.projectVerify;
    a.checkTurn = 0;
  }
  session.start({ task, model: deps.profile.model, base, window: deps.window }, messages);
  deps.ledger.append('run_start', { task, model: deps.profile.model, base, window: deps.window, mode: 'agent' });
  if (deps.race && deps.projectVerify) {
    a.race = startRace({
      root: deps.root,
      llm: deps.llm,
      ledger: deps.ledger,
      task,
      verify: deps.projectVerify,
      deadline: a.deadline,
      thinkBudget: deps.race.thinkBudget,
      lanes: deps.race.lanes,
    });
    deps.ledger.append('race_start', { racing: Boolean(a.race) });
  }
  return guarded(a);
}

type Persisted = Partial<ReturnType<typeof persisted>>;

/** Puts back what a session's last state record saved. */
function restoreState(a: State, st: Persisted): void {
  a.turn = st.turn ?? 0;
  a.check = st.check ?? null;
  a.green = st.green ?? null;
  a.greenTurn = st.greenTurn ?? 0;
  a.idle = st.idle ?? 0;
  a.nudged = st.nudged ?? false;
  a.finishRejected = st.finishRejected ?? false;
  a.ratchet = st.ratchet ?? [];
  a.ratchetWarned = st.ratchetWarned ?? false;
  a.checkTurn = st.checkTurn ?? null;
  a.fixTurn = st.fixTurn ?? null;
  a.sent = st.sent ?? [];
  a.packet = st.packet ?? taskMessage(a.task, repoOverview(a.deps.root, 1500), a.deps.window) + projectCheckNote(a.deps);
  if (a.looper) {
    a.looper.pass = st.loopPass ?? 1;
    a.looper.note = st.loopNote ?? '';
  }
}

/** Continues a run from its session file: after a crash, Ctrl-C, a model reload, or with a different window. */
export async function resumeAgent(deps: AgentDeps): Promise<RunResult> {
  const session = Session.load(deps.sessionPath);
  session.onWrite = deps.observe;
  void deps.lib?.warm();
  const st = session.state as Persisted;
  const task = st.task ?? session.meta?.task ?? '';
  const base = st.base ?? session.meta?.base ?? '';
  if (!task || !base) throw new Error('the session has no task or base to resume from');
  const a = newState(deps, session, task, base);
  restoreState(a, st);
  deps.ledger.append('resume', { turn: a.turn, window: deps.window, tokens: session.tokens(), compactions: session.compactions });
  session.push({ role: 'user', content: 'The run was interrupted and has now resumed. Continue where you left off; re-read any file you are about to edit.' });
  return guarded(a);
}

/** The next message in a chat: the same session and work tree, a fresh clock, fresh stall counters, a new request. */
export async function continueAgent(deps: AgentDeps, message: string, images?: ImagePart[]): Promise<RunResult> {
  const session = Session.load(deps.sessionPath);
  session.onWrite = deps.observe;
  void deps.lib?.warm();
  const st = session.state as Persisted;
  const base = st.base ?? session.meta?.base ?? '';
  if (!base) throw new Error('the session has no base to continue from');
  // The turn limit counts from here, not from the start of the session.
  const turnsSoFar = st.turn ?? 0;
  const a = newState({ ...deps, maxTurns: turnsSoFar + (deps.maxTurns ?? 150) }, session, message, base);
  restoreState(a, st);
  a.idle = 0;
  a.nudged = false;
  a.finishRejected = false;
  deps.ledger.append('user_message', { text: message });
  deps.ledger.append('run_start', { task: message, model: deps.profile.model, base, window: deps.window, mode: 'continue' });
  session.push({ role: 'user', content: message, ...(images?.length ? { images } : {}) });
  return guarded(a);
}

/** A compaction the user asked for (/compact in a chat), with an optional focus line for the handover note. */
export async function compactNow(deps: AgentDeps, task: string, focus?: string): Promise<{ before: number; after: number }> {
  const session = Session.load(deps.sessionPath);
  session.onWrite = deps.observe;
  const st = session.state as Persisted;
  const base = st.base ?? session.meta?.base ?? '';
  if (!base) throw new Error('the session has no base to compact');
  const a = newState(deps, session, task, base);
  restoreState(a, st);
  const before = session.tokens();
  await compact(a, 'manual', focus?.trim() || undefined);
  return { before, after: session.tokens() };
}

async function guarded(a: State): Promise<RunResult> {
  try {
    return await loop(a);
  } catch (e) {
    if (e instanceof Interrupted) {
      a.deps.ledger.append('interrupted', { turn: a.turn });
      return result(a, 'stopped', false, 'Interrupted.');
    }
    if (e instanceof InfraError) {
      a.deps.ledger.append('infra_error', { message: e.message });
      if (e instanceof ContextOverflowError) {
        // Resuming would send the same prompt; only a smaller conversation or a larger window can help.
        const hint = a.overflowed ? 'It still does not fit after compacting' : 'The conversation does not fit the window the server serves';
        return result(a, 'infra_error', false, `${e.message}. ${hint}: give the server a larger context, or set ANU_CTX to the size it really serves. The session is saved; resume it with: anu resume`);
      }
      return result(a, 'infra_error', false, `${e.message}. The session is saved; resume it with: anu resume`);
    }
    throw e;
  } finally {
    a.race?.stop();
  }
}

/** The project's test command on the tree as it is, run once per distinct diff. */
async function projectRun(a: State): Promise<{ code: number; output: string }> {
  const diff = diffNow(a);
  if (a.lastProject?.diff === diff) return a.lastProject;
  const r = await runShell(pipefail(a.deps.projectVerify!), a.deps.root, a.deps.checkTimeoutMs ?? 180_000);
  a.lastProject = { diff, code: r.timedOut ? 124 : r.code, output: r.output };
  a.deps.ledger.append('project_check', { turn: a.turn, code: a.lastProject.code });
  return a.lastProject;
}

/**
 * Before the harness ends a run on its own (idle, or a plain answer), the project's tests must agree. The model's
 * check can be a homemade test that passes while the real tests fail (h2h cpp/knapsack and javascript/bowling ended
 * that way). Returns the message to send the model when they fail, or null when the run may end.
 */
async function projectBlocksEnd(a: State): Promise<string | null> {
  if (!a.deps.projectVerify) return null;
  const p = await projectRun(a);
  if (p.code === 0) return null;
  a.idle = 0;
  a.deep = true;
  a.deps.ledger.append('end_refused', { turn: a.turn, code: p.code });
  return `Not finished: your check passes, but the project's tests \`${a.deps.projectVerify}\` fail with the current code (exit ${p.code}).
${tail(p.output, 2500)}
Fix the code so these tests pass; your own check is not enough.`;
}

/** When a raced sample has passed: writes it to the repo and, if the project's tests pass there too, ends the run. */
async function takeRace(a: State): Promise<RunResult | null> {
  const files = a.race?.won();
  if (!files) return null;
  a.race = null;
  const { root } = a.deps;
  const before = new Map<string, string | null>();
  for (const [p, t] of files) {
    const f = join(root, p);
    before.set(p, existsSync(f) ? readFileSync(f, 'utf8') : null);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, t);
  }
  const run = await projectRun(a);
  a.deps.ledger.append('race_won', { turn: a.turn, files: [...files.keys()], code: run.code });
  if (run.code === 0) {
    a.session.setState(persisted(a));
    return result(a, 'done', true, `A from-scratch rewrite of ${[...files.keys()].join(', ')} passed the project's tests.`);
  }
  for (const [p, t] of before) {
    if (t === null) rmSync(join(root, p), { force: true });
    else writeFileSync(join(root, p), t);
  }
  return null;
}

/**
 * The stall shift: when the agent's check has not improved for many turns and the race holds a near-miss that passes
 * more of the project's tests than the agent's code does, the near-miss replaces it and the agent continues from
 * there. Deterministic proof only (test counts), never a model's opinion.
 */
/** When whole-file rewrites have stopped getting closer, puts the closest version back and pauses rewrites of it. */
function thrashNote(a: State): string | null {
  if (a.green || !a.thrash.due(a.turn)) return null;
  const t = a.thrash.fire(a.turn);
  const { root } = a.deps;
  let restored = !atCheckpoint(root, a.base, t.best.cp);
  // The tree may no longer let it (a directory where a file was): the model is then told what it really holds.
  const refused = restored ? restoreCheckpoint(root, a.base, t.best.cp) : null;
  restored = restored && refused === null;
  // Only when the tree holds that version again does its check result describe the tree; otherwise the last run's
  // result stays, and the model is shown the failure the tree really gives.
  if (!refused) a.lastCheck = { code: 1, output: t.best.output, diff: diffNow(a) };
  a.deep = true;
  a.deps.ledger.append('thrash', { turn: a.turn, files: t.files, rewrites: t.rewrites, checks: t.checks, bestTurn: t.best.turn, restored, ...(refused ? { refused } : {}) });
  return THRASH_NOTE(t, restored, tail(t.best.output, 1500), refused);
}

async function adoptBest(a: State): Promise<string | null> {
  const best = a.race?.best();
  if (!best || a.green || best.score <= a.adopted) return null;
  const stalled = a.turn - a.progress.turn;
  if (stalled < (a.deps.race?.stallTurns ?? 10)) return null;
  a.adopted = best.score;
  const mine = await projectRun(a);
  const ahead = testAhead(1, best.output, mine.code, mine.output);
  const files = [...best.files.keys()];
  a.deps.ledger.append('race_adopt', { turn: a.turn, race: best.count, mine: testCount(mine.output), adopted: ahead });
  if (!ahead) return null;
  for (const [p, t] of best.files) {
    const f = join(a.deps.root, p);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, t);
  }
  a.progress = { score: a.progress.score, turn: a.turn };
  const theirs = countLine(best.count) ?? 'more tests pass';
  const ours = countLine(testCount(mine.output)) ?? 'no tests ran';
  return `Note from the harness: for ${stalled} turns your changes have not made more tests pass. A separate from-scratch attempt got further (${theirs}; with your code, ${ours}). Its version of ${files.join(', ')} is now in the repository. Re-read those files before editing, then fix what still fails:
${tail(best.output, 1500)}`;
}

function result(a: State, status: RunStatus, verified: boolean, summary: string): RunResult {
  const changed = changedFiles(a.deps.root, a.base);
  a.deps.ledger.append('final', { status, verified, changed, summary, turns: a.turn, compactions: a.session.compactions });
  return { status, verified, changed, falseClaims: 0, asks: 0, assumptions: 0, summary };
}

/**
 * What the work tree looks like now: the diff of tracked files plus the size and mtime of each new file the agent
 * wrote with its file tools. Those matter because the check is often a new script, and rewriting it must count as a
 * change (M2, django-13794). Other untracked files (test databases, caches) are noise and would keep idle at zero.
 */
const diffNow = (a: State) => {
  const extra = [...new Set(a.ctx.edits.filter((e) => e.ok).map((e) => e.path))]
    .filter((f) => fileAtRef(a.deps.root, a.base, f) === null)
    .sort()
    .map((f) => {
      try {
        const st = statSync(join(a.deps.root, f));
        return `${f}\u0000${st.size}\u0000${st.mtimeMs}`;
      } catch {
        return f;
      }
    });
  return `${git(a.deps.root, ['diff', a.base]).out}\u0000${extra.join('\n')}`;
};

/**
 * Thinking budgets. M2 ledgers: the 27B generates about 60 tokens/s and filled a 3072-token routine budget on 20 of 50
 * turns that were only reads, greps and test runs, 50-60 s each. Deep thinking stays for turn 1 and after failures.
 */
/**
 * gn3: 146 routine turns hit a 1,536-token thinking cap (36% of wall time) and were mostly followed by a throwaway
 * probe; routine turns are tool picks, so they get little. Deep thinking is for planning a fix after a failure.
 */
export const DEFAULT_THINK = { deep: 4096, routine: 384 };

/**
 * ANU_ADAPTIVE_THINK=1: a model served with reasoning off (the 9B preset) never thinks, not even when planning a fix
 * after a failure. The persistent 9B failures (go/bowling, java/pov, rust/doubly-linked-list) are logic errors the
 * model repeats; adaptive thinking spends tokens only on the turns already marked deep.
 */
export function adaptiveThinkFromEnv(env: Record<string, string | undefined>): boolean {
  return env.ANU_ADAPTIVE_THINK === '1';
}

/** ANU_THINK="deep,routine" overrides the budgets, for A/B runs. */
export function thinkFromEnv(env: Record<string, string | undefined>): { deep: number; routine: number } {
  const [d, r] = (env.ANU_THINK ?? '').split(',').map((x) => Number(x.trim()));
  return d > 0 && r > 0 ? { deep: d, routine: r } : DEFAULT_THINK;
}

/**
 * A command whose output shows failing tests or an error. Exit codes are not enough: `pytest ... | tail` exits 0.
 * A turn like that is investigation, not idling (sphinx-8035, M2: the run was ended while chasing 9 regressions).
 */
const SHOWS_FAILURE = /^exit code [1-9]|\bFAILED\b|\b[1-9]\d* (failed|errors?)\b|Traceback \(most recent call last\)/m;

async function runCheck(a: State): Promise<CheckRun> {
  const started = Date.now();
  a.hang?.forCheck(a.check!);
  const limit = a.hang ? a.hang.timeout(a.deps.checkTimeoutMs ?? 180_000) : (a.deps.checkTimeoutMs ?? 180_000);
  const r = await runShell(pipefail(a.check!), a.deps.root, limit);
  const ms = Date.now() - started;
  const hung = a.hang?.onRun(ms, r.timedOut, limit) ?? '';
  if (hung) a.deps.ledger.append('hang', { turn: a.turn, limitMs: limit, longestMs: a.hang!.longestMs, n: a.hang!.hangs });
  // sympy-13878, gn4: 17 check runs of 100-180 s each were 1,370 s of a 2,121 s run that then hit the time limit.
  // The project's own tests take as long as they take; the model cannot make them faster.
  const tooSlow = !r.timedOut && ms > (a.deps.slowCheckMs ?? 30_000) && a.slowWarned !== a.check && a.check !== a.deps.projectVerify;
  if (tooSlow) a.slowWarned = a.check;
  const slow = hung
    ? hung
    : r.timedOut
    ? `\n\nThe check did not finish in time. It runs after every edit, so a slow check costs that long every time. Make it fast (run only the tests or the example that show the problem, with small inputs), then call set_check again.`
    : tooSlow
      ? `\n\nThis check took ${Math.round(ms / 1000)} s, and it runs after every edit. Make it faster before going on: test only the cases the task is about, with small inputs, or run one test with the project's runner. Then call set_check again.`
      : '';
  const count = testCount(r.output);
  const header = outputHeader(r.code, r.output, a.lastCount);
  a.lastCount = count;
  const score = testScore(r.code, r.output);
  a.lastScore = score;
  if (score > a.progress.score) a.progress = { score, turn: a.turn };
  const why = a.why && r.code !== 0 && !r.timedOut ? whyNote(a.deps.root, r.output) : '';
  if (why) a.deps.ledger.append('why', { turn: a.turn, chars: why.length });
  const run = { code: r.code, output: header + r.output + slow, diff: diffNow(a), why };
  // Only changed code is ranked: the untouched stub compiles, and restoring it would throw the work away.
  if (r.code === 0) a.thrash.onPass();
  else if (changedFiles(a.deps.root, a.base).length) {
    a.thrash.onFail(a.turn, r.code, r.output, () => takeCheckpoint(a.deps.root, a.base));
    if (closer(r.code, r.output, a.handin)) a.handin = { cp: takeCheckpoint(a.deps.root, a.base), score: closeness(r.code, r.output), turn: a.turn, output: r.output };
  }
  a.lastCheck = run;
  a.deps.ledger.append('check', { cmd: a.check, code: r.code, turn: a.turn });
  return run;
}

/**
 * Whether a failed run is closer to passing than the best so far. Two test counts with different totals compare tests
 * passed (testAhead: a smaller total usually hides tests behind a build error); otherwise closeness decides.
 */
function closer(code: number, output: string, best: { score: number; output: string } | null): boolean {
  if (!best) return true;
  const score = closeness(code, output);
  if (score >= 1 && best.score >= 1) return testAhead(code, output, 1, best.output);
  return score > best.score;
}

const tail = (s: string, n = 3000) => (s.length > n ? `[...]\n${s.slice(-n)}` : s);

/**
 * A check run as the model sees it: the output's tail, then (ANU_WHY) the failure reasons from the whole output.
 * When the tail cut the front, the summary line (outputHeader) is repeated after it, since it was cut too.
 */
const shown = (run: CheckRun, n = 3000) => {
  const t = tail(run.output, n);
  if (!run.why) return t;
  const head = run.output.length > n ? run.output.split('\n', 1)[0] : '';
  return `${t}${/^Summary:/.test(head) ? `\n\n${head}` : ''}${run.why}`;
};

/** Edits this turn to files that existed at the start; a new scratch script doesn't count as a fix. */
const editedTracked = (a: State) => a.ctx.edits.some((e) => e.ok && fileAtRef(a.deps.root, a.base, e.path) !== null);

/**
 * Whether any file that existed at the start differs from it now, whichever turn or tool changed it. A check that
 * passes while this is false does not show the problem (matplotlib-25311, gn3: green with only a repro script).
 */
const sourceChanged = (a: State) => git(a.deps.root, ['diff', '--name-only', a.base]).out.trim() !== '';

const NO_SOURCE_CHANGE = (cmd: string) =>
  `The check \`${cmd}\` passes, but no file of the repository differs from the start yet, so it does not show the problem. Make it fail on the original code (assert the expected behaviour), then call set_check again.`;

const readIn = (root: string) => (f: string) => {
  try {
    return readFileSync(join(root, f), 'utf8');
  } catch {
    return null;
  }
};

function markGreen(a: State): string {
  const first = !a.green;
  a.green = takeCheckpoint(a.deps.root, a.base);
  a.greenTurn = a.turn;
  a.idle = 0;
  a.ratchet = addEntry(a.ratchet, { cmd: a.check!, files: checkFiles(a.deps.root, a.base, a.green), turn: a.turn });
  a.deps.ledger.append('green', { turn: a.turn, files: Object.keys(a.green.files) });
  if (!first) return '';
  const sib = siblingNote(siblingSites(git(a.deps.root, ['diff', '-U0', a.base]).out, readIn(a.deps.root)));
  return `\n\n${AFTER_GREEN(a.check!)}${sib}`;
}

async function setCheck(a: State, call: ToolCall): Promise<string> {
  const cmd = typeof call.args.cmd === 'string' ? call.args.cmd.trim() : '';
  if (!cmd) return 'Error: cmd is required';
  // The project tests are what grades the work. A replacement can only lose signal: cwhy r1 go/forth swapped them for
  // a docker command without a working directory, which printed "go.mod file not found" for the last 100 turns.
  if (a.deps.projectVerify && cmd !== a.deps.projectVerify) {
    return `The project's tests \`${a.deps.projectVerify}\` stay your check: they are what grades the work, and they run after every edit. To look at one test or print more detail, run that command with bash.`;
  }
  a.check = cmd;
  a.checkTurn ??= a.turn;
  const run = await runCheck(a);
  const out = shown(run);
  if (run.code !== 0) {
    a.deep = true;
    const gap = gapNote(scriptOf(cmd), assertGap(cmd, run.code, run.output, readIn(a.deps.root)));
    return `Check registered: \`${cmd}\`. It fails now (exit ${run.code}). If this output shows the problem, go on and fix it; it will run after every edit.\n${out}${gap}`;
  }
  if (!sourceChanged(a)) {
    return `Check registered: \`${cmd}\`, but it already passes (exit 0) before any fix, so it does not show the problem yet. Make it fail on the current code (assert the expected behaviour), then call set_check again.\n${out}`;
  }
  return `Check registered: \`${cmd}\`. It passes (exit 0).\n${out}${markGreen(a)}`;
}

/**
 * Runs a test command with the tracked changes taken out, then with them back, and reports the difference. Only files
 * that existed at the start are swapped; new files (the fix's new modules, scratch scripts) stay, and are not rewritten.
 */
async function baseline(a: State, call: ToolCall): Promise<{ out: string; ok: boolean }> {
  const cmd = typeof call.args.cmd === 'string' ? call.args.cmd.trim() : '';
  if (!cmd) return { out: 'Error: cmd is required', ok: false };
  const { root } = a.deps;
  const tracked = changedFiles(root, a.base).filter((f) => fileAtRef(root, a.base, f) !== null);
  if (!tracked.length) return { out: 'No file of the repository has changed yet, so there is nothing to compare. Run the tests with bash.', ok: false };
  const saved = new Map(tracked.map((f) => [f, statSync(join(root, f), { throwIfNoEntry: false }) ? readFileSync(join(root, f)) : null]));
  const timeout = a.ctx.shellTimeoutMs;
  let before;
  try {
    revertFiles(root, a.base, tracked);
    before = await runShell(cmd, root, timeout);
  } finally {
    for (const [f, content] of saved) {
      if (content === null) rmSync(join(root, f), { force: true });
      else writeFileSync(join(root, f), content);
    }
  }
  const after = await runShell(cmd, root, timeout);
  a.deps.ledger.append('baseline', { turn: a.turn, cmd, before: before.code, after: after.code });
  return { out: compareRuns(cmd, before, after), ok: true };
}

async function runTool(a: State, call: ToolCall): Promise<{ out: string; ok: boolean }> {
  if (!allowed(a.deps.only, call.name)) {
    return { out: `This agent cannot use ${call.name}. Its tools: ${schemasFor(a.deps).map((s) => s.name).join(', ')}.`, ok: false };
  }
  const permit = a.deps.permit;
  if (call.name === SET_CHECK.name || call.name === BASELINE.name) {
    // The checks run commands: the permission check sees them as such.
    const no = permit ? await permit(call.name, call.args, false) : null;
    if (no !== null) return { out: no, ok: false };
    return call.name === SET_CHECK.name ? { out: await setCheck(a, call), ok: true } : baseline(a, call);
  }
  const tool = BY_NAME.get(call.name) ?? a.deps.extraTools?.find((t) => t.schema.name === call.name);
  if (!tool) return { out: `Unknown tool "${call.name}". Available tools: ${schemasFor(a.deps).map((s) => s.name).join(', ')}.`, ok: false };
  const hooks = a.deps.toolHooks;
  let args = call.args;
  if (hooks) {
    const pre = await hooks.before(call.name, args);
    if (pre.block !== undefined) return { out: pre.block, ok: false };
    if (pre.args) args = pre.args;
  }
  if (permit) {
    const no = await permit(call.name, args, tool.readOnly);
    if (no !== null) return { out: no, ok: false };
  }
  let res: { out: string; ok: boolean };
  try {
    res = { out: await tool.run(args, a.ctx), ok: true };
  } catch (e) {
    if (e instanceof InfraError) throw e;
    res = { out: `Error: ${(e as Error).message}`, ok: false };
  }
  return hooks ? hooks.after(call.name, args, res) : res;
}

function harnessFacts(a: State): string {
  const changed = changedFiles(a.deps.root, a.base);
  const stat = git(a.deps.root, ['diff', '--stat', a.base]).out.trim();
  const notes = a.deps.ledger.ofType('note').map((r) => `- ${String(r.text)}`);
  const check = a.check
    ? `\`${a.check}\`; latest result: ${a.lastCheck ? `exit ${a.lastCheck.code}` : 'not run'}`
    : 'none registered yet';
  return [
    '## Facts recorded by the harness (authoritative)',
    `- Files changed: ${changed.length ? changed.join(', ') : 'none'}`,
    stat ? `- Diff stat:\n${stat}` : '',
    `- Check: ${check}`,
    `- Check passed with the current changes: ${a.green ? `yes, first at turn ${a.greenTurn}` : 'not yet'}`,
    notes.length ? `- Notes you saved:\n${notes.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function compact(a: State, reason: 'soft' | 'hard' | 'resume' | 'manual' | 'overflow', focus?: string): Promise<void> {
  const { session, budget, deps } = a;
  await deps.beforeCompact?.(reason === 'manual' ? 'manual' : 'auto', focus);
  const before = session.tokens();
  // The compaction request itself has to fit; cut old tool results down until it does.
  let msgs = session.messages;
  let maxChars = 8000;
  const est = (ms: Message[]) => ms.reduce((n, m) => n + estimate(m), 0);
  while (est(msgs) + 4000 > budget.window && maxChars >= 400) {
    msgs = shrinkToolResults(msgs, maxChars, 1);
    maxChars = Math.floor(maxChars / 2);
  }
  let note = '';
  try {
    // Same tools as the run, so the cached prompt prefix stays valid and only the request is new.
    const r = await deps.llm.chat({ messages: [...msgs, { role: 'user', content: focus ? `${COMPACT_REQUEST}

The user asks the note to focus on: ${focus}` : COMPACT_REQUEST }], tools: schemasFor(deps), maxTokens: 3000, think: false });
    note = r.content.trim();
  } catch (e) {
    // The note is a nicety; the conversation is what has to shrink. When the server's window is smaller than the
    // estimate, even the request for the note does not fit: the conversation is cut down without it.
    if (e instanceof InfraError && !(e instanceof ContextOverflowError)) throw e;
  }
  if (!note) note = '(No handover note was written; rely on the facts below and re-read the files you need.)';
  const keep = lastTurn(session.messages);
  const keepTokens = est(keep);
  const head: Message[] = [
    session.messages[0],
    {
      role: 'user',
      content: `${taskMessage(a.task, repoOverview(deps.root, 800), budget.window)}\n\n# Handover note from earlier in this run\n${note}\n\n${harnessFacts(a)}\n\nContinue the work from here.`,
    },
  ];
  session.rebase(keepTokens < budget.window * 0.15 ? [...head, ...keep] : head, `compact-${reason}`, before);
  deps.ledger.append('compact', { reason, before, after: session.tokens(), turn: a.turn });
}

/**
 * The pass boundary: the model rewrites its loop note,
 * the closest version so far comes back if this pass ended further away, and the conversation restarts from the
 * packet, the code as it is and the note.
 */
async function loopPass(a: State): Promise<void> {
  const { session, deps } = a;
  const looper = a.looper!;
  const before = session.tokens();
  let note = '';
  try {
    const r = await deps.llm.chat({
      messages: [...session.messages, { role: 'user', content: LOOP_REQUEST(looper.note) }],
      tools: schemasFor(deps),
      maxTokens: LOOP.noteTokens,
      think: false,
      timeoutMs: Math.max(30_000, Math.min(120_000, a.deadline - Date.now())),
    });
    note = r.toolCalls.length ? '' : r.content.trim();
  } catch (e) {
    // Out of time is not a broken server: the next turn ends the run normally.
    if (e instanceof InfraError && Date.now() < a.deadline) throw e;
  }
  if (!note) {
    const failing = a.lastCheck ? tail(a.lastCheck.output, 600) : '';
    note = `${looper.note || '## Ruled out\n(nothing recorded)'}\n\n(No note was written at the end of pass ${looper.pass}.) Latest check output:\n${failing}`;
  }
  looper.note = clipNote(note);

  const { root } = deps;
  // The fixed point is judged on the code the pass ended with, before any restore: a restored tree matches the last
  // restored one and would look like a repeat every time (9B loop r1: 13 escalations in 17 passes on go/bowling).
  const escalate = looper.fixedPoint(createHash('sha1').update(diffNow(a)).digest('hex'));
  const best = a.thrash.best;
  const worse = Boolean(best && a.lastCheck && a.lastCheck.code !== 0 && a.thrash.last < best.score && !atCheckpoint(root, a.base, best.cp));
  let restored = false;
  let refused: string | null = null;
  if (looper.restoreDue(worse) && best) {
    refused = restoreCheckpoint(root, a.base, best.cp);
    restored = refused === null;
    if (restored) a.lastCheck = { code: 1, output: best.output, diff: diffNow(a) };
    deps.ledger.append('loop_restore', { turn: a.turn, bestTurn: best.turn, score: best.score, last: a.thrash.last, ...(refused ? { refused } : {}) });
  }

  const files = changedFiles(root, a.base).map((f) => ({ path: f, content: readIn(root)(f) }));
  const view = passMessage({
    pass: looper.pass + 1,
    minutesLeft: Math.max(0, Math.round((a.deadline - Date.now()) / 60_000)),
    note: looper.note,
    code: codeView(files, git(root, ['diff', a.base]).out),
    check: a.check,
    checkTail: a.lastCheck ? tail(a.lastCheck.output, 2000) : '',
    facts: harnessFacts(a),
    escalate,
    restored,
  });
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], `loop-${looper.pass + 1}`, before);
  a.loops.mark = null;
  looper.begin(session.tokens());
  a.deep = true;
  deps.ledger.append('loop_pass', { pass: looper.pass, turn: a.turn, tokensBefore: before, after: session.tokens(), restored, escalated: escalate, noteChars: looper.note.length });
}

/**
 * RestartSmart (src/agent/restart.ts): the stalled files are saved under .anu/attempt-N/, the closest version comes
 * back, and the conversation restarts from the packet, that code, its check output and the stalled attempt's diff.
 */
async function restartPass(a: State): Promise<void> {
  const { session, deps } = a;
  const r = a.restarter!;
  const { root } = deps;
  const before = session.tokens();
  r.begin();
  const dir = `.anu/attempt-${r.count}`;
  const stalled = takeCheckpoint(root, a.base);
  for (const [f, content] of Object.entries(stalled.files)) {
    if (content === null) continue;
    const abs = join(root, dir, f);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const best = a.thrash.best;
  let restored = Boolean(best && !atCheckpoint(root, a.base, best.cp));
  let refused: string | null = null;
  if (restored && best) {
    refused = restoreCheckpoint(root, a.base, best.cp);
    restored = refused === null;
    if (restored) a.lastCheck = { code: 1, output: best.output, diff: diffNow(a) };
  }
  // The diff from the restored code to the stalled files; git diff --no-index works on any two paths.
  const attempt: string[] = [];
  if (restored) {
    for (const [f, content] of Object.entries(stalled.files)) {
      if (content === null) continue;
      const d = git(root, ['diff', '--no-index', '--', existsSync(join(root, f)) ? f : '/dev/null', `${dir}/${f}`]).out;
      if (d.trim()) attempt.push(d);
    }
  }
  // A fresh guard: its counts and blocks belong to the cleared conversation.
  a.thrash = new Thrash();
  const files = changedFiles(root, a.base).map((f) => ({ path: f, content: readIn(root)(f) }));
  const view = restartMessage({
    n: r.count,
    minutesLeft: Math.max(0, Math.round((a.deadline - Date.now()) / 60_000)),
    code: codeView(files, git(root, ['diff', a.base]).out),
    check: a.check,
    checkTail: a.lastCheck ? tail(a.lastCheck.output, 2000) : '',
    attempt: attempt.join('\n'),
    attemptDir: dir,
    restored,
    facts: harnessFacts(a),
  });
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], `restart-${r.count}`, before);
  a.loops.mark = null;
  a.deep = true;
  a.progress = { score: a.progress.score, turn: a.turn };
  a.checkTurn = a.turn;
  a.fixTurn = a.turn;
  deps.ledger.append('restart', { n: r.count, turn: a.turn, tokensBefore: before, after: session.tokens(), restored, attemptChars: attempt.join('').length, ...(refused ? { refused } : {}) });
}

/** Tracked files at the base whose path looks like a test, smallest first, up to `chars`. */
function testFiles(root: string, base: string, chars: number): string {
  const paths = git(root, ['ls-tree', '-r', '--name-only', base])
    .out.split('\n')
    .map((f) => f.trim())
    .filter((f) => f && /test|spec/i.test(f) && !/(^|\/)(node_modules|vendor|build|target|\.gradle|\.anu)\//.test(f))
    .filter((f) => /\.(c|cc|cpp|h|hpp|go|java|kt|js|mjs|ts|py|rs|rb|cs)$/.test(f));
  const out: string[] = [];
  let used = 0;
  for (const f of paths.map((p) => ({ p, t: fileAtRef(root, base, p) ?? '' })).sort((x, y) => x.t.length - y.t.length)) {
    if (!f.t || used + f.t.length > chars) continue;
    out.push(`### ${f.p}\n\`\`\`\n${f.t}\n\`\`\``);
    used += f.t.length;
  }
  return out.join('\n\n');
}

/**
 * Design switch (src/agent/design.ts): one fresh-context call names the stuck design and 2-3 different ones; the
 * stalled files are saved under .anu/design-N/, the code goes back to the base, and the conversation restarts
 * under the first new design. False when the call gave no usable designs (nothing is changed then).
 */
async function designPass(a: State): Promise<boolean> {
  const { session, deps } = a;
  const d = a.designer!;
  const { root } = deps;
  const before = session.tokens();
  d.begin(a.turn);
  // Tracked changes and the files the agent wrote; untracked build output stays where it is.
  const wrote = new Set(a.ctx.edits.filter((e) => e.ok).map((e) => e.path.replaceAll('\\', '/')));
  const tracked = new Set(git(root, ['diff', '--name-only', a.base]).out.split('\n').map((f) => f.trim()).filter(Boolean));
  const mine = changedFiles(root, a.base).filter((f) => tracked.has(f) || wrote.has(f));
  const files = mine.map((f) => ({ path: f, content: readIn(root)(f) }));
  const checkTail = a.lastCheck ? tail(a.lastCheck.output, DESIGN.checkChars) : '';
  let designs: ReturnType<typeof parseDesigns> = null;
  try {
    const r = await deps.llm.chat({
      messages: [
        { role: 'system', content: DESIGN_SYSTEM },
        {
          role: 'user',
          content: designRequest({
            task: a.packet,
            tests: testFiles(root, a.base, DESIGN.testChars),
            code: codeView(files, git(root, ['diff', a.base]).out),
            checkTail,
            rejected: d.rejected,
          }),
        },
      ],
      maxTokens: DESIGN.maxTokens,
      think: true,
      thinkBudget: DESIGN.thinkBudget,
      timeoutMs: Math.max(30_000, Math.min(180_000, a.deadline - Date.now())),
    });
    designs = parseDesigns(r.content);
  } catch (e) {
    if (e instanceof InfraError && Date.now() < a.deadline) throw e;
  }
  if (!designs) {
    deps.ledger.append('design_switch', { n: d.count, turn: a.turn, ok: false });
    return false;
  }
  if (designs.bug) {
    // A sound design with a named defect: nothing is reverted; the switch still counts, and the work floor restarts.
    session.push({ role: 'user', content: BUG_NOTE(designs.bug, a.check) });
    a.deep = true;
    deps.ledger.append('design_switch', { n: d.count, turn: a.turn, ok: true, kept: true, bug: designs.bug });
    return true;
  }
  d.rejected.push(designs.rejected);
  const dir = `.anu/design-${d.count}`;
  for (const f of files) {
    if (f.content === null) continue;
    const abs = join(root, dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content);
  }
  revertFiles(root, a.base, mine);
  a.thrash = new Thrash();
  const view = designMessage({
    n: d.count,
    minutesLeft: Math.max(0, Math.round((a.deadline - Date.now()) / 60_000)),
    rejected: d.rejected,
    chosen: designs.options[0],
    others: designs.options.slice(1),
    attemptDir: dir,
    check: a.check,
    checkTail,
    facts: harnessFacts(a),
  });
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], `design-${d.count}`, before);
  if (a.lastCheck) a.lastCheck = { ...a.lastCheck, code: 1, diff: diffNow(a) };
  a.loops.mark = null;
  a.deep = true;
  a.progress = { score: a.progress.score, turn: a.turn };
  a.checkTurn = a.turn;
  a.fixTurn = a.turn;
  deps.ledger.append('design_switch', { n: d.count, turn: a.turn, ok: true, rejected: designs.rejected, chosen: designs.options[0], others: designs.options.length - 1, reverted: mine, tokensBefore: before, after: session.tokens() });
  return true;
}

async function maybeCompact(a: State, level: 'soft' | 'hard'): Promise<void> {
  const t = a.session.tokens();
  if (level === 'soft' && (t <= a.budget.soft || a.lastEditFailed)) return; // not mid-way through a failed edit
  if (level === 'hard' && t <= a.budget.hard) return;
  await compact(a, level);
}

async function end(a: State, summary: string, why: 'finish' | 'idle' | 'limit' | 'stated'): Promise<RunResult> {
  const { root } = a.deps;
  if (a.race && a.deps.projectVerify && (await projectRun(a)).code !== 0) {
    // The agent gave up short of the project's tests; the race may still get there before the deadline.
    a.deps.ledger.append('race_wait', { turn: a.turn, ms: Math.max(0, a.deadline - Date.now()) });
    await Promise.race([a.race.win, a.race.done, Bun.sleep(Math.max(0, a.deadline - Date.now()))]);
    const won = await takeRace(a);
    if (won) return won;
  }
  let verified = false;
  if (a.check) {
    const run = a.lastCheck && a.lastCheck.diff === diffNow(a) ? a.lastCheck : await runCheck(a);
    verified = run.code === 0;
    if (!verified && a.green) {
      // The tree moved away from the last passing state; that state is the better answer.
      const refused = restoreCheckpoint(root, a.base, a.green);
      a.deps.ledger.append('restored_green', { turn: a.turn, greenTurn: a.greenTurn, ...(refused ? { refused } : {}) });
      if (refused) summary = `${summary}\n(The last state where the check passed, from turn ${a.greenTurn}, was not put back: ${refused}.)`;
      else {
        verified = (await runCheck(a)).code === 0;
        summary = `${summary}\n(Restored the last state where the check passed, from turn ${a.greenTurn}.)`;
      }
    } else if (!verified && why === 'limit' && a.handin && !atCheckpoint(root, a.base, a.handin.cp) && closer(1, a.handin.output, { score: closeness(run.code, run.output), output: run.output })) {
      // Out of time or turns on a worse version than one the run already had: that one is the better answer.
      const h = a.handin;
      const refused = restoreCheckpoint(root, a.base, h.cp);
      a.deps.ledger.append('handin_best', { turn: a.turn, bestTurn: h.turn, score: h.score, last: closeness(run.code, run.output), ...(refused ? { refused } : {}) });
      if (refused) summary = `${summary}\n(The closest version, from turn ${h.turn}, was not put back: ${refused}.)`;
      else {
        verified = (await runCheck(a)).code === 0;
        summary = `${summary}\n(Handed in the closest version, from turn ${h.turn}: ${describeRun(h.output)}.)`;
      }
    }
  }
  // The project's own tests outrank the model's check when the project has them.
  if (a.deps.projectVerify) verified = (await projectRun(a)).code === 0;
  a.session.setState(persisted(a));
  const status: RunStatus = changedFiles(root, a.base).length || verified ? 'done' : 'failed';
  a.deps.ledger.append('end', { why, verified });
  return result(a, status, verified, summary);
}

async function tryFinish(a: State, call: ToolCall): Promise<{ done: boolean; out: string }> {
  const summary = String(call.args.summary ?? '').trim() || 'finished';
  if (a.deps.projectVerify && !a.projectRejected) {
    const p = await projectRun(a);
    if (p.code !== 0) {
      a.projectRejected = true;
      // When the check is the project's tests, this rejection is the check's one send-back too.
      if (a.check === a.deps.projectVerify) a.finishRejected = true;
      a.deep = true;
      return {
        done: false,
        out: `Not finished: the project's tests \`${a.deps.projectVerify}\` fail with the current code (exit ${p.code}).
${tail(p.output, 2500)}
Fix the code so they pass, then call finish again.`,
      };
    }
  }
  if (!a.check || a.finishRejected) return { done: true, out: summary };
  const run = a.lastCheck && a.lastCheck.diff === diffNow(a) ? a.lastCheck : await runCheck(a);
  if (run.code === 0) {
    if (!a.ratchetWarned && a.ratchet.length) {
      const { root } = a.deps;
      const now = { cmd: a.check, files: checkFiles(root, a.base, takeCheckpoint(root, a.base)) };
      const bad = await failingEntries(root, a.ratchet, now, a.deps.checkTimeoutMs ?? 180_000);
      if (bad.length) {
        a.ratchetWarned = true;
        a.deep = true;
        a.deps.ledger.append('ratchet', { turn: a.turn, failing: bad.map((b) => ({ cmd: b.e.cmd, turn: b.e.turn, code: b.run.code })) });
        const { e, run: r } = bad[0];
        return {
          done: false,
          out: `Not finished: an earlier version of your check, which passed at turn ${e.turn}, fails with the code as it is now: \`${e.cmd}\` (exit ${r.code}), with its test files as they were then (${Object.keys(e.files).join(', ') || 'none'}).\n${tail(r.output, 1500)}\nThe final code should pass every check that once passed. Fix the code; if that earlier check was wrong, say why in one sentence and call finish again.`,
        };
      }
    }
    return { done: true, out: summary };
  }
  a.finishRejected = true;
  return {
    done: false,
    out: `Not finished: the check \`${a.check}\` fails with the current code (exit ${run.code}).\n${shown(run, 2000)}\nFix it, or if the check itself is wrong, register a correct one with set_check. Calling finish again will end the run as is.`,
  };
}

async function loop(a: State): Promise<RunResult> {
  const { deps, session, budget } = a;
  // Looped passes keep turns short and fast, so 150 turns ran out before the clock (9B loop r2 go/forth: 455 s of 600).
  // The clock is the limit; 400 only stops a runaway.
  const maxTurns = deps.maxTurns ?? (a.looper ? 400 : 150);
  const think = deps.think ?? DEFAULT_THINK;
  const adaptive = deps.adaptiveThink ?? adaptiveThinkFromEnv(process.env);
  const doneAfter = deps.doneAfter ?? 3;

  while (a.turn < maxTurns) {
    const raced = await takeRace(a);
    if (raced) return raced;
    if (Date.now() > a.deadline) return end(a, 'Stopped: out of time.', 'limit');
    await maybeCompact(a, 'hard');
    a.turn++;
    const countBefore = session.messages.length;
    const t0 = Date.now();
    const deepTurn = a.deep;
    const stop = new AbortController();
    const chat = deps.llm.chat({
      messages: session.messages,
      tools: schemasFor(deps),
      maxTokens: budget.reserve,
      thinkBudget: a.deep ? think.deep : think.routine,
      ...(adaptive ? { think: a.deep } : {}),
      ...(a.loops.temperature(deps.profile.temperature) !== undefined ? { temperature: a.loops.temperature(deps.profile.temperature) } : {}),
      // On a slot shared with the race lanes a long reply can take minutes; only the deadline should cut it off.
      timeoutMs: Math.max(60_000, a.deadline - Date.now()),
      ...(a.race ? { signal: stop.signal } : {}),
    });
    let r: ChatResult | null;
    try {
      r = a.race ? await Promise.race([chat, a.race.win.then(() => null)]) : await chat;
    } catch (e) {
      // A reply that ran out the clock is the time limit, not a broken server: end normally, so the race can still win
      // and the last green state is restored.
      if (e instanceof InfraError && Date.now() >= a.deadline) return end(a, 'Stopped: out of time.', 'limit');
      // The server's window is smaller than parmanu measured, or one step outgrew it: once, the conversation is
      // compacted whatever the token estimates say, and the same turn is sent again.
      if (e instanceof ContextOverflowError && !a.overflowed) {
        a.overflowed = true;
        a.turn--;
        await compact(a, 'overflow');
        continue;
      }
      throw e;
    }
    if (!r) {
      stop.abort();
      chat.catch(() => {});
      a.turn--;
      continue;
    }
    session.observe(r.usage.prompt, countBefore);
    deps.ledger.append('llm', { turn: a.turn, prompt: r.usage.prompt, completion: r.usage.completion, ms: Date.now() - t0, deep: deepTurn, ...(r.cache ? { cached: r.cache.hit } : {}) });
    a.deep = false;

    if (r.toolCalls.length === 0) {
      a.noCall++;
      if (r.truncated) {
        session.push({ role: 'user', content: 'Your reply hit the output limit before any tool call. Think less, then act with a tool call.' });
        continue;
      }
      session.push({ role: 'assistant', content: r.content });
      // In chat a plain answer with no file edited this turn is the reply to the user: the user speaks next.
      if (deps.chat && !r.parseFailures && !a.ctx.edits.some((e) => e.ok)) {
        if (!r.content.trim() && a.noCall < 2) {
          session.push({ role: 'user', content: CHAT_SAY_IT });
          continue;
        }
        session.setState(persisted(a));
        return result(a, 'done', false, r.content.trim() || 'done');
      }
      // A plain answer once the check passes is the model saying it is done.
      if (a.green && a.lastCheck?.code === 0 && a.lastCheck.diff === diffNow(a)) {
        const blocked = await projectBlocksEnd(a);
        if (!blocked) {
          if (deps.chat && !r.content.trim() && a.noCall < 2) {
            session.push({ role: 'user', content: CHAT_SAY_IT });
            continue;
          }
          return end(a, r.content.trim() || 'done', 'stated');
        }
        session.push({ role: 'user', content: blocked });
        continue;
      }
      if (a.noCall >= 4) return end(a, `Stopped: the model stopped calling tools.\n${r.content.trim()}`, 'limit');
      session.push({
        role: 'user',
        content: r.parseFailures
          ? 'Your tool call was not valid JSON. Call the tool again with valid JSON arguments.'
          : 'Continue using tools. When the task is complete and verified, call finish.',
      });
      continue;
    }
    a.noCall = 0;
    session.push({ role: 'assistant', content: r.content, toolCalls: r.toolCalls });

    const diffBefore = diffNow(a);
    const outs = new Map<string, string>();
    let finishCall: ToolCall | null = null;
    let lastEditId: string | null = null;
    let sawFailure = false;
    let refusedCalls = 0;
    let otherCalls = 0;
    a.ctx.edits = [];
    a.lastEditFailed = false;
    for (const call of r.toolCalls) {
      if (call.name === FINISH.name) {
        finishCall ??= call;
        continue;
      }
      const okBefore = a.ctx.edits.filter((e) => e.ok).length;
      const cmd = call.name === 'bash' && typeof call.args.cmd === 'string' ? call.args.cmd : null;
      // An edit earlier in this reply makes diffBefore stale, so only refuse before any edit has landed.
      const refused = cmd !== null && !a.ctx.edits.some((e) => e.ok) ? a.repeats.refuse(cmd, diffBefore) : null;
      if (refused !== null) refusedCalls++;
      else otherCalls++;
      const wpath = call.name === 'write' && typeof call.args.path === 'string' ? call.args.path : null;
      const blockedWrite = wpath !== null ? a.thrash.refuseWrite(wpath, a.turn) : null;
      const existed = wpath !== null && existsSync(join(a.deps.root, wpath));
      const { out: raw, ok } =
        refused !== null ? { out: refused, ok: false } : blockedWrite !== null ? { out: blockedWrite, ok: false } : await runTool(a, call);
      if (wpath !== null && blockedWrite === null && ok && existed) a.thrash.onRewrite(wpath);
      const out = cmd !== null && refused === null ? raw + (a.repeats.note(cmd, diffBefore, raw) ?? '') : raw;
      if (a.ctx.edits.filter((e) => e.ok).length > okBefore) lastEditId = call.id;
      if (!ok && (call.name === 'edit' || call.name === 'write')) a.lastEditFailed = true;
      if (!ok && (call.name === 'edit' || call.name === 'write')) a.deep = true;
      if (call.name === 'bash' && SHOWS_FAILURE.test(raw)) sawFailure = true;
      outs.set(call.id, trimOutput(out, budget.toolOutput));
      deps.ledger.append('tool_call', { turn: a.turn, name: call.name, args: clip(call.args), ok, output: out.slice(0, 1500) });
    }

    if (editedTracked(a)) a.fixTurn = a.turn;

    // One check run per reply, attached to its last edit: the model sees the effect of the change at once.
    const diffAfter = diffNow(a);
    let checkFailed = false;
    if (lastEditId && a.check && diffAfter !== diffBefore) {
      const run = await runCheck(a);
      checkFailed = run.code !== 0;
      a.looper?.onCheck(checkFailed);
      a.restarter?.onCheck(checkFailed, a.lastScore);
      a.designer?.onCheck(checkFailed, a.lastScore, a.lastCount);
      let note = `\n\nCheck \`${a.check}\` after this change: exit ${run.code}${run.code === 0 ? ' (passes)' : ''}\n${shown(run, 2500)}`;
      // A missing library symbol (h2h java/hangman: RxJava 2 has no Function2) gets the names that do exist.
      if (run.code !== 0 && deps.lib) note += await libraryNote(run.output, deps.lib, { onHint: ledgerHint(deps.ledger, a.turn) });
      const site = a.callsites?.onCheck(deps.root, run.code, run.output, a.lastCount !== null) ?? '';
      if (site) {
        note += site;
        deps.ledger.append('callsite', { turn: a.turn, repeats: a.callsites!.repeats });
      }
      if (run.code !== 0) a.deep = true;
      else if (sourceChanged(a)) note += markGreen(a);
      else note += `\n\n${NO_SOURCE_CHANGE(a.check)}`;
      outs.set(lastEditId, `${outs.get(lastEditId)}${note}`);
    }

    let finished: { done: boolean; out: string } | null = null;
    if (finishCall) {
      finished = await tryFinish(a, finishCall);
      outs.set(finishCall.id, finished.done ? 'Finished.' : finished.out);
    }
    for (const call of r.toolCalls) {
      session.push({ role: 'tool', toolCallId: call.id, content: outs.get(call.id) ?? 'Skipped: only the first finish call counts.' });
    }
    if (finished?.done) return end(a, finished.out, 'finish');
    const afterTools = session.messages.length;
    const looped = breakLoop(a, r.toolCalls, outs, countBefore, diffBefore, diffAfter);

    // Done detection: the check passes and the diff has stopped changing.
    if (a.green && a.lastCheck?.code === 0) {
      // A failed edit to a repository file is an unfinished change, not idling: it neither counts nor resets
      // (sphinx-8035, gn4: ended as idle during three attempts to change the member filter).
      const triedSource = a.ctx.edits.some((e) => !e.ok && fileAtRef(a.deps.root, a.base, e.path) !== null);
      if (diffAfter !== diffBefore || diffAfter !== a.lastCheck.diff || sawFailure) a.idle = 0;
      else if (!triedSource) a.idle++;
      if (a.idle >= doneAfter + 2) {
        const blocked = await projectBlocksEnd(a);
        if (!blocked) return end(a, 'Ended by the harness: the check passed and the work had stopped changing.', 'idle');
        session.push({ role: 'user', content: blocked });
      } else if (a.idle >= doneAfter && !a.nudged) {
        a.nudged = true;
        session.push({ role: 'user', content: DONE_NUDGE });
      }
    }
    // A model that keeps sending refused commands is stuck, not probing: java/go-counting spent 135 of 150 turns on
    // refused reruns. After three such turns, and every three after, it is shown the failure and told to edit.
    a.refusedTurns = !looped && refusedCalls > 0 && otherCalls === 0 ? a.refusedTurns + 1 : 0;
    if (a.refusedTurns > 0 && a.refusedTurns % 3 === 0) {
      a.deep = true;
      const failing = a.lastCheck && a.lastCheck.code !== 0 ? `\nThe check \`${a.check}\` still fails:\n${shown(a.lastCheck, 2000)}\n` : '\n';
      session.push({ role: 'user', content: STUCK_NOTE(a.refusedTurns, failing) });
      deps.ledger.append('nudge', { turn: a.turn, text: 'stuck: refused repeats' });
    }
    const stall = stallNote({ turn: a.turn, checkTurn: a.checkTurn, fixTurn: a.fixTurn, green: Boolean(a.green), sent: a.sent });
    if (stall) {
      session.push({ role: 'user', content: stall });
      deps.ledger.append('nudge', { turn: a.turn, text: stall.slice(0, 80) });
    }
    const adopt = await adoptBest(a);
    if (adopt) session.push({ role: 'user', content: adopt });
    const stuck = !a.green && a.thrash.due(a.turn);
    const switched =
      a.designer?.due({ minutesLeft: (a.deadline - Date.now()) / 60_000, green: Boolean(a.green), lastEditFailed: a.lastEditFailed, thrash: stuck, turn: a.turn }) &&
      (await designPass(a));
    const restart = !switched && a.restarter?.due({
      tokens: session.tokens(),
      minutesLeft: (a.deadline - Date.now()) / 60_000,
      green: Boolean(a.green),
      lastEditFailed: a.lastEditFailed,
      thrash: stuck,
    });
    if (restart) await restartPass(a);
    const thrash = restart || switched ? null : thrashNote(a);
    if (thrash) session.push({ role: 'user', content: thrash });
    // A pass ends only on a plain failed-check turn: a harness note pushed this turn would be lost in the reset.
    const quiet = !restart && !switched && !looped && session.messages.length === afterTools;
    if (quiet && a.looper?.due({ tokens: session.tokens(), checkFailedThisTurn: checkFailed, lastEditFailed: a.lastEditFailed, green: Boolean(a.green) })) {
      await loopPass(a);
    }
    // Chat: what the user typed during this step goes in before the next model call.
    for (const text of deps.steer?.() ?? []) session.push({ role: 'user', content: text });
    session.setState(persisted(a));
    await maybeCompact(a, 'soft');
  }
  return end(a, `Stopped: used all ${maxTurns} turns.`, 'limit');
}

/**
 * A reply that repeats an earlier one on the same code, and changed nothing, is cut from the history (with any earlier
 * loop note) and replaced by a note that shows the files it touched and the failing check; the next reply is sampled
 * hotter. Returns true when it did so.
 */
function breakLoop(a: State, calls: ToolCall[], outs: Map<string, string>, countBefore: number, before: string, after: string): boolean {
  const work = calls.filter((c) => c.name !== FINISH.name);
  if (!work.length || work.some((c) => c.name === 'bash')) return false;
  if (!a.loops.repeat(work, before, after)) return false;
  const { session, deps } = a;
  session.truncate(a.loops.mark ?? countBefore, 'loop');
  a.loops.mark = session.messages.length;
  a.deep = true;
  const what = work.map((c) => `${c.name} ${typeof c.args.path === 'string' ? c.args.path : JSON.stringify(c.args).slice(0, 80)}`).join(', ');
  const why = work.map((c) => (outs.get(c.id) ?? '').split('\n')[0].slice(0, 300)).filter(Boolean).join('\n');
  const paths = [...new Set(work.map((c) => c.args.path).filter((p): p is string => typeof p === 'string' && p.length > 0))];
  let files = '';
  for (const p of paths.slice(0, 2)) {
    let text: string;
    try {
      text = readFileSync(join(deps.root, p), 'utf8');
    } catch {
      continue;
    }
    if (text.length > 8000) text = `${text.slice(0, 8000)}\n...`;
    files += `\n\nCurrent ${p} (the "N| " prefix is the line number):\n${text.split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n')}`;
  }
  const passing = a.lastCheck?.code === 0;
  const failing = a.lastCheck && !passing ? `\n\nThe check \`${a.check}\` still fails:\n${shown(a.lastCheck, 2000)}` : '';
  const times = a.loops.streak > 1 ? ` (${a.loops.streak} times in a row now)` : '';
  const next = passing
    ? 'The check passes: if the task is done, call finish.'
    : 'The files below are what is on disk now; work out what is actually wrong from the failing check, then make a different change.';
  session.push({
    role: 'user',
    content: `(Note from the harness: your last reply repeated, call for call, a reply you had already sent on this same code${times}, and it changed nothing, so it was removed from the conversation. It was: ${what}. What it got back:\n${why}\nDo not send it again. ${next})${files}${failing}`,
  });
  deps.ledger.append('loop', { turn: a.turn, streak: a.loops.streak, calls: what, temperature: a.loops.temperature(deps.profile.temperature) });
  return true;
}

const clip = (args: Record<string, unknown>) => {
  const s = JSON.stringify(args);
  return s.length <= 1500 ? args : { _truncated: s.slice(0, 1500) };
};
