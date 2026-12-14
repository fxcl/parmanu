# Contributing to parmanu

parmanu is maintained by one person. Every pull request costs review time, so the rules below are strict. Pull requests that don't follow them are closed without review. That's not personal: it's how a one-person project stays maintainable.

## What's welcome

- **Bug reports** with a reproduction: the command you ran, the model and server, what you expected, what happened, and `anu --version`. Run with `--json` or attach the ledger (`anu ledger <run-id>`) when it is an agent run.
- **Benchmark reproductions**: you ran `anu eval` on your hardware or model and got a different result. Open an issue with the commands and the run directory.
- **Documentation fixes**: wrong commands, broken links, typos.
- **Packages**: skills, prompts, extensions and hooks belong in your own repository as a parmanu package (`npm create parmanu-package`, see [docs/packages.md](docs/packages.md)). Packages don't need to be merged here to be used.

## What won't be merged

- Features, refactors or behaviour changes nobody agreed to in an issue first.
- Renames, reformatting, reordering imports, or "cleanups" with no functional change.
- New runtime dependencies, unless agreed in the issue first. parmanu builds its own pieces on purpose.
- Code copied or ported from other coding agents or harnesses. Their docs are fine as a feature reference, but their code is not.
- Changes to benchmark numbers, charts or claims that don't come with the runs behind them (see below).
- Generated files edited by hand. `docs/cli.md` is written by `bun run docs:cli`.
- Changes to the release, install or publishing scripts from outside contributors.

## The process

1. **Open an issue first.** Describe the problem, not just the fix. Wait for the maintainer to say yes before writing code. A typo or broken-link fix in the docs is the only exception.
2. **Fork, and branch from `main`.** Use one branch per change.
3. **Keep it small.** One change per pull request. As a guide, a pull request over about 400 changed lines (tests excluded) should be split.
4. **Test it.** A bug fix comes with a test that fails without the fix. A feature comes with tests for what it does and for how it fails.
5. **Check it locally** before you push:

   ```
   bun install
   bun run typecheck
   bun test
   ```

   All three must pass. CI runs the same on every pull request and the branch can't be merged while it's red.
6. **Update the docs** in the same pull request when behaviour, a flag, a setting or a command changes. A new flag goes in `src/cli-options.ts` with its description, then `bun run docs:cli`.
7. **Open the pull request** against `main`, link the issue (`Closes #123`), and fill in what changed and how you tested it.

## Commits

- Use the existing style, `type(scope): what changed`, in lowercase and the present tense. For example: `fix(packages): read the "parmanu" key in package.json`. The types are `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `ci` and `chore`.
- Sign off every commit (`git commit -s`). That certifies the [Developer Certificate of Origin](https://developercertificate.org/): you wrote the change, or have the right to submit it under this project's licence.
- Pull requests are squash-merged, so the title becomes the commit message. Write it in the same style.
- Keep a single commit to roughly 600 added lines or less where you can. When a change touches independent surfaces, split it into separate commits per surface rather than one combined commit, so each part can be reviewed and reverted on its own.
- A non-trivial commit needs a body that explains why, not only a title. A title that just says a big refactor or absorption happened, with no body, is not enough.
- A large commit must carry its own test evidence in the commit or pull request body: the commands run and their results, stated so the change can be assessed — and, if needed, reverted — independently of everything around it.

## Code

- TypeScript, strict. Match the code around your change.
- Comments say why, not what.
- No new abstraction for a single use. No options nobody asked for.
- Never commit secrets, API keys, tokens, machine-specific paths or personal details. Tests use made-up values.

## Benchmarks

The numbers on [parmanu.dev/benchmarks](https://parmanu.dev/benchmarks/) come from real runs. A pull request that changes the harness's behaviour in a way that could move them should say so. A pull request that changes a published number, chart or claim must include:

- the exact `anu eval` commands, model file and server settings,
- the run directories or the judged results,
- runs on both the dev split and the held-out split when it is a harness change.

Numbers are never edited by hand.

## AI-assisted contributions

Using an AI tool is fine; parmanu itself is built with them. But:

- Say so in the pull request, and say which parts.
- You must have read, run and understood every line, and be able to explain it in review.
- Pull requests that look like unreviewed generated output (invented APIs, unrelated changes, tests that test nothing) are closed.

## Security

Don't open a public issue for a vulnerability. Report it privately through **Security → Report a vulnerability** on the repository.

## Conduct

Be civil and stay on topic. The maintainer decides what is merged, and may close an issue or pull request with a short reason or none.

## Licence

parmanu is [MIT licensed](LICENSE). By contributing you agree that your contribution is released under the same licence.
