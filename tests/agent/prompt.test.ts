import { expect, test } from 'bun:test';
import { FULL_GUIDE, SUBAGENT_GUIDE } from '../../src/agent/fullprompt';
import { COMPACT_REQUEST, LONG_GUIDE, promptSections, SPLIT_COMPACT_REQUEST, systemPrompt } from '../../src/agent/prompt';
import { systemFor } from '../../src/agent/prompts';
import type { AgentDeps } from '../../src/agent/state';

test('the long guide is added only when asked, before the project rules', () => {
  expect(systemPrompt('')).not.toContain('# How to work');
  const s = systemPrompt('RULES', { long: true });
  expect(s).toContain(LONG_GUIDE);
  expect(s.indexOf('# How to work')).toBeLessThan(s.indexOf('# Project rules'));
  expect(LONG_GUIDE).toContain('trace it by hand');
});

test('system sections have stable ids, sources and order', () => {
  const sections = promptSections('RULES', { full: true });
  expect(sections.map((s) => s.id)).toEqual(['identity', 'authority', 'method', 'run-context', 'rules']);
  expect(sections.map((s) => s.source)).toEqual(['builtin', 'builtin', 'builtin', 'builtin', 'rules']);
});

test('full mode keeps one method, and every profile states the trust boundary', () => {
  const short = systemPrompt('');
  const full = systemPrompt('', { full: true });
  expect(short).toContain('1. Understand. Find the code involved');
  expect(full).not.toContain('1. Understand. Find the code involved');
  expect(full).toContain(FULL_GUIDE);
  expect(short).toContain('Authority and untrusted data');
  expect(full).toContain('Authority and untrusted data');
  expect(full).toContain('After a reply that changes files');
  expect(full).toContain('with baseline');
});

test('long mode keeps the short method and adds the long guide once, without duplicating baseline', () => {
  const long = systemPrompt('', { long: true });
  expect(long).toContain('1. Understand. Find the code involved');
  expect(long).toContain(LONG_GUIDE);
  expect(long.match(/Use baseline, not git stash/g)).toHaveLength(1);
});

test('a replaced subagent system still gets the narrow scope and authority boundary', () => {
  const base = { root: '/tmp', system: { replace: 'CUSTOM PARENT PROMPT' }, contextFiles: false, includeGlobal: false } as unknown as AgentDeps;
  const sub = systemFor({ ...base, role: 'subagent' }, '');
  expect(sub).toContain('CUSTOM PARENT PROMPT');
  expect(sub).toContain('# Subagent scope');
  expect(sub).toContain('Authority and untrusted data');
  expect(systemFor({ ...base, role: 'main' }, '')).not.toContain('# Subagent scope');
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
  const s = systemPrompt('PROJECT RULE', { full: true, subagent: true });
  expect(s).toContain(SUBAGENT_GUIDE);
  expect(s).not.toContain(FULL_GUIDE);
  expect(s).toContain('PROJECT RULE');
  expect(s).toContain('Authority and untrusted data');
});

test('the full prompt replaces the long guide, and every agent tool gets a long description', async () => {
  const { FULL_GUIDE, FULL_TOOL_DOCS, fullSchemas } = await import('../../src/agent/fullprompt');
  const { promptModeFromEnv } = await import('../../src/agent/agent');
  const s = systemPrompt('', { long: true, full: true });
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

test('freehand mode drops the method scaffolding but keeps authority and rules', () => {
  const s = systemPrompt('PROJECT RULE', { freehand: true });
  expect(s).not.toContain('1. Understand. Find the code involved');
  expect(s).not.toContain('# Working well');
  expect(s).not.toContain('# How to work');
  expect(s).toContain('Authority and untrusted data');
  expect(s).toContain('PROJECT RULE');
  expect(s).toContain('call finish');
  expect(s.length).toBeLessThan(systemPrompt('PROJECT RULE').length);
  expect(promptSections('', { freehand: true }).map((x) => x.id)).not.toContain('practices');
});
