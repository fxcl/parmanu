import { repoOverview } from '../brief/workingset';
import { runCapsule } from '../capsule/capsule';
import { changesSince, claimMatch, editApplied, noTamper, parseClaims, parses, snapshotChanged } from '../gates/gates';
import { whitespaceIntact } from '../gates/whitespace';
import { changedFiles } from '../git/git';
import { missingReferents, trigger } from '../signals/signals';
import { ALL_TOOLS } from '../tools/index';
import { condenseFailures } from '../verify/runners';
import { runVerify } from '../verify/verify';
import { DONE } from './phases';
import { brief, budgetFor, choose, finalVerify, finish, guarded, logGates, requireSummary, type RunState, setupRun, STOP, taskCard } from './shared';
import type { RunDeps, RunResult } from '../run/types';

export async function runLoose(deps: RunDeps, task: string): Promise<RunResult> {
  const s = await setupRun(deps, task);
  return guarded(s, () => loop(s));
}

async function loop(s: RunState): Promise<RunResult> {
  const { root } = s.deps;
  const missing = missingReferents(root, s.task);
  if (missing.length) {
    const t = trigger('missing_referent', `The task mentions ${missing.join(', ')}, which I cannot find in the repository.`, [
      'Continue; they may need to be created',
      STOP,
    ]);
    if ((await choose(s, t)) === STOP) return finish(s, 'stopped', false);
  }

  let note: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const label = `loose ${attempt}`;
    const before = snapshotChanged(root, s.base);
    s.ctx.edits = [];
    const r = await runCapsule({
      llm: s.deps.llm,
      brief: brief(s, 'loose', {
        item: note ? `Your last attempt failed these checks. Fix them:\n${note}` : undefined,
        workingSet: repoOverview(root),
      }),
      tools: ALL_TOOLS,
      finish: DONE,
      ctx: s.ctx,
      budget: budgetFor(s, attempt === 1 ? 40 : 20),
      label,
      validateFinish: requireSummary,
    });
    if (r.status !== 'finished') break;

    const claims = parseClaims(r.finishArgs);
    const changed = changedFiles(root, s.base);
    const run = claims.tests_passed === true && s.verify ? await runVerify(s.verify.cmd, root, s.deps.verifyTimeoutMs ?? 600_000) : null;
    const failed = logGates(s, label, [
      editApplied(s.ctx.edits),
      await parses(root, changesSince(root, s.base, before)),
      claimMatch(claims, changed, run),
      noTamper(root, s.base, changed, taskCard(s)),
      whitespaceIntact(root, s.base, changed, taskCard(s)),
    ]);
    if (failed.length === 0) break;
    const tests = run && run.code !== 0 ? `\nTest failures:\n${condenseFailures(run.report, run.output)}` : '';
    note = failed.map((g) => `${g.gate}: ${g.reason}`).join('\n') + tests;
  }

  const fin = await finalVerify(s);
  return finish(s, fin.ok ? 'done' : 'failed', fin.verified);
}
