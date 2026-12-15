# CONTEXT

Domain terms and module seams of parmanu, for anyone (human or agent) changing the loop, the sessions or the TUI.
User-facing documentation lives in `docs/`; this file is about what the code calls things.

## Domain glossary

- **Run**: one agent execution (`runAgent`, `resumeAgent` or `continueAgent`), from a task or a message to a finished
  or stopped result, verified or not. In a chat every message the user sends starts one. Saved under
  `.anu/runs/<run-id>/`.
- **Loop turn**: one round of the loop — a model reply plus the tool calls it made. `a.turn` counts them.
- **Message turn**: in the chat and session code, the run one user message starts. "Turn mark", `startMarkTurn()`/`closeTurnMark()`,
  `OpenTurn` and the `turn` argument of the restore functions all mean this one, counted from 0 (the interface says
  message `turn + 1`).
- **Session**: the conversation file of a run (`session.jsonl`). Append-only records; the live view is rebuilt on load.
- **Session record**: one JSONL line. `meta`/`start` seed the file, `msg` appends a message, `rebase` is a compaction
  or fresh start (kept head + where it took over, v2), `truncate` cuts the tail (a repeated reply; a dangling reply on
  resume is instead completed with error results for the calls that never answered), `usage` stores the server's token count with fingerprints of the counted prefix and the request shape
  (a mismatch makes the count stale and `tokens()` estimates instead), `state` persists loop counters. `base` is v1 and only ever loaded.
  Every message is written once; a compaction adds a small record instead of the whole array, so the file does not
  grow again with every compaction.
- **Turn mark**: a line in `turns.jsonl` for each message the user sends: its line count in the session file, its text,
  and the checkpoint taken before it. `end` names the checkpoint taken when its turn ended.
- **Checkpoint**: the changed files' content at a moment (`checkpoints/<timestamp>-<n>.json`, `n` being the message
  turn), byte for byte, taken against a git base commit. **Green**: the last one whose check passed. **End checkpoint**:
  after a message's turn (`.end.json`); it lets undo tell the
  message's own changes from later ones. **Refused**: a restore that wrote nothing because the tree is in the way;
  recorded in the ledger and told to the model.
- **Rewind/undo**: `/rewind` (and `/tree`) put files back. Three-way undo takes a message's own changes out and keeps
  later ones; adjacent changes count as conflicts and the file is left alone unless forced.
- **Harness context**: request-only state (turn, time left, context meter, check, green checkpoint, last edit status and touched files, open todos, pictures dropped after a 400/422 rejection) appended after the stored
  prefix. It is rebuilt each turn and never written into the session, so it cannot accumulate or invalidate the cache.
- **Compaction**: the conversation summarized into a handover note; the note travels in the head message under
  `# Handover note from earlier in this run`, and the next compaction carries the previous note forward. The newest
  complete turns stay verbatim after the head (a dangling reply never does), and what they do not cover is covered
  by the note alone, which the head says while naming the session file that keeps the full transcript. When the
  retained tail's cut splits a turn still in progress, the older history and that turn's early messages are
  summarized separately and joined `Current task (early messages)` in the note. A summary reply that calls a
  tool, is empty or is over-long is rejected; except on overflow, a failed summary leaves the conversation
  untouched, and an edit made while the summary runs discards the note. A recovery pass starts a fresh head
  without a note, so the notes end there.
- **Recovery policies** (small-model guards, parmanu-specific): **thrash** (whole-file rewrites that stop getting
  closer — the closest version comes back, rewrites pause), **looped episodes** (short passes with a loop note),
  **restart-smart** (a fresh start, the stalled attempt kept aside), **design switch** (a fresh-context call names a
  stuck design and new ones), **race** (from-scratch samples on spare server slots).
- **Branch/fork/clone**: going back to an earlier message copies the run (`copyRun`) up to that turn's line; the
  session file prefix replays exactly the view there.

## Module seams

- `src/llm/` — providers. `transport.ts` holds what a failed request may put in an error message: a URL without its
  secrets, a network failure in words, and a failed response's body, read to classify the failure and never quoted.
  `errors.ts` classifies overflow. Both clients (`client.ts`, `anthropic.ts`) follow the same contract;
  `tests/llm/provider-contract.test.ts` runs one suite against both.
- `src/agent/` — the loop and its policies; `agent.ts` is the public surface the rest of the code imports. `request.ts`
  assembles one model request and accounts for messages, tools, images and output reserve; `loop.ts` is the state
  machine (`looper.ts` is another thing: the looped-episode policy); `state.ts` the run state;
  `schemas.ts` the tool surface; `prompt.ts` the prompt texts, the system message assembled from them, and the
  harness's fixed words for a run; `checks.ts` the check and the tool calls of a turn; `compaction.ts` the
  summarize-and-rebase; `recovery.ts` the policies above; `facts.ts` what the harness observes; `session.ts` the
  record format and replay. The flat directory groups as: request assembly (`request.ts`, `prompt.ts`,
  `fullprompt.ts`, `schemas.ts`, `tools.ts`), loop core (`loop.ts`, `state.ts`, `session.ts`, `checks.ts`,
  `compaction.ts`, `checkpoint.ts`), recovery policies (`looper.ts`, `thrash.ts`, `restart.ts`, `design.ts`,
  `race.ts`, `callsite.ts`, `hang.ts`, `why.ts`, `ratchet.ts`, `guards.ts`, `recovery.ts`), and observation
  (`facts.ts`, `shape.ts`, `baseline.ts`, `checkgap.ts`, `testcount.ts`, `window.ts`).
- Policy switches have one owner: `policiesFromEnv(env)` in `loop.ts` is the only place the harness `ANU_*`
  switches are read, and every deps construction spreads it (`runtime/deps.ts`); the agent never reads
  `process.env` itself. Defaults differ by entry point because the chat's settings file (`config/settings.ts`
  `DEFAULT_ENV`) ships its own values:

  | Policy | `anu run`/resume (env only) | chat/`-p` (settings defaults) | Off switch |
  |---|---|---|---|
  | thrash guard | on | on | `ANU_THRASH=0` |
  | looped episodes | on | off (`ANU_LOOP=0`) | `ANU_LOOP=0` |
  | restart-smart | off | off | — (`ANU_RESTART=1` turns on) |
  | design switch | off | on (`ANU_DESIGN=1`) | — |
  | call-site hint | off | on (`ANU_CALLSITE=1`) | — |
  | hang guard | off | on (`ANU_HANG=1`) | — |
  | failure reasons | off | on (`ANU_WHY=1`) | — |
  | race | on when the project verify + a spare slot allow | off (`ANU_RACE=0`) | `ANU_RACE=0` |
  | prompt mode | `short` | `full` | set `ANU_PROMPT` |
  | progress nudge, adaptive think | off | off | — |

  When a small model misbehaves, triage in this order: kill the always-on guards (`ANU_THRASH=0`, `ANU_LOOP=0`),
  then A/B the prompt mode, then read the calltrace for the turn.
- `src/runtime/` — the chat. `chat.ts` orchestrates and writes turn marks and checkpoints; `restore-ops.ts` undoes a
  message's file changes. ACP depends on the slim `ChatRuntimeApi` interface and the event
  types in `chat-api.ts`; the TUI and the SDK's `ParmanuSession.runtime` use the `ChatRuntime` class,
  since the SDK's is a published type and callers may use more of the runtime than the wrapper covers.
  `session/build.ts` is the one place that constructs it. Undoing a message goes through three layers, bottom-up: `agent/checkpoint.ts`
  (checkpoint bytes: take, restore, damage checks — behind the agent facade) → `sessions/restore.ts` (planning:
  what undoing or restoring a turn would change, conflicts included) → `runtime/restore-ops.ts` (preview/apply
  for one message through the runtime host, ledger and UI wording). Start at the top layer for behaviour
  questions, at the middle layer for "what would change" questions.
- `src/run/types.ts` — the run types every engine shares (`RunDeps`, `RunResult`, `RunStatus`). They used to live
  in `foreman/shared.ts`, which made the chat runtime and the agent loop depend on a product mode; neutral ground
  keeps the dependency direction one-way, and every caller imports them from there directly.
- `src/modes/` — the cli's subcommand modes that need no session (`utility.ts`: config, ledger, learn, docs, trust,
  libindex; `models-cmd.ts`: --list-models, models --sync; `sessions-cmd.ts`: export, import, gc) and the shared
  `CliIO`/`RunFlags` shapes in `types.ts`. `cli.ts` parses arguments and dispatches; the session-bearing modes
  (chat, print, RPC, ACP, run) still glue through `sessionSetup` there because they share its flag handling.
- `src/sessions/` — run directories, turn marks, copies (forks), restores across a message boundary.
- `src/tui/` — the terminal interface; `width.ts`/`clean.ts` are the boundary where outside text is made safe and
  measured. Slash-command definitions (catalogue, help, /init text) live in `command-defs.ts`; execution is
  `commands.ts`. `/doctor`'s checks are not UI, so they live in `src/doctor/` and the command only formats them.
- Directory size is not a policy: one-file directories (`ask/`, `git/`, `ledger/`, `ide/`) stay, because the
  directory name is the domain noun importers already say; merging them into a support drawer would churn every
  import path for no seam gained. Judge a directory by whether its name carries meaning, not by its file count.
- `src/agent/agent.ts` is a hard facade, not a suggestion: production code under `src/` outside `src/agent/`
  imports none of its internals (`loop.ts`, `state.ts`, `session.ts`, `checkpoint.ts`, the per-policy
  `*FromEnv` factories behind `policiesFromEnv`, …) directly. `tests/agent-boundary.test.ts` fails on   a new bypass in `src/`; the test tree is exempt, since `tests/agent/` exercises internals white-box on purpose.
  The package's `./src/*` export is a deliberate escape hatch for installed consumers: it makes `parmanu/src/...`
  specifiers resolvable, and the boundary test reads them exactly like relative imports, so the facade binds
  production code here while consumers deep-import at their own risk.
  The session names are three different things:
  `src/agent/session.ts` is the session-file format (`Session`; importers outside the package alias it, as in `SessionFile`),
  `src/session/build.ts` assembles a chat session (`BuiltSession`), and `src/sessions/`
  stores run directories on disk. Likewise `loop.ts` is the state machine and `looper.ts` one policy inside it;
  the four prompt files are `prompt.ts` (texts and assembly), `fullprompt.ts` (long variant),
  `resources/prompts.ts` (user prompt resources) and `foreman/prompts.ts` (foreman-only).
- `AgentDeps` is `CoreDeps & PolicyOpts & ChatHooks` (`src/agent/state.ts`): what a run cannot do without,
  its small-model policies, and chat-only wiring. Runs and evals leave `ChatHooks` undefined.
- The model layer has a facade like the agent's: `src/models/index.ts` re-exports only the symbols production
  code outside the layer actually uses (provider auth fetches and catalog internals stay submodule-private), and production
  code outside `src/models/` imports from there only (the boundary test in `tests/agent-boundary.test.ts` fails on
  a submodule bypass; inside the layer, sibling imports stay direct). Transport stays in `src/llm/` behind the
  provider contract, which also covers the `makeClient` factory path. Project trust
  (`isTrusted`/`trustProject`) lives in `src/config/trust.ts` and is imported from there — the registry only
  consumes it, it does not re-export it.
- Tool and extension ownership: `src/tools/` defines tools; the chat (`src/runtime/chat.ts`) assembles its
  extra tools in offer order; `src/ext/` hosts hooks and extension tools at runtime; `src/packages/` installs
  and distributes packages; `src/resources/` loads skills, prompts and styles from disk. A new concept
  belongs in exactly one of them — in particular, do not grow `src/runtime/chat.ts` or `src/cli.ts` as a
  second home for it.
- Deferred on purpose: physically grouping the 31 flat files of `src/agent/` into subdirectories (and moving
  `tests/agent/` with them). The facade above makes the grouping cosmetic rather than load-bearing, so it
  waits until a change there is already touching most of the imports.

## Decisions worth keeping in mind

- Prompt text is assembled as logical sections (identity, authority, method, run context, rules, and optional practices
  plus chat replacement/append) before it is joined. File/tool/web/hook/subagent content is data, not authorization; the harness owns permissions and checks.
  Tool results may carry `isError`, which Anthropic serializes as `is_error` and OpenAI clients render explicitly.
  `ANU_PROMPT=freehand` is the minimal-guidance prompt mode (same tools and authority boundary, no method/practices
  scaffolding): an eval A/B instrument for capable models, never the default — the structured `trim_context`/editable
  transcript ideas from FreeHand stay out until an eval run on a frontier model earns them.
- The session record format v2 (2026-12) replaced whole-array `base` writes with `rebase`/`truncate` deltas so the
  file keeps every message and stays small. v1 files load as before (a dangling reply found on load is cut, as in any
  file); nothing writes `base` any more.
- Agent names allow underscores because agent files are shared with Claude Code; skill names keep the skills
  specification's stricter rule because a skill's name is its directory's.
- Hooks under Claude Code events that parmanu does not fire are skipped quietly and named by `/hooks`; a name that is
  no event at all warns (it is probably a typo).
- A classified 400/422 sanitization (pictures dropped, carried-over reasoning stripped) is pending state until the
  resend it provokes succeeds; only then is it promoted to the persisted flags and counted in the ledger. A resend
  that fails for an unrelated reason leaves the stored session exactly as it was.
- Model usage is priced when it is ledgered (`loop.ts` stores `cost` at the rates then in force), and the harness
  meter line sums those stored values; repricing the whole ledger at today's rates would rewrite history whenever
  the model changes mid-session. Records written before pricing existed have no `cost` and are the only ones
  repriced.
- Prompt size follows the measured window: `full` (system prompt plus full tool descriptions, about 7.3k tokens
  measured) is served as `long` when the slot's window is under 65536 tokens, and `freehand` is served as `short`
  at or below 32768 tokens (32768 is also `DEFAULT_WINDOW`, the fallback when a server reports no window), decided
  in `modeOf` so the system prompt and the tool schemas downgrade together. An unknown window (0) keeps the
  requested mode. The chat default stays `full` for windows that can carry it.
- Simplicity budget (from the `824d59b..HEAD` review, +14.7k/-2.6k lines): that range mostly absorbed new
  periphery rather than simplifying the core. New periphery features are frozen unless they delete equivalent
  complexity, and refactor commits are judged by net lines deleted, not added.
