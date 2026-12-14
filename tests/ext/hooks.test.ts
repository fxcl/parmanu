import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import type { HookTable } from '../../src/ext/hook-config';
import { Hooks, interpret, runHookCommand } from '../../src/ext/hooks';
import { hookScript } from '../helpers/hooks';

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false });

function hooks(table: HookTable) {
  const notes: string[] = [];
  return { h: new Hooks(table, tmpdir(), () => 'run-1', (t) => notes.push(t)), notes };
}

const one = (command: string, matcher = '') => [{ matcher, hooks: [{ command, timeoutMs: 10_000, source: 'test.json' }] }];

describe('hook protocol', () => {
  test('exit 2 blocks with stderr; another non-zero exit is a note; a timeout is a note', () => {
    expect(interpret('PreToolUse', { code: 2, stdout: '', stderr: 'no rm\n', timedOut: false }, 's')).toEqual({ block: 'no rm' });
    expect(interpret('PreToolUse', { code: 1, stdout: '', stderr: 'oops', timedOut: false }, 's').note).toContain('failed (exit 1): oops');
    expect(interpret('Stop', { code: null, stdout: '', stderr: '', timedOut: true }, 's').note).toContain('timed out');
  });

  test('JSON output: decision block, permissionDecision deny, updatedInput, additionalContext', () => {
    expect(interpret('Stop', ok('{"decision":"block","reason":"tests fail"}'), 's')).toEqual({ block: 'tests fail' });
    const deny = ok(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'not that file' } }));
    expect(interpret('PreToolUse', deny, 's')).toEqual({ block: 'not that file' });
    const upd = ok(JSON.stringify({ hookSpecificOutput: { updatedInput: { path: 'b.js' }, additionalContext: 'hi' } }));
    expect(interpret('PreToolUse', upd, 's')).toEqual({ updatedInput: { path: 'b.js' }, context: 'hi' });
  });

  test('a block reason is clipped before it reaches the model; context is not', () => {
    const huge = 'x'.repeat(50_000);
    const r = interpret('Stop', ok(JSON.stringify({ decision: 'block', reason: huge })), 's');
    expect(r.block!.length).toBe(1001);
    expect(r.block!.endsWith('…')).toBe(true);
    const ctx = interpret('UserPromptSubmit', { code: 0, stdout: huge, stderr: '', timedOut: false }, 's');
    expect(ctx.context!.length).toBe(50_000);
  });

  test('plain stdout is context only for UserPromptSubmit and SessionStart', () => {
    expect(interpret('UserPromptSubmit', ok('today is Monday\n'), 's')).toEqual({ context: 'today is Monday' });
    expect(interpret('PostToolUse', ok('chatter'), 's')).toEqual({});
  });

  test('a command gets the event JSON on stdin and the project dir in its environment', async () => {
    const cmd = hookScript('process.stdout.write(input.hook_event_name + " " + (process.env.CLAUDE_PROJECT_DIR ? "dir" : "nodir"));');
    const r = await runHookCommand(cmd, { hook_event_name: 'Stop' }, tmpdir(), 10_000);
    expect(r).toEqual({ code: 0, stdout: 'Stop dir', stderr: '', timedOut: false });
  });

  test('a background process the command starts does not hold the command open', async () => {
    const t = Date.now();
    const r = await runHookCommand('sleep 3 & echo ok', {}, tmpdir(), 10_000);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('ok');
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  test('stdout and stderr are captured apart', async () => {
    const r = await runHookCommand(hookScript('process.stdout.write("out"); process.stderr.write("err");'), {}, tmpdir(), 10_000);
    expect(r).toEqual({ code: 0, stdout: 'out', stderr: 'err', timedOut: false });
  });

  test('output is cut at 1 MB a stream', async () => {
    const mb = 1024 * 1024;
    const r = await runHookCommand(hookScript(`process.stdout.write("x".repeat(${2 * mb}), () => process.stderr.write("y".repeat(${2 * mb}), () => process.exit(0)));`), {}, tmpdir(), 10_000);
    expect(r).toEqual({ code: 0, stdout: 'x'.repeat(mb), stderr: 'y'.repeat(mb), timedOut: false });
  });

  test('a hung command is killed at its timeout, keeping what it wrote', async () => {
    const r = await runHookCommand(hookScript('process.stdout.write("started"); await new Promise((r) => setTimeout(r, 20000));'), {}, tmpdir(), 1500);
    expect(r).toEqual({ code: null, stdout: 'started', stderr: '', timedOut: true });
  });
});

describe('Hooks', () => {
  test('PreToolUse blocks a matching tool and gets Claude Code names and input', async () => {
    const cmd = hookScript('if (input.tool_name === "Bash" && input.tool_input.cmd.includes("rm")) { process.stderr.write("no rm"); process.exit(2); }');
    const { h } = hooks({ PreToolUse: one(cmd, 'Bash') });
    const th = h.toolHooks()!;
    expect(await th.before('bash', { cmd: 'rm -rf x' })).toEqual({ block: 'Blocked by a PreToolUse hook: no rm' });
    expect(await th.before('bash', { cmd: 'ls' })).toEqual({});
    expect(await th.before('read', { path: 'rm.txt' })).toEqual({});
  });

  test('PostToolUse adds its output below the tool result', async () => {
    const cmd = hookScript('process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "lint: 2 warnings in " + input.tool_input.path } }));');
    const { h } = hooks({ PostToolUse: one(cmd, 'Edit|Write') });
    const r = await h.toolHooks()!.after('write', { path: 'a.js' }, { out: 'wrote a.js', ok: true });
    expect(r).toEqual({ out: 'wrote a.js\n\n[PostToolUse hook]\nlint: 2 warnings in a.js', ok: true });
  });

  test('fire passes session id and event name, and a failing hook becomes a note', async () => {
    const echo = hookScript('process.stdout.write(input.session_id + ":" + input.hook_event_name + ":" + input.prompt);');
    const bad = hookScript('process.exit(3);');
    const { h, notes } = hooks({ UserPromptSubmit: [{ matcher: '', hooks: [{ command: bad, timeoutMs: 10_000, source: 'a.json' }, { command: echo, timeoutMs: 10_000, source: 'b.json' }] }] });
    expect(await h.fire('UserPromptSubmit', { prompt: 'hi' })).toEqual({ context: 'run-1:UserPromptSubmit:hi' });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('a.json');
  });

  test('no tool hooks without tool events; describe lists every command', () => {
    const { h } = hooks({ Stop: one('stop.sh') });
    expect(h.toolHooks()).toBeUndefined();
    expect(h.empty).toBe(false);
    expect(h.describe()).toEqual(['Stop: stop.sh  (test.json)']);
    expect(hooks({}).h.empty).toBe(true);
  });

  test('describe names the hooks of the events parmanu does not fire, after the commands', () => {
    const unfired = [{ file: 'test.json', events: ['PermissionRequest', 'SubagentStart'] }];
    const listed = new Hooks(hooks({ Stop: one('stop.sh') }).h.table, tmpdir(), () => 'run-1', () => {}, unfired);
    expect(listed.describe()).toEqual(['Stop: stop.sh  (test.json)', 'Not fired by parmanu, skipped: PermissionRequest, SubagentStart  (test.json)']);
  });
});
