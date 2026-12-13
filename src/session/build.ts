import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Asker } from '../ask/asker';
import { type Env, settingsHome } from '../config/settings';
import { hookFiles, readHooks, type UnfiredHooks } from '../ext/hook-config';
import { Hooks } from '../ext/hooks';
import { discoverExtensions, ExtHost } from '../ext/host';
import type { Profile } from '../llm/profiles';
import type { LLM } from '../llm/types';
import { readMcpConfig, type McpServerConfig } from '../mcp/config';
import { McpManager } from '../mcp/manager';
import { isTrusted } from '../config/trust';
import { loadRegistry, type Level, type Registry } from '../models';
import { type Mode, Permissions, readPermissions } from '../perm/policy';
import { loadResources, type ResourceFlags, type Resources } from '../resources/load';
import { ChatRuntime } from '../runtime/chat';

/** What a chat session is built from: the same for the TUI, `-p`, `--mode rpc` and the SDK. */
export interface SessionSetup {
  root: string;
  /** The environment with the settings already applied (applySettings). */
  env: Env;
  model: string;
  baseUrl: string;
  apiKey: string | undefined;
  includeGlobal: boolean;
  /** The clock for one message's turn. */
  wallMs: number;
  /** Where run dirs live (--session-dir, --no-session's temp dir, or the dir of a --session path). */
  runsDir?: string;
  /** Open this run (-c, --session, --fork's copy). */
  runId?: string;
  /** --thinking: the level the chat opens at. */
  thinking?: Level;
  /** --no-context-files, --system-prompt, --append-system-prompt. */
  resourceFlags?: ResourceFlags;
  /** --extension: extension files to load besides the discovered ones. */
  extensions?: string[];
  /** --no-extensions: load only the --extension files. */
  noExtensions?: boolean;
  /** --mcp-config: MCP config files to read besides the discovered ones. */
  mcpConfig?: string[];
  /** --strict-mcp-config: only the --mcp-config files. */
  strictMcp?: boolean;
  /** ACP session servers: in-memory for this session only; a name already configured is an error, never a shadow. */
  extraMcpServers?: McpServerConfig[];
  /** --no-hooks: run no hook commands. */
  noHooks?: boolean;
  /** --permission-mode: the mode the chat opens in (else the settings' defaultMode, else auto). */
  permissionMode?: Mode;
  /** --allowedTools: allow rules for this session only, such as `Bash(npm test *)`. */
  allowedTools?: string[];
  /** --disallowedTools: deny rules for this session only. */
  disallowedTools?: string[];
  /** Tests inject a fake model here. */
  makeLLM?(profile: Profile, baseUrl: string, apiKey: string | undefined): LLM;
}

/** A built session: the runtime and the parts the TUI shows (/hooks, /mcp, extension commands). */
export interface Session {
  runtime: ChatRuntime;
  resources: Resources;
  readResources(): Resources;
  registry?: Registry;
  hooks?: Hooks;
  ext: ExtHost;
  mcp?: McpManager;
  /** Warnings from loading the models, resources, settings, extensions and MCP config, in that order. */
  warnings: string[];
}

/** The assembled session; `BuiltSession` avoids confusion with src/sessions/ (run storage). */
export type BuiltSession = Session;

/**
 * Builds a chat session: resources, permissions, hooks, extensions and MCP servers, then the runtime. The MCP
 * servers start connecting at once; the first message waits for them. `reserved` are command names extensions
 * may not take.
 */
export async function buildSession(o: SessionSetup, asker: Asker, reserved: string[] = []): Promise<Session> {
  // Tests with a fake model use only the local provider (ChatRuntime's default for makeLLM).
  const registry = o.makeLLM ? undefined : loadRegistry(o.env, o.root);
  const readResources = () => loadResources({ env: o.env, root: o.root, includeGlobal: o.includeGlobal, flags: o.resourceFlags });
  const resources = readResources();
  const packages = resources.packages ?? [];
  // Hooks and extensions are loaded before the runtime; their notes reach the transcript through it.
  const trusted = isTrusted(o.env, o.root);
  const parmanuHome = settingsHome(o.env);
  const extWarnings: string[] = [];
  // Permissions come from the same settings files as hooks. An untrusted project's files still count, but only for
  // deny and ask rules: a repo must not be able to allow itself tools.
  const claudeDir = o.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const settingsFiles = hookFiles({ root: o.root, claudeDir, parmanuHome, trusted: true, includeGlobal: o.includeGlobal });
  const trustedFiles = new Set(hookFiles({ root: o.root, claudeDir, parmanuHome, trusted, includeGlobal: o.includeGlobal }));
  const permissions = new Permissions(
    readPermissions(settingsFiles, settingsFiles.filter((f) => !trustedFiles.has(f))),
    o.root,
    o.permissionMode,
  );
  for (const r of o.allowedTools ?? []) permissions.add('allow', r);
  for (const r of o.disallowedTools ?? []) permissions.add('deny', r);
  extWarnings.push(...permissions.warnings());
  const unfiredHooks: UnfiredHooks[] = [];
  const hooks: Hooks | undefined = o.noHooks
    ? undefined
    : new Hooks(
        readHooks(
          [
            ...trustedFiles,
            ...packages.flatMap((p) => p.hooks),
          ],
          (w) => extWarnings.push(w),
          (u) => unfiredHooks.push(u),
        ),
        o.root,
        () => runtime.state().runId,
        (t) => runtime.notice(t, 'yellow'),
        unfiredHooks,
      );
  const ext = new ExtHost({
    cwd: o.root,
    note: (t, tone) => runtime.notice(t, tone),
    send: (t) => runtime.followUp(t),
    reserved,
  });
  const extFiles = discoverExtensions({
    root: o.root,
    parmanuHome,
    trusted: trusted && !o.noExtensions,
    includeGlobal: o.includeGlobal && !o.noExtensions,
    extra: o.extensions,
    ...(o.noExtensions ? {} : { packages: packages.flatMap((p) => p.extensions) }),
  });
  for (const f of extFiles) await ext.load(f);
  // MCP servers connect in the background; the first message waits for them (ChatRuntime.build).
  const mcpCfg = readMcpConfig({
    root: o.root,
    parmanuHome,
    trusted: trusted && !o.strictMcp,
    includeGlobal: o.includeGlobal && !o.strictMcp,
    extra: o.mcpConfig ?? [],
    env: o.env,
  });
  extWarnings.push(...mcpCfg.warnings);
  const extraMcp = o.extraMcpServers ?? [];
  for (const s of extraMcp) {
    if (mcpCfg.servers.some((x) => x.name === s.name)) throw new Error(`MCP server "${s.name}" is already configured; a session server may not shadow it`);
  }
  const mcpServers = [...mcpCfg.servers, ...extraMcp];
  const ms = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
  const mcp = mcpServers.length
    ? new McpManager(mcpServers, {
        root: o.root,
        timeoutMs: ms(o.env.ANU_MCP_TIMEOUT, 30_000),
        toolTimeoutMs: ms(o.env.ANU_MCP_TOOL_TIMEOUT, 600_000),
        lazy: o.env.ANU_MCP_LAZY === '1',
      })
    : undefined;
  const runtime: ChatRuntime = new ChatRuntime({
    root: o.root,
    env: o.env,
    model: o.model,
    baseUrl: o.baseUrl,
    apiKey: o.apiKey,
    asker,
    includeGlobal: o.includeGlobal,
    wallMs: o.wallMs,
    makeLLM: o.makeLLM,
    runsDir: o.runsDir,
    runId: o.runId,
    registry,
    thinking: o.thinking,
    resources,
    permissions,
    ...(hooks && !hooks.empty ? { hooks } : {}),
    ...(ext.empty ? {} : { ext }),
    ...(mcp ? { mcp } : {}),
  });
  void mcp?.start().then(() => {
    for (const s of mcp.servers()) if (s.status === 'failed') runtime.notice(`MCP server ${s.name} failed: ${s.error}. /mcp reconnect ${s.name} tries again.`, 'yellow');
  });
  return {
    runtime,
    resources,
    readResources,
    ...(registry ? { registry } : {}),
    ...(hooks ? { hooks } : {}),
    ext,
    ...(mcp ? { mcp } : {}),
    warnings: [...(registry?.warnings ?? []), ...resources.warnings, ...extWarnings, ...ext.warnings],
  };
}
