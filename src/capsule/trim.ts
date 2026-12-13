import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from '../llm/types';

export const estTokens = (s: string) => Math.ceil(s.length / 4);

/** A file name safe to show a model and use on disk, whatever a call id or label held. Names cut at
 * 80 chars carry a short hash of the full name, so two long ids that share a prefix cannot collide
 * onto (and silently overwrite) the same spilled file. */
export const spillName = (name: string): string => {
  const clean = name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'output';
  if (clean.length <= 80) return clean;
  return `${clean.slice(0, 71)}-${createHash('sha256').update(clean).digest('hex').slice(0, 8)}`;
};

/**
 * Writes a tool output's full text under `dir` (mode 0600) and returns `display` for the model to read
 * back later, or null when it cannot be written. The elided middle is then a read away instead of a
 * re-run of the command that produced it.
 */
export function spillOutput(dir: string, name: string, text: string, display: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, spillName(name)), text, { mode: 0o600 });
    return display;
  } catch {
    return null;
  }
}

/**
 * Keeps the start (what ran) and the end (where errors and summaries are) of long output. When `spill`
 * is given, the full text is filed away first and the elision line names where it went.
 */
export function trimOutput(text: string, maxTokens = 2000, spill?: (text: string) => string | null): string {
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.4));
  const tail = text.slice(text.length - Math.floor(maxChars * 0.5));
  const cut = text.length - head.length - tail.length;
  const filed = spill ? spill(text) : null;
  return `${head}\n[... ${cut} characters elided${filed ? `; full output: ${filed}` : ''}; narrow the command or read a smaller range ...]\n${tail}`;
}

const msgTokens = (m: Message) => estTokens(m.content) + (m.toolCalls ? estTokens(JSON.stringify(m.toolCalls)) : 0);

/** Above 75% of the context target, replaces all but the last `keepLast` tool results with a one-line stub. */
export function collapseOld(messages: Message[], ctxTarget: number, keepLast = 2): Message[] {
  const total = messages.reduce((n, m) => n + msgTokens(m), 0);
  if (total <= ctxTarget * 0.75) return messages;
  const toolIdx = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
  const keep = new Set(toolIdx.slice(-keepLast));
  return messages.map((m, i) =>
    m.role === 'tool' && !keep.has(i) && m.content.length > 200
      ? { ...m, content: `[old tool output collapsed: ${m.content.split('\n')[0].slice(0, 120)} ... (${m.content.length} chars)]` }
      : m,
  );
}
