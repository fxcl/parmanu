import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keywordsOf, loadRules, loadSkills, parseFrontmatter, selectRuleSections, skillBody } from '../../src/context/files';
import { makeRepo } from '../helpers/repo';

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'parmanu-home-'));
  mkdirSync(join(home, '.claude', 'skills', 'tdd'), { recursive: true });
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'Global rule.\n');
  writeFileSync(join(home, '.claude', 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: "Write the failing test first"\n---\nBody of tdd.\n');
  return home;
}

describe('loadRules', () => {
  test('loads project and global rule files, global first', () => {
    const root = makeRepo({ 'AGENTS.md': 'Project agents.\n', 'CLAUDE.md': 'Project claude.\n' });
    const rules = loadRules(root, fakeHome(), true);
    expect(rules.map((r) => [r.scope, r.text.trim()])).toEqual([
      ['global', 'Global rule.'],
      ['project', 'Project agents.'],
      ['project', 'Project claude.'],
    ]);
  });

  test('includeGlobal=false loads only the repo root', () => {
    const root = makeRepo({ 'AGENTS.md': 'A\n' });
    expect(loadRules(root, fakeHome(), false).map((r) => r.text.trim())).toEqual(['A']);
  });
});

describe('skills', () => {
  test('finds SKILL.md folders, project first, and loads bodies lazily', () => {
    const root = makeRepo({ '.claude/skills/tdd/SKILL.md': '---\nname: tdd\ndescription: project tdd\n---\nProject body.\n' });
    const skills = loadSkills(root, fakeHome(), true);
    expect(skills.map((s) => [s.name, s.description])).toEqual([['tdd', 'project tdd']]);
    expect(skillBody(skills[0]).trim()).toBe('Project body.');
  });

  test('disable-model-invocation is parsed onto the skill ref', () => {
    const root = makeRepo({ '.claude/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: Deploy\n---\nBody.\n', '.claude/skills/person/SKILL.md': '---\nname: person\ndescription: Person only\ndisable-model-invocation: true\n---\nBody.\n' });
    const skills = loadSkills(root, fakeHome(), false);
    expect(skills.find((s) => s.name === 'person')?.disableModelInvocation).toBe(true);
    expect(skills.find((s) => s.name === 'deploy')?.disableModelInvocation).toBe(false);
  });

  test('parseFrontmatter strips quotes and returns the body', () => {
    expect(parseFrontmatter('---\nname: x\ndescription: "y z"\n---\nbody')).toEqual({ data: { name: 'x', description: 'y z' }, body: 'body' });
    expect(parseFrontmatter('no frontmatter')).toEqual({ data: {}, body: 'no frontmatter' });
  });
});

describe('selectRuleSections', () => {
  const rules = [
    {
      path: 'AGENTS.md',
      scope: 'project' as const,
      text: `Intro line.\n\n# Testing\nRun pytest with -q.\n\n# Deployment\n${'Deploy steps. '.repeat(400)}\n\n# Style\nUse black.\n`,
    },
  ];

  test('keeps everything when it fits', () => {
    expect(selectRuleSections(rules, [], 100_000)).toContain('# Deployment');
  });

  test('picks matching sections in original order when over budget', () => {
    const out = selectRuleSections(rules, keywordsOf('fix the failing pytest test'), 200);
    expect(out).toContain('Intro line.');
    expect(out).toContain('# Testing');
    expect(out).not.toContain('# Deployment');
  });

  test('identical rule text keeps the more specific source instead of appearing twice', () => {
    const duplicated = [
      { path: '/home/user/.anu/AGENTS.md', scope: 'global' as const, text: 'Use the same rule.\n' },
      { path: '/repo/AGENTS.md', scope: 'project' as const, text: 'Use the same rule.\n' },
    ];
    const out = selectRuleSections(duplicated, [], 1000);
    expect(out.match(/Use the same rule\./g)).toHaveLength(1);
    expect(out).toContain('/repo/AGENTS.md');
    expect(out).not.toContain('/home/user/.anu/AGENTS.md');
  });

  test('keywordsOf drops short words and stopwords', () => {
    expect(keywordsOf('Fix the parser so that it handles CRLF')).toEqual(['parser', 'handles', 'crlf']);
  });
});
