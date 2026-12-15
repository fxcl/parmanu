import { expect, test } from 'bun:test';
import { FULL_GUIDE, FULL_TOOL_DOCS, SUBAGENT_GUIDE } from '../../src/agent/fullprompt';
import { COMPACT_REQUEST, LONG_GUIDE, promptSections, SPLIT_COMPACT_REQUEST, type PromptSectionsMode } from '../../src/agent/prompt';
import { systemFor } from '../../src/agent/prompt';
import { promptModeFromEnv, schemasFor } from '../../src/agent/schemas';
import type { AgentDeps } from '../../src/agent/state';

/** The joined standing instructions, exactly as production assembles them. */
const systemPrompt = (rules: string, mode?: PromptSectionsMode) => promptSections(rules, { mode }).map((s) => s.text).join('\n\n');

test('the long guide is added only when asked, before the project rules', () => {
  expect(systemPrompt('')).not.toContain('# How to work');
  const s = systemPrompt('RULES', 'long');
  expect(s).toContain(LONG_GUIDE);
  expect(s.indexOf('# How to work')).toBeLessThan(s.indexOf('# Project rules'));
  expect(LONG_GUIDE).toContain('trace it by hand');
});

test('system sections have stable ids, sources and order', () => {
  const sections = promptSections('RULES', { mode: 'full' });
  expect(sections.map((s) => s.id)).toEqual(['identity', 'authority', 'method', 'run-context', 'rules']);
  expect(sections.map((s) => s.source)).toEqual(['builtin', 'builtin', 'builtin', 'builtin', 'rules']);
});

test('full mode keeps one method, and every profile states the trust boundary', () => {
  const short = systemPrompt('');
  const full = systemPrompt('', 'full');
  expect(short).toContain('1. Understand. Find the code involved');
  expect(full).not.toContain('1. Understand. Find the code involved');
  expect(full).toContain(FULL_GUIDE);
  expect(short).toContain('Authority and untrusted data');
  expect(full).toContain('Authority and untrusted data');
  expect(full).toContain('After a reply that changes files');
  expect(full).toContain('with baseline');
});

test('long mode keeps the short method and adds the long guide once, without duplicating baseline or the check note', () => {
  const long = systemPrompt('', 'long');
  expect(long).toContain('1. Understand. Find the code involved');
  expect(long).toContain(LONG_GUIDE);
  expect(long.match(/Use baseline, not git stash/g)).toHaveLength(1);
  // SHORT_METHOD step 4 already says when the check runs; the run-context restatement is only for modes
  // whose method does not state it (full, subagent).
  expect(long).not.toContain('the harness runs the registered check once');
  expect(systemPrompt('', 'full')).toContain('the harness runs the registered check once');
  // The long guide's tool-use tail restated PRACTICES; it is gone, and PRACTICES still carries those points.
  expect(LONG_GUIDE).not.toContain('Using tools well');
  expect(long).toContain('Prefer read, grep and glob over cat, grep and find in the shell');
});

test('a replaced subagent system still gets the narrow scope and authority boundary', () => {
  const base = { root: '/tmp', system: { replace: 'CUSTOM PARENT PROMPT' }, contextFiles: false, includeGlobal: false } as unknown as AgentDeps;
  const sub = systemFor({ ...base, role: 'subagent' }, '');
  expect(sub).toContain('CUSTOM PARENT PROMPT');
  expect(sub).toContain('# Subagent scope');
  expect(sub).toContain('Authority and untrusted data');
  expect(systemFor({ ...base, role: 'main' }, '')).not.toContain('# Subagent scope');
});

test('full mode downgrades to long on a small window, in the system prompt and the tool schemas together', () => {
  const base = {
    root: '/tmp', contextFiles: false, includeGlobal: false, promptMode: 'full',
    ledger: { ofType: () => [], append: () => undefined },
  } as unknown as AgentDeps;
  const small = { ...base, window: 8192 };
  expect(systemFor(small, '')).not.toContain(FULL_GUIDE);
  expect(systemFor(small, '')).toContain(LONG_GUIDE);
  expect(JSON.stringify(schemasFor(small))).not.toContain(FULL_TOOL_DOCS.bash?.slice(0, 80) ?? 'no-match');
  // An unknown window (0) keeps the explicit mode, and a window that can carry full keeps it too.
  // Full measures ~7.3k tokens with its schemas: at 32k that is nearly a quarter of the window before
  // the task, repo overview or rules, so full is kept only from 64k up.
  expect(systemFor({ ...base, window: 0 }, '')).toContain(FULL_GUIDE);
  expect(systemFor({ ...base, window: 32768 }, '')).toContain(LONG_GUIDE);
  expect(systemFor({ ...base, window: 32768 }, '')).not.toContain(FULL_GUIDE);
  expect(systemFor({ ...base, window: 65536 }, '')).toContain(FULL_GUIDE);
  expect(JSON.stringify(schemasFor({ ...base, window: 65536 }))).toContain(FULL_TOOL_DOCS.bash?.slice(0, 80) ?? 'no-match');
});

test('compaction asks for the constraints, dead ends and exact next action needed to continue', () => {
  for (const heading of ['## Goal and constraints', '## Current status', '## Findings and decisions', '## Files and changes', '## Verification', '## Dead ends', '## Next action']) {
    expect(COMPACT_REQUEST).toContain(heading);
  }
  expect(COMPACT_REQUEST).toContain('do not invent file operations');
});

test('a split compaction asks for the current turn alone, without inferring past the cut', () => {
  for (const heading of ['## Original request', '## Early progress', '## Context needed to continue']) {
    expect(SPLIT_COMPACT_REQUEST).toContain(heading);
  }
  expect(SPLIT_COMPACT_REQUEST).toContain('do not infer');
});

test('a subagent gets the narrow guide, not the main agent workflow, but keeps rules and safety', () => {
  const s = systemPrompt('PROJECT RULE', 'subagent');
  expect(s).toContain(SUBAGENT_GUIDE);
  expect(s).not.toContain(FULL_GUIDE);
  expect(s).toContain('PROJECT RULE');
  expect(s).toContain('Authority and untrusted data');
});

test("a subagent role outranks the run's prompt mode", () => {
  const base = { root: '/tmp', contextFiles: false, includeGlobal: false, promptMode: 'full' } as unknown as AgentDeps;
  const sub = systemFor({ ...base, role: 'subagent' }, '');
  expect(sub).toContain(SUBAGENT_GUIDE);
  expect(sub).not.toContain(FULL_GUIDE);
  expect(systemFor({ ...base, role: 'main' }, '')).toContain(FULL_GUIDE);
  // The precedence covers tool descriptions too: the subagent keeps the plain schemas, the main agent full ones.
  const editOf = (d: AgentDeps) => schemasFor(d).find((s) => s.name === 'edit')!.description;
  expect(editOf({ ...base, role: 'subagent' })).not.toBe(FULL_TOOL_DOCS.edit);
  expect(editOf({ ...base, role: 'main' })).toBe(FULL_TOOL_DOCS.edit);
});

test('the full prompt replaces the long guide, and every agent tool gets a long description', async () => {
  const { FULL_GUIDE, FULL_TOOL_DOCS, fullSchemas } = await import('../../src/agent/fullprompt');
  const { promptModeFromEnv } = await import('../../src/agent/schemas');
  const s = systemPrompt('', 'full');
  expect(s).toContain(FULL_GUIDE);
  expect(s).not.toContain(LONG_GUIDE);
  const schemas = fullSchemas([{ name: 'edit', description: 'short', parameters: {} }, { name: 'other', description: 'keep', parameters: {} }]);
  expect(schemas[0].description).toBe(FULL_TOOL_DOCS.edit);
  expect(schemas[1].description).toBe('keep');
  for (const n of ['read', 'write', 'edit', 'glob', 'grep', 'bash', 'note', 'lookup', 'set_check', 'baseline', 'finish']) expect(FULL_TOOL_DOCS[n].length).toBeGreaterThan(300);
  expect(promptModeFromEnv({ ANU_PROMPT: 'full' })).toBe('full');
  expect(promptModeFromEnv({ ANU_PROMPT: 'long' })).toBe('long');
  expect(promptModeFromEnv({ ANU_PROMPT: 'freehand' })).toBe('freehand');
  expect(promptModeFromEnv({})).toBe('short');
});

test('ANU_PROMPT=freehand warns at runtime, and no other mode does', () => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => warned.push(args.map(String).join(' '));
  try {
    expect(promptModeFromEnv({ ANU_PROMPT: 'freehand' })).toBe('freehand');
    expect(promptModeFromEnv({ ANU_PROMPT: 'full' })).toBe('full');
    expect(promptModeFromEnv({})).toBe('short');
  } finally {
    console.warn = orig;
  }
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain('freehand');
  expect(warned[0]).toContain('small local models');
});

test('freehand downgrades to short on a small window, where the dropped scaffolding is what the model needs', () => {
  const base = {
    root: '/tmp', contextFiles: false, includeGlobal: false, promptMode: 'freehand',
    ledger: { ofType: () => [], append: () => undefined },
  } as unknown as AgentDeps;
  const small = systemFor({ ...base, window: 16384 }, '');
  expect(small).toContain('1. Understand. Find the code involved');
  expect(small).toContain('# Working well');
  // 32768 is DEFAULT_WINDOW, the fallback for a server that reports no window: it must downgrade too.
  expect(systemFor({ ...base, window: 32768 }, '')).toContain('1. Understand. Find the code involved');
  // A window that can carry freehand, and an explicit ask with an unknown window, keep it: positively
  // the freehand guide, not merely the absence of the short one (full would pass that weaker check).
  const kept = systemFor({ ...base, window: 65536 }, '');
  expect(kept).toContain('You run in a small framework: one loop sends this conversation to you');
  expect(kept).not.toContain('1. Understand. Find the code involved');
  const unmeasured = systemFor({ ...base, window: 0 }, '');
  expect(unmeasured).toContain('You run in a small framework: one loop sends this conversation to you');
  expect(unmeasured).not.toContain('1. Understand. Find the code involved');
});

test('freehand mode drops the method scaffolding but keeps authority and rules', () => {
  const s = systemPrompt('PROJECT RULE', 'freehand');
  expect(s).not.toContain('1. Understand. Find the code involved');
  expect(s).not.toContain('# Working well');
  expect(s).not.toContain('# How to work');
  expect(s).toContain('Authority and untrusted data');
  expect(s).toContain('PROJECT RULE');
  expect(s).toContain('call finish');
  expect(s.length).toBeLessThan(systemPrompt('PROJECT RULE').length);
  expect(promptSections('', { mode: 'freehand' }).map((x) => x.id)).not.toContain('practices');
});

test('the standing prompt plus tool schemas stay inside a recorded size budget per mode', () => {
  const total = (mode: PromptSectionsMode) => {
    const deps = { promptMode: mode === 'subagent' ? 'short' : mode, ledger: { ofType: () => [] } } as unknown as AgentDeps;
    return systemPrompt('', mode).length + JSON.stringify(schemasFor(deps)).length;
  };
  const short = total('short');
  // Budgets are measured headroom over the current sizes (long ~1.5x, full ~4.1x of short): a new guide
  // section or a duplicated instruction has to argue its way past these numbers in review, not slip in.
  expect(total('long')).toBeLessThan(short * 1.8);
  expect(total('full')).toBeLessThan(short * 4.5);
  expect(total('freehand')).toBeLessThan(short);
});
