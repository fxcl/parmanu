import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../llm/key';
import { type AgentRun, agentCommand, type Config, readOutcome, writeAgentFiles } from './configs';
import { buildPrompt, type Exercise, listExercises } from './exercise';
import { prepareExercise } from './prepare';
import { type ProcResult, runProcess } from './proc';
import { appendResult, type EvalResult, readResults, resultKey } from './results';
import { type Score, scoreExercise } from './score';
import { devIds, pickSplit, type Split } from './split';

type Env = Record<string, string | undefined>;

export interface PolyglotOptions {
  bench: string;
  config: Config;
  model: string;
  baseUrl: string;
  apiKey: string | undefined;
  split: Split | 'all';
  /** Exercise ids ("python/two-fer") or languages ("rust"). */
  only?: string[];
  limit?: number;
  work: string;
  results: string;
  image: string;
  wallMin: number;
  /** Extra minutes past the wall mark before the agent is killed; a run that uses them is recorded as `late`. */
  graceMin?: number;
  env: Env;
  log(line: string): void;
}

export interface PolyglotDeps {
  runAgent(argv: string[], opts: { cwd: string; env: Env; timeoutMs: number }): Promise<ProcResult>;
  score(ex: Exercise, workDir: string, scoreDir: string, image: string): Promise<Score>;
  parmanuCommit(): string;
  benchCommit(bench: string): string;
  /** Restores Docker and the scoring image if an agent broke them (`docker system prune`, `wsl --shutdown`); true when it had to. */
  ensureImage?(image: string): boolean;
}

const gitHead = (cwd: string) => Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'], { cwd }).stdout.toString().trim() || 'unknown';

const dockerUp = () => Bun.spawnSync(['docker', 'info'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;

/** Brings Docker back if an agent stopped it (`wsl --shutdown`), then rebuilds the image if it was deleted. True when either was needed. */
function ensureDockerImage(image: string): boolean {
  let restored = false;
  if (!dockerUp()) {
    Bun.spawnSync(['docker', 'desktop', 'restart'], { stdout: 'ignore', stderr: 'ignore' });
    for (let i = 0; i < 36 && !dockerUp(); i++) Bun.sleepSync(5_000);
    if (!dockerUp()) throw new Error('Docker is not answering and restarting Docker Desktop did not bring it back');
    restored = true;
  }
  if (Bun.spawnSync(['docker', 'image', 'inspect', image], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0) return restored;
  const ctx = join(import.meta.dir, '..', '..', 'docker', 'polyglot');
  const b = Bun.spawnSync(['docker', 'build', '-t', image, ctx], { stdout: 'ignore', stderr: 'pipe' });
  if (b.exitCode !== 0) throw new Error(`scoring image ${image} is missing and rebuilding it failed: ${b.stderr.toString().slice(-500)}`);
  return true;
}

export const defaultDeps: PolyglotDeps = {
  runAgent: (argv, o) => runProcess(argv, o),
  score: (ex, workDir, scoreDir, image) => scoreExercise(ex, workDir, scoreDir, { image }),
  parmanuCommit: () => gitHead(join(import.meta.dir, '..', '..')),
  benchCommit: (bench) => gitHead(bench),
  ensureImage: ensureDockerImage,
};

export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');

function readRunLedger(repo: string): string | undefined {
  const runsDir = join(repo, '.anu', 'runs');
  if (!existsSync(runsDir)) return undefined;
  const ledgers = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(runsDir, entry.name, 'ledger.jsonl'))
    .filter(existsSync);
  if (ledgers.length !== 1) return undefined;
  try {
    return readFileSync(ledgers[0], 'utf8');
  } catch {
    return undefined;
  }
}

export async function runPolyglot(o: PolyglotOptions, deps: PolyglotDeps = defaultDeps): Promise<EvalResult[]> {
  const all = listExercises(o.bench);
  const dev = devIds(all);
  let todo = pickSplit(all, o.split);
  if (o.only?.length) {
    const only = o.only;
    todo = todo.filter((e) => only.includes(e.id) || only.includes(e.lang));
  }
  const done = new Set(readResults(o.results).map(resultKey));
  todo = todo.filter((e) => !done.has(resultKey({ config: o.config, model: o.model, exercise: e.id })));
  if (o.limit !== undefined) todo = todo.slice(0, o.limit);

  const parmanuCommit = deps.parmanuCommit();
  const benchCommit = deps.benchCommit(o.bench);
  const out: EvalResult[] = [];
  for (const [i, ex] of todo.entries()) {
    const runDir = join(o.work, o.config, safeName(o.model), ex.lang, ex.name);
    deps.ensureImage?.(o.image);
    const prepared = prepareExercise(ex, join(runDir, 'repo'), o.image);
    const budgetMin = o.wallMin + (o.graceMin ?? 0);
    const run: AgentRun = {
      config: o.config,
      model: o.model,
      baseUrl: o.baseUrl,
      apiKey: o.apiKey,
      repo: prepared.dir,
      runDir,
      promptFile: join(runDir, 'prompt.md'),
      prompt: buildPrompt(ex),
      verify: prepared.verify,
      files: ex.solution,
      wallMin: budgetMin,
      env: o.env,
      image: o.image,
    };
    writeAgentFiles(run);
    const cmd = agentCommand(run);
    const startedAt = new Date().toISOString();
    const agent = await deps.runAgent(cmd.argv, { cwd: prepared.dir, env: cmd.env, timeoutMs: (budgetMin + 1) * 60_000 });
    writeFileSync(join(runDir, 'agent.out'), redact(`${agent.stdout}\n--- stderr ---\n${agent.stderr}`, o.apiKey));
    const parmanu = o.config === 'parmanu' || o.config === 'parmanu-loose' || o.config === 'parmanu-agent';
    const outcome = readOutcome(o.config, agent.stdout, agent.timedOut ? null : agent.code, parmanu ? readRunLedger(prepared.dir) : undefined);
    const imageLost = deps.ensureImage?.(o.image) ?? false;
    const late = (o.graceMin ?? 0) > 0 && agent.ms > o.wallMin * 60_000;
    const score = await deps.score(ex, prepared.dir, join(runDir, 'score'), o.image);
    const r: EvalResult = {
      config: o.config,
      model: o.model,
      exercise: ex.id,
      lang: ex.lang,
      split: dev.has(ex.id) ? 'dev' : 'heldout',
      parmanuCommit,
      benchCommit,
      startedAt,
      wallMs: agent.ms,
      agentExit: agent.code,
      agentTimedOut: agent.timedOut,
      claimed: outcome.claimed,
      passed: score.passed,
      testExit: score.testExit,
      testTimedOut: score.testTimedOut,
      promptTokens: outcome.promptTokens,
      completionTokens: outcome.completionTokens,
      asks: outcome.asks,
      falseClaimsCaught: outcome.falseClaimsCaught,
      parseFailures: outcome.parseFailures,
      llmReplies: outcome.llmReplies,
      emptyReplyRetries: outcome.emptyReplyRetries,
      compactions: outcome.compactions,
      argAliases: outcome.argAliases,
      argCoercions: outcome.argCoercions,
      testTail: score.testTail,
      ...(imageLost ? { imageLost: true } : {}),
      ...(late ? { late: true } : {}),
    };
    appendResult(o.results, r);
    out.push(r);
    const falseClaim = r.claimed === true && !r.passed ? ' (false claim)' : '';
    o.log(`[${i + 1}/${todo.length}] ${ex.id}: ${r.passed ? 'PASS' : 'fail'}${late ? ` (in grace, past ${o.wallMin} min)` : ''}${falseClaim} ${Math.round(agent.ms / 1000)}s${imageLost ? ' (the agent broke Docker or deleted the scoring image; restored before scoring)' : ''}`);
  }
  return out;
}
