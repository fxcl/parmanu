import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { buildWorkingSet, repoOverview } from '../brief/workingset';
import { runCapsule } from '../capsule/capsule';
import { keywordsOf } from '../context/files';
import { changesSince, claimMatch, diffExists, editApplied, noTamper, parseClaims, parses, snapshotChanged } from '../gates/gates';
import { whitespaceIntact } from '../gates/whitespace';
import { changedFiles, linesChanged, revertFiles } from '../git/git';
import { budgetExceeded, missingReferents, samplesDisagree, scopeCreep, trigger } from '../signals/signals';
import type { AskTrigger } from '../signals/types';
import { ALL_TOOLS, READ_ONLY_TOOLS } from '../tools/index';
import { condenseFailures } from '../verify/runners';
import { runVerify } from '../verify/verify';
import {
  checkPlan,
  checkUnderstanding,
  digest,
  DONE,
  fallbackPlan,
  fallbackUnderstanding,
  finalizePlan,
  itemText,
  parsePlan,
  parseUnderstanding,
  SUBMIT_PLAN,
  SUBMIT_UNDERSTANDING,
  type TodoItem,
  type Understanding,
} from './phases';
import { diagnose, diagnosisText } from './diagnose';
import { GOAL_SAMPLE_PROMPT } from './prompts';
import {
  afterEditCheck,
  attemptDeadline,
  singleSourceFile,
  assumptionsOf,
  brief,
  budgetFor,
  choose,
  ensureVerify,
  finalVerify,
  finish,
  guarded,
  logGates,
  notesOf,
  requireSummary,
  type RunState,
  setupRun,
  STOP,
  taskCard,
  workingSetTokens,
} from './shared';
import type { RunDeps, RunResult } from '../run/types';

const REPLAN = 'Replan';
const SKIP = 'Skip this step';
const KEEP = 'Keep the changes';
const REVERT = 'Revert the unplanned files';

export async function runForeman(deps: RunDeps, task: string): Promise<RunResult> {
  const s = await setupRun(deps, task);
  const plan = { items: [] as TodoItem[] };
  return guarded(s, () => drive(s, plan), () => plan.items);
}

const stops = async (s: RunState, t: AskTrigger) => (await choose(s, t)) === STOP;

async function drive(s: RunState, plan: { items: TodoItem[] }): Promise<RunResult> {
  const { root, ledger } = s.deps;

  const missing = missingReferents(root, s.task);
  if (missing.length) {
    const t = trigger('missing_referent', `The task mentions ${missing.join(', ')}, which I cannot find in the repository.`, [
      'Continue; they may need to be created',
      STOP,
    ]);
    if (await stops(s, t)) return finish(s, 'stopped', false);
  }

  const u = await understand(s);
  s.references = u.relevant_files;
  await ensureVerify(s, u.verify_cmd);
  if (u.unknowns.length) {
    const t = trigger('ambiguity', `Open questions: ${u.unknowns.join('; ')}`, ['Make reasonable assumptions and note them', STOP]);
    if (await stops(s, t)) return finish(s, 'stopped', false);
  }
  if (s.deps.ambiguityCheck !== false) {
    const samples = await goalSamples(s);
    if (samples.every(Boolean) && samplesDisagree(samples)) {
      const t = trigger('ambiguity', 'I read the task in two different ways.', [`Go with: ${u.goal}`, STOP], undefined, samples);
      if (await stops(s, t)) return finish(s, 'stopped', false);
    }
  }
  if (u.confidence === 'low') {
    const t = trigger('low_confidence', `I am not confident I understand the task. My reading: ${u.goal}`, ['Continue with this reading', STOP]);
    if (await stops(s, t)) return finish(s, 'stopped', false);
  }

  const first = fastPlan(s, u) ?? (await makePlan(s, u));
  plan.items = first.items;
  if (first.confidence === 'low') {
    const t = trigger('low_confidence', 'I am not confident in this plan.', ['Continue with this plan', STOP]);
    if (await stops(s, t)) return finish(s, 'stopped', false, plan.items);
  }

  let replans = 0;
  let budgetAsked = false;
  for (let i = 0; i < plan.items.length; ) {
    const item = plan.items[i];
    if (item.status !== 'pending') {
      i++;
      continue;
    }
    if (Date.now() > s.deadline) {
      ledger.append('out_of_time', { at: item.id });
      break;
    }
    if (!budgetAsked && budgetExceeded(s.start, s.deps.wallMs)) {
      budgetAsked = true;
      const left = plan.items.filter((x) => x.status === 'pending').length;
      const t = trigger('budget', `80% of the time budget is used and ${left} steps are left.`, ['Keep going', STOP]);
      if (await stops(s, t)) return finish(s, 'stopped', false, plan.items);
    }

    let note: string | null = null;
    let stalled = false;
    let green = false;
    for (let attempt = 1; attempt <= 2 && item.status === 'pending'; attempt++) {
      const r = await runStep(s, plan.items, item, note, attempt);
      if (r.ok) {
        item.status = 'done';
        green = r.green;
      } else {
        ({ failure: note, stalled } = r);
        // Name the cause before the retry (or, after attempt 2, before the replan) so the next try does something different.
        const d = await diagnose(s, item, note);
        if (d) note = `${note}\n\n${diagnosisText(d)}`;
      }
    }
    if (green) {
      // The remaining steps were the model's guess at how to get here; the final check still runs.
      const skipped = plan.items.filter((x) => x.status === 'pending');
      for (const x of skipped) x.status = 'skipped';
      ledger.append('tests_green', { after: item.id, skipped: skipped.map((x) => x.id) });
      break;
    }
    if (item.status === 'done') {
      i++;
      continue;
    }

    ledger.append('step_failed', { id: item.id, note });
    const tried = [note ?? ''];
    let action: string | null = REPLAN;
    if (stalled) action = await choose(s, trigger('stall', `Step ${item.id} is stuck.`, [REPLAN, SKIP, STOP], REPLAN, tried));
    if (action === REPLAN && replans >= 2) {
      action = await choose(s, trigger('repeated_failure', `Step ${item.id} still fails after ${replans} replans.`, [STOP, SKIP], STOP, tried));
    }
    if (action === STOP) return finish(s, 'stopped', false, plan.items);
    if (action === SKIP) {
      item.status = 'skipped';
      i++;
    } else if (action === REPLAN) {
      replans++;
      plan.items = await replanFrom(s, u, plan.items, i, note ?? '');
    }
    // action === null: the user typed guidance. It is now in the task card, so the loop retries the step.
  }

  const fin = await finalVerify(s);
  return finish(s, fin.ok ? 'done' : 'failed', fin.verified, plan.items);
}

async function understand(s: RunState): Promise<Understanding> {
  const r = await runCapsule({
    llm: s.deps.llm,
    brief: brief(s, 'understand', { workingSet: repoOverview(s.deps.root) }),
    tools: READ_ONLY_TOOLS,
    finish: SUBMIT_UNDERSTANDING,
    ctx: s.ctx,
    budget: budgetFor(s, 8),
    label: 'understand',
    validateFinish: (a) => checkUnderstanding(parseUnderstanding(a), s.deps.root),
    finishOnLastTurn: true,
  });
  const u = r.status === 'finished' ? parseUnderstanding(r.finishArgs) : { ...fallbackUnderstanding(s.task), relevant_files: filesRead(s, 'understand') };
  s.deps.ledger.append('understanding', { ...u, fallback: r.status !== 'finished' });
  return u;
}

/** Existing repo files the capsule with this label read, so a fallback keeps what the model looked at. */
function filesRead(s: RunState, label: string): string[] {
  const { root, ledger } = s.deps;
  const out = new Set<string>();
  for (const e of ledger.ofType('tool_call')) {
    if (e.label !== label || e.name !== 'read' || !e.ok) continue;
    const p = (e.args as Record<string, unknown> | undefined)?.path;
    if (typeof p !== 'string') continue;
    const rel = relative(root, resolve(root, p)).split('\\').join('/');
    if (rel && !rel.startsWith('..') && existsSync(resolve(root, rel))) out.add(rel);
  }
  return [...out];
}

async function goalSamples(s: RunState): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < 2; i++) {
    const r = await s.deps.llm.chat({
      messages: [
        { role: 'system', content: GOAL_SAMPLE_PROMPT },
        { role: 'user', content: taskCard(s) },
      ],
      temperature: 0.7,
      maxTokens: 200,
      // A reasoning model would spend all 200 tokens thinking and return nothing.
      think: false,
    });
    out.push(r.content.trim());
  }
  s.deps.ledger.append('goal_samples', { samples: out });
  return out;
}

const understandingText = (u: Understanding, notes: string[] = []) =>
  `Goal: ${u.goal}\nAcceptance:\n${u.acceptance.map((a) => `- ${a}`).join('\n')}\nRelevant files: ${u.relevant_files.join(', ') || 'none found'}` +
  (notes.length ? `\nNotes from reading the code:\n${notes.map((n) => `- ${n}`).join('\n')}` : '');

async function makePlan(s: RunState, u: Understanding, replanNote?: string): Promise<ReturnType<typeof parsePlan>> {
  const { root, ledger } = s.deps;
  const label = replanNote ? 'replan' : 'plan';
  const r = await runCapsule({
    llm: s.deps.llm,
    brief: brief(s, 'plan', { digest: understandingText(u, notesOf(s)), item: replanNote, workingSet: repoOverview(root) }),
    tools: [],
    finish: SUBMIT_PLAN,
    ctx: s.ctx,
    budget: budgetFor(s, 4),
    label,
    validateFinish: (a) => checkPlan(parsePlan(a).items, root),
    finishOnLastTurn: true,
  });
  const parsed = r.status === 'finished' ? parsePlan(r.finishArgs) : { items: replanNote ? [] : fallbackPlan(s.task), confidence: 'medium' as const };
  const items = replanNote ? parsed.items : finalizePlan(parsed.items, s.verify?.cmd);
  ledger.append(label, { items, confidence: parsed.confidence, fallback: r.status !== 'finished' });
  return { items, confidence: parsed.confidence };
}

/**
 * All the work is in one source file: a plan capsule would cost a ~45 s turn to write one item, so write it here.
 * The replan path still exists if this single step fails twice.
 */
function fastPlan(s: RunState, u: Understanding): ReturnType<typeof parsePlan> | null {
  if (s.deps.fastPath === false) return null;
  const file = singleSourceFile(u.relevant_files);
  if (!file) return null;
  const cmd = s.verify?.cmd;
  const item: TodoItem = {
    id: 1,
    text: `${u.goal} (all the code goes in ${file})`,
    files: [file],
    new_files: [],
    done_when: cmd ? `the tests pass: \`${cmd}\`` : 'the tests pass',
    status: 'pending',
  };
  const items = finalizePlan([item], cmd);
  s.deps.ledger.append('plan', { items, confidence: 'high', fallback: false, fast: true });
  return { items, confidence: 'high' };
}

/** Keeps items before `at`, and replaces the rest with a new plan. If replanning fails, the old items stay. */
async function replanFrom(s: RunState, u: Understanding, items: TodoItem[], at: number, note: string): Promise<TodoItem[]> {
  const before = items.slice(0, at);
  const doneText = before.map((it) => `${it.id}. ${it.text} (${it.status})`).join('\n') || 'none';
  const r = await makePlan(
    s,
    u,
    `Replan. Steps already handled:\n${doneText}\nThis step failed twice:\n${itemText(items[at], note)}\nWrite new items for the remaining work only.`,
  );
  return r.items.length ? finalizePlan([...before, ...r.items], s.verify?.cmd) : items;
}

/** Tells a retry what the failed attempt already did, so it does not spend its turns re-reading the same files. */
function previousAttempt(trail: string[], lastBash?: string): string {
  if (!trail.length) return '';
  const did = trail.slice(-15).map((t) => `- ${t}`).join('\n');
  const check = lastBash ? `\nThe last command output ended with:\n${lastBash.slice(-800)}` : '';
  return `\nYour previous attempt did this. Its changes are still in the files, and the working set shows them:\n${did}${check}\nDo not repeat its reads; continue from where it stopped.`;
}

/** green: the tests failed at baseline and pass now, so the task's goal is met. */
type StepResult = { ok: true; green: boolean } | { ok: false; failure: string; stalled: boolean };

async function runStep(s: RunState, items: TodoItem[], item: TodoItem, note: string | null, attempt = 1): Promise<StepResult> {
  const { root, ledger } = s.deps;
  const label = `step ${item.id}`;
  const before = s.accepted;
  s.ctx.edits = [];
  const r = await runCapsule({
    llm: s.deps.llm,
    brief: brief(s, 'step', {
      digest: digest(items, notesOf(s), assumptionsOf(s)),
      item: itemText(item, note),
      workingSet: buildWorkingSet(root, [...item.files, ...item.new_files, ...s.references], keywordsOf(item.text), workingSetTokens(s)),
    }),
    tools: ALL_TOOLS,
    finish: DONE,
    ctx: s.ctx,
    budget: { ...budgetFor(s, 12), deadline: attemptDeadline(Date.now(), s.deadline, attempt) },
    label,
    validateFinish: requireSummary,
    afterEdit: () => afterEditCheck(s),
  });
  if (r.status !== 'finished') {
    const why = r.status === 'gave_up' ? `you gave up: ${r.reason}` : `the step did not finish: ${r.reason}`;
    return { ok: false, stalled: r.status === 'stalled', failure: why + previousAttempt(r.trail, r.lastBash) };
  }

  const claims = parseClaims(r.finishArgs);
  const stepChanged = changesSince(root, s.base, before);
  const changed = changedFiles(root, s.base);
  // Only run the tests when the model claims they pass: that is the claim to check.
  const run = claims.tests_passed === true && s.verify ? await runVerify(s.verify.cmd, root, s.deps.verifyTimeoutMs ?? 600_000) : null;
  const failed = logGates(s, label, [
    editApplied(s.ctx.edits),
    diffExists(stepChanged, item),
    await parses(root, stepChanged),
    claimMatch(claims, changed, run),
    noTamper(root, s.base, stepChanged, taskCard(s)),
    whitespaceIntact(root, s.base, stepChanged, taskCard(s)),
  ]);
  if (failed.length) {
    const tests = run && run.code !== 0 ? `\nTest failures:\n${condenseFailures(run.report, run.output)}` : '';
    return { ok: false, stalled: false, failure: failed.map((g) => `${g.gate}: ${g.reason}`).join('\n') + tests };
  }

  const planned = items.flatMap((it) => [...it.files, ...it.new_files]);
  const creep = scopeCreep(stepChanged, planned, linesChanged(root, s.base), 400 * items.length);
  if (creep && (await choose(s, trigger('scope_creep', creep.reason, [KEEP, REVERT]))) === REVERT && creep.unplanned.length) {
    revertFiles(root, s.base, creep.unplanned);
    ledger.append('reverted', { files: creep.unplanned });
  }
  s.accepted = snapshotChanged(root, s.base);
  ledger.append('step_done', { id: item.id, summary: claims.summary });
  return { ok: true, green: run !== null && run.code === 0 && s.baseline !== null && s.baseline.code !== 0 };
}
