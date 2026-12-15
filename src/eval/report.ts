import { CONFIGS } from './configs';
import type { EvalResult } from './results';
import { mcnemarExact, wilson } from './stats';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function row(config: string, split: string, g: EvalResult[]): string {
  const k = g.filter((r) => r.passed).length;
  const ci = wilson(k, g.length);
  const claims = g.filter((r) => r.claimed === true);
  const anyClaims = g.some((r) => r.claimed !== null);
  const falseClaims = anyClaims ? `${claims.filter((r) => !r.passed).length}/${claims.length}` : 'n/a';
  const wall = `${Math.round(mean(g.map((r) => r.wallMs)) / 1000)}s`;
  const withTokens = g.filter((r) => r.promptTokens !== null && r.completionTokens !== null);
  const tokens = withTokens.length
    ? `${Math.round(mean(withTokens.map((r) => r.promptTokens as number)))}/${Math.round(mean(withTokens.map((r) => r.completionTokens as number)))}`
    : 'n/a';
  const inGrace = g.filter((r) => r.passed && r.late).length;
  const solved = inGrace ? `${k} (${inGrace} in grace)` : `${k}`;
  return `| ${config} | ${split} | ${g.length} | ${solved} | ${pct(k / g.length)} (${pct(ci.lo)}–${pct(ci.hi)}) | ${falseClaims} | ${wall} | ${tokens} |`;
}

function diagnostic(label: string, results: EvalResult[], key: 'llmReplies' | 'emptyReplyRetries' | 'compactions' | 'argAliases' | 'argCoercions'): string {
  const known = results.map((r) => r[key]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return `${label} ${known.length ? `${known.reduce((sum, value) => sum + value, 0)} (${known.length}/${results.length} runs)` : 'n/a'}`;
}

export function buildReport(results: EvalResult[]): string {
  const lines: string[] = ['# Aider polyglot results', ''];
  const models = [...new Set(results.map((r) => r.model))].sort();
  for (const model of models) {
    const rs = results.filter((r) => r.model === model);
    lines.push(`## ${model}`, '');
    lines.push('| config | split | n | solved | rate (95% CI) | false claims | mean wall | mean tokens in/out |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const config of CONFIGS) {
      for (const split of ['dev', 'heldout'] as const) {
        const g = rs.filter((r) => r.config === config && r.split === split);
        if (g.length) lines.push(row(config, split, g));
      }
    }
    lines.push('');
    const parmanu = new Map(rs.filter((r) => r.config === 'parmanu').map((r) => [r.exercise, r.passed]));
    for (const other of CONFIGS) {
      if (other === 'parmanu') continue;
      const pairs = rs.filter((r) => r.config === other && parmanu.has(r.exercise));
      if (!pairs.length) continue;
      const b = pairs.filter((r) => parmanu.get(r.exercise) === true && !r.passed).length;
      const c = pairs.filter((r) => parmanu.get(r.exercise) === false && r.passed).length;
      lines.push(`- parmanu vs ${other}: ${pairs.length} paired exercises, parmanu only ${b}, ${other} only ${c}, McNemar p = ${mcnemarExact(b, c).toPrecision(3)}`);
    }
    lines.push('');
    for (const config of ['parmanu', 'parmanu-loose', 'parmanu-agent'] as const) {
      for (const split of ['dev', 'heldout'] as const) {
        const diagnosticRuns = rs.filter((r) => r.config === config && r.split === split);
        if (!diagnosticRuns.length) continue;
        lines.push(`- Diagnostics (${config}, ${split}; known runs only): ${[
          diagnostic('main LLM replies', diagnosticRuns, 'llmReplies'),
          diagnostic('empty-reply retries', diagnosticRuns, 'emptyReplyRetries'),
          diagnostic('successful compactions', diagnosticRuns, 'compactions'),
          diagnostic('argument aliases', diagnosticRuns, 'argAliases'),
          diagnostic('argument coercions', diagnosticRuns, 'argCoercions'),
        ].join('; ')}.`);
      }
    }
    lines.push('');
  }
  lines.push(
    'Solved counts every pass; "in grace" are passes that ran past the wall mark into the grace minutes (`--grace-min`), so a time limit, not the model, would have failed them.',
    '',
    'False claims: runs where parmanu exited 0 (it said "done and verified") but the pristine tests failed, out of all runs where it exited 0. Only parmanu makes that claim, so the other agents show n/a.',
    '',
  );
  return lines.join('\n');
}
