import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killTree } from '../tools/procs';
import { CC_TOOL_NAMES, type HookEvent, type HookTable, matches, type UnfiredHooks } from './hook-config';
import type { ToolHooks } from './types';

/** What one hook command did. */
export interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** The most that is read back of one stream's output: a hook may write more than is worth keeping. */
const OUTPUT_LIMIT = 1024 * 1024;

/** The start of a file as text, up to OUTPUT_LIMIT. */
function readStart(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(fstatSync(fd).size, OUTPUT_LIMIT));
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Removes a hook's temp directory; one still held open by a background process is retried shortly after. */
function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    setTimeout(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* what is left stays in the temp dir */
      }
    }, 5000).unref?.();
  }
}

/** Runs one hook command through the shell with the event's JSON on stdin, as Claude Code does. */
export function runHookCommand(command: string, input: unknown, cwd: string, timeoutMs: number): Promise<HookRun> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    let dir = '';
    const fds: number[] = [];
    try {
      // The output goes to files, not pipes: a background process the hook starts inherits them, and with pipes the
      // hook is waited on for as long as that process lives.
      dir = mkdtempSync(join(tmpdir(), 'parmanu-hook-out-'));
      for (const f of ['stdout', 'stderr']) fds.push(openSync(join(dir, f), 'w'));
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ANU_PROJECT_DIR: cwd },
        stdio: ['pipe', fds[0]!, fds[1]!],
      });
    } catch (e) {
      for (const fd of fds) {
        try {
          closeSync(fd);
        } catch {
          /* the file was never opened */
        }
      }
      if (dir) removeDir(dir);
      return resolve({ code: null, stdout: '', stderr: (e as Error).message, timedOut: false });
    }
    // The child has its own copies of the files now; ours would keep them in use, which keeps them on disk on Windows.
    for (const fd of fds) closeSync(fd);
    let settled = false;
    const done = (code: number | null, timedOut: boolean, error = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Our end of stdin goes now: a background process may keep the other end for a long time.
      child.stdin!.destroy();
      let stdout = '';
      let stderr = error;
      // The output is read back from the files; a file that cannot be read is a note, not a crash of the chat.
      try {
        stdout = readStart(join(dir, 'stdout'));
        stderr += readStart(join(dir, 'stderr'));
      } catch (e) {
        stderr += `the hook's output could not be read: ${(e as Error).message}`;
      }
      // A background process may still have the files open on Windows; removal is retried shortly after.
      removeDir(dir);
      resolve({ code, stdout, stderr, timedOut });
    };
    // A hung hook is killed with its children, by PID; its output so far is kept.
    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      done(null, true);
    }, timeoutMs);
    child.on('error', (e) => done(null, false, e.message));
    // `exit` is enough: the output is in files, so nothing that a background process inherited is waited on.
    child.on('exit', (code) => done(code, false));
    child.stdin!.on('error', () => {});
    child.stdin!.end(JSON.stringify(input));
  });
}

/** What a hook run means for parmanu: block with a reason, replace a tool's input, add context, or show a note. */
export interface HookOutcome {
  block?: string;
  updatedInput?: Record<string, unknown>;
  context?: string;
  note?: string;
}

/**
 * A block reason goes back to the model as the tool's result, so a hook that prints half a megabyte of it
 * would spend that much context. Clipped here; `context` is not — that is text the model is meant to read.
 */
const BLOCK_LIMIT = 1000;
const clipBlock = (s: string): string => (s.length > BLOCK_LIMIT ? `${s.slice(0, BLOCK_LIMIT)}…` : s);

/**
 * Claude Code's protocol: exit 0 is success and stdout may be JSON; exit 2 blocks with stderr as the reason; any other
 * exit is an error that does not block. Plain stdout is context for UserPromptSubmit and SessionStart only.
 */
export function interpret(ev: HookEvent, r: HookRun, source: string): HookOutcome {
  if (r.timedOut) return { note: `A ${ev} hook from ${source} timed out` };
  if (r.code === 2) return { block: clipBlock(r.stderr.trim()) || `blocked by a ${ev} hook` };
  if (r.code !== 0) return { note: `A ${ev} hook from ${source} failed (exit ${r.code ?? 'none'}): ${r.stderr.trim().split('\n')[0]}`.trim() };
  const out = r.stdout.trim();
  let j: Record<string, unknown> | null = null;
  if (out.startsWith('{')) {
    try {
      j = JSON.parse(out) as Record<string, unknown>;
    } catch {
      j = null;
    }
  }
  if (!j) return (ev === 'UserPromptSubmit' || ev === 'SessionStart') && out ? { context: out } : {};
  const o: HookOutcome = {};
  const spec = (j.hookSpecificOutput ?? {}) as Record<string, unknown>;
  const reason = typeof j.reason === 'string' ? j.reason : '';
  if (j.decision === 'block') o.block = clipBlock(reason) || `blocked by a ${ev} hook`;
  if (spec.permissionDecision === 'deny') {
    const why = typeof spec.permissionDecisionReason === 'string' ? spec.permissionDecisionReason : '';
    o.block = clipBlock(why || reason) || `denied by a ${ev} hook`;
  }
  if (spec.updatedInput && typeof spec.updatedInput === 'object') o.updatedInput = spec.updatedInput as Record<string, unknown>;
  if (typeof spec.additionalContext === 'string' && spec.additionalContext.trim()) o.context = spec.additionalContext.trim();
  return o;
}

/** The hook table, run for parmanu's events. Failures and timeouts go to note; nothing here throws. */
export class Hooks {
  constructor(
    readonly table: HookTable,
    private cwd: string,
    private sessionId: () => string,
    private note: (text: string) => void,
    /** Never run, so not in the table; /hooks names them. */
    private unfired: UnfiredHooks[] = [],
  ) {}

  get empty(): boolean {
    return Object.values(this.table).every((g) => !g?.length);
  }

  has(ev: HookEvent): boolean {
    return Boolean(this.table[ev]?.length);
  }

  /** Runs the event's hooks (for a tool event, those whose matcher covers the tool) in order; the first block stops the rest. */
  async fire(ev: HookEvent, fields: Record<string, unknown>, tool?: string): Promise<HookOutcome> {
    const groups = (this.table[ev] ?? []).filter((g) => tool === undefined || matches(g.matcher, tool));
    const input = { session_id: this.sessionId(), cwd: this.cwd, hook_event_name: ev, ...fields };
    const context: string[] = [];
    let updatedInput: Record<string, unknown> | undefined;
    for (const g of groups) {
      for (const h of g.hooks) {
        const r = interpret(ev, await runHookCommand(h.command, input, this.cwd, h.timeoutMs), h.source);
        if (r.note) this.note(r.note);
        if (r.context) context.push(r.context);
        if (r.updatedInput) updatedInput = r.updatedInput;
        if (r.block !== undefined) return { block: r.block, ...(context.length ? { context: context.join('\n') } : {}) };
      }
    }
    return { ...(updatedInput ? { updatedInput } : {}), ...(context.length ? { context: context.join('\n') } : {}) };
  }

  /** PreToolUse and PostToolUse as tool hooks for the agent; undefined when there are none. */
  toolHooks(): ToolHooks | undefined {
    if (!this.has('PreToolUse') && !this.has('PostToolUse')) return undefined;
    return {
      before: async (name, args) => {
        if (!this.has('PreToolUse')) return {};
        const r = await this.fire('PreToolUse', { tool_name: CC_TOOL_NAMES[name] ?? name, tool_input: args }, name);
        if (r.block !== undefined) return { block: `Blocked by a PreToolUse hook: ${r.block}` };
        return r.updatedInput ? { args: r.updatedInput } : {};
      },
      after: async (name, args, res) => {
        if (!this.has('PostToolUse')) return res;
        const r = await this.fire('PostToolUse', { tool_name: CC_TOOL_NAMES[name] ?? name, tool_input: args, tool_response: res.out }, name);
        const extra = [r.block, r.context].filter(Boolean).join('\n');
        return extra ? { out: `${res.out}\n\n[PostToolUse hook]\n${extra}`, ok: res.ok } : res;
      },
    };
  }

  /** One line per hook command, for /hooks; then the hooks of the events parmanu does not fire. */
  describe(): string[] {
    const out: string[] = [];
    for (const [ev, groups] of Object.entries(this.table))
      for (const g of groups ?? []) for (const h of g.hooks) out.push(`${ev}${g.matcher ? ` [${g.matcher}]` : ''}: ${h.command}  (${h.source})`);
    for (const u of this.unfired) out.push(`Not fired by parmanu, skipped: ${u.events.join(', ')}  (${u.file})`);
    return out;
  }
}
