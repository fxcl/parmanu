import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { exportHtml, exportJsonl, importJsonl } from '../sessions/export';
import { humanBytes, runGc } from '../sessions/gc';
import { registerRunsDir, resolveSession } from '../sessions/index';
import type { CliIO } from './types';

/** `export`, `import` and `gc`: session files in and out of the runs dir. */

/** `anu export <id|dir> [--html|--jsonl] [-o <file>]`: a session as a web page or a JSONL export. */
export function exportCmd(args: string[], io: CliIO): number {
  let p;
  try {
    p = parseArgs({ args, allowPositionals: true, options: { html: { type: 'boolean' }, jsonl: { type: 'boolean' }, output: { type: 'string', short: 'o' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\nUsage: anu export <id|dir> [--html|--jsonl] [-o <file>]`);
    return 1;
  }
  const ref = p.positionals[0];
  if (!ref) {
    io.err('Usage: anu export <id|dir> [--html|--jsonl] [-o <file>]');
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
  const fmt = p.values.jsonl ? 'jsonl' : 'html';
  const dir = join(s.runsDir, s.id);
  const out = resolve(root, p.values.output ?? `parmanu-${s.id}.${fmt}`);
  writeFileSync(out, fmt === 'html' ? exportHtml(dir) : exportJsonl(dir));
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
