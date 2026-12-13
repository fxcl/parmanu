import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { settingsHome } from '../config/settings';
import { parseFrontmatter } from '../context/files';
import { type DiscoverOpts } from '../resources/skills';

/** A subagent the task tool can start: its own context window, instructions and tools. */
export interface AgentDef {
  name: string;
  /** When to use it: shown to the model in the task tool's description. */
  description: string;
  /** The tools it may use (parmanu names); undefined: every tool the chat has. */
  tools?: string[];
  /** A model from models.json; undefined or "inherit": the chat's model. */
  model?: string;
  /** Its instructions, added to the system prompt. */
  prompt: string;
  /** The file it came from, or "built-in". */
  source: string;
}

/** Tools that only read: the explore agent's set. */
export const READ_ONLY_TOOLS = ['read', 'glob', 'grep', 'lookup', 'skill', 'docs', 'notebook_read', 'web_fetch', 'web_search', 'lsp'];

/** Claude Code's tool names in an agent file, as parmanu's. Names not listed here are kept as written (mcp__x__y). */
const CLAUDE_TOOLS: Record<string, string> = {
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  Glob: 'glob',
  Grep: 'grep',
  LS: 'glob',
  Bash: 'bash',
  TodoWrite: 'todo_write',
  Skill: 'skill',
  WebFetch: 'web_fetch',
  WebSearch: 'web_search',
  NotebookRead: 'notebook_read',
  NotebookEdit: 'notebook_edit',
  LSP: 'lsp',
};

export const BUILTIN_AGENTS: AgentDef[] = [
  {
    name: 'general-purpose',
    description:
      'Research and multi-step work that would fill this conversation: searching code, reading many files, or making a self-contained change.',
    prompt:
      'Do the job you were given completely, then answer with a short report: what you found or changed, with file paths. Do not ask the user questions; make reasonable assumptions and say what they were.',
    source: 'built-in',
  },
  {
    name: 'explore',
    description: 'Fast, read-only search of the codebase: finds files and code and reports what it found. It cannot edit files or run commands.',
    tools: READ_ONLY_TOOLS,
    prompt:
      'Search the codebase to answer the question you were given. You can only read. Answer with what you found: file paths with line numbers and short quotes, and nothing you did not see.',
    source: 'built-in',
  },
];

/** The tools line of an agent file: "Read, Grep", "[Read, Grep]", or a YAML list under "tools:". */
function toolList(text: string, line: string | undefined): string[] | undefined {
  let items: string[] = [];
  if (line?.trim()) {
    items = line.replace(/^\[|\]$/g, '').split(',');
  } else {
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const block = fm.match(/^tools:\s*\r?\n((?:[ \t]+-[^\n]*\r?\n?)+)/m)?.[1];
    if (!block) return undefined;
    items = block.split(/\r?\n/).map((l) => l.replace(/^\s*-\s*/, ''));
  }
  const names = items.map((s) => s.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);
  if (!names.length || names.includes('*')) return undefined;
  return [...new Set(names.map((n) => CLAUDE_TOOLS[n] ?? n))];
}

/**
 * An agent's name is only written back by the model to choose the agent, so a file shared with Claude Code may have an
 * underscore in it. A skill's name is its directory's, and keeps the skills specification's rule.
 */
const AGENT_NAME = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/;

/**
 * Agent files (<name>.md with name, description, tools and model in the frontmatter, the instructions below it). The
 * first with a name wins: .anu/agents (trusted projects), .claude/agents, parmanu's home, ~/.claude/agents, packages'
 * agents, then the built-in ones.
 */
export function discoverAgents(o: DiscoverOpts & { packageAgents?: string[] }): { agents: AgentDef[]; warnings: string[] } {
  const home = o.home ?? homedir();
  const dirs: string[] = [];
  if (o.trusted) dirs.push(join(o.root, '.anu', 'agents'));
  dirs.push(join(o.root, '.claude', 'agents'));
  if (o.includeGlobal) dirs.push(join(settingsHome(o.env), 'agents'), join(home, '.claude', 'agents'));
  dirs.push(...(o.packageAgents ?? []));
  const out = new Map<string, AgentDef>();
  const warnings: string[] = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of [...new Bun.Glob('*.md').scanSync({ cwd: d })].sort()) {
      const path = join(d, f);
      const text = readFileSync(path, 'utf8');
      const { data, body } = parseFrontmatter(text);
      const name = data.name || f.slice(0, -'.md'.length);
      if (!AGENT_NAME.test(name)) {
        warnings.push(`Skipped agent ${path}: the name "${name}" must be lowercase letters, digits, underscores and dashes.`);
        continue;
      }
      if (!data.description) {
        warnings.push(`Skipped agent ${path}: it has no description in its frontmatter.`);
        continue;
      }
      if (out.has(name)) continue;
      const tools = toolList(text, data.tools);
      const model = data.model && data.model !== 'inherit' ? data.model : undefined;
      out.set(name, { name, description: data.description, ...(tools ? { tools } : {}), ...(model ? { model } : {}), prompt: body.trim(), source: path });
    }
  }
  for (const b of BUILTIN_AGENTS) if (!out.has(b.name)) out.set(b.name, b);
  return { agents: [...out.values()], warnings };
}
