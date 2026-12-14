import { cite, muted } from './style';
import { truncate, width as widthOf } from './width';

export interface FooterState {
  cwd: string;
  model: string;
  runId?: string;
  /** Tokens in the session's context now, and the window size. */
  ctxUsed?: number;
  window?: number;
  /** Prompt and completion tokens summed over the session. */
  tokensIn: number;
  tokensOut: number;
  busy: boolean;
  /** When the running turn started (ms since epoch). */
  startedAt?: number;
  /** What the turn is doing: thinking, a tool name, … */
  phase?: string;
  /** Tokens the model has written in the running turn: counted for finished steps, estimated while one streams. */
  turnTokens?: number;
  /** The thinking level, shown as "think <level>". */
  level?: string;
  /** The session's cost so far, already formatted ("$0.00"). */
  cost?: string;
  /** The permission mode's label ("⏸ plan mode"); empty or undefined in auto. */
  mode?: string;
  /** The status line command's output (ANU_STATUS_LINE): shown instead of the built-in right side. */
  custom?: string;
}

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** 950 → "950", 12_345 → "12.3k", 2_500_000 → "2.5M". */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** 65_000 → "1m05s", 9_000 → "9s". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/**
 * One status line: a spinner, elapsed time and phase while busy; then cwd, run, context, tokens and model, two spaces apart.
 * Never wider than width: the cwd is shortened first, and when even a minimum cwd (8) does not fit, the right side gives
 * pieces up whole — cost, think level, mode, run id, context, tokens, in that order, the model last — instead of being
 * cut mid-piece. The busy left side and a custom status line (`ANU_STATUS_LINE`) are kept whenever width permits.
 */
export function renderFooter(s: FooterState, width: number, now = Date.now()): string {
  const live = s.turnTokens ? ` (${compact(s.turnTokens)} tokens)` : '';
  const left = s.busy ? `${cite(SPIN[Math.floor(now / 80) % SPIN.length]!)} ${elapsed(now - (s.startedAt ?? now))} ${s.phase ?? 'working'}${live}  ` : '';
  if (s.custom !== undefined) {
    const room = width - widthOf(left) - widthOf(s.custom) - 3;
    const cwd = room >= 8 ? `${truncate(s.cwd, room)}  ` : '';
    return truncate(left + muted(cwd) + s.custom, width);
  }
  // In display order; `drop` names the keys given up, cheapest information first, model never.
  const pieces: Array<[string, string]> = (
    [
      ['mode', s.mode ?? ''],
      ['run', s.runId ?? ''],
      ['ctx', s.ctxUsed !== undefined && s.window ? `ctx ${compact(s.ctxUsed)}/${compact(s.window)}` : ''],
      ['tok', `↑${compact(s.tokensIn)} ↓${compact(s.tokensOut)}`],
      ['model', s.model],
      ['level', s.level ? `think ${s.level}` : ''],
      ['cost', s.cost ?? ''],
    ] as Array<[string, string]>
  ).filter(([, t]) => t);
  const drop = ['cost', 'level', 'mode', 'run', 'ctx', 'tok'];
  for (let n = 0; n <= drop.length; n++) {
    const gone = new Set(drop.slice(0, n));
    const right = pieces.filter(([k]) => !gone.has(k)).map(([, t]) => t).join('  ');
    const room = width - widthOf(left) - widthOf(right) - 2;
    if (room >= 8) return truncate(left + muted(`${truncate(s.cwd, room)}  ${right}`), width);
  }
  // Not even the model alone leaves room for a cwd: keep the model, which says who is talking.
  return truncate(left + muted(pieces.filter(([k]) => k === 'model').map(([, t]) => t).join('')), width);
}
