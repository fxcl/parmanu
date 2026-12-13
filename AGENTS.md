# AGENTS.md

## Project
`parmanu` is a coding-agent harness for small local models. It talks to OpenAI-compatible model servers and ships as the `anu` CLI. The codebase is strict TypeScript, ESM, and Bun-based; CI pins Bun 1.3.11.

## Setup and commands
Run commands from the repository root.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Run one test file with `bun test tests/agent/chat.test.ts`; test paths mirror source paths. Run the CLI from source with `bun src/cli.ts`.

```sh
bun run build          # compile dist/anu (dist/anu.exe on Windows)
bun run install-cli    # build and copy to ~/.local/bin by default
bun run docs:cli       # regenerate docs/cli.md from src/cli-options.ts
bun run site           # build the website
bun run site:serve     # serve the website locally
```

`bun.lock` is authoritative. Do not add runtime dependencies without prior agreement; the project intentionally builds its own pieces.

## Layout
- `src/cli.ts` — CLI entrypoint; `src/cli-options.ts` — option definitions and generated CLI reference.
- `src/agent/` — agent loop, prompts, tools, checkpoints, and run control.
- `src/tools/`, `src/tui/`, `src/sessions/` (run storage; `src/agent/session.ts` is the in-run message log), `src/eval/` — tool implementations, terminal UI, persistence, and evaluation harness.
- `src/docs/embedded.ts` — imports docs as text and bundles them into the executable.
- `tests/` — tests mirroring `src/`; keep new tests beside the relevant area.
- `scripts/` — build, target, and release tooling; do not change release/install scripts casually.
- `site/` — website source and tests; `packages/` — bundled extensions, skills, and scaffolding.
- `examples/extensions/` — example extensions; `docs/` — user documentation.

## Conventions and gotchas
- Match nearby TypeScript style. Avoid unrelated reformatting, renames, and cleanup-only changes.
- Comments explain why, not what. Do not add single-use abstractions or speculative options.
- Bug fixes need a test that fails without the fix; features need success and failure coverage.
- Tests use synthetic values. Never commit secrets, tokens, machine-specific paths, or personal data.
- Do not hand-edit generated files. When CLI flags change, update `src/cli-options.ts` and run `bun run docs:cli`.
- Update user docs in the same change when behavior, flags, settings, or commands change.
- Keep changes small and scoped. Features, refactors, and behavior changes need prior issue agreement.
- Commit messages use lowercase present-tense `type(scope): what changed`; sign off with `git commit -s`.
- An open session holds `<run>/session.lock` (0600, holder pid inside): a second `ChatRuntime` on the same run throws `SessionBusyError` until the first `close()`s or the holder dies (stale locks are reclaimed). Tests that reopen a run must close the previous runtime.
- Automatic git calls always pass `-c core.fsmonitor=false` (also in `complete.ts`/`restore.ts`/eval spawns and host-shell `GIT_CONFIG_PARAMETERS`): a repo's own `.git/config` must never run a hook command just because parmanu looked at the tree before trust. New automatic git spawn sites must do the same.
- Checkpoint restores refuse to write or remove inside a nested repository (a directory carrying its own `.git`): the `writeProblem` gate and `revertFiles` both check ancestors, not just the path string.
- `ANU_CALLTRACE=1` records wire requests/replies under `<run>/calltrace/` (see `src/llm/calltrace.ts`); error bodies are classified in `src/llm/errors.ts` and never quoted into error messages. A 400/422 is sanitized only on its classified kind (`image` drops pictures, `reasoning` strips carried-over reasoning), never blanket.
