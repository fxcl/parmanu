/** The loop: one agent run, from task to verified finish, with the guards around each turn. */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { repoOverview } from '../brief/workingset';
import { spillName, spillOutput, trimOutput } from '../capsule/trim';
import type { RunResult, RunStatus } from '../run/types';
import { changedFiles, fileAtRef, git, isRepo, snapshotBaseline } from '../git/git';
import { Interrupted } from '../llm/abortable';
import { ContextOverflowError, InfraError, RequestRejectedError } from '../llm/client';
import type { ChatResult, ImagePart, Message, ToolCall } from '../llm/types';
import { ledgerHint, libraryNote } from '../libindex/hints';
import { startRace } from './race';
import { Session } from './session';
import { stallNote } from './guards';
import { CHAT_SAY_IT, DONE_NUDGE, STUCK_NOTE, systemFor, taskMessage } from './prompt';
import { checkFiles, failingEntries } from './ratchet';
import { closeness, describeRun } from './thrash';
import { FINISH } from './tools';
import { ledgerArgAdjustments, promptModeFromEnv, validateArgs, withArgAliasesTracked } from './schemas';
import { costOf } from '../llm/profiles';
import { loopFromEnv } from './looper';
import { restartFromEnv } from './restart';
import { designFromEnv } from './design';
import { atCheckpoint, restoreCheckpoint, takeCheckpoint } from './checkpoint';
import { compact, maybeCompact } from './compaction';
import { adoptBest, designPass, loopPass, restartPass, thrashNote } from './recovery';
import { closer, editedTracked, markGreen, NO_SOURCE_CHANGE, projectBlocksEnd, projectRun, runCheck, runTool, SHOWS_FAILURE, shown, sourceChanged, tail } from './checks';
import { diffNow } from './facts';
import { buildTurnRequest, estimateTurnRequest, type TurnRequestOptions } from './request';
import { newState, persisted, projectCheckNote, restoreState, type AgentDeps, type Persisted, type State } from './state';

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
      window: deps.window,
      thinkBudget: deps.race.thinkBudget,
      lanes: deps.race.lanes,
    });
    deps.ledger.append('race_start', { racing: Boolean(a.race) });
  }
  return guarded(a);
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
      // The server's own rejection text rides beside the summary (ledger + result.detail), never in
      // it: summaries are shown to the model (subagent results), and server text must not reach it.
      const detail = e instanceof RequestRejectedError && e.detail ? e.detail : undefined;
      a.deps.ledger.append('infra_error', { message: e.message, ...(detail ? { detail } : {}) });
      if (e instanceof ContextOverflowError) {
        // Resuming would send the same prompt; only a smaller conversation or a larger window can help.
        const hint = a.overflowed ? 'It still does not fit after compacting' : 'The conversation does not fit the window the server serves';
        return result(a, 'infra_error', false, `${e.message}. ${hint}: give the server a larger context, or set ANU_CTX to the size it really serves. The session is saved.`);
      }
      const failed = result(a, 'infra_error', false, `${e.message}. The session is saved.`);
      return detail ? { ...failed, detail } : failed;
    }
    throw e;
  } finally {
    a.race?.stop();
  }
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

function result(a: State, status: RunStatus, verified: boolean, summary: string): RunResult {
  a.session.setState(persisted(a));
  const changed = changedFiles(a.deps.root, a.base);
  a.deps.ledger.append('final', { status, verified, changed, summary, turns: a.turn, compactions: a.session.compactions });
  return { status, verified, changed, falseClaims: 0, asks: 0, assumptions: 0, summary };
}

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

/** The one place the harness ANU_* switches are read. Every deps construction that honors them (chat, -p, run,
 * resume) spreads this over its deps, so a run's policies never depend on which entry point built them or on
 * process.env reaching the agent by a second path. */
export function policiesFromEnv(env: Record<string, string | undefined>): Pick<AgentDeps, 'promptMode' | 'loop' | 'restart' | 'design' | 'callsite' | 'hang' | 'why' | 'adaptiveThink' | 'thrash' | 'progressNudge'> {
  return {
    promptMode: promptModeFromEnv(env),
    loop: loopFromEnv(env),
    restart: restartFromEnv(env),
    design: designFromEnv(env),
    callsite: env.ANU_CALLSITE === '1',
    hang: env.ANU_HANG === '1',
    why: env.ANU_WHY === '1',
    adaptiveThink: adaptiveThinkFromEnv(env),
    thrash: env.ANU_THRASH !== '0',
    progressNudge: env.ANU_PROGRESS_NUDGE === '1',
  };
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
  // Same alias/coercion pre-pass as ordinary tools, so finish is not validated on a different shape than it runs on.
  const tracked = withArgAliasesTracked(FINISH, call.args);
  ledgerArgAdjustments(a.deps.ledger, call.name, a.turn, tracked.adjustments);
  const invalid = validateArgs(FINISH, tracked.args);
  if (invalid) return { done: false, out: invalid };
  const summary = String(tracked.args.summary ?? '').trim() || 'finished';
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
  const adaptive = deps.adaptiveThink === true;
  const doneAfter = deps.doneAfter ?? 3;
  const requestOptions = (signal?: AbortSignal): TurnRequestOptions => ({
    maxTokens: budget.reserve,
    thinkBudget: Math.min(a.deep ? think.deep : think.routine, budget.reserve),
    ...(adaptive ? { think: a.deep } : {}),
    ...(a.loops.temperature(deps.profile.temperature) !== undefined ? { temperature: a.loops.temperature(deps.profile.temperature) } : {}),
    // On a slot shared with the race lanes a long reply can take minutes; only the deadline should cut it off.
    timeoutMs: Math.max(60_000, a.deadline - Date.now()),
    ...(a.race && signal ? { signal } : {}),
  });

  let gated = false;
  // Consecutive empty replies resent in place (below): a completed request can still carry no answer at all,
  // and writing that empty turn into the session teaches the next request nothing but the gap.
  let emptyRetries = 0;
  while (a.turn < maxTurns) {
    const raced = await takeRace(a);
    if (raced) return raced;
    if (Date.now() > a.deadline) return end(a, 'Stopped: out of time.', 'limit');
    await maybeCompact(a, 'hard', estimateTurnRequest(a, requestOptions()));
    a.turn++;
    const countBefore = session.messages.length;
    const t0 = Date.now();
    const deepTurn = a.deep;
    const stop = new AbortController();
    const built = buildTurnRequest(a, requestOptions(stop.signal));
    const chat = deps.llm.chat(built.request);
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
      // A 400/422 is sanitized only on its own say-so. Pictures it refuses: send the same turn once without
      // them, the stored session keeping them, the model told in the harness facts. Carried-over reasoning
      // it refuses (the moved-endpoint signature case): the same turn once without any of it. A plain
      // schema 400 names neither, so it changes nothing and ends the run below instead of eating a picture.
      if (e instanceof RequestRejectedError && (e.status === 400 || e.status === 422)) {
        // Pending, not yet the persisted flags: only a successful resend promotes them (below), so a resend
        // that fails for an unrelated reason leaves no permanent trace in the stored state or the ledger.
        if (e.kind === 'image' && !a.imagesDropped && !a.pendingImages && a.session.messages.some((m) => m.images?.length)) {
          a.pendingImages = { status: e.status };
          a.turn--;
          continue;
        }
        // Same precondition as the image path above: a rejection naming reasoning when nothing carries any has
        // nothing to strip, so a resend would only falsely promote reasoningStripped. Fall through to the throw
        // below. "Nothing carries any" must also ask the client: AnthropicClient holds its thinking blocks in
        // memory, keyed by tool-call id and never in the session message, yet replays them on the next request —
        // and the stripped resend (stripReasoning, which request.ts forwards) is what clears them there.
        const carriesReasoning =
          a.session.messages.some((m) => m.reasoningDetails !== undefined || m.toolCalls?.some((c) => c.extra)) ||
          deps.llm.hasCarriedReasoning?.(a.session.messages) === true;
        if (e.kind === 'reasoning' && !a.reasoningStripped && !a.pendingReasoning && carriesReasoning) {
          a.pendingReasoning = { status: e.status };
          a.turn--;
          continue;
        }
      }
      throw e;
    }
    if (!r) {
      stop.abort();
      chat.catch(() => {});
      a.turn--;
      continue;
    }
    session.observe(r.usage.prompt, countBefore, built.unpersistedTokens, built.requestHash);
    // The resend this reply answers succeeded, so any pending sanitization is now proven: promote it to the
    // persisted flags and only now count it in the ledger.
    if (a.pendingImages) {
      a.imagesDropped = true;
      deps.ledger.append('request_sanitized', { status: a.pendingImages.status, dropped: 'images', turn: a.turn });
      a.pendingImages = null;
    }
    if (a.pendingReasoning) {
      a.reasoningStripped = true;
      deps.ledger.append('request_sanitized', { status: a.pendingReasoning.status, dropped: 'reasoning', turn: a.turn });
      a.pendingReasoning = null;
    }
    // Price the usage now, at the rates in force for this reply, so the meter line in facts.ts never
    // reprices history after a mid-session model change. The server's own cost, when it sends one, wins.
    const priced = r.usage.cost ?? (deps.profile.cost ? costOf({ prompt: r.usage.prompt, completion: r.usage.completion, cacheHit: r.cache?.hit ?? 0 }, deps.profile.cost) : undefined);
    deps.ledger.append('llm', {
      turn: a.turn,
      prompt: r.usage.prompt,
      completion: r.usage.completion,
      ms: Date.now() - t0,
      deep: deepTurn,
      inputEst: built.metadata.inputTokens,
      outputEst: built.metadata.outputTokens,
      totalEst: built.metadata.totalTokens,
      systemHash: built.metadata.systemHash,
      toolsHash: built.metadata.toolsHash,
      sections: built.metadata.sections,
      ...(r.cache ? { cached: r.cache.hit } : {}),
      ...(priced !== undefined ? { cost: priced } : {}),
    });
    a.deep = false;
    if (r.content.trim()) a.lastTextTurn = a.turn;

    // An empty reply (no text, no tool call, not cut off by the output limit, nothing unparsable) is resent
    // in place up to twice: no empty assistant turn and no nudge enters the session, so the retry sees exactly
    // the conversation the empty reply did. The usage above is still priced and ledgered, as it was spent.
    // A truncated or unparsable reply is not empty in this sense and keeps its named nudge below.
    const emptyReply = r.toolCalls.length === 0 && !r.content.trim() && !r.truncated && !r.parseFailures;
    if (emptyReply && emptyRetries < 2) {
      emptyRetries++;
      deps.ledger.append('empty_reply_retry', { turn: a.turn, attempt: emptyRetries });
      a.turn--;
      continue;
    }
    if (!emptyReply) emptyRetries = 0;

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
    session.push({ role: 'assistant', content: r.content, toolCalls: r.toolCalls, ...(r.reasoningDetails !== undefined ? { reasoningDetails: r.reasoningDetails } : {}) });
    // The background pre-turn checkpoint (chat) must have landed before any tool runs against the tree it
    // snapshots; the first request already overlapped it, so this is normally already settled.
    if (!gated) {
      gated = true;
      await a.deps.beforeTools?.();
    }

    const diffBefore = diffNow(a);
    const outs = new Map<string, string>();
    const oks = new Map<string, boolean>();
    let batchError: InfraError | Interrupted | null = null;
    let finishCall: ToolCall | null = null;
    let lastEditId: string | null = null;
    let sawFailure = false;
    let refusedCalls = 0;
    let otherCalls = 0;
    a.ctx.edits = [];
    a.lastEditFailed = false;
    for (const call of r.toolCalls) {
      if (batchError) {
        outs.set(call.id, 'Not run: the turn stopped after an earlier tool failed.');
        oks.set(call.id, false);
        continue;
      }
      if (call.name === FINISH.name) {
        finishCall ??= call;
        continue;
      }
      const okBefore = a.ctx.edits.filter((e) => e.ok).length;
      const cmd = call.name === 'bash' && typeof call.args?.cmd === 'string' ? call.args.cmd : null;
      // An edit earlier in this reply makes diffBefore stale, so only refuse before any edit has landed.
      const refused = cmd !== null && !a.ctx.edits.some((e) => e.ok) ? a.repeats.refuse(cmd, diffBefore) : null;
      if (refused !== null) refusedCalls++;
      else otherCalls++;
      const wpath = call.name === 'write' && typeof call.args?.path === 'string' ? call.args.path : null;
      const blockedWrite = wpath !== null ? a.thrash.refuseWrite(wpath, a.turn) : null;
      const existed = wpath !== null && existsSync(join(a.deps.root, wpath));
      let raw: string;
      let ok: boolean;
      try {
        ({ out: raw, ok } = refused !== null ? { out: refused, ok: false } : blockedWrite !== null ? { out: blockedWrite, ok: false } : await runTool(a, call));
      } catch (e) {
        if (!(e instanceof InfraError) && !(e instanceof Interrupted)) throw e;
        batchError = e;
        raw = (e as Error).message || 'the turn was interrupted';
        ok = false;
      }
      if (wpath !== null && blockedWrite === null && ok && existed) a.thrash.onRewrite(wpath);
      const out = cmd !== null && refused === null ? raw + (a.repeats.note(cmd, diffBefore, raw) ?? '') : raw;
      if (a.ctx.edits.filter((e) => e.ok).length > okBefore) lastEditId = call.id;
      if (!ok && (call.name === 'edit' || call.name === 'write')) a.lastEditFailed = true;
      if (!ok && (call.name === 'edit' || call.name === 'write')) a.deep = true;
      if (call.name === 'bash' && SHOWS_FAILURE.test(raw)) sawFailure = true;
      outs.set(
        call.id,
        trimOutput(out, budget.toolOutput, (body) => {
          // Filed beside the session: the run's gc takes it with the session, and the model can read it back.
          const dir = join(dirname(a.deps.sessionPath), 'outputs');
          const name = spillName(`t${a.turn}_${call.id}.txt`);
          return spillOutput(dir, name, body, relative(a.deps.root, join(dir, name)).replaceAll('\\', '/'));
        }),
      );
      oks.set(call.id, ok);
      deps.ledger.append('tool_call', { turn: a.turn, name: call.name, args: clip(call.args), ...(typeof call.args?.path === 'string' ? { path: call.args.path } : {}), ok, output: out.slice(0, 1500) });
    }

    for (const e of a.ctx.edits) if (e.ok) a.written.add(e.path.replaceAll('\\', '/'));

    if (editedTracked(a)) a.fixTurn = a.turn;

    // One check run per reply, attached to its last edit: the model sees the effect of the change at once.
    const diffAfter = diffNow(a);
    let checkFailed = false;
    if (!batchError && lastEditId && a.check && diffAfter !== diffBefore) {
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
    if (!batchError && finishCall) {
      finished = await tryFinish(a, finishCall);
      outs.set(finishCall.id, finished.done ? 'Finished.' : finished.out);
      oks.set(finishCall.id, finished.done);
    }
    if (batchError && finishCall && !outs.has(finishCall.id)) {
      outs.set(finishCall.id, 'Not run: the turn stopped after an earlier tool failed.');
      oks.set(finishCall.id, false);
    }
    for (const call of r.toolCalls) {
      const ok = oks.get(call.id) ?? false;
      session.push({ role: 'tool', toolCallId: call.id, content: outs.get(call.id) ?? 'Skipped: only the first finish call counts.', ...(ok ? {} : { isError: true }) });
    }
    if (finished?.done) return end(a, finished.out, 'finish');
    if (batchError) throw batchError;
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
    await maybeCompact(a, 'soft', estimateTurnRequest(a, requestOptions()));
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
