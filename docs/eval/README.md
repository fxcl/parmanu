# Running the Aider polyglot eval

Everything runs locally: the model on the LlamaForge router, the tests in Docker with no network.

## One-time setup

Clone the benchmark at the pinned commit, next to this repo (the path must not contain spaces):

```bash
git clone https://github.com/Aider-AI/polyglot-benchmark ../polyglot-benchmark
git -C ../polyglot-benchmark checkout 7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f
```

Build the test image (about 3 GB, 10-15 minutes the first time):

```bash
docker build -t parmanu-polyglot:1 docker/polyglot
```

Install the baselines you want to compare against:

```bash
uv tool install aider-chat
```

opencode is already installed with npm. On Windows, point the runner at its real binary, because the npm `.cmd` shim breaks multi-line prompts:

```bash
export ANU_OPENCODE_BIN="$APPDATA/npm/node_modules/opencode-ai/node_modules/opencode-windows-x64/bin/opencode.exe"
```

Tell parmanu where the router key is. parmanu reads the file itself and never prints the key:

```bash
export ANU_LLAMAFORGE_CONFIG=/path/to/LlamaForge/config.json
```

The runner reads these too:

| Variable | Meaning |
|---|---|
| `ANU_OPENCODE_BIN`, `ANU_AIDER_BIN`, `ANU_CLAUDE_BIN` | where each baseline's command is, when it is not on PATH |
| `ANU_PI_CMD` | the command that starts pi (default `pi`) |
| `ANU_ANTHROPIC_BASE_URL` | the Anthropic-compatible endpoint Claude Code talks to, for a local model behind a proxy |
| `ANU_EVAL_ANTHROPIC_API_KEY`, `ANU_EVAL_CLAUDE_OAUTH_TOKEN` | the login Claude Code runs under in an eval; the host session's login is never used, and both are removed from the environment the agent sees |
| `ANU_LIB_EXEC` | where the library index runs its extractors, when that is not where the model's shell runs (a sandbox image) |

## Running

Use one model at a time, and unload any other model on the router first. Run the dev split for each config:

```bash
anu eval polyglot --bench ../polyglot-benchmark --config anu --model qwen3.8-27b-ud-q6-k
anu eval polyglot --bench ../polyglot-benchmark --config parmanu-loose --model qwen3.8-27b-ud-q6-k
anu eval polyglot --bench ../polyglot-benchmark --config aider --model qwen3.8-27b-ud-q6-k
anu eval polyglot --bench ../polyglot-benchmark --config opencode --model qwen3.8-27b-ud-q6-k
```

Useful options:
- `--only python/two-fer,rust`: run only some exercise ids or languages.
- `--limit 3`: run at most this many exercises.
- `--split heldout`: run the 180 held-out exercises. Do this only once the dev numbers are final.
- `--wall-min 10`: minutes per exercise. The runner kills an agent one minute after this.

A run appends to `eval-results/polyglot.jsonl` and skips exercises that already have a result for that config and model, so an interrupted run resumes where it stopped. Delete lines from the file to rerun exercises. Each exercise's prompt, agent output (key redacted), repo and scoring copy are kept under `eval-work/<config>/<model>/<lang>/<exercise>/`.

## Comparing prompt changes

Request structure, budgets, tool errors and compaction continuity are checked by the synthetic tests first. For a real
A/B, run the same small dev subset before and after a prompt change, with the same model, temperature, context and
benchmark commit. Keep separate work and result paths so the runner does not skip the second run:

```sh
anu eval polyglot --bench ../polyglot-benchmark --config anu --model <model> \
  --only python/two-fer,rust --limit 3 --wall-min 5 \
  --work /tmp/parmanu-eval-before --results /tmp/parmanu-eval-before.jsonl
```

Use `-after` paths for the second run. Compare solved, false claims, prompt/completion tokens and wall time; do not run
the held-out split until the dev result is stable. If the local benchmark, Docker image or model router is unavailable,
report that the real A/B was not run rather than treating synthetic tests as a quality measurement.

## Report

```bash
anu eval report --out eval-results/report.md
```

The report has one table per model, with these columns:
- solved, with a 95% Wilson interval
- false claims, for parmanu only
- mean wall time
- mean tokens

Below the table, an exact McNemar test pairs parmanu with each other config on the same exercises. The report adds a ledger diagnostics line for each parmanu config/split group, with totals and the number of runs that had each metric; legacy results without these fields show `n/a`.

Ledger diagnostics are read from the exercise repo's `.anu/runs/<id>/ledger.jsonl`; JSONL on stdout is used only when that ledger is unavailable, so the same events are never counted twice:
- **Main LLM replies** counts `llm` ledger records: successfully returned main agent-loop replies. It does not count every physical HTTP request or compaction summary request, so it is not a count of all logical requests.
- **Empty-reply retries** counts `empty_reply_retry` events.
- **Successful compactions** counts completed `compact` events, excluding starts, failures and skipped compactions.
- **Argument aliases** and **argument coercions** count individual adjustments in `arg_coerced` events, split by `kind`.

The report sums only parmanu-series runs with a known value for each metric and shows that coverage beside the total. A missing or incomplete event stream remains unknown rather than being reported as zero. The ledger does not record compaction-summary token usage, so token totals for these runs are `n/a`.

## Fairness rules

- Every agent gets:
  - the same model, temperature 0.2 and a 32k context
  - the same prompt (aider's benchmark prompt)
  - the same test command, which runs Docker with `--network none` on a read-only mount
- Scoring copies only the solution files into a fresh copy of the exercise, so edits to tests or build files do not count.
- aider runs with `--edit-format diff --auto-test`. It gets the same test command, and fixes failures for up to 3 rounds (aider's default reflection limit).
