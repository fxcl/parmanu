/** One run's state: the dependencies it is built from and everything the loop tracks across turns. */

import { withLedger, type Asker } from '../ask/asker';
import { repoOverview } from '../brief/workingset';
import type { ToolHooks } from '../ext/types';
import type { Ledger } from '../ledger/ledger';
import type { Profile } from '../llm/profiles';
import type { LLM } from '../llm/types';
import type { LibIndex } from '../libindex/index';
import { relative } from 'node:path';
import { norm, resolveInRoot, type Tool, type ToolContext } from '../tools/types';
import { budgetFor, type Budget } from './window';
import { Loops, Repeats } from './guards';
import { Thrash, type Best } from './thrash';
import { LOOP, Looper, type LoopOpts } from './looper';
import { Restarter, type RestartOpts } from './restart';
import { CallSiteTracker } from './callsite';
import { HangGuard } from './hang';
import { Designer, type DesignOpts } from './design';
import type { Checkpoint } from './checkpoint';
import type { Race } from './race';
import type { Session, SessionRecord } from './session';
import type { RatchetEntry } from './ratchet';
import type { TestCount } from './testcount';
import { taskMessage } from './prompt';
import type { PromptMode } from './schemas';

/** The check the project's own tests bring: the model does not have to register them. */
export const projectCheckNote = (deps: AgentDeps) =>
  deps.projectVerify
    ? `\n\nThe project's tests are already registered as your check: \`${deps.projectVerify}\`. The harness runs them after every edit and shows you the result, so you do not need to run them yourself or call set_check.`
    : '';

/** What every run needs, chat or not: the model, the ledger, the clocks and the session file. */
export interface CoreDeps {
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
}

/** Small-model recovery policies and run shaping. An unset field means the policy's built-in default (loop on,
 * the opt-in policies off, thrash on); construction sites that honor ANU_* switches pass policiesFromEnv(env)
 * from loop.ts, so the agent itself never reads process.env. */
export interface PolicyOpts {
  /** Thinking tokens: deep on the first turn and after a failure, routine otherwise. */
  think?: { deep: number; routine: number };
  /** Adaptive thinking: deep turns ask the model to think, routine turns ask it not to. Undefined = off unless
   * policiesFromEnv set it from ANU_ADAPTIVE_THINK. */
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
  /** Looped episodes (looper.ts); null turns them off. Undefined = on with LOOP defaults, unless policiesFromEnv set it from ANU_LOOP*. */
  loop?: LoopOpts | null;
  /** RestartSmart options; null turns it off, undefined = off unless policiesFromEnv set it from ANU_RESTART. */
  restart?: RestartOpts | null;
  /** Design switch on stall (design.ts); null turns it off, undefined = off unless policiesFromEnv set it from ANU_DESIGN. */
  design?: DesignOpts | null;
  /** Call-site hint on a repeated compile error (callsite.ts); undefined = off unless policiesFromEnv set it from ANU_CALLSITE. */
  callsite?: boolean;
  /** Hang guard: scaled check timeout and a hang note (hang.ts); undefined = off unless policiesFromEnv set it from ANU_HANG. */
  hang?: boolean;
  /** Failure reasons after the output tail (why.ts); undefined = off unless policiesFromEnv set it from ANU_WHY. */
  why?: boolean;
  /** The longer standing guide (prompt.ts LONG_GUIDE) or the full one with long tool descriptions (fullprompt.ts). Undefined = short unless policiesFromEnv set it from ANU_PROMPT. */
  promptMode?: PromptMode;
  /** Rewrite-thrash guard (thrash.ts); on unless false. ANU_THRASH=0 turns it off for A/B runs and triage. */
  thrash?: boolean;
  /** One progress reminder after five silent turns (facts.ts); undefined = off unless policiesFromEnv set it from ANU_PROGRESS_NUDGE. */
  progressNudge?: boolean;
}

/** Chat-only wiring: undefined in `anu run`, resume and evals, where nobody steers, permits or hooks a call. */
export interface ChatHooks {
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
  /** The chat's current task list, included as request-only state rather than repeated in history. */
  todos?: () => readonly { content: string; status: string; activeForm?: string }[];
  /** Chat: the messages the user typed while the turn ran; taken after each step, before the next model call. */
  steer?: () => string[];
  /** Chat: hook commands and extensions around every tool call (src/ext). Undefined in runs and evals. */
  toolHooks?: ToolHooks;
  /** Chat: may this call run (src/perm)? A string refuses it and goes back to the model. Undefined in runs and evals. */
  permit?: (name: string, args: Record<string, unknown>, readOnly: boolean) => Promise<string | null>;
  /** Chat: runs before every compaction (PreCompact hooks); manual is /compact, auto is the window filling up. */
  beforeCompact?: (trigger: 'manual' | 'auto', focus?: string) => Promise<void>;
  /** Chat: waited on once, before the first tool of a turn runs (the background pre-turn checkpoint). */
  beforeTools?: () => Promise<void>;
  /** Main agents get the full workflow; subagents get only the scope, safety and verification they need. */
  role?: 'main' | 'subagent';
  /** Chat subagents: only these tools are offered and run (finish always; set_check and baseline with bash). Undefined: all. */
  only?: string[];
}

/** One run's dependencies: the core it cannot run without, its policies, and (in chat) its hooks. */
export type AgentDeps = CoreDeps & PolicyOpts & ChatHooks;

export interface CheckRun {
  code: number;
  output: string;
  diff: string;
  /** Failure reasons pulled from the whole output (why.ts), shown after the tail; '' when off or none parse. */
  why?: string;
}

export interface State {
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
  /** The server rejected a request carrying pictures (400/422): pictures are left out of what is sent from now on. */
  imagesDropped: boolean;
  /** The server rejected carried-over reasoning (400/422, the moved-endpoint sign): thinking blocks and vendor
   * reasoning details are left out of what is sent from now on, in this session. */
  reasoningStripped: boolean;
  /** A classified rejection asked for a resend without pictures; not yet proven, so never persisted. The resend
   * either succeeds (and promotes this to imagesDropped) or the run ends with no trace in the stored state. */
  pendingImages: { status: number } | null;
  /** Same promotion discipline as pendingImages, for carried-over reasoning. */
  pendingReasoning: { status: number } | null;
  /** An automatic compaction would not have shrunk the conversation, so it was skipped until real growth re-arms it. */
  compactBlocked: boolean;
  /** Conversation size in tokens when compaction was blocked; automatic compaction retries past it plus real growth. */
  compactBlockedAt: number;
  ratchet: RatchetEntry[];
  ratchetWarned: boolean;
  deep: boolean;
  lastEditFailed: boolean;
  noCall: number;
  checkTurn: number | null;
  fixTurn: number | null;
  sent: string[];
  /** Every path a file tool wrote successfully this run; recovery policies use it across tool batches. */
  written: Set<string>;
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
  /** The last loop turn whose reply carried text to the person; the progress nudge counts silent turns from here. */
  lastTextTurn: number;
  /** Ledgered spend from facts.ts, keyed by the llm-record count it summed: recomputing it every turn would
   * rescan the whole ledger twice per request. Runtime-only, never persisted. */
  costCache: { records: number; spent: number } | null;
}

export const persisted = (a: State) => ({
  base: a.base,
  task: a.task,
  turn: a.turn,
  check: a.check,
  green: a.green,
  greenTurn: a.greenTurn,
  idle: a.idle,
  nudged: a.nudged,
  finishRejected: a.finishRejected,
  imagesDropped: a.imagesDropped,
  reasoningStripped: a.reasoningStripped,
  ratchet: a.ratchet,
  ratchetWarned: a.ratchetWarned,
  checkTurn: a.checkTurn,
  fixTurn: a.fixTurn,
  sent: a.sent,
  written: [...a.written],
  loopPass: a.looper?.pass,
  loopNote: a.looper?.note,
  packet: a.packet,
  lastTextTurn: a.lastTextTurn,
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

export function newState(deps: AgentDeps, session: Session, task: string, base: string): State {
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
    imagesDropped: false,
    reasoningStripped: false,
    pendingImages: null,
    pendingReasoning: null,
    compactBlocked: false,
    compactBlockedAt: 0,
    ratchet: [],
    ratchetWarned: false,
    deep: true,
    lastEditFailed: false,
    noCall: 0,
    checkTurn: null,
    fixTurn: null,
    sent: [],
    written: new Set(),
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
    thrash: new Thrash(deps.thrash !== false),
    // No process.env reads here: an unset field is the policy default (loop on with its defaults, the opt-in
    // policies off). Sites that honor ANU_* switches pass policiesFromEnv(env) in deps instead.
    looper: deps.loop ? new Looper(deps.loop) : deps.loop === null ? null : new Looper({ checks: LOOP.checks, tokens: LOOP.tokens }),
    restarter: deps.restart ? new Restarter(deps.restart) : null,
    callsites: deps.callsite ? new CallSiteTracker() : null,
    hang: deps.hang ? new HangGuard() : null,
    why: deps.why === true,
    lastTextTurn: 0,
    designer: deps.design ? new Designer(deps.design) : null,
    lastScore: -1,
    packet: '',
    costCache: null,
  };
}

/** A written path in the form the set is kept in: the repository-relative one the file tools recorded. */
function canonicalWritten(root: string, path: string): string | null {
  try {
    return norm(relative(root, resolveInRoot(root, path)));
  } catch {
    return null;
  }
}

/** Old sessions have no written set; their ledger still names the file tools that succeeded. */
function writtenFromLedger(ledger: Ledger, root: string): Set<string> {
  const out = new Set<string>();
  for (const r of ledger.all()) {
    if (r.t !== 'tool_call' || r.ok !== true || (r.name !== 'write' && r.name !== 'edit' && r.name !== 'notebook_edit')) continue;
    const args = r.args;
    if (!args || typeof args !== 'object') continue;
    const a = args as Record<string, unknown>;
    const captured = typeof a._truncated === 'string' ? a._truncated.match(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1] : undefined;
    let oldPath: string | undefined = captured;
    if (captured !== undefined) {
      try {
        const decoded: unknown = JSON.parse(`"${captured}"`);
        if (typeof decoded === 'string') oldPath = decoded;
      } catch {
        /* keep the captured text */
      }
    }
    const path = typeof r.path === 'string' ? r.path : typeof a.path === 'string' ? a.path : oldPath;
    const canonical = path ? canonicalWritten(root, path) : null;
    if (canonical) out.add(canonical);
  }
  return out;
}

export type Persisted = Partial<ReturnType<typeof persisted>>;

/** Puts back what a session's last state record saved. */
export function restoreState(a: State, st: Persisted): void {
  a.turn = st.turn ?? 0;
  a.check = st.check ?? null;
  a.green = st.green ?? null;
  a.greenTurn = st.greenTurn ?? 0;
  a.idle = st.idle ?? 0;
  a.nudged = st.nudged ?? false;
  a.finishRejected = st.finishRejected ?? false;
  a.imagesDropped = st.imagesDropped ?? false;
  a.reasoningStripped = st.reasoningStripped ?? false;
  a.ratchet = st.ratchet ?? [];
  a.ratchetWarned = st.ratchetWarned ?? false;
  a.checkTurn = st.checkTurn ?? null;
  a.fixTurn = st.fixTurn ?? null;
  a.sent = st.sent ?? [];
  const written = (st as { written?: unknown }).written;
  a.written = Array.isArray(written)
    ? new Set(written.flatMap((p) => {
        const canonical = typeof p === 'string' ? canonicalWritten(a.deps.root, p) : null;
        return canonical ? [canonical] : [];
      }))
    : writtenFromLedger(a.deps.ledger, a.deps.root);
  a.packet = st.packet ?? taskMessage(a.task, repoOverview(a.deps.root, 1500), a.deps.window) + projectCheckNote(a.deps);
  a.lastTextTurn = st.lastTextTurn ?? 0;
  if (a.looper) {
    a.looper.pass = st.loopPass ?? 1;
    a.looper.note = st.loopNote ?? '';
  }
}
