// The command line, described once: parseArgs reads OPTIONS, and docs/cli.md is written from OPTION_DOCS and
// COMMANDS (bun run docs:cli). OPTION_DOCS is typed by OPTIONS' keys, so a new flag without a description does not
// compile, and tests/cli-reference.test.ts fails when docs/cli.md is behind.

export const OPTIONS = {
  loose: { type: 'boolean' },
  agent: { type: 'boolean' },
  headless: { type: 'boolean' },
  json: { type: 'boolean' },
  model: { type: 'string' },
  'base-url': { type: 'string' },
  thinking: { type: 'string' },
  'list-models': { type: 'boolean' },
  'no-context-files': { type: 'boolean' },
  extension: { type: 'string', short: 'e', multiple: true },
  'no-extensions': { type: 'boolean' },
  'no-hooks': { type: 'boolean' },
  'mcp-config': { type: 'string', multiple: true },
  'strict-mcp-config': { type: 'boolean' },
  'output-format': { type: 'string' },
  'include-partial-messages': { type: 'boolean' },
  allowedTools: { type: 'string', multiple: true },
  'allowed-tools': { type: 'string', multiple: true },
  disallowedTools: { type: 'string', multiple: true },
  'disallowed-tools': { type: 'string', multiple: true },
  mode: { type: 'string' },
  'permission-mode': { type: 'string' },
  'system-prompt': { type: 'string' },
  'append-system-prompt': { type: 'string' },
  'wall-min': { type: 'string' },
  'no-global': { type: 'boolean' },
  'task-file': { type: 'string' },
  print: { type: 'boolean', short: 'p' },
  version: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
  continue: { type: 'boolean', short: 'c' },
  resume: { type: 'boolean', short: 'r' },
  session: { type: 'string' },
  fork: { type: 'string' },
  'no-session': { type: 'boolean' },
  name: { type: 'string' },
  'session-dir': { type: 'string' },
  sync: { type: 'boolean' },
  days: { type: 'string' },
  'dry-run': { type: 'boolean' },
  yes: { type: 'boolean' },
  html: { type: 'boolean' },
  jsonl: { type: 'boolean' },
  md: { type: 'boolean' },
  output: { type: 'string', short: 'o' },
} as const;

export type OptionName = keyof typeof OPTIONS;

/** Where a flag belongs, for the reference's sections. */
export type OptionGroup = 'chat' | 'print' | 'session' | 'run' | 'other';

export interface OptionDoc {
  group: OptionGroup;
  /** The value's placeholder, for string flags: `<id>`. */
  arg?: string;
  help: string;
  /** Another spelling of the same flag. */
  aliasOf?: OptionName;
}

export const OPTION_DOCS: Record<OptionName, OptionDoc> = {
  model: { group: 'chat', arg: '<id>', help: 'the model to use (setting `model`, variable `ANU_MODEL`)' },
  'base-url': { group: 'chat', arg: '<url>', help: 'the OpenAI-compatible server, default `http://localhost:8080/v1`' },
  thinking: { group: 'chat', arg: '<level>', help: 'how hard the model thinks: off, minimal, low, medium (default), high, xhigh, max' },
  'list-models': { group: 'other', help: "list the models you can pick (the server's, models.json's, the providers'), filtered by an optional query" },
  'no-context-files': { group: 'chat', help: "don't read AGENTS.md or CLAUDE.md into the system prompt" },
  'system-prompt': { group: 'chat', arg: '<text|file>', help: 'replace the system prompt' },
  'append-system-prompt': { group: 'chat', arg: '<text|file>', help: 'add to the end of the system prompt' },
  extension: { group: 'chat', arg: '<file>', help: 'load an extension file for this session; repeat for more' },
  'no-extensions': { group: 'chat', help: 'load no extensions, package extensions included' },
  'no-hooks': { group: 'chat', help: 'run no Claude Code hooks, package hooks included' },
  'mcp-config': { group: 'chat', arg: '<file>', help: 'MCP servers from this file, besides `.mcp.json`, `.anu/mcp.json` and `~/.anu/mcp.json`; repeat for more' },
  'strict-mcp-config': { group: 'chat', help: 'use only the servers from `--mcp-config`' },
  'permission-mode': { group: 'chat', arg: '<mode>', help: 'when the chat asks before a tool runs: auto, default, acceptEdits, plan or bypassPermissions' },
  allowedTools: { group: 'chat', arg: '<rules>', help: 'allow rules for this session, such as `"Bash(git *)"`; repeat for more' },
  'allowed-tools': { group: 'chat', arg: '<rules>', help: 'the same as `--allowedTools`', aliasOf: 'allowedTools' },
  disallowedTools: { group: 'chat', arg: '<rules>', help: 'deny rules for this session; repeat for more' },
  'disallowed-tools': { group: 'chat', arg: '<rules>', help: 'the same as `--disallowedTools`', aliasOf: 'disallowedTools' },
  mode: { group: 'print', arg: 'rpc', help: 'a chat session driven by JSON lines on stdin and stdout' },
  print: { group: 'print', help: 'one message or task without the chat screen, then exit' },
  'output-format': { group: 'print', arg: '<format>', help: "with `-p`, a chat message's output: text, json or stream-json" },
  'include-partial-messages': { group: 'print', help: 'with `--output-format stream-json`, also stream the text as it arrives' },
  continue: { group: 'session', help: 'continue the newest session in this folder' },
  resume: { group: 'session', help: 'pick a session to open' },
  session: { group: 'session', arg: '<id>', help: 'open this session' },
  fork: { group: 'session', arg: '<id>', help: 'copy this session and continue the copy' },
  'no-session': { group: 'session', help: "don't save this session" },
  name: { group: 'session', arg: '<name>', help: 'name the session' },
  'session-dir': { group: 'session', arg: '<dir>', help: 'keep sessions here instead of `.anu/runs`' },
  agent: { group: 'run', help: 'one append-only conversation, with a registered check, compaction and resume' },
  loose: { group: 'run', help: "one free loop with every tool, instead of the foreman's phases" },
  headless: { group: 'run', help: "nobody to ask: the agent takes its own default and notes it (also when stdout isn't a terminal)" },
  json: { group: 'run', help: 'print the result as JSON' },
  'wall-min': { group: 'run', arg: '<n>', help: 'stop after this many minutes (default 30)' },
  'no-global': { group: 'run', help: "don't load skills and packages from `~/.anu`" },
  'task-file': { group: 'run', arg: '<path>', help: 'read the task from a file' },
  sync: { group: 'other', help: 'with `anu models`, refresh the offline model catalog from models.dev (never automatic)' },
  days: { group: 'other', arg: '<n>', help: 'with `anu gc`, only sessions untouched for at least this many days (default 30); with `anu stats`, only sessions updated within this many days (default 7)' },
  'dry-run': { group: 'other', help: 'with `anu gc`, only report what would be recycled (the default)' },
  yes: { group: 'other', help: 'with `anu gc`, move the old sessions to the recycle bin' },
  html: { group: 'other', help: 'with `anu export`, write a web page' },
  jsonl: { group: 'other', help: 'with `anu export`, write a JSONL export' },
  md: { group: 'other', help: 'with `anu export`, write a Markdown export' },
  output: { group: 'other', arg: '<file>', help: 'with `anu export`, the file to write' },
  version: { group: 'other', help: 'print the version' },
  help: { group: 'other', help: 'print the usage' },
};

/** The subcommands, as [usage, what it does]. */
export const COMMANDS: [string, string][] = [
  ['parmanu ["<first message>"]', 'the chat, in a terminal (`anu` starts it too)'],
  ['anu -p "<task>"', 'one headless agent run with your settings, then exit'],
  ['anu --mode rpc', 'a chat session driven by JSON lines on stdin and stdout'],
  ['anu acp', 'an Agent Client Protocol (ACP) agent over stdio, for editors like Zed'],
  ['anu run [options] "<task>"', 'one agent run on a task; `--agent` for the append-only conversation'],
  ['anu resume [run-id]', 'continue an interrupted `--agent` run (the latest by default)'],
  ['anu ledger [run-id]', 'what a run did, step by step'],
  ['anu config', 'the settings in effect, and the files they came from'],
  ['anu config set [--project] <key> <value>', 'set `model`, `baseUrl` or `env.NAME`, globally or for this project'],
  ['anu trust', "read this repo's `.anu` models, skills, prompts, packages and system prompt from now on"],
  ['anu docs [topic]', "read parmanu's documentation in the terminal"],
  ['anu install <source> [-l]', 'install a package or Claude Code plugin: a path, `npm:<name>`, a git repo, or `plugin@marketplace`'],
  ['anu remove <name>', 'remove a package'],
  ['anu update [name]', 'update one package, or all of them'],
  ['anu list', 'the installed packages'],
  ['anu marketplace add <source> | list | update [name] | remove <name>', 'Claude Code plugin marketplaces'],
  ['anu learn [show | approve <name> | reject <name>]', "skills learned from past sessions' ledgers, for you to approve"],
  ['anu export <id|dir> [--html | --jsonl | --md] [-o <file>]', 'save a session as a web page, a JSONL export or Markdown'],
  ['anu import <file>', 'import a JSONL export into this repo'],
  ['anu gc [--days <n>] [--dry-run | --yes]', 'recycle sessions untouched for at least n days (default 30); dry run unless --yes'],
  ['anu stats [--days <n>]', "token use, compactions and outcomes of this machine's own sessions (default: last 7 days)"],
  ['anu models --sync', 'refresh the offline model catalog from models.dev into ~/.anu/catalog.json'],
  ['anu libindex <command>', "index the libraries a project uses, so the model looks up real APIs (see `anu libindex --help`)"],
  ['anu eval <command>', 'run the benchmarks (see the eval docs)'],
];

const GROUPS: [OptionGroup, string][] = [
  ['chat', 'The chat'],
  ['print', 'Without the chat screen'],
  ['session', 'Sessions'],
  ['run', 'Agent runs (`anu run`)'],
  ['other', 'Other'],
];

const flag = (name: OptionName): string => {
  const o = OPTIONS[name] as { short?: string };
  const d = OPTION_DOCS[name];
  const long = `--${name}${d.arg ? ` ${d.arg}` : ''}`;
  return o.short ? `-${o.short}, ${long}` : long;
};

const cell = (s: string) => s.replace(/\|/g, '\\|');

/** docs/cli.md, from COMMANDS and OPTION_DOCS. */
export function cliReference(): string {
  const out = [
    '# Command line',
    '',
    "Every command and flag of `anu` (and `parmanu`, the same program). `anu --help` prints the short form. This page is written from `src/cli-options.ts` by `bun run docs:cli`.",
    '',
    '## Commands',
    '',
    '| Command | What it does |',
    '|---|---|',
    ...COMMANDS.map(([u, h]) => `| \`${cell(u)}\` | ${cell(h)} |`),
  ];
  for (const [g, title] of GROUPS) {
    const names = (Object.keys(OPTION_DOCS) as OptionName[]).filter((n) => OPTION_DOCS[n].group === g);
    out.push('', `## ${title}`, '', '| Flag | What it does |', '|---|---|');
    for (const n of names) out.push(`| \`${cell(flag(n))}\` | ${cell(OPTION_DOCS[n].help)} |`);
  }
  out.push('', 'Settings and environment variables are on the [settings page](settings.md).', '');
  return out.join('\n');
}
