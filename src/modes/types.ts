import type { Asker } from '../ask/asker';
import type { Profile } from '../llm/profiles';
import type { LLM } from '../llm/types';
import type { Terminal } from '../tui/terminal';

/**
 * The io and flag shapes every cli mode shares. Modes import them from here; cli.ts re-exports
 * them so existing importers (eval, packages, tests) keep working.
 */

export interface CliIO {
  out(s: string): void;
  err(s: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  isTTY: boolean;
  /** Tests inject a fake model here. */
  makeLLM?(profile: Profile, baseUrl: string, apiKey: string | undefined): LLM;
  asker?: Asker;
  /** Tests pass a fake terminal for the chat. */
  terminal?: Terminal;
  /** Tests pass the lines --mode rpc reads; otherwise stdin. */
  lines?: AsyncIterable<string>;
}

export interface RunFlags {
  loose?: boolean;
  agent?: boolean;
  headless?: boolean;
  json?: boolean;
  model?: string;
  'base-url'?: string;
  'wall-min'?: string;
  'no-global'?: boolean;
  'task-file'?: string;
  continue?: boolean;
  resume?: boolean;
  session?: string;
  fork?: string;
  'no-session'?: boolean;
  name?: string;
  'session-dir'?: string;
  sync?: boolean;
  days?: string;
  'dry-run'?: boolean;
  yes?: boolean;
  html?: boolean;
  jsonl?: boolean;
  output?: string;
  thinking?: string;
  'list-models'?: boolean;
  'no-context-files'?: boolean;
  extension?: string[];
  'no-extensions'?: boolean;
  'no-hooks'?: boolean;
  'mcp-config'?: string[];
  'strict-mcp-config'?: boolean;
  'output-format'?: string;
  'include-partial-messages'?: boolean;
  allowedTools?: string[];
  'allowed-tools'?: string[];
  disallowedTools?: string[];
  'disallowed-tools'?: string[];
  mode?: string;
  'permission-mode'?: string;
  'system-prompt'?: string;
  'append-system-prompt'?: string;
}
