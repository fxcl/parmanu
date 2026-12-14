# Chat commands: rewind, memory, context and more

Small commands for working in the chat. `/help` lists them all.

## Rewind

`/rewind` (or Esc twice on an empty editor) picks an earlier message, shows what putting the files back would change,
and asks what to undo:

- **Code and conversation**: the files go back to how they were before that message, and the conversation goes back
  to just before it. The message comes back in the editor to edit and send again.
- **Conversation only**: the files stay as they are.
- **Code only**: the files go back; the conversation is unchanged.

In a git repository a file checkpoint is taken before each message you send and again when its turn ends. Putting the
files back undoes that turn's own changes line by line: what you or a later message changed in those files since
stays, and so do files made since. The dialog lists the files and the lines first. A file changed since on the same
lines is left alone and named; you can still put it back as it was before the message, and a copy of what was there
is kept under `checkpoints/` in the run directory. Nothing is written when a path is in the way (a directory where a
file was, a symbolic link). The next message tells the model that the files were put back. A message whose turn ended
without a checkpoint puts the whole tree back as it was before it, as before. `/checkpoint` is the same command, and
`/tree` offers the same for any message.

## Memory

A one-line message that starts with `# ` (a hash and a space) is not sent: its text is added as a line to a memory file, which goes into the system
prompt of every later session. You pick where it goes:

| Memory  | File                                                   |
| ------- | ------------------------------------------------------ |
| project | `AGENTS.md` (or an existing `CLAUDE.md`), for the team |
| local   | `AGENTS.local.md`, only you; added to `.git/info/exclude` |
| user    | `~/.anu/AGENTS.md`, every project                    |

`/memory add <text>` does the same. `/memory` opens one of the files in `$EDITOR`. `/init` asks the model to look
around the project and write an `AGENTS.md`.

## Context, cost and doctor

- `/context` shows what fills the context window: the system prompt, the tool definitions, the stored messages, the
  request-only harness state (current check, time left and open todos), and the memory files, with a bar and the free
  space. Estimates use the same request budget as the agent; the server's last count is shown separately.
- `/cost` shows the tokens in and out of this session, and the cost when the model has a price.
- `/diff [path]` lists the files the last message changed, with added and removed lines per file (a path limits it to that file or directory); `/diff all` shows the whole session's changes since it began as one patch. A mistyped command name offers the closest command and puts the typed text back in the input box to fix; a leading space (`" /help"`) sends the text to the model literally instead of running it as a command.
- `/copy [N|code]` copies a reply to the clipboard: a local tool (`pbcopy`, `wl-copy` or `xclip`) when one works, otherwise the terminal (OSC 52, which some terminals refuse). The last reply by default, the reply N back with a number, or a code block from the last reply with `code` (picked from a list when there are several, like Ctrl+X for the last answer). Over ssh only the terminal is used.
- `/review` asks the model, read-only, to review the uncommitted changes (`git diff` and `git diff --staged`). As a built-in it shadows a prompt template of the same name.
- `/doctor` checks the install: the version, git, bash, the settings files, the model server (and whether it lists
  the model), the MCP servers and the context files.

The agent compacts the conversation before the context fills up. When the server still turns a prompt away as too
long (its window is smaller than parmanu measured, or one step outgrew it), the conversation is compacted once more
whatever the estimates say and the same turn is sent again. If it still does not fit, the run ends with an
`infra_error` that says so: give the server a larger context or set `ANU_CTX` to the size it really serves.

Each handover note is written with the previous one in front of the model, so what was learned earlier in the run
carries forward from note to note.

## Output styles

`/output-style` changes how the model answers. Built in:

- `default`: parmanu's own prompt.
- `explanatory`: adds short insights about the code and the choices made.
- `learning`: leaves small, meaningful pieces for you to write, marked `TODO(human)`.

Your own styles are markdown files in `.anu/output-styles/`, `.claude/output-styles/`, `~/.anu/output-styles/` or
`~/.claude/output-styles/`. The front matter can set `name` and `description`; the body is added to the system prompt.

```markdown
---
description: one-line answers
---
Answer in one line unless asked for more.
```

The choice is saved as `ANU_OUTPUT_STYLE` in `~/.anu/settings.json`. It applies from the next message of a new
session (or the first message of this one).

## Status line

Set `ANU_STATUS_LINE` to a shell command to replace the right side of the footer. The command gets the state as
JSON on stdin and its first line of output is shown:

```json
{"version":"0.4.8","cwd":"/repo","model":"qwen","session_id":"…","mode":"default","tokens_in":1200,"tokens_out":300,"cost_usd":0,"context_used":5000,"context_window":32768}
```

It runs again when the state changes, one run at a time, and is stopped after 2 seconds. A failing run keeps the
last line.

## Background shells

In the chat the model can start a command that keeps running, such as a dev server or a watcher:

- `bash_background {cmd}` starts it and returns an id (`bg1`, `bg2`, …) at once. It asks like `bash`, and
  `Bash(...)` permission rules match it.
- `bash_output {id}` returns the output since the last read, and whether it is still running.
- `bash_kill {id}` stops it and everything it started.

Esc does not stop background shells; leaving the chat does. `/bashes` lists them and `/bashes kill <id>` stops one.
