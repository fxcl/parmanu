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
- `src/tools/`, `src/tui/`, `src/session/`, `src/eval/` — tool implementations, terminal UI, persistence, and evaluation harness.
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
