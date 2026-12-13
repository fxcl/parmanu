import { estTokens } from '../capsule/trim';
import type { SkillRef } from '../context/files';

export const BUDGETS = { rules: 1000, skills: 300, task: 1200, digest: 600, item: 500 } as const;

export const CORE_RULES = `You are parmanu, a careful coding agent working inside a git repository.
- Call exactly one tool per reply.
- Read a file before you edit it, and copy the old text exactly when you use edit.
- Never claim anything you did not check. Every claim you make is checked against git and real test runs.
- If something is unclear or you are stuck, use ask_user instead of guessing.
- Do not change, skip or delete tests unless the task asks you to.`;

export interface BriefInput {
  phase: string;
  phaseRules: string;
  rulesText: string;
  skills: SkillRef[];
  task: string;
  verifyCmd?: string | null;
  digest?: string;
  item?: string;
  workingSet?: string;
}

export function clipTokens(text: string, maxTokens: number): string {
  return estTokens(text) <= maxTokens ? text : `${text.slice(0, maxTokens * 4)}\n[... clipped]`;
}

export function skillIndex(skills: SkillRef[]): string {
  return clipTokens(skills.filter((s) => !s.disableModelInvocation).map((s) => `- ${s.name}: ${s.description}`).join('\n'), BUDGETS.skills);
}

export function buildBrief(b: BriefInput): { system: string; user: string } {
  const system = [
    CORE_RULES,
    b.rulesText.trim() ? `# Project rules\n${clipTokens(b.rulesText.trim(), BUDGETS.rules)}` : '',
    b.skills.some((s) => !s.disableModelInvocation) ? `# Skills\nLoad one with the skill tool when it applies:\n${skillIndex(b.skills)}` : '',
    `# Phase: ${b.phase}\n${b.phaseRules}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const user = [
    `# Task\n${clipTokens(b.task.trim(), BUDGETS.task)}`,
    b.verifyCmd ? `# How to check your work\nRun \`${b.verifyCmd}\` with the bash tool.` : '',
    b.digest ? `# Progress so far\n${clipTokens(b.digest, BUDGETS.digest)}` : '',
    b.item ? `# Your current step\n${clipTokens(b.item, BUDGETS.item)}` : '',
    b.workingSet ? `# Relevant files\n${b.workingSet}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return { system, user };
}
