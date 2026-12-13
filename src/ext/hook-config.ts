import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageHookFile } from '../packages/resources';

/** The Claude Code hook events parmanu fires. */
export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd', 'PreCompact', 'Notification', 'SubagentStop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * The other events Claude Code has, in its order. A settings file shared with it names them, and that is no mistake:
 * their hooks are skipped without a warning and only named for /hooks. A name that is no event at all is probably a
 * typo, and is warned about. Keep this list in step with Claude Code's events (and drop an event from it when parmanu
 * starts firing it): a missing name only warns, a stale one would silence a hook meant to run.
 */
const UNFIRED_EVENTS = new Set([
  'Setup', 'UserPromptExpansion', 'PreSkillShellCommand', 'PermissionRequest', 'PermissionDenied', 'PostToolUseFailure', 'PostToolBatch', 'MessageDisplay',
  'SubagentStart', 'TaskCreated', 'TaskCompleted', 'StopFailure', 'Interrupt', 'TeammateIdle', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged', 'DirectoryAdded',
  'FileChanged', 'WorktreeCreate', 'WorktreeRemove', 'PostCompact', 'PreModelSwitch', 'PostModelSwitch', 'Elicitation', 'ElicitationResult',
]);

/** Hooks under events parmanu does not fire: the file that names them, and the events. */
export interface UnfiredHooks {
  file: string;
  events: string[];
}

/** Claude Code's names for parmanu's tools, so a matcher or script written for Claude Code ("Bash", "Edit|Write") works. */
export const CC_TOOL_NAMES: Record<string, string> = { bash: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', glob: 'Glob', grep: 'Grep' };

export interface HookCommand {
  command: string;
  timeoutMs: number;
  /** The settings file it came from (shown by /hooks and in failure notes). */
  source: string;
}

export interface HookGroup {
  matcher: string;
  hooks: HookCommand[];
}

export type HookTable = Partial<Record<HookEvent, HookGroup[]>>;

/**
 * The settings files that may hold hooks, in the order they run: the global ones (Claude Code's config dir, then
 * parmanu's home), then the project's (.claude, .claude local, .anu) when the project is trusted. Only files that exist.
 */
export function hookFiles(o: { root: string; claudeDir: string; parmanuHome: string; trusted: boolean; includeGlobal: boolean }): string[] {
  const files: string[] = [];
  if (o.includeGlobal) files.push(join(o.claudeDir, 'settings.json'), join(o.parmanuHome, 'settings.json'));
  if (o.trusted)
    files.push(join(o.root, '.claude', 'settings.json'), join(o.root, '.claude', 'settings.local.json'), join(o.root, '.anu', 'settings.json'));
  return files.filter((f) => existsSync(f));
}

/**
 * Reads the "hooks" key of each file into one table. Bad JSON, unknown events and bad entries become warnings; the
 * events Claude Code has and parmanu does not fire go to unfired instead. A package's hook file names its root, which
 * ${CLAUDE_PLUGIN_ROOT} in its commands stands for.
 */
export function readHooks(files: Array<string | PackageHookFile>, warn: (s: string) => void, unfired?: (u: UnfiredHooks) => void): HookTable {
  const table: HookTable = {};
  for (const f of files) {
    const file = typeof f === 'string' ? f : f.path;
    const pluginRoot = typeof f === 'string' ? undefined : f.pluginRoot;
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      warn(`${file}: not valid JSON (${(e as Error).message}); its hooks are skipped`);
      continue;
    }
    const hooks = (json as { hooks?: unknown } | null)?.hooks;
    if (hooks === undefined) continue;
    if (!hooks || typeof hooks !== 'object') {
      warn(`${file}: "hooks" must be an object`);
      continue;
    }
    const notFired: string[] = [];
    for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
      if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
        if (UNFIRED_EVENTS.has(event)) notFired.push(event);
        else warn(`${file}: parmanu does not fire the ${event} hook yet; it is skipped`);
        continue;
      }
      if (!Array.isArray(groups)) {
        warn(`${file}: hooks.${event} must be a list`);
        continue;
      }
      for (const g of groups as Array<{ matcher?: unknown; hooks?: unknown } | null>) {
        const list: HookCommand[] = [];
        for (const h of (Array.isArray(g?.hooks) ? g.hooks : []) as Array<{ type?: unknown; command?: unknown; timeout?: unknown } | null>) {
          if (h?.type !== 'command' || typeof h.command !== 'string' || !h.command.trim()) {
            warn(`${file}: a ${event} hook without "type": "command" and a command is skipped`);
            continue;
          }
          const secs = typeof h.timeout === 'number' && h.timeout > 0 ? h.timeout : 60;
          const command = pluginRoot ? h.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, pluginRoot.replace(/\\/g, '/')) : h.command;
          list.push({ command, timeoutMs: secs * 1000, source: file });
        }
        if (list.length) (table[event as HookEvent] ??= []).push({ matcher: typeof g?.matcher === 'string' ? g.matcher : '', hooks: list });
      }
    }
    if (notFired.length) unfired?.({ file, events: notFired });
  }
  return table;
}

/**
 * Whether a group's matcher covers a tool (or, for PreCompact, the trigger; for Notification, its type): empty or "*"
 * match all; otherwise a regex over parmanu's or Claude Code's name.
 */
export function matches(matcher: string, tool: string): boolean {
  if (!matcher || matcher === '*') return true;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${matcher})$`);
  } catch {
    return matcher === tool;
  }
  return re.test(tool) || re.test(CC_TOOL_NAMES[tool] ?? tool);
}
