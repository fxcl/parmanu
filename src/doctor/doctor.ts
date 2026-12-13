import { existsSync } from 'node:fs';
import { type Env, globalSettingsPath, projectSettingsPath, readSettings } from '../config/settings';
import { loadRules } from '../context/files';
import type { McpServerState } from '../mcp/manager';

/** What /doctor looks at; tests pass fakes for the commands and the server. */
export interface DoctorInput {
  env: Env;
  root: string;
  version: string;
  model: string;
  baseUrl: string;
  listModels(): Promise<string[]>;
  /** Runs a program and gives its first output line; null when it is not there. */
  probe(cmd: string, args: string[]): string | null;
  mcp?: McpServerState[];
  home?: string;
}

export type Level = 'ok' | 'warn' | 'fail';
export interface Check {
  level: Level;
  text: string;
}

/** The first line a program prints, or null when it cannot run. */
export function probe(cmd: string, args: string[]): string | null {
  try {
    const r = Bun.spawnSync([cmd, ...args], { stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) return null;
    return (r.stdout.toString() || r.stderr.toString()).split(/\r?\n/)[0]!.trim();
  } catch {
    return null;
  }
}

/** Checks the install, the tools parmanu runs, the settings files, the model server, MCP and the context files. */
export async function doctor(d: DoctorInput): Promise<Check[]> {
  const out: Check[] = [{ level: 'ok', text: `parmanu ${d.version} on bun ${Bun.version}, ${process.platform}` }];
  const git = d.probe('git', ['--version']);
  out.push(git ? { level: 'ok', text: git } : { level: 'fail', text: 'git not found: checkpoints, /rewind and diffs need it' });
  const bash = d.probe('bash', ['--version']);
  out.push(bash ? { level: 'ok', text: `bash: ${bash}` } : { level: 'warn', text: 'bash not found: the bash tool falls back to the system shell' });
  for (const path of [globalSettingsPath(d.env), projectSettingsPath(d.root)]) {
    if (!existsSync(path)) continue;
    try {
      readSettings(path);
      out.push({ level: 'ok', text: `settings: ${path}` });
    } catch (e) {
      out.push({ level: 'fail', text: `settings: ${path}: ${(e as Error).message}` });
    }
  }
  try {
    const ids = await d.listModels();
    out.push(
      ids.length === 0 || ids.includes(d.model)
        ? { level: 'ok', text: `server ${d.baseUrl} answers; model ${d.model}` }
        : { level: 'warn', text: `server ${d.baseUrl} answers but does not list ${d.model} (it offers ${ids.slice(0, 5).join(', ')})` },
    );
  } catch (e) {
    out.push({ level: 'fail', text: `server ${d.baseUrl} does not answer: ${(e as Error).message}` });
  }
  for (const s of d.mcp ?? []) {
    out.push(
      s.status === 'connected'
        ? { level: 'ok', text: `MCP ${s.name}: ${s.tools.length} tools` }
        : { level: s.status === 'failed' ? 'fail' : 'warn', text: `MCP ${s.name}: ${s.status}${s.error ? ` (${s.error})` : ''}` },
    );
  }
  const rules = loadRules(d.root, d.home);
  out.push({ level: 'ok', text: rules.length ? `context files: ${rules.map((r) => r.path).join(', ')}` : 'context files: none (/init writes an AGENTS.md)' });
  return out;
}

export const formatChecks = (checks: Check[]): string =>
  checks.map((c) => `  ${c.level === 'ok' ? 'ok  ' : c.level === 'warn' ? 'warn' : 'FAIL'}  ${c.text}`).join('\n');
