<p align="center">
  <a href="https://parmanu.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://parmanu.dev/assets/logo-dark.svg">
      <img src="https://parmanu.dev/assets/logo.svg" alt="parmanu" width="300">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/parmanu"><img src="https://img.shields.io/npm/v/parmanu?color=c5302a&label=npm" alt="npm version"></a>
  <a href="https://parmanu.dev/benchmarks/"><img src="https://img.shields.io/badge/polyglot%2C%20Qwen3.5%209B-41%2F45-d9a24a" alt="Aider polyglot: Qwen3.5 9B solves 41 of 45"></a>
  <a href="https://parmanu.dev/docs/"><img src="https://img.shields.io/badge/docs-parmanu.dev-211d18" alt="docs"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-211d18" alt="MIT license"></a>
</p>

# parmanu

A coding agent for small local models. parmanu makes a 9B model plan, run your checks, and ask for help instead of guessing.
It talks to any OpenAI-compatible server (llama.cpp, LlamaForge, vLLM) and works in your project directory.

```
parmanu                         # the chat, in a terminal
parmanu "why does add() fail?"  # the chat, starting with a message
anu -p "fix the failing test in src/add.ts"   # one headless run, then exit
```

## Benchmarks

Aider polyglot, 45 exercises in six languages, graded by the benchmark's own tests in Docker. Every harness gets the same model, the same llama.cpp server and the same limits. Full method, every run and the interactive charts: [parmanu.dev/benchmarks](https://parmanu.dev/benchmarks/).

<p align="center"><img src="https://parmanu.dev/assets/bench/bench-harness.png" alt="What the harness is worth: with Qwen3.5 4B parmanu solves 23 of 45 (next best 14), with 9B 41 (next best 26), with 27B 45 (next best 43)" width="543"></p>

<p align="center"><img src="https://parmanu.dev/assets/bench/bench-languages.png" alt="Qwen3.5 9B, exercises solved per language: parmanu leads or ties in C++, Go, Java, JavaScript, Python and Rust" width="100%"></p>

<p align="center"><img src="https://parmanu.dev/assets/bench/bench-time.png" alt="Score against median time per exercise: parmanu is the highest point at each model size" width="505"></p>

The 9B's 41 is the current configuration, tuned on these 45. In the one session where all five harnesses ran back to back it scored 35. On the 180 held-out exercises it was never tuned on, the 9B solves 150 (83%) and the 27B 96%.

<p align="center"><img src="https://parmanu.dev/assets/bench/bench-heldout.png" alt="Held-out, 180 exercises never used for tuning: parmanu with Qwen3.8 27B 96%, parmanu agent with 27B 94%, parmanu with Qwen3.5 9B 83%" width="505"></p>

## Install

```
npm i -g parmanu
```

npm picks the prebuilt `anu` binary for your platform: Windows, macOS or Linux (glibc or musl), x64 or arm64.
The `anu` and `parmanu` commands both start it.

### Without npm

The install script downloads the same binary from npm and checks its checksum. It needs no Node.

```
curl -fsSL https://parmanu.dev/install.sh | sh
```

On Windows, in PowerShell:

```
irm https://parmanu.dev/install.ps1 | iex
```

Both put `anu` and `parmanu` in `~/.local/bin` (set `PARMANU_BIN_DIR` to change it, `PARMANU_VERSION` to pick a version) and say so if that folder is
not on your PATH. Read a script first if you like: they are short.

### With bun, no install

```
bunx parmanu
```

### From source

You need [bun](https://bun.sh) 1.3 or newer.

```
bun install
bun run install-cli     # builds dist/anu.exe and copies it to ~/.local/bin
```

`bun run build` only builds `dist/anu(.exe)`. If you'd rather run from source, `bun link` puts the `anu` command on your
PATH through bun.

## First run

```
anu config set model qwen3.5-9b-q8-0
anu config set baseUrl http://localhost:8080/v1
parmanu
```

If your server needs a key, set `ANU_API_KEY`, or set `ANU_LLAMAFORGE_CONFIG` to the path of a LlamaForge
`config.json`. parmanu reads the key from there and never prints it.

## Sessions

Every chat is a session in `<repo>/.anu/runs/<id>/`. `anu -c` continues the newest one, `anu -r` picks one
(type to filter, Ctrl+R rename, Del moves it to the recycle bin), `anu --session <id>` opens one by id.

In a chat:

- `/tree` lists your messages. Pick one to go back to it: parmanu opens a new session from just before that message and
  puts the message in the input box to edit and send. It can restore the files as they were then, and it can summarize
  the branch you are leaving so the model knows what was tried. You can also label messages there.
- `/fork` is the quick version of that; `/clone` copies the whole session.
- `/name <name>`, `/compact [focus]`, `/export [html|jsonl] [path]`, `/import <path>`, `/share` (a secret GitHub gist via
  `gh`, after asking).

Branches are separate sessions, so the session you left stays exactly as it was.

## Models and providers

- `/model` or **Ctrl+L** picks a model: the server's models (loaded ones marked), the ones in `~/.anu/models.json`,
  and hosted providers' as `provider/model`. `anu --list-models [query]` prints the same list.
- **Ctrl+P** / **Shift+Ctrl+P** cycle the models set with `/scoped-models <model> <model> …`.
- **Alt+T** cycles the thinking level (off, minimal, low, medium, high, xhigh, max); `--thinking <level>` sets it at
  launch. The input box border takes the level's colour; `medium` is the default and sends the same budgets as
  `anu run`. `ANU_THINK` still wins when set.
- A model picked while a turn runs takes over when the turn ends; the ledger records a `model_change`. Switching
  between local models unloads the old one first (`ANU_KEEP_LOADED=1` keeps it).
- Keys: `/login [provider]` saves one in `~/.anu/auth.json` (a literal, `$ENV_NAME`, or `!command`); `/logout
  <provider>` removes it. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`,
  `TOGETHER_API_KEY` and `GEMINI_API_KEY` work too.
- Amazon Bedrock (`"auth": "aws-sigv4"`, AWS credentials or a Bedrock API key) and Azure OpenAI with Azure AD
  (`"auth": "azure-ad"`, `az login` or a service principal) are providers in models.json. See [cloud](docs/cloud.md).
- A project's `.anu/models.json` is read only after `anu trust` in that repo.
- The footer shows the level and the session's cost (`$0.00` for local models; rates come from `cost` in models.json).
  While a turn runs it shows the time, what the model is doing (thinking, writing a file, a tool) and the tokens it
  has written so far; a file being written shows its last lines as they stream.
- Models whose models.json entry has `"input": ["text", "image"]` take pictures: **Alt+V** attaches the clipboard
  image, and `@shot.png` in a message sends that file.

## Skills and prompt templates

Skills are `skills/<name>/SKILL.md` folders in `~/.anu` or a trusted project's `.anu`; prompt templates are
`prompts/<name>.md` there. See the [quickstart](docs/quickstart.md#skills-and-prompt-templates).

## Permissions

**Shift+Tab** cycles the permission mode: `auto` (the default: tools run), `default` (asks before edits and commands),
`acceptEdits` (edits run, commands ask) and `plan` (read-only until you approve a plan). Allow, ask and deny rules in
`.claude/settings.json` and `.anu/settings.json` use Claude Code's syntax, such as `Bash(npm test *)`. `/permissions` lists
and adds them; `--permission-mode <mode>` picks the mode at launch. See [permissions](docs/permissions.md).

## Subagents and todos

The model can hand a job to a subagent (`explore` searches read-only; `general-purpose` does anything), in the
foreground or the background, and keeps a task list you see above the input box. Agent files in `.claude/agents` work
as they are. `/agents` lists them. See [agents](docs/agents.md).

## MCP servers

The chat starts the MCP servers in `.mcp.json` (Claude Code's file), `.anu/mcp.json` and `~/.anu/mcp.json`, over
stdio or streamable HTTP. Their tools join the model's tools, their prompts become `/mcp__server__prompt` commands, and
`@server:uri` reads a resource into your message. `/mcp` shows them. See [mcp](docs/mcp.md).

## Web and notebooks

In the chat, `web_fetch` reads a page as markdown and `web_search` searches with Brave, Tavily or SearXNG when a key
or URL is set (DuckDuckGo when none is); both ask first. `notebook_read` and `notebook_edit` work on Jupyter cells.
See [web](docs/web.md).

## Rewind, memory and other chat commands

`/rewind` (Esc Esc) undoes to an earlier message: the code, the conversation or both; the files that message's turn
changed go back line by line, keeping what changed since. **Ctrl+F** finds a line of the conversation and **Ctrl+R**
searches the messages you sent before. A line starting with `# `
goes to a memory file (`AGENTS.md`, `AGENTS.local.md` or `~/.anu/AGENTS.md`). `/context`, `/cost`, `/doctor`, `/init`,
`/output-style`, a `ANU_STATUS_LINE` command and background shells (`/bashes`) are there too. See [chat](docs/chat.md).

## Learned skills

`anu learn` reads the ledgers of past sessions and proposes skills from what showed up in two of them: the check
command, commands that fail and what works instead, library names that do not exist, commands you refused, and your
answers. Each lesson cites its ledger lines; nothing is used until you approve it (`anu learn approve <name>`, or
`/learn` in the chat). See [learn](docs/learn.md).

## Headless, RPC and the SDK

`anu -p --output-format json "..."` sends one message on the chat engine and prints a result object (`text` and
`stream-json` work too; `-c` continues the last session). `anu --mode rpc` is a whole session driven by JSON lines,
and `src/sdk.ts` runs one inside your program. See [headless](docs/headless.md).

## Hooks and extensions

The chat runs Claude Code hooks from `.claude/settings.json` and `.anu/settings.json`, and loads extensions
(TypeScript files that add tools, commands and event handlers) from `.anu/extensions`. See [hooks](docs/hooks.md)
and [extensions](docs/extensions.md); [examples/extensions](examples/extensions) has one to copy.

## Packages

`anu install` adds packages and Claude Code plugins (from a folder, git, npm or a marketplace) that bring skills,
prompts, extensions, themes and hooks. See [packages](docs/packages.md).

## Terminal

`ANU_TUI=inline` keeps the chat on the terminal's main screen: older lines scroll into the terminal's own
scrollback and stay there after you quit. Without it parmanu uses the alternate screen; the mouse wheel and PgUp/PgDn scroll (hold Shift to select text).

## More

- [Quickstart](docs/quickstart.md): the chat, its commands and keys.
- [Settings](docs/settings.md): settings files, every `ANU_*` variable, and the defaults.
- `anu -h`: every command.
