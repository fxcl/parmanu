import { parseArgs } from 'node:util';
import { applySettings } from '../config/settings';
import { resolveApiKey } from '../llm/key';
import { choicesFrom, DEFAULT_BASE_URL, filterChoices, listLocal, loadRegistry, syncCatalog, type LocalModel } from '../models';
import type { Env } from '../runtime/deps';
import type { CliIO, RunFlags } from './types';

/** `--list-models` and `models --sync`: the same lists the chat picker shows. */

/** `anu --list-models [query]`: one line per model, as the chat's picker shows them. */
export async function listModelsCmd(root: string, query: string, v: RunFlags, io: CliIO): Promise<number> {
  let env: Env;
  try {
    env = applySettings(io.env, root).env;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}`);
    return 1;
  }
  const reg = loadRegistry(env, root);
  for (const w of reg.warnings) io.err(`parmanu: ${w}`);
  let local: LocalModel[] = [];
  try {
    local = await listLocal(v['base-url'] ?? env.ANU_BASE_URL ?? DEFAULT_BASE_URL, resolveApiKey(env));
  } catch (e) {
    io.err(`parmanu: local models: ${(e as Error).message}`);
  }
  for (const c of filterChoices(choicesFrom(reg, local), query)) io.out(c.label);
  return 0;
}

/** `anu models --sync`: refresh the offline model catalog from models.dev; never runs on its own. */
export async function modelsCmd(args: string[], io: CliIO): Promise<number> {
  let p;
  try {
    p = parseArgs({ args, allowPositionals: true, options: { sync: { type: 'boolean' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\nUsage: anu models --sync`);
    return 1;
  }
  if (!p.values.sync || p.positionals.length) {
    io.err('Usage: anu models --sync   (refresh the offline model catalog; listing models is --list-models)');
    return 1;
  }
  try {
    const r = await syncCatalog(io.env);
    io.out(`Model catalog synced: ${r.models} models -> ${r.path}`);
    return 0;
  } catch (e) {
    io.err(`parmanu: ${(e as Error).message}; keeping the current catalog`);
    return 1;
  }
}
