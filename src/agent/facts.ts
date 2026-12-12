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

export function harnessFacts(a: State): string {
  const changed = changedFiles(a.deps.root, a.base);
  const stat = git(a.deps.root, ['diff', '--stat', a.base]).out.trim();
  const notes = a.deps.ledger.ofType('note').map((r) => `- ${String(r.text)}`);
  const check = a.check
    ? `\`${a.check}\`; latest result: ${a.lastCheck ? `exit ${a.lastCheck.code}` : 'not run'}`
    : 'none registered yet';
  return [
    FACTS_HEADING,
    `- Files changed: ${changed.length ? changed.join(', ') : 'none'}`,
    stat ? `- Diff stat:\n${stat}` : '',
    `- Check: ${check}`,
    `- Check passed with the current changes: ${a.green ? `yes, first at turn ${a.greenTurn}` : 'not yet'}`,
    notes.length ? `- Notes you saved:\n${notes.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
