import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * The real location of a path that may not exist yet: resolve the nearest existing ancestor (following
 * symlinks), then re-append the rest lexically. A purely lexical check would let a symlink inside a
 * writable root point an edit anywhere, since the edit tools write through links.
 */
function realPath(p: string): string {
  const abs = resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}
import { ASK_FIRST, EDIT_TOOLS, matchRule, parseRule, type Rule, ruleName, subject, urlHost } from './rules';

/**
 * Permission modes. auto is parmanu's own and its default: every tool runs, and only ask rules (and destructive commands)
 * stop to ask. The others are Claude Code's: default asks before edits and commands, acceptEdits lets edits run, plan
 * allows read-only tools only, and bypassPermissions asks nothing (deny rules still hold).
 */
export const MODES = ['auto', 'default', 'acceptEdits', 'plan', 'bypassPermissions'] as const;
export type Mode = (typeof MODES)[number];

/** How the footer shows a mode; auto shows nothing. */
export const MODE_LABEL: Record<Mode, string> = {
  auto: '',
  default: 'ask before edits',
  acceptEdits: '⏵⏵ accept edits',
  plan: '⏸ plan mode',
  bypassPermissions: 'bypass permissions',
};

export const isMode = (s: string): s is Mode => (MODES as readonly string[]).includes(s);

export interface RuleSet {
  allow: Rule[];
  ask: Rule[];
  deny: Rule[];
}

export interface PermSettings extends RuleSet {
  /** permissions.defaultMode of the last file that sets one. */
  defaultMode?: Mode;
  /**
   * permissions.writableRoots across files: directories (relative to the project root, or absolute) the edit
   * tools may write in. Empty or absent means no boundary. Like allow rules, it loosens nothing an untrusted
   * project says, so a limited file's list is skipped with a warning.
   */
  writableRoots?: string[];
  warnings: string[];
}

/**
 * Reads the "permissions" key ({ allow, ask, deny, defaultMode }) of each settings file; lists add up across files.
 * From a `limited` file (an untrusted project's) only deny and ask rules count: they can only make parmanu more careful.
 */
export function readPermissions(files: string[], limited: string[] = []): PermSettings {
  const out: PermSettings = { allow: [], ask: [], deny: [], writableRoots: [], warnings: [] };
  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue; // the hooks reader already warns about bad JSON in the same files
    }
    const p = (json as { permissions?: unknown } | null)?.permissions;
    if (p === undefined) continue;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      out.warnings.push(`${file}: "permissions" must be an object`);
      continue;
    }
    const perms = p as Record<string, unknown>;
    const lim = limited.includes(file);
    if (lim && (perms.allow !== undefined || perms.defaultMode !== undefined)) {
      out.warnings.push(`${file}: allow rules and defaultMode are skipped until you trust this project (/trust)`);
    }
    for (const kind of ['allow', 'ask', 'deny'] as const) {
      const list = perms[kind];
      if (list === undefined || (lim && kind === 'allow')) continue;
      if (!Array.isArray(list)) {
        out.warnings.push(`${file}: permissions.${kind} must be a list of rules`);
        continue;
      }
      for (const text of list) {
        const r = typeof text === 'string' ? parseRule(text, file) : null;
        if (r) out[kind].push(r);
        else out.warnings.push(`${file}: permissions.${kind}: not a rule: ${JSON.stringify(text)}`);
      }
    }
    if (lim && perms.writableRoots !== undefined) {
      out.warnings.push(`${file}: writableRoots is skipped until you trust this project (/trust)`);
    } else if (perms.writableRoots !== undefined) {
      if (!Array.isArray(perms.writableRoots)) out.warnings.push(`${file}: permissions.writableRoots must be a list of directories`);
      else
        for (const dir of perms.writableRoots) {
          if (typeof dir === 'string' && dir.trim()) out.writableRoots!.push(dir);
          else out.warnings.push(`${file}: permissions.writableRoots: not a directory: ${JSON.stringify(dir)}`);
        }
    }
    const m = lim ? undefined : perms.defaultMode;
    if (typeof m === 'string' && isMode(m)) out.defaultMode = m;
    else if (m === 'dontAsk') out.defaultMode = 'bypassPermissions';
    else if (m !== undefined) out.warnings.push(`${file}: permissions.defaultMode must be one of ${MODES.join(', ')}`);
  }
  return out;
}

export interface Call {
  name: string;
  args: Record<string, unknown>;
  /** The tool only reads (its readOnly flag). */
  readOnly: boolean;
}

export type Decision = { kind: 'allow' } | { kind: 'ask'; rule?: Rule } | { kind: 'deny'; reason: string };

export const PLAN_BLOCKED =
  'Plan mode is on: only read-only tools run. Keep researching, then call exit_plan_mode with your plan; files change only after the user approves it.';

/** The mode, the rules from settings and the rules added in this chat; decides each tool call. */
export class Permissions {
  private sessionRules: RuleSet = { allow: [], ask: [], deny: [] };
  /** The mode plan mode was entered from: approving the plan returns to it. */
  private beforePlan: Mode;

  constructor(
    private settings: PermSettings,
    private root: string,
    public mode: Mode = settings.defaultMode ?? 'auto',
  ) {
    this.beforePlan = mode === 'plan' ? 'auto' : mode;
  }

  /** Every rule, settings first, then the ones added in this chat. */
  rules(): RuleSet {
    const s = this.settings;
    return { allow: [...s.allow, ...this.sessionRules.allow], ask: [...s.ask, ...this.sessionRules.ask], deny: [...s.deny, ...this.sessionRules.deny] };
  }

  warnings(): string[] {
    return this.settings.warnings;
  }

  /** Adds a rule for the rest of this chat; null when the text is not a rule. */
  add(kind: keyof RuleSet, text: string): Rule | null {
    const r = parseRule(text, 'session');
    if (r) this.sessionRules[kind].push(r);
    return r;
  }

  setMode(mode: Mode): void {
    if (mode === 'plan' && this.mode !== 'plan') this.beforePlan = this.mode;
    this.mode = mode;
  }

  /** The mode plan mode returns to once the plan is approved. */
  previousMode(): Mode {
    return this.beforePlan;
  }

  /** The modes Shift+Tab steps through: auto, default, acceptEdits, plan, and bypassPermissions only if the chat started in it. */
  cycle(): Mode {
    const list: Mode[] = ['auto', 'default', 'acceptEdits', 'plan'];
    if (this.settings.defaultMode === 'bypassPermissions' || this.mode === 'bypassPermissions') list.push('bypassPermissions');
    this.setMode(list[(list.indexOf(this.mode) + 1) % list.length]!);
    return this.mode;
  }

  /**
   * Deny rules win, then plan mode (read-only tools only), then the writableRoots boundary for edit tools, then
   * bypassPermissions (runs everything else), then ask rules, then allow rules; with no rule, read-only tools run,
   * auto runs everything, acceptEdits runs edits, others ask.
   */
  decide(c: Call): Decision {
    const r = this.rules();
    const deny = r.deny.find((x) => matchRule(x, c.name, c.args, this.root, false));
    if (deny) return { kind: 'deny', reason: `Denied by the permission rule ${deny.text} (${deny.source}). Do not try to get around it; ask the user if you need it.` };
    if (this.mode === 'plan' && !c.readOnly) return { kind: 'deny', reason: PLAN_BLOCKED };
    // writableRoots is a boundary, not a mode: it holds in bypassPermissions too, and only the edit tools have a
    // path to check — a shell command can write anywhere, which no path check here can see.
    const roots = this.settings.writableRoots ?? [];
    if (roots.length && EDIT_TOOLS.includes(c.name)) {
      const p = subject(c.name, c.args);
      if (p !== undefined) {
        const target = realPath(resolve(this.root, p));
        const inside = roots.some((dir) => {
          const rel = relative(realPath(resolve(this.root, dir)), target);
          return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
        });
        if (!inside)
          return {
            kind: 'deny',
            reason: `${p} is outside every writableRoot (${roots.join(', ')}). Edits are limited to those directories; do not try to get around it; ask the user if you need it.`,
          };
      }
    }
    if (this.mode === 'bypassPermissions') return { kind: 'allow' };
    const ask = r.ask.find((x) => matchRule(x, c.name, c.args, this.root, false));
    if (ask) return { kind: 'ask', rule: ask };
    if (r.allow.some((x) => matchRule(x, c.name, c.args, this.root, true))) return { kind: 'allow' };
    // The browser asks before it opens a page, like web_fetch; its other operations act on a page already allowed.
    const askFirst = ASK_FIRST.includes(c.name) || (c.name === 'browser' && c.args.op === 'open');
    if ((c.readOnly && !askFirst) || this.mode === 'auto') return { kind: 'allow' };
    if (this.mode === 'acceptEdits' && EDIT_TOOLS.includes(c.name)) return { kind: 'allow' };
    return { kind: 'ask' };
  }
}

/** The question for one call: "Bash", its command; "Edit", its path; others, their arguments. */
export function describeCall(name: string, args: Record<string, unknown>): { tool: string; detail: string } {
  const s = subject(name, args);
  const json = JSON.stringify(args);
  return { tool: ruleName(name), detail: s ?? (json.length > 300 ? `${json.slice(0, 300)}…` : json) };
}

/** The rule "don't ask again" adds for a call: the exact command for Bash, the site for WebFetch, the tool for anything else. */
export function suggestRule(name: string, args: Record<string, unknown>): string {
  const tool = ruleName(name);
  const s = subject(name, args);
  if ((tool === 'WebFetch' || tool === 'Browser') && s && urlHost(s)) return `${tool}(domain:${urlHost(s)})`;
  return tool === 'Bash' && s ? `Bash(${s})` : tool;
}
