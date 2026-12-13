import { homedir } from 'node:os';
import { type Asker, withLedger } from '../ask/asker';
import { BUDGETS, type BriefInput, buildBrief } from '../brief/brief';
import { buildWorkingSet } from '../brief/workingset';
import { type Brief, type Budget, runCapsule } from '../capsule/capsule';
import { keywordsOf, loadRules, loadSkills, selectRuleSections, type SkillRef, skillBody } from '../context/files';
import { claimMatch, exitOk, type GateResult, noTamper, parseClaims, regression, testsActuallyRan } from '../gates/gates';
import { whitespaceIntact } from '../gates/whitespace';
import { changedFiles, isRepo, snapshotBaseline } from '../git/git';
import { InfraError } from '../llm/client';
import type { Ledger } from '../ledger/ledger';
import type { Profile } from '../llm/profiles';
import type { LLM } from '../llm/types';
import { trigger } from '../signals/signals';
import type { AskAnswer, AskTrigger } from '../signals/types';
import { ALL_TOOLS } from '../tools/index';
import type { ToolContext } from '../tools/types';
import { condenseFailures } from '../verify/runners';
import { resolveVerifyCmd, runVerify, type VerifyCmd, type VerifyRun } from '../verify/verify';
import { DONE, type TodoItem } from './phases';
import { type Phase, PHASE_RULES } from './prompts';

export interface RunDeps {
  root: string;
  llm: LLM;
  profile: Profile;
  asker: Asker;
  ledger: Ledger;
  wallMs: number;
  includeGlobal: boolean;
  home?: string;
  shellTimeoutMs?: number;
  verifyTimeoutMs?: number;
  /** Set false to skip the two temperature-0.7 goal samples (saves two calls). */
  ambiguityCheck?: boolean;
  /** When the understanding names a single source file, skip the plan capsule and do the work in one step. Default on. */
  fastPath?: boolean;
}

export type RunStatus = 'done' | 'failed' | 'stopped' | 'infra_error';

export interface RunResult {
  status: RunStatus;
  verified: boolean;
  changed: string[];
  falseClaims: number;
  asks: number;
  assumptions: number;
  summary: string;
}

export interface RunState {
  deps: RunDeps;
  task: string;
  start: number;
  deadline: number;
  base: string;
  /** Rule sections picked for the task; goes into every brief. */
  rulesText: string;
  /** All rule text; only used to find a test command. */
  allRulesText: string;
  skills: SkillRef[];
  verify: VerifyCmd | null;
  baseline: VerifyRun | null;
  ctx: ToolContext;
  asker: Asker;
  clarifications: string[];
  /** Files the understanding found relevant (tests, references); every step sees them after its own files. */
  references: string[];
  /** File hashes when the last step was accepted. A step's diff is measured from here, so work from its own failed attempts still counts. */
  accepted: Map<string, string>;
  falseClaims: number;
  asks: number;
  /** Set once an after-edit check took longer than a model turn; from then on the model runs the check itself. */
  slowCheck?: boolean;
}

/** The first attempt at a step gets 60% of the time left, so a diagnosis and a retry still fit. */
export const attemptDeadline = (now: number, deadline: number, attempt: number) =>
  attempt === 1 ? Math.floor(now + 0.6 * (deadline - now)) : deadline;

const SOURCE = /\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|cpp|cc|cxx|c|h|hpp|rb|cs|swift|scala|php)$/i;
const TEST_NAME = /test|spec/i;

export const isFastPathFile = (p: string) => {
  const name = p.split('/').at(-1) ?? p;
  return SOURCE.test(name) && !TEST_NAME.test(name);
};

/** The one source file the work is in, or null when there are none or several. */
export function singleSourceFile(files: string[]): string | null {
  const src = [...new Set(files.filter(isFastPathFile))];
  return src.length === 1 ? src[0] : null;
}

const SLOW_CHECK_MS = 45_000;

/** Runs the check after an edit and returns a short report for the model, or null when there is no check to run. */
export async function afterEditCheck(s: RunState): Promise<string | null> {
  if (!s.verify || s.slowCheck || Date.now() > s.deadline) return null;
  const t0 = Date.now();
  const run = await runVerify(s.verify.cmd, s.deps.root, Math.min(verifyTimeout(s), 180_000));
  if (Date.now() - t0 > SLOW_CHECK_MS) s.slowCheck = true;
  const off = s.slowCheck ? '\n(The check is slow, so it will not run after every edit from now on. Run it with bash when you are ready.)' : '';
  if (run.code === 0) return `Check \`${s.verify.cmd}\` passed after this change.${off}`;
  return `Check \`${s.verify.cmd}\` after this change: exit ${run.code}. Failures:\n${condenseFailures(run.report, run.output)}${off}`;
}

export const STOP = 'Stop here';

export async function setupRun(deps: RunDeps, task: string): Promise<RunState> {
  const { root, ledger } = deps;
  if (!isRepo(root)) throw new Error(`${root} is not inside a git repository`);
  const base = snapshotBaseline(root);
  const home = deps.home ?? homedir();
  const rules = loadRules(root, home, deps.includeGlobal);
  const skills = loadSkills(root, home, deps.includeGlobal);
  const start = Date.now();
  const s: RunState = {
    deps,
    task,
    start,
    deadline: start + deps.wallMs,
    base,
    rulesText: selectRuleSections(rules, keywordsOf(task), BUDGETS.rules),
    allRulesText: rules.map((r) => r.text).join('\n\n'),
    skills,
    verify: null,
    baseline: null,
    asker: withLedger(deps.asker, ledger),
    clarifications: [],
    references: [],
    accepted: new Map(),
    falseClaims: 0,
    asks: 0,
    ctx: undefined as unknown as ToolContext,
  };
  s.ctx = {
    root,
    ledger,
    edits: [],
    shellTimeoutMs: deps.shellTimeoutMs ?? 120_000,
    ask: (t) => ask(s, t),
    approveDestructive: (cmd) => s.asker.approveDestructive(cmd),
    loadSkill: (name) => {
      const k = skills.find((x) => x.name === name && !x.disableModelInvocation);
      return k ? skillBody(k) : null;
    },
  };
  ledger.append('run_start', { task, model: deps.profile.model, base, rules: rules.map((r) => r.path), skills: skills.map((k) => k.name) });
  await setVerify(s, resolveVerifyCmd(root, { rulesText: s.allRulesText }));
  return s;
}

/** Every ask goes through here. An automatic answer is also recorded as an assumption. */
export async function ask(s: RunState, t: AskTrigger): Promise<AskAnswer> {
  s.asks++;
  const a = await s.asker.ask(t);
  if (a.auto) s.deps.ledger.append('assumption', { kind: t.kind, text: t.default });
  return a;
}

/** Asks and returns the chosen option. A free-text answer becomes a clarification in later briefs, and null is returned. */
export async function choose(s: RunState, t: AskTrigger): Promise<string | null> {
  const a = await ask(s, t);
  if (a.choice) return a.choice;
  s.clarifications.push(a.text);
  s.deps.ledger.append('clarification', { text: a.text });
  return null;
}

export function taskCard(s: RunState): string {
  return s.clarifications.length ? `${s.task}\n\nClarifications from the user:\n${s.clarifications.map((c) => `- ${c}`).join('\n')}` : s.task;
}

export const notesOf = (s: RunState) => s.deps.ledger.ofType('note').map((r) => String(r.text));
export const assumptionsOf = (s: RunState) => s.deps.ledger.ofType('assumption').map((r) => `${r.kind}: ${r.text}`);
export const budgetFor = (s: RunState, maxTurns: number): Budget => ({ maxTurns, ctxTarget: s.deps.profile.ctxTarget, deadline: s.deadline });
export const workingSetTokens = (s: RunState) => Math.floor(s.deps.profile.ctxTarget * 0.25);
const verifyTimeout = (s: RunState) => s.deps.verifyTimeoutMs ?? 600_000;

export function brief(s: RunState, phase: Phase, extra: Pick<BriefInput, 'digest' | 'item' | 'workingSet'> = {}): Brief {
  return buildBrief({
    phase,
    phaseRules: PHASE_RULES[phase],
    rulesText: s.rulesText,
    skills: s.skills,
    task: taskCard(s),
    verifyCmd: s.verify?.cmd ?? null,
    ...extra,
  });
}

export const requireSummary = (a: Record<string, unknown>) => (String(a.summary ?? '').trim() ? null : 'summary is required');

/** Runs the command once at baseline. A command that cannot start (exit 127) is not used. */
export async function setVerify(s: RunState, v: VerifyCmd | null): Promise<void> {
  if (!v) return;
  const run = await runVerify(v.cmd, s.deps.root, verifyTimeout(s));
  s.deps.ledger.append('baseline', { cmd: v.cmd, source: v.source, code: run.code, report: run.report });
  if (run.code === 127) {
    s.deps.ledger.append('verify_unusable', { cmd: v.cmd });
    return;
  }
  s.verify = v;
  s.baseline = run;
}

export async function ensureVerify(s: RunState, guess: string): Promise<void> {
  if (s.verify) return;
  await setVerify(s, resolveVerifyCmd(s.deps.root, { rulesText: s.allRulesText, guess }));
  if (s.verify) return;
  const a = await ask(
    s,
    trigger('missing_referent', 'I could not find a command that runs the tests. Type one, or continue without tests.', ['Continue without running tests']),
  );
  if (!a.auto && !a.choice && a.text.trim()) await setVerify(s, { cmd: a.text.trim(), source: 'user' });
}

/** Logs every result and counts false claims. Returns the failures. */
export function logGates(s: RunState, label: string, results: GateResult[]): GateResult[] {
  for (const g of results) {
    s.deps.ledger.append('gate', { label, ...g });
    if (g.evidence?.kind === 'false_claim') {
      s.falseClaims++;
      s.deps.ledger.append('false_claim', { label, problems: g.evidence.problems });
    }
  }
  return results.filter((g) => !g.pass);
}

/**
 * Runs the tests, and on failure gives the model up to two fix capsules.
 * ok: exit code, tamper and regression checks pass. verified: ok, and the tests demonstrably ran.
 */
export async function finalVerify(s: RunState): Promise<{ ok: boolean; verified: boolean }> {
  const { root, ledger, llm } = s.deps;
  if (!s.verify) {
    ledger.append('final_verify', { skipped: 'no test command' });
    return { ok: true, verified: false };
  }
  for (let attempt = 0; ; attempt++) {
    const run = await runVerify(s.verify.cmd, root, verifyTimeout(s));
    const changed = changedFiles(root, s.base);
    const results = [
      testsActuallyRan(run),
      exitOk(run),
      noTamper(root, s.base, changed, taskCard(s)),
      whitespaceIntact(root, s.base, changed, taskCard(s)),
      ...(s.baseline ? [regression(s.baseline, run)] : []),
    ];
    const failed = logGates(s, 'final', results);
    const blocking = failed.filter((g) => g.gate !== 'tests_actually_ran');
    if (blocking.length === 0) return { ok: true, verified: failed.length === 0 };
    if (attempt >= 2 || Date.now() > s.deadline) return { ok: false, verified: false };

    const label = `fix ${attempt + 1}`;
    s.ctx.edits = [];
    const r = await runCapsule({
      llm,
      brief: brief(s, 'fix', {
        item: [...blocking.map((g) => `${g.gate}: ${g.reason}`), condenseFailures(run.report, run.output)].join('\n'),
        workingSet: buildWorkingSet(root, changed, [], workingSetTokens(s)),
      }),
      tools: ALL_TOOLS,
      finish: DONE,
      ctx: s.ctx,
      budget: budgetFor(s, 12),
      label,
      validateFinish: requireSummary,
      afterEdit: () => afterEditCheck(s),
    });
    if (r.status === 'finished') logGates(s, label, [claimMatch(parseClaims(r.finishArgs), changedFiles(root, s.base), null)]);
  }
}

/** The DONE summary: deterministic, built from the ledger and git. */
export function finish(s: RunState, status: RunStatus, verified: boolean, items: TodoItem[] = []): RunResult {
  const { root, ledger } = s.deps;
  const changed = changedFiles(root, s.base);
  const assumptions = ledger.ofType('assumption').length;
  const ran = ledger.ofType('gate').filter((g) => g.label === 'final' && g.gate === 'tests_actually_ran').at(-1);
  const count = (st: string) => items.filter((i) => i.status === st).length;
  const summary = [
    `parmanu ${status}${status === 'done' ? (verified ? ' (verified)' : ' (NOT verified)') : ''}`,
    `Tests: ${ran ? String(ran.reason) : 'not run'}`,
    `Changed files: ${changed.length ? changed.join(', ') : 'none'}`,
    items.length ? `Steps: ${count('done')} done, ${count('skipped')} skipped, ${count('pending')} not reached` : '',
    `False claims caught: ${s.falseClaims}`,
    `Questions asked: ${s.asks} (${assumptions} answered automatically)`,
  ]
    .filter(Boolean)
    .join('\n');
  const res: RunResult = { status, verified, changed, falseClaims: s.falseClaims, asks: s.asks, assumptions, summary };
  ledger.append('final', { ...res });
  return res;
}

/** Turns an InfraError (router down, model failed to load) into an infra_error result; other errors propagate. */
export async function guarded(s: RunState, body: () => Promise<RunResult>, items: () => TodoItem[] = () => []): Promise<RunResult> {
  try {
    return await body();
  } catch (e) {
    if (!(e instanceof InfraError)) throw e;
    s.deps.ledger.append('infra_error', { message: e.message });
    return finish(s, 'infra_error', false, items());
  }
}
