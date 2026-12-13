import { dirname, join, relative } from 'node:path';
import { InfraError } from '../llm/client';
import type { LLM, Message, ToolSchema } from '../llm/types';
import type { Tool, ToolContext } from '../tools/types';
import { StallDetector } from './guards';
import { collapseOld, spillName, spillOutput, trimOutput } from './trim';

export interface Brief {
  system: string;
  user: string;
}

export interface Budget {
  maxTurns: number;
  ctxTarget: number;
  deadline: number;
  toolOutputTokens?: number;
}

export type CapsuleStatus = 'finished' | 'gave_up' | 'budget' | 'stalled';

export interface CapsuleResult {
  status: CapsuleStatus;
  finishArgs?: Record<string, unknown>;
  turns: number;
  reason?: string;
  usage: { prompt: number; completion: number };
  parseFailures: number;
  /** One short line per tool call, so a retry can be told what this capsule already did. */
  trail: string[];
  /** The tail of the last bash output, usually the last check run. */
  lastBash?: string;
}

export interface CapsuleOptions {
  llm: LLM;
  brief: Brief;
  tools: Tool[];
  finish: ToolSchema;
  ctx: ToolContext;
  budget: Budget;
  label: string;
  temperature?: number;
  /** Return a problem description to reject the finish call, or null to accept it. */
  validateFinish?: (args: Record<string, unknown>) => string | null;
  /** On the last turn, offer only the finish tool, so the capsule's findings are not lost to the turn budget. */
  finishOnLastTurn?: boolean;
  /** Runs after each tool call that changed a file; its text is added to that call's output (the test run, usually). */
  afterEdit?: () => Promise<string | null>;
}

export const GIVE_UP: ToolSchema = {
  name: 'give_up',
  description: 'Stop because you cannot complete this. Explain exactly what blocks you.',
  parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
};

const trailLine = (name: string, args: Record<string, unknown>, ok: boolean) => {
  const main = args.path ?? args.cmd ?? args.pattern ?? '';
  const line = `${name} ${String(main)}`.replace(/\s+/g, ' ').trim().slice(0, 160);
  return ok ? line : `${line} (failed)`;
};

const clipArgs = (args: Record<string, unknown>) => {
  const s = JSON.stringify(args);
  return s.length <= 2000 ? args : { _truncated: s.slice(0, 2000) };
};

export async function runCapsule(o: CapsuleOptions): Promise<CapsuleResult> {
  const { ctx, label } = o;
  const byName = new Map(o.tools.map((t) => [t.schema.name, t]));
  const schemas = [...o.tools.map((t) => t.schema), o.finish, GIVE_UP];
  let messages: Message[] = [
    { role: 'system', content: o.brief.system },
    { role: 'user', content: o.brief.user },
  ];
  const usage = { prompt: 0, completion: 0 };
  let parseFailures = 0;
  const stall = new StallDetector();
  const trail: string[] = [];
  let lastBash: string | undefined;

  ctx.ledger.append('capsule_start', { label, maxTurns: o.budget.maxTurns });
  const end = (r: { status: CapsuleStatus; turns: number; reason?: string; finishArgs?: Record<string, unknown> }): CapsuleResult => {
    ctx.ledger.append('capsule_end', { label, status: r.status, turns: r.turns, reason: r.reason, usage, parseFailures });
    return { ...r, usage, parseFailures, trail, lastBash };
  };

  for (let turn = 1; turn <= o.budget.maxTurns; turn++) {
    if (Date.now() > o.budget.deadline) return end({ status: 'budget', turns: turn - 1, reason: 'out of wall-clock time' });
    messages = collapseOld(messages, o.budget.ctxTarget);
    const last = o.finishOnLastTurn && turn === o.budget.maxTurns;
    if (last) messages.push({ role: 'user', content: `This is your last turn. Call ${o.finish.name} now with what you have found so far.` });
    const r = await o.llm.chat({ messages, tools: last ? [o.finish] : schemas, temperature: o.temperature });
    usage.prompt += r.usage.prompt;
    usage.completion += r.usage.completion;
    parseFailures += r.parseFailures;

    const call = r.toolCalls[0];
    if (!call) {
      if (r.truncated) {
        // A cut-off reply is half a thought; keeping it would only teach the model to repeat it.
        messages.push({
          role: 'user',
          content: `Your last reply hit the token limit before it made a tool call. Think briefly, then reply with exactly one tool call. When the work is complete, call ${o.finish.name}.`,
        });
      } else {
        messages.push({ role: 'assistant', content: r.content });
        messages.push({
          role: 'user',
          content: r.parseFailures
            ? 'Your tool call was not valid JSON. Reply with exactly one tool call with valid JSON arguments.'
            : `Reply with exactly one tool call. When the work is complete, call ${o.finish.name}.`,
        });
      }
      ctx.ledger.append('no_tool_call', { label, turn, text: r.content.slice(0, 500), parseFailures: r.parseFailures, truncated: !!r.truncated });
      const s = stall.record(null, r.content, false);
      if (s) return end({ status: 'stalled', turns: turn, reason: s });
      continue;
    }

    // One tool call per turn: extra calls in the same reply are dropped.
    messages.push({ role: 'assistant', content: r.content, toolCalls: [call] });

    if (call.name === o.finish.name) {
      const problem = o.validateFinish?.(call.args) ?? null;
      ctx.ledger.append('tool_call', { label, turn, name: call.name, args: clipArgs(call.args), ok: !problem, output: problem ?? '' });
      if (!problem) return end({ status: 'finished', turns: turn, finishArgs: call.args });
      const out = `Rejected: ${problem}. Fix it and call ${o.finish.name} again.`;
      messages.push({ role: 'tool', toolCallId: call.id, content: out });
      const s = stall.record(call, out, false);
      if (s) return end({ status: 'stalled', turns: turn, reason: s });
      continue;
    }

    if (call.name === GIVE_UP.name) {
      const reason = typeof call.args.reason === 'string' ? call.args.reason : 'no reason given';
      ctx.ledger.append('tool_call', { label, turn, name: call.name, args: clipArgs(call.args), ok: true, output: '' });
      return end({ status: 'gave_up', turns: turn, reason });
    }

    const tool = byName.get(call.name);
    const okBefore = ctx.edits.filter((e) => e.ok).length;
    let out: string;
    let ok = true;
    if (!tool) {
      ok = false;
      out = `Unknown tool "${call.name}". Available tools: ${schemas.map((s) => s.name).join(', ')}.`;
    } else {
      try {
        out = await tool.run(call.args, ctx);
      } catch (e) {
        if (e instanceof InfraError) throw e;
        ok = false;
        out = `Error: ${(e as Error).message}`;
      }
    }
    out = trimOutput(out, o.budget.toolOutputTokens ?? 2000, (body) => {
      // Filed beside the ledger (the run directory): gc of the run takes it with the session.
      const dir = join(dirname(ctx.ledger.path), 'outputs');
      const name = spillName(`${label}-t${turn}-${call.id}.txt`);
      return spillOutput(dir, name, body, `${relative(ctx.root, join(dir, name)).replaceAll('\\', '/')}`);
    });
    const madeEdit = ctx.edits.filter((e) => e.ok).length > okBefore;
    // Feedback on the same turn: a 27B turn costs ~45 s, so making the model ask for the test run halves its fix cycles.
    const check = madeEdit && o.afterEdit ? await o.afterEdit() : null;
    if (check) {
      out = `${out}\n\n${check}`;
      lastBash = check.slice(-1500);
    }
    ctx.ledger.append('tool_call', { label, turn, name: call.name, args: clipArgs(call.args), ok, output: out.slice(0, 2000) });
    trail.push(trailLine(call.name, call.args, ok));
    if (call.name === 'bash') lastBash = out.slice(-1500);
    messages.push({ role: 'tool', toolCallId: call.id, content: out });

    const s = stall.record(call, out, madeEdit);
    if (s) return end({ status: 'stalled', turns: turn, reason: s });
  }
  return end({ status: 'budget', turns: o.budget.maxTurns, reason: `used all ${o.budget.maxTurns} turns` });
}
