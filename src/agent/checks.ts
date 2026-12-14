/** The check: registering it, running it, and what the model is shown of a run; and the tool calls of a turn. */

import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles, fileAtRef, git, revertFiles } from '../git/git';
import { Interrupted } from '../llm/abortable';
import { InfraError } from '../llm/client';
import type { ToolCall } from '../llm/types';
import { pipefail, runShell } from '../tools/shell';
import { compareRuns } from './baseline';
import { takeCheckpoint } from './checkpoint';
import { assertGap, gapNote, scriptOf } from './checkgap';
import { addEntry, checkFiles } from './ratchet';
import { siblingNote, siblingSites } from './siblings';
import { AFTER_GREEN } from './prompt';
import { outputHeader } from './shape';
import { testAhead, testCount, testScore } from './testcount';
import { closeness } from './thrash';
import { whyNote } from './why';
import { allowed, ledgerArgAdjustments, resolveTool, schemasFor, validateArgs, withArgAliasesTracked } from './schemas';
import { BASELINE, SET_CHECK } from './tools';
import type { CheckRun, State } from './state';
import { diffNow, readIn } from './facts';

/** The project's test command on the tree as it is, run once per distinct diff. */
export async function projectRun(a: State): Promise<{ code: number; output: string }> {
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
export async function projectBlocksEnd(a: State): Promise<string | null> {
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

/**
 * A command whose output shows failing tests or an error. Exit codes are not enough: `pytest ... | tail` exits 0.
 * A turn like that is investigation, not idling (sphinx-8035, M2: the run was ended while chasing 9 regressions).
 */
export const SHOWS_FAILURE = /^exit code [1-9]|\bFAILED\b|\b[1-9]\d* (failed|errors?)\b|Traceback \(most recent call last\)/m;

export async function runCheck(a: State): Promise<CheckRun> {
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
export function closer(code: number, output: string, best: { score: number; output: string } | null): boolean {
  if (!best) return true;
  const score = closeness(code, output);
  if (score >= 1 && best.score >= 1) return testAhead(code, output, 1, best.output);
  return score > best.score;
}

export const tail = (s: string, n = 3000) => (s.length > n ? `[...]\n${s.slice(-n)}` : s);

/**
 * A check run as the model sees it: the output's tail, then (ANU_WHY) the failure reasons from the whole output.
 * When the tail cut the front, the summary line (outputHeader) is repeated after it, since it was cut too.
 */
export const shown = (run: CheckRun, n = 3000) => {
  const t = tail(run.output, n);
  if (!run.why) return t;
  const head = run.output.length > n ? run.output.split('\n', 1)[0] : '';
  return `${t}${/^Summary:/.test(head) ? `\n\n${head}` : ''}${run.why}`;
};

/** Edits this turn to files that existed at the start; a new scratch script doesn't count as a fix. */
export const editedTracked = (a: State) => a.ctx.edits.some((e) => e.ok && fileAtRef(a.deps.root, a.base, e.path) !== null);

/**
 * Whether any file that existed at the start differs from it now, whichever turn or tool changed it. A check that
 * passes while this is false does not show the problem (matplotlib-25311, gn3: green with only a repro script).
 */
export const sourceChanged = (a: State) => git(a.deps.root, ['diff', '--name-only', a.base]).out.trim() !== '';

export const NO_SOURCE_CHANGE = (cmd: string) =>
  `The check \`${cmd}\` passes, but no file of the repository differs from the start yet, so it does not show the problem. Make it fail on the original code (assert the expected behaviour), then call set_check again.`;

export function markGreen(a: State): string {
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

export async function runTool(a: State, call: ToolCall): Promise<{ out: string; ok: boolean }> {
  if (!allowed(a.deps.only, call.name)) {
    return { out: `This agent cannot use ${call.name}. Its tools: ${schemasFor(a.deps).map((s) => s.name).join(', ')}.`, ok: false };
  }
  const permit = a.deps.permit;
  if (call.name === SET_CHECK.name || call.name === BASELINE.name) {
    const schema = schemasFor(a.deps).find((s) => s.name === call.name)!;
    // Same alias/coercion pre-pass as ordinary tools: `command` must reach the permission check and the
    // check runner as `cmd`, not fail as a missing argument only on this path.
    const tracked = withArgAliasesTracked(schema, call.args);
    const args = tracked.args;
    ledgerArgAdjustments(a.deps.ledger, call.name, a.turn, tracked.adjustments);
    const invalid = validateArgs(schema, args);
    if (invalid) return { out: invalid, ok: false };
    // The checks run commands: the permission check sees them as such.
    const no = permit ? await permit(call.name, args, false) : null;
    if (no !== null) return { out: no, ok: false };
    const normalized = { ...call, args };
    return call.name === SET_CHECK.name ? { out: await setCheck(a, normalized), ok: true } : baseline(a, normalized);
  }
  const tool = resolveTool(a.deps, call.name);
  if (!tool) return { out: `Unknown tool "${call.name}". Available tools: ${schemasFor(a.deps).map((s) => s.name).join(', ')}.`, ok: false };
  const hooks = a.deps.toolHooks;
  const tracked = withArgAliasesTracked(tool.schema, call.args);
  let args = tracked.args;
  ledgerArgAdjustments(a.deps.ledger, call.name, a.turn, tracked.adjustments);
  if (hooks) {
    const pre = await hooks.before(call.name, args);
    if (pre.block !== undefined) return { out: pre.block, ok: false };
    if (pre.args) args = pre.args;
  }
  const invalid = validateArgs(tool.schema, args);
  if (invalid) return { out: invalid, ok: false };
  if (permit) {
    const no = await permit(call.name, args, tool.readOnly);
    if (no !== null) return { out: no, ok: false };
  }
  let res: { out: string; ok: boolean };
  try {
    res = { out: await tool.run(args, a.ctx), ok: true };
  } catch (e) {
    if (e instanceof InfraError || e instanceof Interrupted) throw e;
    res = { out: `Error: ${(e as Error).message}`, ok: false };
  }
  return hooks ? hooks.after(call.name, args, res) : res;
}
