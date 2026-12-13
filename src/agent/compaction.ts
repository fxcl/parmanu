/** Compaction: the conversation is summarized into a handover note and rebased onto it. */

import { repoOverview } from '../brief/workingset';
import { Interrupted } from '../llm/abortable';
import { ContextOverflowError, InfraError } from '../llm/client';
import type { ChatRequest, ChatResult, Message } from '../llm/types';
import { relative } from 'node:path';
import { estimate, prepareCompaction, shrinkToolResults, type Session } from './session';
import { COMPACT_REQUEST, SPLIT_COMPACT_REQUEST, taskMessage } from './prompt';
import { schemasFor } from './schemas';
import { FACTS_HEADING, harnessFacts } from './facts';
import { estimateInputTokens, estimateTotalTokens, type RequestSizes } from './request';
import type { State } from './state';

/** The marker the head message carries before its handover note; the next summary reads the previous note back by it. */
const HANDOVER_MARK = '# Handover note from earlier in this run\n';

/** The head's note when none could be written. It says so itself, so it is never carried forward as a note. */
const NO_NOTE = '(No handover note was written; rely on the facts below and re-read the files you need.)';

/**
 * How much of the previous note travels with the next request, in characters: a note is a nicety, the window
 * is not. It grows with the window so a large window does not truncate a note that would fit whole, and stays
 * floored on small windows where the fit logic below can still drop it.
 */
const previousMaxFor = (window: number) => Math.min(8000, Math.max(4000, Math.floor(window * 0.25)));

/** The most the handover note may be long, in tokens: scaled with the window and capped so it stays a handover. */
const noteTokensFor = (window: number) => Math.min(8000, Math.max(2000, Math.floor(window * 0.08)));

/** How much of the newest complete turns stays verbatim after the note, in tokens. */
const keepTokensFor = (window: number) => Math.min(8000, Math.max(1000, Math.floor(window * 0.25)));

/** What the request keeps free for itself and for the answer: the old tool results are cut down until it does. */
const RESERVE = 4000;

/** How much of one tool result the summary request reads: enough to say what it showed, not enough to drown the note. */
const SUMMARY_TOOL_CHARS = 2000;

/**
 * The previous handover note of this run: the one in the head, the conversation's second message after a compaction.
 * The last marker in the head is the one, since the task quoted in front of it may use the same words. A recovery
 * pass writes its own head without a marker, and the notes end there on purpose: that pass starts fresh.
 */
function previousNote(session: Session): string | undefined {
  const head = session.messages[1];
  if (head?.role !== 'user') return undefined;
  const at = head.content.lastIndexOf(HANDOVER_MARK);
  if (at < 0) return undefined;
  const rest = head.content.slice(at + HANDOVER_MARK.length);
  const end = rest.indexOf(`\n\n${FACTS_HEADING}`);
  const note = end > 0 ? rest.slice(0, end).trim() : '';
  return note && note !== NO_NOTE ? note : undefined;
}

/**
 * Tool results as the summary request reads them: capped at their start, with the cut said plainly. Only the
 * request's copy is cut — the stored conversation and the retained tail keep the full text, so nothing the
 * next steps act on is shortened by a summarizer that only needed the gist.
 */
function truncateForSummary(messages: Message[]): Message[] {
  return messages.map((m) =>
    m.role === 'tool' && m.content.length > SUMMARY_TOOL_CHARS
      ? { ...m, content: `${m.content.slice(0, SUMMARY_TOOL_CHARS)}\n[... ${m.content.length - SUMMARY_TOOL_CHARS} more characters truncated]` }
      : m);
}

export async function compact(a: State, reason: 'soft' | 'hard' | 'resume' | 'manual' | 'overflow', focus?: string): Promise<void> {
  const { session, budget, deps } = a;
  await deps.beforeCompact?.(reason === 'manual' ? 'manual' : 'auto', focus);
  const before = session.tokens();
  const previous = previousNote(session);
  // A summary is written about the conversation as it stands now; if anything rewrites it while the request
  // runs, that edit wins and the note about the old text is discarded rather than rebased over the new one.
  const snapshot = JSON.stringify(session.messages);
  let ask = COMPACT_REQUEST;
  if (focus) ask += `\n\nThe user asks the note to focus on: ${focus}`;
  // The previous note is still in the conversation's head; it is said again at the end so that the request for the
  // note points at it. The head itself stays as it is, so the cached prefix stays valid and only the request is new.
  let carry = '';
  if (previous) {
    // A note too long to carry whole is cut in the middle, so its next steps, which come last, stay.
    const previousMax = previousMaxFor(budget.window);
    const keptPrev = previous.length <= previousMax ? previous : `${previous.slice(0, Math.floor(previousMax * 0.6))}\n[... the middle of the earlier note was cut here]\n${previous.slice(-Math.floor(previousMax * 0.4))}`;
    carry = `\n\nThe previous handover note of this run follows. Carry forward what still matters; drop what is done:\n\n${keptPrev}`;
  }
  const est = (ms: Message[]) => ms.reduce((n, m) => n + estimate(m), 0);
  const tools = schemasFor(deps);
  const noteCap = noteTokensFor(budget.window);
  // `withTools` false sends the request without tool schemas: the retry of a reply that called a tool instead.
  const chatRequest = (ms: Message[], text: string, withTools = true): ChatRequest => ({
    messages: [...ms, { role: 'user', content: text }],
    tools: withTools ? tools : undefined,
    maxTokens: noteCap,
    think: false,
  });
  // Tools and the request itself are part of what has to fit; RESERVE remains the minimum kept free.
  const inputOf = (ms: Message[]) => estimateInputTokens({ messages: ms, tools });
  const requestBefore = inputOf(session.messages);
  // Each summary request has to fit on its own: tool results are truncated for the summarizer first, then cut
  // down further until conversation, request and reply fit the window. The carried previous note is left out
  // only when that is what makes the request fit; a segment that cannot be cut down far enough either way goes
  // out as it is, as it always did, and takes the note along.
  const fit = (base: Message[], text: string, withCarry: string): { msgs: Message[]; carryText: string } => {
    let msgs = truncateForSummary(base);
    const roomFor = (t: string) => Math.max(RESERVE, estimateTotalTokens(chatRequest([], t)));
    let maxChars = 8000;
    while (est(msgs) + roomFor(text + withCarry) > budget.window && maxChars >= 400) {
      msgs = shrinkToolResults(msgs, maxChars, 1);
      maxChars = Math.floor(maxChars / 2);
    }
    let carryText = withCarry;
    if (carryText && est(msgs) + roomFor(text + carryText) > budget.window && est(msgs) + roomFor(text) <= budget.window) carryText = '';
    return { msgs, carryText };
  };
  // Where the retained tail starts decides what there is to summarize. When the cut splits a turn still in
  // progress, the older history gets the rolling summary and the turn's early messages get their own, written
  // without sight of what follows the cut; the two are joined under the early-messages heading. When nothing
  // falls before the cut at all, the whole conversation is the rolling summary's input, as before.
  const prepared = prepareCompaction(session.messages, keepTokensFor(budget.window));
  const kept = prepared.kept;
  deps.ledger.append('compact_start', { reason, before, turn: a.turn, split: prepared.split });
  const wholeAlone = !prepared.split && prepared.history.length === 0;
  interface Segment { phase: 'history' | 'prefix'; base: Message[]; text: string; carry: string }
  const segments: Segment[] = [];
  if (wholeAlone || prepared.history.length > 0 || carry) {
    segments.push({
      phase: 'history',
      base: wholeAlone ? session.messages : session.messages.slice(0, prepared.split ? prepared.turnStart : prepared.cut),
      text: ask,
      carry,
    });
  }
  if (prepared.split && prepared.prefix.length > 0) {
    // The prefix goes with the system message and the task head, so its summary knows what turn it belongs to.
    const base = [session.messages[0], session.messages[1], ...prepared.prefix].filter((m): m is Message => m !== undefined);
    segments.push({ phase: 'prefix', base, text: SPLIT_COMPACT_REQUEST, carry: '' });
  }
  // Nothing new was written: the previous note still says more about the work than nothing would. This fallback
  // is only for a compaction that must shrink the conversation anyway — an overflow, or a summary request the
  // server itself turned away as too long. Any other failed summary leaves the conversation exactly as it was:
  // an automatic or manual compaction that cannot write its note has bought nothing by discarding the original.
  const fallbackNote = previous
    ? `This note is from the compaction before this one. The work done since was not summarized, so check what it says before you follow its next steps.\n\n${previous}`
    : NO_NOTE;
  let note = '';
  const parts: string[] = [];
  for (const seg of segments) {
    const { msgs, carryText } = fit(seg.base, seg.text, seg.carry);
    let reply = '';
    let failure: string | undefined;
    // Whether the note was asked for a second time without tools, and so has no third chance.
    let retried = false;
    // A reply that calls a tool instead of writing the note has no usable note in its text, and an empty or
    // over-long one would mislead the next steps more than the original conversation would: all are rejected
    // as failures rather than carried as a handover the model never meant to write.
    const problem = (r: ChatResult): string | undefined =>
      r.toolCalls?.length ? 'tool_calls' : !r.content.trim() ? 'empty' : est([{ role: 'user', content: r.content }]) > noteCap ? 'oversize' : undefined;
    try {
      // Same tools as the run, so the cached prompt prefix stays valid and only the request is new.
      let r = await deps.llm.chat(chatRequest(msgs, seg.text + carryText));
      failure = problem(r);
      // Offered its tools mid-task, a small model often keeps working instead of writing the note. One more
      // request without them, at the price of that request's cache, usually gets the note; without this the
      // note never gets written and the conversation stays over the window.
      if (failure === 'tool_calls' || failure === 'empty') {
        deps.ledger.append('compact_failed', { reason: failure, phase: seg.phase, turn: a.turn, retried: true });
        retried = true;
        r = await deps.llm.chat(chatRequest(msgs, seg.text + carryText, false));
        failure = problem(r);
      }
      if (!failure) reply = r.content.trim();
    } catch (e) {
      // The note is a nicety; the conversation is what has to shrink. When the server's window is smaller than the
      // estimate, even the request for the note does not fit: the conversation is cut down without it.
      if (e instanceof Interrupted) throw e;
      if (e instanceof ContextOverflowError) failure = 'overflow';
      else if (e instanceof InfraError) {
        deps.ledger.append('compact_failed', { reason: 'infra', phase: seg.phase, turn: a.turn });
        throw e;
      } else failure = 'error';
    }
    if (failure) {
      deps.ledger.append('compact_failed', { reason: failure, phase: seg.phase, turn: a.turn });
      if (reason === 'overflow' || failure === 'overflow') {
        note = fallbackNote;
        parts.length = 0;
      } else {
        // An over-long note at the automatic levels latches like a non-shrinking one, and so does one that could
        // not be written with tools or without, so the run does not pay for the same rejected summary requests
        // every turn until the conversation grows past it.
        if ((reason === 'soft' || reason === 'hard') && (failure === 'oversize' || retried)) {
          a.compactBlocked = true;
          a.compactBlockedAt = before;
        }
        return;
      }
      break;
    }
    parts.push(seg.phase === 'prefix' ? `## Current task (early messages)\n${reply}` : reply);
  }
  if (!note) note = parts.join('\n\n') || fallbackNote;
  if (JSON.stringify(session.messages) !== snapshot) {
    deps.ledger.append('compact_failed', { reason: 'stale', turn: a.turn });
    return;
  }
  // What the retained tail does not cover is now covered by the note alone. Say so, and name where the full
  // transcript still lives, so the model treats the note as lossy instead of guessing at what was cut.
  const coverage =
    session.messages.length - kept.length > 2
      ? `\n\nCoverage: the messages before the retained tail are covered only by the handover note above; the full transcript is kept in ${relative(deps.root, deps.sessionPath).split('\\').join('/')} if you need to check it.`
      : '';
  const head: Message[] = [
    session.messages[0],
    {
      role: 'user',
      content: `${taskMessage(a.task, repoOverview(deps.root, 800), budget.window)}\n\n${HANDOVER_MARK}${note}\n\n${harnessFacts(a)}${coverage}\n\nContinue the work from here.`,
    },
  ];
  // An automatic compaction that would not shrink the conversation buys nothing and would be retried every turn,
  // each time paying for a summary request. The baseline is the measured size (`before`), not the character
  // estimate: a server that counted nearly a full window compacts even when the estimate is low. Manual
  // (/compact) and overflow compactions still run: the person asked, or the server already refused the prompt.
  if ((reason === 'soft' || reason === 'hard') && est([...head, ...kept]) >= before) {
    a.compactBlocked = true;
    a.compactBlockedAt = before;
    deps.ledger.append('compact_skipped', { reason: 'not_shrinking', before, afterEst: est([...head, ...kept]), turn: a.turn });
    return;
  }
  a.compactBlocked = false;
  a.compactBlockedAt = 0;
  session.rebase(head, kept, `compact-${reason}`, before);
  deps.ledger.append('compact', { reason, before, after: session.tokens(), requestBefore, requestAfter: inputOf(session.messages), turn: a.turn });
}

export async function maybeCompact(a: State, level: 'soft' | 'hard', size: RequestSizes): Promise<void> {
  const t = a.session.tokens(size.requestOnly, size.requestHash);
  const total = t + size.outputTokens;
  if (a.compactBlocked) {
    // Blocked because the replacement would not have shrunk the conversation at that size. It stays blocked
    // until the conversation has grown materially past that size, when a compaction can shrink it again;
    // latching for the whole run would leave only the server-overflow path to force one later.
    if (total <= a.compactBlockedAt + Math.max(4000, Math.floor(a.budget.window * 0.15))) return;
    a.compactBlocked = false;
    a.compactBlockedAt = 0;
  }
  if (level === 'soft' && (t <= a.budget.soft || a.lastEditFailed)) return; // not mid-way through a failed edit
  if (level === 'hard' && t <= a.budget.hard && total <= a.budget.window) return;
  await compact(a, level);
}
