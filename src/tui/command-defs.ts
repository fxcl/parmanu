/** The slash-command catalogue: names, help text and /init's prompt. Execution lives in commands.ts. */

export interface Command {
  name: string;
  help: string;
  aliases?: string[];
}

export const COMMANDS: Command[] = [
  { name: 'help', help: 'commands and keys' },
  { name: 'model', help: 'switch model: /model [name] (Ctrl+L)' },
  { name: 'scoped-models', help: 'the models Ctrl+P cycles: /scoped-models <model> … | clear' },
  { name: 'login', help: 'save an API key for a provider: /login [provider]' },
  { name: 'logout', help: 'remove a saved API key: /logout <provider>' },
  { name: 'resume', help: 'continue an earlier session: /resume [run id]' },
  { name: 'new', help: 'start a new session', aliases: ['clear'] },
  { name: 'session', help: 'this session: run id, model, files' },
  { name: 'name', help: 'name this session: /name <name>' },
  { name: 'rewind', help: 'undo to an earlier message: the code, the conversation or both (Esc Esc)', aliases: ['checkpoint'] },
  { name: 'tree', help: 'go back to an earlier message, label messages' },
  { name: 'fork', help: 'a new session from before an earlier message' },
  { name: 'clone', help: 'a copy of this session to try something else' },
  { name: 'compact', help: 'compact the conversation now: /compact [focus]' },
  { name: 'export', help: 'save this session: /export [html|jsonl|md] [path]' },
  { name: 'import', help: 'open an exported session: /import <path>' },
  { name: 'share', help: 'upload this session as a secret GitHub gist' },
  { name: 'ledger', help: "this session's progress log" },
  { name: 'diff', help: 'files the last message changed: /diff [path]; /diff all shows the whole session as a patch' },
  { name: 'copy', help: 'copy a reply to the clipboard: /copy [N|code] (N counts back from the last reply)' },
  { name: 'context', help: 'what fills the context window: system prompt, tools, messages, memory files' },
  { name: 'cost', help: 'tokens and cost of this session' },
  { name: 'doctor', help: 'check the install, git, bash, settings, the model server and MCP' },
  { name: 'init', help: 'ask the model to write an AGENTS.md for this project' },
  { name: 'review', help: 'ask the model to review the uncommitted changes, read-only' },
  { name: 'learn', help: 'skills learned from past sessions: show, approve or reject them' },
  { name: 'bashes', help: 'the shells the model left running; /bashes kill <id> stops one' },
  { name: 'output-style', help: 'how the model answers: default, explanatory, learning or your own; /output-style [name]' },
  { name: 'settings', help: 'show settings; /settings set <key> <value>' },
  { name: 'trust', help: "trust this project: load its .anu models, skills, prompts and system prompt" },
  { name: 'memory', help: 'open a memory file (AGENTS.md…); /memory add <text>, or start a message with #' },
  { name: 'hooks', help: 'the hook commands this chat loaded, the ones it skips, and the extensions' },
  { name: 'agents', help: 'the subagents the model can start, and the ones running; /agents stop <id>' },
  { name: 'mcp', help: 'the MCP servers; /mcp tools [server]; /mcp reconnect <server>' },
  { name: 'permissions', help: 'the mode and rules; /permissions allow|ask|deny <rule>; /permissions mode <mode>' },
  { name: 'reload', help: 'read keybindings, theme, skills, prompts and system prompt again' },
  { name: 'quit', help: 'leave parmanu', aliases: ['exit'] },
];

export const HELP = [
  'Commands:',
  ...COMMANDS.map((c) => `  /${c.name}${c.aliases ? ` (/${c.aliases.join(', /')})` : ''}  ${c.help}`),
  '',
  'Keys:',
  '  Enter send; Shift+Enter or \\ then Enter for a new line; ↑↓ history',
  '  Esc or Ctrl+C stop the running turn; Ctrl+C on an empty box twice, or Ctrl+D, quits',
  '  Esc Esc on an empty box: /rewind',
  '  Tab complete (/commands, @files, paths); Ctrl+O show thinking and tool output',
  '  Ctrl+L pick a model; Ctrl+P / Shift+Ctrl+P cycle the scoped models; Shift+Tab permission mode; Alt+T thinking level',
  '  Turn running: Enter steers it, Alt+Enter sends after it ends; Esc stops, queued text comes back',
  '  Ctrl+G edit the message in $VISUAL/$EDITOR; Ctrl+X copy the last answer',
  '  Ctrl+F find a line of the conversation; Ctrl+R search the messages sent before',
  '  Alt+V attach the clipboard image; @file.png sends a picture (models with image input)',
  '  !cmd run a command, its output goes with your next message; !!cmd only shows it',
  '  # text remembers a line in AGENTS.md (project, local or user)',
  '  Change keys in ~/.anu/keybindings.json, then /reload',
  '  PgUp/PgDn or Shift+↑↓ scroll',
].join('\n');

/** /init's message: the model reads the repository and writes AGENTS.md. */
export const INIT_PROMPT = [
  'Look through this repository and write an AGENTS.md at its root for coding agents that work here.',
  'Cover what the project is, the exact commands to build, run and test it, the layout of the main directories,',
  'and the conventions a newcomer would get wrong. Keep it under 60 lines.',
  'If AGENTS.md or CLAUDE.md already exists, improve that file instead of starting over, and keep what is still true.',
].join(' ');

/** /review's message: a read-only pass over what is not committed yet. */
export const REVIEW_PROMPT = [
  'Review the uncommitted changes in this repository: `git diff` and `git diff --staged`, plus any untracked files that belong with them.',
  'Read-only: do not edit, create or delete any file, and do not run anything that changes state.',
  'Report bugs, risks and missing tests, most important first, each finding with its file and line and the concrete failure it could cause.',
  'If there are no uncommitted changes, say so in one line. Keep it under 40 lines.',
].join(' ');
