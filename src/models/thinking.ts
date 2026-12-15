import { DEFAULT_THINK, thinkFromEnv } from '../agent/agent';
import type { ChatRequest, ChatResult, LLM, Message } from '../llm/types';
import type { ModelDef } from './registry';

export const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Level = (typeof LEVELS)[number];
export type Budgets = { deep: number; routine: number };

/** medium is DEFAULT_THINK, so a chat at the default level sends exactly what `anu run` sends. */
const TABLE: Record<Level, Budgets> = {
  off: { deep: 0, routine: 0 },
  minimal: { deep: 1024, routine: 128 },
  low: { deep: 2048, routine: 256 },
  medium: DEFAULT_THINK,
  high: { deep: 8192, routine: 1024 },
  xhigh: { deep: 16384, routine: 2048 },
  max: { deep: 32768, routine: 4096 },
};

export function budgetsFor(level: Level, model?: ModelDef): Budgets {
  return model?.thinkingLevels?.[level] ?? TABLE[level];
}

export function parseLevel(s: string): Level | null {
  const l = s.trim().toLowerCase();
  return (LEVELS as readonly string[]).includes(l) ? (l as Level) : null;
}

export function nextLevel(l: Level): Level {
  return LEVELS[(LEVELS.indexOf(l) + 1) % LEVELS.length]!;
}

/** ANU_THINK="deep,routine", when set and valid, wins over the level (A/B runs keep working). */
export function thinkingFor(env: Record<string, string | undefined>, level: Level, model?: ModelDef): Budgets {
  const fromEnv = thinkFromEnv(env);
  return fromEnv !== DEFAULT_THINK ? fromEnv : budgetsFor(level, model);
}

/** Chat only: while the level is off every request asks the model not to think. */
export class LevelLLM implements LLM {
  constructor(
    readonly inner: LLM,
    private level: () => Level,
  ) {}

  /** The level only shapes outgoing requests; reasoning the inner client holds is still the inner client's to report. */
  hasCarriedReasoning(messages: Message[]): boolean {
    return this.inner.hasCarriedReasoning?.(messages) ?? false;
  }

  chat(req: ChatRequest): Promise<ChatResult> {
    if (this.level() !== 'off') return this.inner.chat(req);
    const { thinkBudget: _b, ...rest } = req;
    return this.inner.chat({ ...rest, think: false });
  }
}
