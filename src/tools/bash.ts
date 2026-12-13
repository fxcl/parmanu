import { libraryNote, ledgerHint } from '../libindex/hints';
import { isDestructive } from '../signals/destructive';
import { execPrefix, runShell } from './shell';
import { execWorkdir, ToolError, type Tool } from './types';

const HOST_FILTERS = new Set(['git', 'head', 'tail', 'grep', 'wc', 'sort', 'uniq', 'cut']);

/**
 * A command made only of git and text filters, which can run on the host instead of through ANU_EXEC. In gn3 git in
 * the container took a median 47 s per call (13.5% of all wall time) over the Windows bind mount; on the host it takes
 * well under a second. Anything with redirection, substitution or another program stays in the container.
 */
export function hostGit(cmd: string): boolean {
  if (/[<>`$()\\]/.test(cmd)) return false;
  const segs = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim());
  if (segs.some((s) => !s) || segs[0].split(/\s+/)[0] !== 'git') return false;
  return segs.every((s) => HOST_FILTERS.has(s.split(/\s+/)[0]));
}

/** The container sees the repository at its workdir (/testbed); the host sees it at the root, so map those paths. */
function toHostPaths(cmd: string): string {
  const wd = execWorkdir();
  if (!wd) return cmd;
  const esc = wd.replace(/[.*+?^{}|[\]\\]/g, '\\$&');
  return cmd.replace(new RegExp(`${esc}/`, 'g'), '').replace(new RegExp(`${esc}(?=\\s|$)`, 'g'), '.');
}

/**
 * `find /`, `find ~`, `locate`, `grep -r x /`: a library lookup in disguise that walks the whole filesystem. In h2h
 * java/hangman `find / -name 'rxjava*.jar'` hit the 300 s bash timeout and used half the run.
 */
export function searchesWholeFilesystem(cmd: string): boolean {
  return cmd.split(/&&|\|\||;|\|/).some((seg) => {
    const s = seg.trim().replace(/^(sudo|time|nice)\s+/, '');
    if (/^find\s+(\/|~\/?|\$HOME\/?|\/root\/?)(\s|$)/.test(s)) return true;
    if (/^(locate|mlocate|plocate)\s/.test(s)) return true;
    if (/^(grep|rg|egrep)\s(.*\s)?-\w*[rR]/.test(s) && /\s(\/|~|\$HOME)\s*$/.test(s)) return true;
    if (/^ls\s+-\w*R\w*\s+(\/|~)\s*$/.test(s)) return true;
    return false;
  });
}

/** The refusal names `lookup` only when the tool exists (the library index is on). */
export const fsSearchRefusal = (lookup: boolean) =>
  `blocked: searching the whole filesystem can take minutes (it used half of a run once). ${lookup ? 'Use `lookup` for library classes, functions and signatures; to' : 'To'} search files, limit the search to the repository or a specific directory.`;

/** The bounds a model-set bash timeout is clamped to, in milliseconds. */
export const BASH_TIMEOUT_MIN_MS = 1_000;
export const BASH_TIMEOUT_MAX_MS = 1_800_000;

export const bashTool: Tool = {
  readOnly: false,
  schema: {
    name: 'bash',
    description:
      'Run a shell command in the repository root and return its exit code and output. For a job that should keep running, use bash_background instead. Give a one-line description of what the command does (for the person reading the activity list) and timeout_s when the command needs longer or shorter than the default.',
    parameters: {
      type: 'object',
      properties: {
        cmd: { type: 'string' },
        timeout_s: { type: 'integer', description: 'seconds before the command is killed; clamped by the harness' },
        description: { type: 'string', description: 'one short line saying what this command does, in plain words' },
      },
      required: ['cmd'],
    },
  },
  async run(args, ctx) {
    const cmd = typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : '';
    if (!cmd.trim()) throw new ToolError('cmd is required');
    if (searchesWholeFilesystem(cmd)) throw new ToolError(fsSearchRefusal(Boolean(ctx.lib)));
    if (isDestructive(cmd) && !(await ctx.approveDestructive(cmd))) {
      throw new ToolError(`blocked: "${cmd}" is destructive and was not approved. Find a non-destructive way.`);
    }
    // A model-set timeout lets a known-slow build run, and a known-fast probe fail quickly; the harness bounds it
    // so neither a huge value nor a zero/negative one can waste or starve the run. The configured shell timeout
    // stays the ceiling: a run launched with a shorter bound is not widened by the model asking.
    const requestedMs = typeof args.timeout_s === 'number' && Number.isFinite(args.timeout_s) ? Math.round(args.timeout_s * 1000) : null;
    const ceilingMs = Math.min(BASH_TIMEOUT_MAX_MS, ctx.shellTimeoutMs);
    const effectiveMs = requestedMs === null ? ctx.shellTimeoutMs : Math.min(ceilingMs, Math.max(BASH_TIMEOUT_MIN_MS, requestedMs));
    if (requestedMs !== null) ctx.ledger.append('bash_timeout', { requested_s: args.timeout_s, effective_ms: effectiveMs });
    const host = execPrefix().length > 0 && hostGit(cmd.trim());
    const r = await runShell(host ? toHostPaths(cmd) : cmd, ctx.root, effectiveMs, { host });
    const out = `exit code ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${r.output}`;
    // A failed build or run that names a missing class or function gets what the installed libraries really have.
    if (r.code !== 0 && ctx.lib) return out + (await libraryNote(r.output, ctx.lib, { onHint: ledgerHint(ctx.ledger) }));
    return out;
  },
};
