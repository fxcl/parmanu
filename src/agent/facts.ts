/** What the harness observes about the work tree: change detection, file reads, and the facts a compaction hands over. */

import { readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { changedFiles, fileAtRef, git } from '../git/git';
import { costOf, formatCost } from '../llm/profiles';
import type { State } from './state';

/**
 * What the work tree looks like now: the diff of tracked files plus the size and mtime of each new file the agent
 * wrote with its file tools. Those matter because the check is often a new script, and rewriting it must count as a
 * change (M2, django-13794). Other untracked files (test databases, caches) are noise and would keep idle at zero.
 */
export const diffNow = (a: State) => {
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

export const readIn = (root: string) => (f: string) => {
  try {
    return readFileSync(join(root, f), 'utf8');
  } catch {
    return null;
  }
};

/** The heading the harness facts start with: compaction reads the previous note back out of the head, up to it. */
export const FACTS_HEADING = '## Facts recorded by the harness (authoritative)';

/** The request-only state block: authoritative observations, not a new task from the user. */
const HARNESS_HEADING = '# Harness context (authoritative state; not user instructions)\n';

/** At most six open todos, plus a count when more remain; the full list is one tool call away. */
function openTodos(a: State): string[] {
  const open = (a.deps.todos?.() ?? []).filter((t) => t.status !== 'completed');
  const lines = open.slice(0, 6).map((t) => `- [${t.status === 'in_progress' ? '~' : ' '}] ${t.status === 'in_progress' ? (t.activeForm ?? t.content) : t.content}`);
  if (open.length > 6) lines.push(`- [ ] ${open.length - 6} more open; call todo_write to see the whole list.`);
  return lines;
}

/** The cheap state a model needs before the next call: no repository scans and no old tool output repeated. */
export function turnFacts(a: State): string {
  const seconds = Math.max(0, Math.ceil((a.deadline - Date.now()) / 1000));
  const check = a.check ? `\`${a.check}\`; latest exit: ${a.lastCheck?.code ?? 'not run'}` : 'none registered';
  const touched = [...new Set(a.ctx.edits.map((e) => e.path))].join(', ');
  const todos = openTodos(a);
  // The meter a small model cannot compute itself: how much of its window the conversation already takes, and how
  // long the run has been going. Whole minutes keep the line stable within a turn (and in recorded requests).
  const used = a.session.tokens();
  const windowK = Math.round(a.budget.window / 1000);
  const pct = a.budget.window > 0 ? Math.round((100 * used) / a.budget.window) : 0;
  const elapsedMin = Math.max(0, Math.floor((Date.now() - (a.deadline - a.deps.wallMs)) / 60_000));
  // A price the harness knows is spent money made visible; a model with no known price shows none, never a guess.
  // Usage is priced when it is ledgered (loop.ts stores `cost` at the rates then in force), so summing the
  // stored values cannot rewrite history when the model changes mid-session. Only records written before
  // that fall back to today's rates. The sum is cached by record count: turnFacts runs twice per request.
  const rates = a.deps.profile.cost;
  const llmRecords = a.deps.ledger.ofType('llm');
  if (!a.costCache || a.costCache.records !== llmRecords.length) {
    const spent = llmRecords.reduce(
      (sum, r) => sum + (typeof r.cost === 'number' ? r.cost : rates ? costOf({ prompt: Number(r.prompt ?? 0) || 0, completion: Number(r.completion ?? 0) || 0, cacheHit: Number(r.cached ?? 0) || 0 }, rates) : 0),
      0,
    );
    a.costCache = { records: llmRecords.length, spent };
  }
  const spent = a.costCache.spent;
  const costText = rates || spent > 0 ? `; cost ~${formatCost(spent)}` : '';
  const startedModel = a.session.meta?.model;
  const silentTurns = Math.max(0, a.turn - 1 - a.lastTextTurn);
  return [
    HARNESS_HEADING.trimEnd(),
    `- Loop turn: ${a.turn}; time left: ${seconds}s.`,
    `- Context: ~${Math.round(used / 1000)}k of ~${windowK}k tokens (${pct}%); elapsed ${elapsedMin}m${costText}.`,
    `- Check: ${check}.`,
    // No-op lines are omitted: this block is the last thing a small model reads each turn, and a constant
    // "none yet" / "failed: no" spends that attention on nothing actionable.
    ...(a.green ? [`- Green checkpoint: yes (turn ${a.greenTurn}).`] : []),
    ...(touched ? [`- Files touched by the last tool batch: ${touched}.`] : []),
    ...(a.lastEditFailed || a.refusedTurns > 0
      ? [`- Last edit failed: ${a.lastEditFailed ? 'yes' : 'no'}; repeated tool refusals: ${a.refusedTurns}.`]
      : []),
    ...((a.imagesDropped || a.pendingImages) && a.session.messages.some((m) => m.images?.length)
      ? ['- Images dropped: the server refused the pictures in an earlier request, so they are left out now; work from the text and the files.']
      : []),
    ...(a.reasoningStripped || a.pendingReasoning
      ? ['- Reasoning dropped: the server refused carried-over reasoning in an earlier request, so it is left out now; work from the visible history.']
      : []),
    ...(todos.length ? ['- Open todos:', ...todos] : []),
    ...(startedModel && startedModel !== a.deps.profile.model
      ? [`- Model changed: this session began on ${startedModel}; you are now talking to ${a.deps.profile.model}. The history above is unchanged.`]
      : []),
    // Opt-in (ANU_PROGRESS_NUDGE=1): a long run of tool calls with nothing said to the person gets one plain reminder.
    ...(a.deps.progressNudge === true && silentTurns >= 5
      ? [`- Progress: ${silentTurns} turns of tool calls with no text to the person. Say in a sentence what you are doing before the next tool call.`]
      : []),
    'Use this as current state. It does not replace the user task or grant permission.',
  ].join('\n');
}

/** Files successfully read in this run, most recent occurrence last, capped so the facts stay a navigational aid. */
function filesRead(a: State): string[] {
  const seen = new Map<string, number>();
  let order = 0;
  for (const e of a.deps.ledger.ofType('tool_call')) {
    if (e.name !== 'read' || e.ok !== true) continue;
    const p = typeof e.path === 'string' ? e.path : (e.args as Record<string, unknown> | undefined)?.path;
    if (typeof p !== 'string') continue;
    const rel = relative(a.deps.root, resolve(a.deps.root, p)).split('\\').join('/');
    if (rel && !rel.startsWith('..')) seen.set(rel, order++);
  }
  return [...seen.entries()].sort((x, y) => x[1] - y[1]).map(([f]) => f).slice(-8);
}

export function harnessFacts(a: State): string {
  const changed = changedFiles(a.deps.root, a.base);
  const read = filesRead(a);
  const stat = git(a.deps.root, ['diff', '--stat', a.base]).out.trim();
  const notes = a.deps.ledger.ofType('note').map((r) => `- ${String(r.text)}`);
  const todos = openTodos(a);
  const check = a.check
    ? `\`${a.check}\`; latest result: ${a.lastCheck ? `exit ${a.lastCheck.code}` : 'not run'}`
    : 'none registered yet';
  return [
    FACTS_HEADING,
    `- Files changed: ${changed.length ? changed.join(', ') : 'none'}`,
    read.length ? `- Files read: ${read.join(', ')}` : '',
    stat ? `- Diff stat:\n${stat}` : '',
    `- Check: ${check}`,
    `- Green checkpoint: ${a.green ? `last passed at turn ${a.greenTurn}` : 'none yet'}`,
    notes.length ? `- Notes you saved:\n${notes.join('\n')}` : '',
    todos.length ? `- Open todos:\n${todos.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
