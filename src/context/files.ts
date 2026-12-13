import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { estTokens } from '../capsule/trim';

export interface RuleFile {
  path: string;
  scope: 'project' | 'global';
  text: string;
}

export interface SkillRef {
  name: string;
  description: string;
  path: string;
  /** `disable-model-invocation: true`: the person can still invoke it by name; the model is never told about it. */
  disableModelInvocation?: boolean;
}

const RULE_NAMES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'];

function ancestors(dir: string): string[] {
  const out: string[] = [];
  let d = resolve(dir);
  for (;;) {
    out.unshift(d);
    const p = dirname(d);
    if (p === d) return out;
    d = p;
  }
}

/** Global files first, then project files from the farthest ancestor down to the repo root (most specific last). */
export function loadRules(root: string, home = homedir(), includeGlobal = true): RuleFile[] {
  const out: RuleFile[] = [];
  const seen = new Set<string>();
  const add = (p: string, scope: RuleFile['scope']) => {
    if (!existsSync(p)) return;
    const key = realpathSync(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: p, scope, text: readFileSync(p, 'utf8') });
  };
  if (includeGlobal) {
    for (const g of [join(home, '.anu', 'AGENTS.md'), join(home, '.claude', 'CLAUDE.md'), join(home, '.codex', 'AGENTS.md'), join(home, '.pi', 'agent', 'AGENTS.md')]) add(g, 'global');
  }
  for (const dir of includeGlobal ? ancestors(root) : [resolve(root)]) for (const n of RULE_NAMES) add(join(dir, n), 'project');
  return out;
}

export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) data[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return { data, body: text.slice(m[0].length) };
}

/** Project skill folders win over global ones with the same name. */
export function loadSkills(root: string, home = homedir(), includeGlobal = true): SkillRef[] {
  const dirs = [join(root, '.claude', 'skills'), join(root, '.agents', 'skills'), join(root, '.pi', 'skills')];
  if (includeGlobal) dirs.push(join(home, '.claude', 'skills'), join(home, '.agents', 'skills'), join(home, '.pi', 'agent', 'skills'));
  const out = new Map<string, SkillRef>();
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of new Bun.Glob('*/SKILL.md').scanSync({ cwd: d })) {
      const path = join(d, f);
      const { data } = parseFrontmatter(readFileSync(path, 'utf8'));
      const name = data.name || f.split(/[\\/]/)[0];
      if (!out.has(name)) out.set(name, { name, description: data.description ?? '', path, disableModelInvocation: (data['disable-model-invocation'] ?? '').toLowerCase() === 'true' });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillBody(s: SkillRef): string {
  return parseFrontmatter(readFileSync(s.path, 'utf8')).body;
}

const STOP = new Set(
  'that this with from into have will should would could there their them they then than when what which while where make sure also just like some such only each other these those your about after before does done code file files using used fix the and for are but not all any can'.split(' '),
);

export function keywordsOf(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z_][a-z0-9_]{3,}/g) ?? [];
  return [...new Set(words.filter((w) => !STOP.has(w)))];
}

interface Section {
  file: string;
  order: number;
  text: string;
  score: number;
}

/** If all rules fit, returns them whole. Otherwise keeps each file's preamble and the best keyword-matching sections, in original order. */
export function selectRuleSections(rules: RuleFile[], keywords: string[], maxTokens: number): string {
  // Later files are more specific (project root after its ancestors, project after global). Exact duplicates keep that
  // later source instead of spending the budget saying the same thing twice.
  const seen = new Set<string>();
  const unique = [...rules].reverse().filter((r) => {
    const text = r.text.trim();
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  }).reverse();
  const whole = unique.map((r) => `## From ${r.path}\n${r.text.trim()}`).join('\n\n');
  if (estTokens(whole) <= maxTokens) return whole;

  const sections: Section[] = [];
  let order = 0;
  for (const r of unique) {
    const parts = r.text.split(/\r?\n(?=#{1,6} )/);
    parts.forEach((p, i) => {
      const lower = p.toLowerCase();
      const heading = lower.split('\n')[0];
      const score = i === 0 && !heading.startsWith('#') ? 1000 : keywords.reduce((n, k) => n + (heading.includes(k) ? 3 : 0) + (lower.includes(k) ? 1 : 0), 0);
      sections.push({ file: r.path, order: order++, text: p.trim(), score });
    });
  }
  const chosen: Section[] = [];
  let used = 0;
  for (const s of [...sections].filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.order - b.order)) {
    const t = estTokens(s.text) + 10;
    if (used + t > maxTokens) continue;
    chosen.push(s);
    used += t;
  }
  chosen.sort((a, b) => a.order - b.order);
  const out: string[] = [];
  let lastFile = '';
  for (const s of chosen) {
    if (s.file !== lastFile) out.push(`## From ${s.file}`);
    lastFile = s.file;
    out.push(s.text);
  }
  return out.join('\n\n');
}
