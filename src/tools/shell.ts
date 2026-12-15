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
/** Comma-separated variable-name patterns, each a literal or a `*` glob (for example `*_TOKEN`). */
function namePatterns(list: string): RegExp[] {
  const out: RegExp[] = [];
  for (const raw of list.split(',')) {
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

export function scrubPatterns(env: Record<string, string | undefined> = process.env): RegExp[] {
  return [...SECRET_VARS].map((k) => new RegExp(`^${k}$`)).concat(namePatterns(env.ANU_SHELL_SCRUB ?? ''));
}

/**
 * ANU_SHELL_INCLUDE_ONLY: when set (comma-separated names or `*` globs), only matching variables reach shell
 * commands at all — the allow-list twin of the scrub list above, and the reliable direction when the caller's
 * environment is not yours. The harness's own keys stay scrubbed even when the allow-list names them; a command
 * still needs the essentials it uses (include PATH, HOME and friends yourself). Unset keeps every variable the
 * scrub list lets through, as before.
 */
export function includeOnlyPatterns(env: Record<string, string | undefined> = process.env): RegExp[] {
  return namePatterns(env.ANU_SHELL_INCLUDE_ONLY ?? '');
}

export function cleanEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const scrub = scrubPatterns(env);
  const only = includeOnlyPatterns(env);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || scrub.some((re) => re.test(k))) continue;
    if (only.length && !only.some((re) => re.test(k))) continue;
    out[k] = v;
  }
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

/** Output one shell stream may hold in memory: the first and last halves of this many bytes; the middle is marked, not kept. */
export const SHELL_OUTPUT_KEEP_BYTES = 4_000_000;

/**
 * Reads a stream whole only up to `keepBytes`; past that it keeps the head and the tail (where errors and test
 * verdicts live) and names what was omitted, so a runaway command cannot grow memory without bound before the
 * loop's spill/trim ever sees the output. A stream that fails mid-read yields what was collected.
 */
export async function collectBoundedText(
  stream: ReadableStream<Uint8Array> | null,
  keepBytes = SHELL_OUTPUT_KEEP_BYTES,
): Promise<string> {
  if (!stream) return '';
  const half = Math.max(0, Math.floor(keepBytes / 2));
  // The head holds up to the whole budget while the stream may still fit; only past it is the head cut to its share.
  const headKeep = Math.max(0, keepBytes);
  const head: Uint8Array[] = [];
  let headBytes = 0;
  const tail: Uint8Array[] = [];
  let tailBytes = 0;
  let total = 0;
  const concat = (parts: Uint8Array[]) => {
    const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.byteLength; }
    return all;
  };
  // A cut can land inside a multi-byte character: the head drops its dangling partial character and the tail
  // its leading continuation bytes, so neither junction shows a replacement character for the missing half.
  const wholeHead = (b: Uint8Array) => {
    let i = b.byteLength - 1;
    while (i >= 0 && (b[i]! & 0xc0) === 0x80) i--;
    if (i < 0) return b.subarray(0, 0);
    const lead = b[i]!;
    const need = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 1;
    return b.byteLength - i < need ? b.subarray(0, i) : b;
  };
  const wholeTail = (b: Uint8Array) => {
    let i = 0;
    while (i < b.byteLength && (b[i]! & 0xc0) === 0x80) i++;
    return b.subarray(i);
  };
  const firstBytes = (parts: Uint8Array[], n: number) => {
    const out: Uint8Array[] = [];
    let left = n;
    for (const p of parts) {
      if (left <= 0) break;
      const s = p.subarray(0, left);
      out.push(s);
      left -= s.byteLength;
    }
    return new TextDecoder().decode(wholeHead(concat(out)));
  };
  try {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      // The tail keeps the last `half` bytes seen so far, slicing a chunk that straddles the boundary.
      const kept = value.byteLength > half ? value.subarray(value.byteLength - half) : value;
      tail.push(kept);
      tailBytes += kept.byteLength;
      while (tailBytes > half) {
        const excess = tailBytes - half;
        const first = tail[0]!;
        if (first.byteLength <= excess) { tail.shift(); tailBytes -= first.byteLength; }
        else { tail[0] = first.subarray(excess); tailBytes -= excess; }
      }
      if (headBytes < headKeep) {
        const take = value.subarray(0, Math.min(value.byteLength, headKeep - headBytes));
        head.push(take);
        headBytes += take.byteLength;
      }
    }
  } catch {
    /* the stream failed: what was collected still describes the output */
  }
  if (total <= keepBytes) return new TextDecoder().decode(wholeHead(concat(head)));
  return `${firstBytes(head, Math.max(0, keepBytes - half))}\n…[${total - keepBytes} bytes omitted; ${keepBytes} bytes kept (head and tail)]…\n${new TextDecoder().decode(wholeTail(concat(tail)))}`;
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
  const collect = Promise.all([collectBoundedText(p.stdout), collectBoundedText(p.stderr), p.exited]);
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
