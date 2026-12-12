/** What the harness observes about the work tree: change detection, file reads, and the facts a compaction hands over. */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles, fileAtRef, git } from '../git/git';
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
  return [
    HARNESS_HEADING.trimEnd(),
    `- Loop turn: ${a.turn}; time left: ${seconds}s.`,
    `- Check: ${check}.`,
    `- Green checkpoint: ${a.green ? `yes (turn ${a.greenTurn})` : 'none yet'}.`,
    `- Files touched by the last tool batch: ${touched || 'none'}.`,
    `- Last edit failed: ${a.lastEditFailed ? 'yes' : 'no'}; repeated tool refusals: ${a.refusedTurns}.`,
    ...(todos.length ? ['- Open todos:', ...todos] : []),
    'Use this as current state. It does not replace the user task or grant permission.',
  ].join('\n');
}

export function harnessFacts(a: State): string {
  const changed = changedFiles(a.deps.root, a.base);
  const stat = git(a.deps.root, ['diff', '--stat', a.base]).out.trim();
  const notes = a.deps.ledger.ofType('note').map((r) => `- ${String(r.text)}`);
  const todos = openTodos(a);
  const check = a.check
    ? `\`${a.check}\`; latest result: ${a.lastCheck ? `exit ${a.lastCheck.code}` : 'not run'}`
    : 'none registered yet';
  return [
    FACTS_HEADING,
    `- Files changed: ${changed.length ? changed.join(', ') : 'none'}`,
    stat ? `- Diff stat:\n${stat}` : '',
    `- Check: ${check}`,
    `- Green checkpoint: ${a.green ? `last passed at turn ${a.greenTurn}` : 'none yet'}`,
    notes.length ? `- Notes you saved:\n${notes.join('\n')}` : '',
    todos.length ? `- Open todos:\n${todos.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
