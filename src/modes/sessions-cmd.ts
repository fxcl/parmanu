import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Ledger } from '../ledger/ledger';
import { exportHtml, exportJsonl, exportMarkdown, importJsonl } from '../sessions/export';
import { humanBytes, runGc } from '../sessions/gc';
import { listSessions, registerRunsDir, resolveSession } from '../sessions/index';
import type { CliIO } from './types';

/** `export`, `import` and `gc`: session files in and out of the runs dir. */

/** `anu export <id|dir> [--html|--jsonl|--md] [-o <file>]`: a session as a web page, a JSONL export or Markdown. */
export function exportCmd(args: string[], io: CliIO): number {
  let p;
  try {
    p = parseArgs({ args, allowPositionals: true, options: { html: { type: 'boolean' }, jsonl: { type: 'boolean' }, md: { type: 'boolean' }, output: { type: 'string', short: 'o' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\nUsage: anu export <id|dir> [--html|--jsonl|--md] [-o <file>]`);
    return 1;
  }
  const ref = p.positionals[0];
  if (!ref) {
    io.err('Usage: anu export <id|dir> [--html|--jsonl|--md] [-o <file>]');
    return 1;
  }
  const root = resolve(io.cwd);
  registerRunsDir(io.env, join(root, '.anu', 'runs'));
  let s;
  try {
    s = resolveSession(io.env, ref.includes('/') || ref.includes('\\') ? resolve(root, ref) : ref);
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  const fmt = p.values.jsonl ? 'jsonl' : p.values.md ? 'md' : 'html';
  const dir = join(s.runsDir, s.id);
  const out = resolve(root, p.values.output ?? `parmanu-${s.id}.${fmt}`);
  writeFileSync(out, fmt === 'html' ? exportHtml(dir) : fmt === 'md' ? exportMarkdown(dir) : exportJsonl(dir));
  io.out(out);
  return 0;
}

/** `anu import <file>`: an export into this repo's runs dir; prints the new run id. */
export function importCmd(args: string[], io: CliIO): number {
  const file = args[0];
  if (!file) {
    io.err('Usage: anu import <file.jsonl>');
    return 1;
  }
  const root = resolve(io.cwd);
  const runs = join(root, '.anu', 'runs');
  try {
    const id = importJsonl(resolve(root, file), runs);
    registerRunsDir(io.env, runs);
    io.out(id);
    return 0;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
}

/**
 * `anu stats [--days <n>]`: what this machine's own sessions cost and how they ended, from their ledgers.
 * Only parmanu's records are read; another tool's logs stay theirs.
 */
export function statsCmd(args: string[], io: CliIO): number {
  let p;
  try {
    p = parseArgs({ args, allowPositionals: true, options: { days: { type: 'string' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\nUsage: anu stats [--days <n>]`);
    return 1;
  }
  const days = p.values.days === undefined ? 7 : Number(p.values.days);
  if (!Number.isInteger(days) || days < 0 || p.positionals.length) {
    io.err('Usage: anu stats [--days <n>]');
    return 1;
  }
  const root = resolve(io.cwd);
  registerRunsDir(io.env, join(root, '.anu', 'runs'));
  const since = Date.now() - days * 86_400_000;
  const sessions = listSessions(io.env).filter((s) => s.updated >= since);
  let requests = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let compactions = 0;
  let sanitized = 0;
  const finished = new Map<string, number>();
  for (const s of sessions) {
    const file = join(s.dir, 'ledger.jsonl');
    if (!existsSync(file)) continue;
    for (const r of new Ledger(file).all()) {
      if (r.t === 'llm') {
        requests++;
        tokensIn += Number(r.prompt ?? 0) || 0;
        tokensOut += Number(r.completion ?? 0) || 0;
      } else if (r.t === 'compact') compactions++;
      else if (r.t === 'request_sanitized') sanitized++;
      else if (r.t === 'final') {
        const status = String(r.status ?? 'unknown');
        finished.set(status, (finished.get(status) ?? 0) + 1);
      }
    }
  }
  const n = (v: number) => v.toLocaleString('en-US');
  io.out(`Sessions (last ${days} days): ${sessions.length}`);
  io.out(`Model requests: ${requests} (${n(tokensIn)} tokens in, ${n(tokensOut)} out)`);
  io.out(`Compactions: ${compactions}; sanitized retries: ${sanitized}`);
  io.out(finished.size ? `Finished: ${[...finished.entries()].map(([k, v]) => `${k} ${v}`).join(', ')}` : 'Finished: none');
  return 0;
}

/** `anu gc [--days <n>] [--dry-run|--yes]`: recycle sessions untouched for at least n days; a preview unless --yes. */
export function gcCmd(args: string[], io: CliIO): number {
  let p;
  try {
    p = parseArgs({ args, allowPositionals: true, options: { days: { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\nUsage: anu gc [--days <n>] [--dry-run|--yes]`);
    return 1;
  }
  const days = p.values.days === undefined ? 30 : Number(p.values.days);
  if (!Number.isInteger(days) || days < 0 || p.positionals.length) {
    io.err('Usage: anu gc [--days <n>] [--dry-run|--yes]');
    return 1;
  }
  const root = resolve(io.cwd);
  registerRunsDir(io.env, join(root, '.anu', 'runs'));
  try {
    const dryRun = !(p.values.yes && !p.values['dry-run']);
    const r = runGc(io.env, { days, dryRun });
    const bytes = r.candidates.reduce((n, c) => n + c.bytes, 0);
    for (const c of r.candidates) io.out(`${c.id}  untouched since ${new Date(c.updated).toISOString().slice(0, 10)}  ${humanBytes(c.bytes)}  ${c.dir}`);
    if (!r.candidates.length) io.out(`No sessions untouched for at least ${days} days.`);
    else if (dryRun) io.out(`${r.candidates.length} session(s), ${humanBytes(bytes)}. Dry run; rerun with --yes to move them to the recycle bin.`);
    else io.out(`Recycled ${r.removed.length} session(s), ${humanBytes(bytes)}.`);
    for (const f of r.failed) io.err(`parmanu: could not recycle ${f.id}: ${f.error}`);
    return r.failed.length ? 1 : 0;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
}
