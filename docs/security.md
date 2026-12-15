# Security

parmanu is a local coding-agent harness: it runs on your machine, talks to a model server you configured, and can edit
files and run commands in the project you pointed it at. This page says where the trust boundaries are, what leaves the
machine, and where the sensitive local files live, so you can decide what to run it against.

## The trust model

- **The model is untrusted input.** Everything it says — tool calls included — is treated as a request to be checked,
  never as an instruction to the harness itself. In chat, permission modes and rules decide before each tool call
  (see [Permissions](permissions.md)); `anu -p` and `anu run` run unattended and use no permissions, as before.
- **A project is untrusted until you trust it.** A project's own files — hooks, model and skill definitions, prompt
  resources, packages — are not loaded until you run `/trust` for that directory. Until then, `allow` rules and
  `defaultMode` in the project's settings are ignored (deny and ask rules still count: they can only make parmanu
  more careful) and a warning says so.
- **Automatic git calls never run a repository's hooks.** Every git command parmanu runs on its own passes
  `-c core.fsmonitor=false`, so a cloned repo's `.git/config` cannot execute a command merely because parmanu looked
  at the tree before you trusted it.
- **Undo refuses the dangerous paths.** Checkpoint restores never write or remove inside `.git` or inside a nested
  repository, never follow symbolic links at write time, and refuse a checkpoint file that does not parse as one.

## What leaves the machine

- **Model requests.** Each request goes to the model server you configured (`baseUrl`, or the local server parmanu
  probes). A request carries the system prompt, the conversation, and whatever file contents and tool outputs the
  agent has read so far — treat the endpoint as a sub-processor of everything in the session.
- **Catalog sync.** "Sync the model catalog" fetches a model-metadata JSON document: `https://models.dev/api.json`
  by default, or the URL in `ANU_MODEL_CATALOG_URL` if you set one (for example a mirror on your own network). The
  request carries only parmanu's user-agent string.
- **Servers you configure.** MCP servers from your settings, and the web/browser tools when the model calls them in
  chat (subject to permissions), talk to whatever you or the model pointed them at.
- **Nothing else.** parmanu itself sends no telemetry, no analytics, and makes no update checks.

Error bodies from a model gateway are classified locally and never quoted back into error messages shown to you or
written to a ledger; a 400/422 triggers a resend only when its classified kind names what to sanitize (drop pictures,
or strip carried-over reasoning), never a blanket resend.

## What stays local, and how sensitive it is

- **Sessions are plaintext.** A run's session log, ledger and checkpoints live under `<root>/.anu/runs/` (or the
  session directory you chose). They hold the full prompts and tool outputs the agent saw, which may include secrets
  from files the model read. Treat a session directory with the same care as the source tree, and do not share one
  casually.
- **Settings and credentials.** `~/.anu/settings.json` holds configuration; stored model credentials live in a
  `0700` directory with `0600` files. Session locks are `0600` as well.
- **Call traces are opt-in and stay out of the project.** With `ANU_CALLTRACE=1`, wire requests and replies are
  recorded under `~/.anu/trace/<run>/` (`0700`), never inside the project — a trace holds the full system prompt, so
  the model must not be able to read its own trace back.
- **Shell commands do not inherit your API keys.** The harness's own keys are always scrubbed from the environment of
  commands the agent runs, `ANU_SHELL_SCRUB` adds glob patterns (for example `*_TOKEN`) to that list, and
  `ANU_SHELL_INCLUDE_ONLY` narrows the environment to a comma-separated allow-list of names or patterns instead.

## Undo boundaries

Checkpoints capture every file changed since the base commit, at green moments, byte for byte — with two declared
limits. A file larger than 1 MiB is left out and named in the checkpoint's `skipped` list; a restore then leaves such
a file alone rather than mistaking it for a file made after the checkpoint and deleting it. So undo cannot put back
the content of a skipped file, and it will not restore over a path that has become a symlink or a nested repository
in the meantime.

## Reporting a vulnerability

Please report suspected vulnerabilities privately rather than in a public issue: use GitHub's private vulnerability
reporting on the repository, or open an issue that describes the class of problem without a working exploit and ask
for a private channel. Include the parmanu version (`anu --version`), the command line, and the smallest input that
shows the problem. Do not attach real sessions or credentials to a report; synthetic examples are enough.
