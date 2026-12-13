import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import * as agent from '../src/agent/agent';

/** Every `.ts` file under `dir`, as repo-relative posix paths. */
function sources(root: string, dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sources(root, p) : e.name.endsWith('.ts') ? [relative(root, p).split(sep).join('/')] : [];
  });
}

/** Module specifiers in static, side-effect, re-export and dynamic imports/requires. */
export function specifiers(text: string): string[] {
  return [...text.matchAll(/\b(?:from|import|require)\s*\(?\s*(['"`])([^'"`]+)\1/g)].map((m) => m[2]!);
}

/** Where a relative or package-self-referencing specifier lands in `src/`, or null for anything else. */
function srcTarget(fromRel: string, spec: string): string | null {
  let joined: string;
  if (spec.startsWith('parmanu/')) joined = spec.slice('parmanu/'.length);
  else if (spec.startsWith('.')) joined = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  else return null;
  return posix.normalize(joined).replace(/\.(?:ts|tsx|js|mjs)$/, '').replace(/\/index$/, '');
}

/** The `src/models/` submodule a specifier from `fromRel` resolves to, or null when it goes through the facade. */
export function modelSubmoduleTarget(fromRel: string, spec: string): string | null {
  const resolved = srcTarget(fromRel, spec);
  return resolved && /^src\/models\/[^/]+$/.test(resolved) ? resolved : null;
}

/** The `src/agent/` internal a specifier from `fromRel` resolves to, or null when it is not one. */
export function internalTarget(fromRel: string, spec: string): string | null {
  const resolved = srcTarget(fromRel, spec);
  return resolved && resolved.startsWith('src/agent/') && resolved !== 'src/agent/agent' ? resolved : null;
}

describe('models facade boundary', () => {
  test('nothing outside src/models imports a submodule directly', () => {
    const root = join(import.meta.dir, '..');
    const bypasses: string[] = [];
    for (const rel of sources(root, join(root, 'src'))) {
      if (rel.startsWith('src/models/')) continue;
      for (const spec of specifiers(readFileSync(join(root, rel), 'utf8'))) {
        const target = modelSubmoduleTarget(rel, spec);
        if (target) bypasses.push(`${rel} -> ${target}`);
      }
    }
    expect(bypasses).toEqual([]);
    expect(modelSubmoduleTarget('src/cli.ts', './models/registry')).toBe('src/models/registry');
    expect(modelSubmoduleTarget('src/cli.ts', './models')).toBeNull();
    expect(modelSubmoduleTarget('src/cli.ts', './models/index')).toBeNull();
    expect(modelSubmoduleTarget('src/cli.ts', 'parmanu/src/models/registry')).toBe('src/models/registry');
    expect(modelSubmoduleTarget('src/cli.ts', 'parmanu/src/models')).toBeNull();
    expect(modelSubmoduleTarget('src/models/make.ts', './registry')).toBe('src/models/registry');
  });
});

describe('agent facade boundary', () => {
  // Production code under src/ only: the test tree tests internals white-box on purpose.
  test('nothing outside src/agent imports its internals directly', () => {
    const root = join(import.meta.dir, '..');
    const bypasses: string[] = [];
    for (const rel of sources(root, join(root, 'src'))) {
      if (rel.startsWith('src/agent/')) continue;
      for (const spec of specifiers(readFileSync(join(root, rel), 'utf8'))) {
        const target = internalTarget(rel, spec);
        if (target) bypasses.push(`${rel} -> ${target}`);
      }
    }
    expect(bypasses).toEqual([]);
  });

  test('the matcher covers the import forms production code could use', () => {
    const sample = [
      `import { x } from "../agent/loop";`,
      `export { y } from '../agent/checkpoint.ts';`,
      'await import(`../agent/state`);',
      `import '../agent/hang';`,
      `const z = require("../agent/why-policy");`,
    ].join('\n');
    expect(specifiers(sample)).toEqual(['../agent/loop', '../agent/checkpoint.ts', '../agent/state', '../agent/hang', '../agent/why-policy']);
    expect(internalTarget('src/runtime/chat.ts', '../agent/loop')).toBe('src/agent/loop');
    expect(internalTarget('src/runtime/chat.ts', '../agent/session.ts')).toBe('src/agent/session');
    expect(internalTarget('src/cli.ts', './agent/checkpoint')).toBe('src/agent/checkpoint');
    expect(internalTarget('src/runtime/chat.ts', '../agent/agent')).toBeNull();
    expect(internalTarget('src/runtime/chat.ts', '../agent/agent.ts')).toBeNull();
    expect(internalTarget('src/cli.ts', 'parmanu/src/agent/loop')).toBe('src/agent/loop');
    expect(internalTarget('src/cli.ts', 'parmanu/src/agent/agent')).toBeNull();
    expect(internalTarget('src/runtime/chat.ts', '../llm/types')).toBeNull();
    expect(internalTarget('src/runtime/chat.ts', 'bun:test')).toBeNull();
  });

  test('the facade carries the surface the runtime, ACP and session export use', () => {
    for (const name of [
      'runAgent',
      'resumeAgent',
      'continueAgent',
      'compactNow',
      'Session',
      'estimate',
      'newState',
      'restoreState',
      'turnFacts',
      'estimateInputTokens',
      'estimateTotalTokens',
      'takeCheckpoint',
      'captureContents',
      'restoreCheckpoint',
      'checkpointProblem',
      'damagedCheckpoint',
      'filesProblem',
      'fileStates',
      'writeFiles',
      'baseProblem',
      'contextParts',
      'promptModeFromEnv',
      'adaptiveThinkFromEnv',
      'thinkFromEnv',
      'detectWindow',
      'loopFromEnv',
      'restartFromEnv',
      'designFromEnv',
      'callSiteFromEnv',
      'hangFromEnv',
      'whyFromEnv',
    ] as const) {
      expect(name in agent).toBe(true);
    }
  });
});
