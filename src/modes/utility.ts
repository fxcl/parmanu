import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applySettings, globalSettingsPath, projectSettingsPath, setSetting } from '../config/settings';
import { trustProject } from '../config/trust';
import { docText, docTopics } from '../docs/embedded';
import { approve, learn, pending, reject } from '../learn/candidates';
import { Ledger } from '../ledger/ledger';
import { libindexMain } from '../libindex/command';
import { formatProgress } from '../progress';
import type { Env } from '../runtime/deps';
import type { CliIO } from './types';

/** The small subcommands that need no session: config, ledger, learn, docs, trust, libindex. */

export function showLedger(root: string, id: string | undefined, io: CliIO): number {
  const dir = join(root, '.anu', 'runs');
  const ids = existsSync(dir) ? readdirSync(dir).sort() : [];
  const pick = id ?? ids.at(-1);
  const path = pick ? join(dir, pick, 'ledger.jsonl') : '';
  if (!pick || !existsSync(path)) {
    io.err(id ? `no run named ${id}` : 'no runs yet');
    return 1;
  }
  for (const r of new Ledger(path).all()) {
    const line = r.t === 'final' ? String(r.summary) : formatProgress(r);
    if (line) io.out(line);
  }
  return 0;
}

const CONFIG_USAGE = 'Usage: anu config | anu config set [--project] <model|baseUrl|env.NAME> <value>';
/** Never shown by `anu config`. */
const HIDDEN = new Set(['ANU_API_KEY']);

export function configMain(args: string[], io: CliIO): number {
  const root = resolve(io.cwd);
  try {
    if (args[0] === 'set') {
      const project = args[1] === '--project';
      const [key, value] = project ? args.slice(2) : args.slice(1);
      if (!key || value === undefined || args.length !== (project ? 4 : 3)) {
        io.err(CONFIG_USAGE);
        return 1;
      }
      const path = project ? projectSettingsPath(root) : globalSettingsPath(io.env);
      setSetting(path, key, value);
      io.out(`${key} = ${value}  (${path})`);
      return 0;
    }
    if (args.length === 0) {
      const a = applySettings(io.env, root);
      const env = Object.fromEntries(
        Object.entries(a.env)
          .filter(([k, val]) => k.startsWith('ANU_') && !HIDDEN.has(k) && val !== undefined)
          .sort(([x], [y]) => x.localeCompare(y)),
      );
      const shown = { files: a.files, model: a.env.ANU_MODEL ?? null, baseUrl: a.env.ANU_BASE_URL ?? 'http://localhost:8080/v1', env };
      io.out(JSON.stringify(shown, null, 2));
      return 0;
    }
  } catch (e) {
    io.err(`anu config: ${(e as Error).message}`);
    return 1;
  }
  io.err(CONFIG_USAGE);
  return 1;
}

/** `anu learn`: mines the ledgers into skill candidates; `show`, `approve` and `reject` act on one. */
export function learnCmd(args: string[], io: CliIO): number {
  const root = resolve(io.cwd);
  const [sub, name] = args;
  try {
    if (sub === 'show' || sub === 'approve' || sub === 'reject') {
      if (!name) throw new Error(`Usage: anu learn ${sub} <name>`);
      if (sub === 'approve') io.out(`Approved ${name}: ${approve(root, name)}. New sessions load it.`);
      else if (sub === 'reject') {
        reject(root, name);
        io.out(`Rejected ${name}; its lessons are not proposed again.`);
      } else {
        const p = pending(root).find((c) => c.name === name);
        if (!p) throw new Error(`No learned skill "${name}". Run anu learn first.`);
        io.out(readFileSync(p.path, 'utf8').trimEnd());
      }
      return 0;
    }
    if (sub) throw new Error('Usage: anu learn [show|approve|reject <name>]');
    const cands = learn(root);
    if (!cands.length) {
      io.out('Nothing new to learn: a lesson needs to show up in two sessions.');
      return 0;
    }
    io.out(
      [
        `${cands.length} learned skill${cands.length === 1 ? '' : 's'} to review in ${join('.anu', 'learned')}:`,
        ...cands.map((c) => `  ${c.name}  ${c.description} (${c.fresh} new, ${c.lessons.length} in all)`),
        'Read one with anu learn show <name>; then anu learn approve <name> or anu learn reject <name>.',
      ].join('\n'),
    );
    return 0;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
}

/** `anu docs [topic]`: the docs bundled into the binary. */
export function docsCmd(args: string[], io: CliIO): number {
  const topic = args.join(' ').trim();
  if (!topic) {
    io.out(`Topics: ${docTopics().join(', ')}\nRead one: parmanu docs <topic>`);
    return 0;
  }
  const text = docText(topic);
  if (text === null) {
    io.err(`parmanu: unknown docs topic "${topic}". Topics: ${docTopics().join(', ')}`);
    return 1;
  }
  io.out(text.trimEnd());
  return 0;
}

/** `anu trust`: this repo's .anu/models.json is read from now on. */
export function trustCmd(io: CliIO): number {
  const root = resolve(io.cwd);
  trustProject(io.env, root);
  io.out(`Trusted ${root}: parmanu now reads its .anu/models.json.`);
  return 0;
}

/** `anu libindex build|status|clear` with the settings applied (ANU_LIBINDEX, ANU_LIBINDEX_DIR). */
export async function libindexCmd(args: string[], io: CliIO): Promise<number> {
  const root = resolve(io.cwd);
  let env: Env;
  try {
    env = applySettings(io.env, root).env;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  return libindexMain(args, { out: io.out, err: io.err, env, root });
}
