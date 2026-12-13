import { trackPid, untrackPid } from './procs';

export interface ShellResult {
  code: number;
  output: string;
  timedOut: boolean;
}

const SECRET_VARS = new Set(['ANU_API_KEY', 'ANU_LLAMAFORGE_CONFIG', 'ANU_EMBED_KEY']);

/**
 * ANU_SHELL_SCRUB: extra variable names to keep out of shell commands, comma-separated; a token may use `*`
 * as a glob (for example `*_TOKEN`). The harness's own keys above are always scrubbed, whatever it lists.
 */
export function scrubPatterns(env: Record<string, string | undefined> = process.env): RegExp[] {
  const out: RegExp[] = [...SECRET_VARS].map((k) => new RegExp(`^${k}$`));
  for (const raw of (env.ANU_SHELL_SCRUB ?? '').split(',')) {
    const token = raw.trim();
    if (!token) continue;
    const body = token
      .split('*')
      .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    out.push(new RegExp(`^${body}$`));
  }
  return out;
}

export function cleanEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const scrub = scrubPatterns(env);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !scrub.some((re) => re.test(k))) out[k] = v;
  return out;
}

/**
 * ANU_EXEC runs every command through a prefix, such as `docker exec -w /testbed <container>`, so the repository's
 * environment can live in a container while the files are edited on the host (a bind mount).
 */
export function execPrefix(env: Record<string, string | undefined> = process.env): string[] {
  const p = env.ANU_EXEC?.trim();
  return p ? p.split(/\s+/) : [];
}

/**
 * Behind a prefix the deadline is enforced on the far side with coreutils `timeout`: killing `docker exec` does not
 * stop the command in the container, and orphaned checks piled up and slowed every later one (M2, sympy-13878).
 * Without --foreground, `timeout` signals the whole process group, so grandchildren die too.
 */
const DEADLINE = 'command -v timeout >/dev/null && exec timeout -k 5 "$0" bash -c "$1"; exec bash -c "$1"';

/**
 * A check's exit code must be the test runner's, not that of a filter after it: `anu-test cpp 2>&1 | tail -5` exits
 * 0 when tests fail, and the harness accepted 4 heldout runs as done that were not (cpp/meetup, java/sgf-parsing...).
 * The probe runs in a subshell first because a shell without the option (old dash) would exit on `set -o pipefail`.
 */
export const pipefail = (cmd: string) => `(set -o pipefail) 2>/dev/null && set -o pipefail
${cmd}`;

/** On Windows this needs Git Bash on PATH; set ANU_SHELL to point at another bash. */
export function shellArgv(cmd: string, env: Record<string, string | undefined> = process.env, timeoutMs?: number): string[] {
  const pre = execPrefix(env);
  if (pre.length && timeoutMs) return [...pre, 'bash', '-c', DEADLINE, String(Math.max(1, Math.ceil(timeoutMs / 1000))), cmd];
  if (pre.length) return [...pre, 'bash', '-c', cmd];
  if (env.ANU_SHELL) return [env.ANU_SHELL, '-c', cmd];
  return process.platform === 'win32' ? ['bash', '-c', cmd] : ['sh', '-c', cmd];
}

/**
 * host: run on this machine even when ANU_EXEC is set (git over the bind mount). Git there gets the same byte-exact
 * settings as the harness's own git calls, so both see the same index and line endings.
 */
export async function runShell(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  opts: { host?: boolean; exec?: string } = {},
): Promise<ShellResult> {
  const env = opts.host
    ? { ...cleanEnv(), ANU_EXEC: '', GIT_CONFIG_PARAMETERS: "'core.autocrlf=false' 'core.safecrlf=false' 'core.quotepath=off' 'core.fsmonitor=false'" }
    : opts.exec !== undefined
      ? { ...cleanEnv(), ANU_EXEC: opts.exec }
      : cleanEnv();
  const p = Bun.spawn(shellArgv(cmd, env, timeoutMs), { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  trackPid(p.pid);
  void p.exited.then(() => untrackPid(p.pid));
  const collect = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), timeoutMs)));
  const first = await Promise.race([collect, timeout]);
  clearTimeout(timer);
  if (first === 'timeout') {
    p.kill();
    // A killed shell can leave children holding the pipes open, so wait at most 2 s for partial output.
    const partial = await Promise.race([collect, Bun.sleep(2000).then(() => ['', '', 124] as const)]);
    return { code: 124, output: `${partial[0]}${partial[1]}\n[timed out after ${Math.round(timeoutMs / 1000)}s]`, timedOut: true };
  }
  const [out, err, code] = first;
  return { code, output: out + err, timedOut: false };
}
