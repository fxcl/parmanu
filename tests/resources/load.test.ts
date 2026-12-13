import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trustProject } from '../../src/config/trust';
import { loadResources, systemFor, toolsFor } from '../../src/resources/load';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function setup() {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = tmp('parmanu-load-home-');
  const nh = tmp('parmanu-load-nh-');
  const n = join(root, '.anu');
  mkdirSync(join(n, 'skills', 'tidy'), { recursive: true });
  mkdirSync(join(n, 'prompts'), { recursive: true });
  writeFileSync(join(n, 'skills', 'tidy', 'SKILL.md'), '---\nname: tidy\ndescription: Tidy the code\n---\nRemove dead code.\n');
  writeFileSync(join(n, 'prompts', 'review.md'), 'Review $1\n');
  writeFileSync(join(n, 'SYSTEM.md'), 'PROJECT SYSTEM\n');
  writeFileSync(join(n, 'APPEND_SYSTEM.md'), 'PROJECT APPEND\n');
  writeFileSync(join(nh, 'APPEND_SYSTEM.md'), 'GLOBAL APPEND\n');
  return { root, home, env: { ANU_HOME: nh } };
}

describe('loadResources', () => {
  test('an untrusted project loads none of its .anu resources and says so', () => {
    const s = setup();
    const r = loadResources({ env: s.env, root: s.root, includeGlobal: true, home: s.home });
    expect(r.skills).toEqual([]);
    expect(r.prompts).toEqual([]);
    expect(r.systemReplace).toBeUndefined();
    expect(r.systemAppend).toBe('GLOBAL APPEND');
    expect(r.untrusted).toEqual(['.anu/skills', '.anu/prompts', '.anu/SYSTEM.md', '.anu/APPEND_SYSTEM.md']);
    expect(r.warnings.some((w) => w.includes('/trust') && w.includes('.anu/skills'))).toBe(true);
    expect(r.contextFiles).toBe(true);
  });

  test('a trusted project loads them; SYSTEM.md replaces the prompt with a warning', () => {
    const s = setup();
    trustProject(s.env, s.root);
    const r = loadResources({ env: s.env, root: s.root, includeGlobal: true, home: s.home });
    expect(r.skills.map((k) => k.name)).toEqual(['tidy']);
    expect(r.prompts.map((p) => p.name)).toEqual(['review']);
    expect(r.systemReplace).toBe('PROJECT SYSTEM');
    expect(r.systemAppend).toBe('GLOBAL APPEND\n\nPROJECT APPEND');
    expect(r.untrusted).toEqual([]);
    expect(r.warnings.some((w) => w.includes('system prompt is replaced') && w.includes('SYSTEM.md'))).toBe(true);
  });

  test('flags win: --system-prompt text or file, --append-system-prompt last, --no-context-files', () => {
    const s = setup();
    trustProject(s.env, s.root);
    const file = join(s.home, 'sys.txt');
    writeFileSync(file, 'FROM FILE\n');
    const a = loadResources({ env: s.env, root: s.root, includeGlobal: true, home: s.home, flags: { systemPrompt: 'You are terse.', appendSystemPrompt: 'Say bye.', contextFiles: false } });
    expect(a.systemReplace).toBe('You are terse.');
    expect(a.systemAppend).toBe('GLOBAL APPEND\n\nPROJECT APPEND\n\nSay bye.');
    expect(a.contextFiles).toBe(false);
    expect(a.warnings.some((w) => w.includes('--system-prompt'))).toBe(true);
    const b = loadResources({ env: s.env, root: s.root, includeGlobal: false, home: s.home, flags: { systemPrompt: file } });
    expect(b.systemReplace).toBe('FROM FILE');
    expect(b.systemAppend).toBe('PROJECT APPEND');
  });

  test('systemFor adds the skills section; toolsFor adds docs, and skill when there are skills', () => {
    const s = setup();
    trustProject(s.env, s.root);
    const r = loadResources({ env: s.env, root: s.root, includeGlobal: false, home: s.home });
    const sys = systemFor(r);
    expect(sys.replace).toBe('PROJECT SYSTEM');
    expect(sys.append).toBe('PROJECT APPEND\n\n# Skills\nA skill is a set of instructions for one kind of task. When the task matches a skill below, call the skill tool with its name first and follow what it returns.\n- tidy: Tidy the code');
    expect(toolsFor(r).map((t) => t.schema.name)).toEqual(['docs', 'skill']);
    const empty = loadResources({ env: { ANU_HOME: tmp('parmanu-load-e-') }, root: makeRepo(fixtureFiles('js-add')), includeGlobal: false, home: s.home });
    expect(systemFor(empty)).toEqual({});
    expect(toolsFor(empty).map((t) => t.schema.name)).toEqual(['docs']);
  });
});
