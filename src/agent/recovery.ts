/** Recovery from a stalled run: put the closest version back (thrash), looped passes, restarts, design switches. */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { changedFiles, fileAtRef, git, revertFiles } from '../git/git';
import { Interrupted } from '../llm/abortable';
import { InfraError } from '../llm/client';
import type { ChatRequest } from '../llm/types';
import { countLine, testAhead, testCount } from './testcount';
import { atCheckpoint, restoreCheckpoint, takeCheckpoint } from './checkpoint';
import { Thrash, THRASH_NOTE } from './thrash';
import { clipNote, codeView, LOOP, LOOP_REQUEST, passMessage } from './looper';
import { restartMessage } from './restart';
import { BUG_NOTE, DESIGN, DESIGN_SYSTEM, designMessage, designRequest, parseDesigns } from './design';
import { schemasFor } from './schemas';
import { projectRun, tail } from './checks';
import { diffNow, harnessFacts, readIn } from './facts';
import { estimateTotalTokens, fitRequestToWindow, requestMetadata } from './request';
import type { State } from './state';

/** When whole-file rewrites have stopped getting closer, puts the closest version back and pauses rewrites of it. */
export function thrashNote(a: State): string | null {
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

/**
 * The stall shift: when the agent's check has not improved for many turns and the race holds a near-miss that passes
 * more of the project's tests than the agent's code does, the near-miss replaces it and the agent continues from
 * there. Deterministic proof only (test counts), never a model's opinion.
 */
export async function adoptBest(a: State): Promise<string | null> {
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

/**
 * The pass boundary: the model rewrites its loop note,
 * the closest version so far comes back if this pass ended further away, and the conversation restarts from the
 * packet, the code as it is and the note.
 */
export async function loopPass(a: State): Promise<void> {
  const { session, deps } = a;
  const looper = a.looper!;
  const before = session.tokens();
  let note = '';
  let attempted = false;
  const request = fitRequestToWindow({
    messages: [...session.messages, { role: 'user', content: LOOP_REQUEST(looper.note) }],
    tools: schemasFor(deps),
    maxTokens: LOOP.noteTokens,
    think: false,
    timeoutMs: Math.max(30_000, Math.min(120_000, a.deadline - Date.now())),
  }, a.budget.window);
  if (estimateTotalTokens(request) <= a.budget.window) {
    attempted = true;
    try {
      const r = await deps.llm.chat(request);
      note = r.toolCalls.length ? '' : r.content.trim();
    } catch (e) {
      if (e instanceof Interrupted) throw e;
      // Out of time is not a broken server: the next turn ends the run normally.
      if (e instanceof InfraError && Date.now() < a.deadline) throw e;
    }
  }
  if (!note) {
    const failing = a.lastCheck ? tail(a.lastCheck.output, 600) : '';
    note = `(No note was written at the end of pass ${looper.pass}.) Latest check output:\n${failing}\n\nPrevious pass note:\n${looper.note || '(none)'}`;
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
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], [], `loop-${looper.pass + 1}`, before);
  a.loops.mark = null;
  looper.begin(session.tokens());
  a.deep = true;
  deps.ledger.append('loop_pass', { pass: looper.pass, turn: a.turn, tokensBefore: before, after: session.tokens(), requestEst: requestMetadata(request).totalTokens, ...(attempted ? {} : { skipped: 'window' }), restored, escalated: escalate, noteChars: looper.note.length });
}

/**
 * RestartSmart (src/agent/restart.ts): the stalled files are saved under .anu/attempt-N/, the closest version comes
 * back, and the conversation restarts from the packet, that code, its check output and the stalled attempt's diff.
 */
export async function restartPass(a: State): Promise<void> {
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
  a.thrash = new Thrash(a.thrash.enabled);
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
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], [], `restart-${r.count}`, before);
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
export async function designPass(a: State): Promise<boolean> {
  const { session, deps } = a;
  const d = a.designer!;
  const { root } = deps;
  const before = session.tokens();
  d.begin(a.turn);
  // Tracked changes and the files the agent wrote; untracked build output stays where it is.
  const wrote = new Set([...a.written, ...a.ctx.edits.filter((e) => e.ok).map((e) => e.path.replaceAll('\\', '/'))]);
  const tracked = new Set(git(root, ['diff', '--name-only', a.base]).out.split('\n').map((f) => f.trim()).filter(Boolean));
  const mine = changedFiles(root, a.base).filter((f) => tracked.has(f) || wrote.has(f));
  const files = mine.map((f) => ({ path: f, content: readIn(root)(f) }));
  const checkTail = a.lastCheck ? tail(a.lastCheck.output, DESIGN.checkChars) : '';
  let designs: ReturnType<typeof parseDesigns> = null;
  const request: ChatRequest = {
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
  };
  const meta = requestMetadata(request);
  if (meta.totalTokens <= a.budget.window) {
    try {
      const r = await deps.llm.chat(request);
      designs = parseDesigns(r.content);
    } catch (e) {
      if (e instanceof Interrupted) throw e;
      if (e instanceof InfraError && Date.now() < a.deadline) throw e;
    }
  }
  if (!designs) {
    deps.ledger.append('design_switch', { n: d.count, turn: a.turn, ok: false, ...(meta.totalTokens > a.budget.window ? { skipped: 'window' } : {}) });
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
  for (const f of mine) a.written.delete(f);
  a.thrash = new Thrash(a.thrash.enabled);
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
  session.rebase([session.messages[0], { role: 'user', content: `${a.packet}\n\n${view}` }], [], `design-${d.count}`, before);
  if (a.lastCheck) a.lastCheck = { ...a.lastCheck, code: 1, diff: diffNow(a) };
  a.loops.mark = null;
  a.deep = true;
  a.progress = { score: a.progress.score, turn: a.turn };
  a.checkTurn = a.turn;
  a.fixTurn = a.turn;
  deps.ledger.append('design_switch', { n: d.count, turn: a.turn, ok: true, rejected: designs.rejected, chosen: designs.options[0], others: designs.options.length - 1, reverted: mine, tokensBefore: before, after: session.tokens() });
  return true;
}
