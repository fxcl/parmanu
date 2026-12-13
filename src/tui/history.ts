import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Env, settingsHome } from '../config/settings';

/** Prompt history: one JSON line per sent message, `{root, text}`, in ~/.anu/history.jsonl. */
export const historyPath = (env: Env): string => join(settingsHome(env), 'history.jsonl');

/**
 * The messages worth recalling, oldest first, without repeats in a row; at most max. This project's
 * come last — the end the history walk reaches first — and other projects' before them, so a command
 * typed elsewhere can still be found without it outranking this project's own.
 */
export function loadHistory(path: string, root: string, max = 500): string[] {
  if (!existsSync(path)) return [];
  const mine: string[] = [];
  const other: string[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { root?: string; text?: string };
      if (typeof e.text !== 'string') continue;
      const list = e.root === root ? mine : other;
      if (e.text !== list.at(-1)) list.push(e.text);
    } catch {
      // a torn line: skip it
    }
  }
  const out = [...other.slice(-max), ...mine.slice(-max)];
  return out.filter((text, i) => text !== out[i - 1]).slice(-max);
}

export function addHistory(path: string, root: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ root, text })}\n`);
}
