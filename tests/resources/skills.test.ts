import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSkills, skillMessage, skillsSection, skillToolFor } from '../../src/resources/skills';
import type { ToolContext } from '../../src/tools/types';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function skill(dir: string, folder: string, text: string): void {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'SKILL.md'), text);
}

function setup() {
  const root = tmp('parmanu-skills-root-');
  const home = tmp('parmanu-skills-home-');
  const parmanuHome = tmp('parmanu-skills-nh-');
  skill(join(root, '.anu', 'skills'), 'tidy', '---\nname: tidy\ndescription: Tidy the code (project parmanu)\n---\nRemove dead code.\n');
  skill(join(root, '.claude', 'skills'), 'tidy', '---\nname: tidy\ndescription: Tidy (claude)\n---\nOther body.\n');
  skill(join(root, '.claude', 'skills'), 'review', '---\ndescription: Review a change\n---\nRead the diff.\n');
  skill(join(parmanuHome, 'skills'), 'notes', '---\nname: notes\ndescription: Keep notes\n---\nWrite notes.\n');
  skill(join(home, '.claude', 'skills'), 'Bad_Name', '---\nname: Bad_Name\ndescription: x\n---\nx\n');
  skill(join(home, '.claude', 'skills'), 'nodesc', '---\nname: nodesc\n---\nx\n');
  return { root, home, env: { ANU_HOME: parmanuHome } };
}

describe('skills', () => {
  test('trusted: .anu/skills first, then project folders, then parmanu home, then global; bad ones warn', () => {
    const s = setup();
    const { skills, warnings } = discoverSkills({ env: s.env, root: s.root, trusted: true, includeGlobal: true, home: s.home });
    expect(skills.map((k) => k.name)).toEqual(['notes', 'review', 'tidy']);
    expect(skills.find((k) => k.name === 'tidy')).toMatchObject({ description: 'Tidy the code (project parmanu)', body: 'Remove dead code.' });
    expect(warnings.some((w) => w.includes('"Bad_Name" must be lowercase'))).toBe(true);
    expect(warnings.some((w) => w.includes('nodesc') && w.includes('no description'))).toBe(true);
  });

  test('untrusted skips .anu/skills; includeGlobal false skips parmanu home and global', () => {
    const s = setup();
    const a = discoverSkills({ env: s.env, root: s.root, trusted: false, includeGlobal: true, home: s.home });
    expect(a.skills.find((k) => k.name === 'tidy')?.description).toBe('Tidy (claude)');
    const b = discoverSkills({ env: s.env, root: s.root, trusted: false, includeGlobal: false, home: s.home });
    expect(b.skills.map((k) => k.name)).toEqual(['review', 'tidy']);
    expect(b.warnings).toEqual([]);
  });

  test('disable-model-invocation hides a skill from the model but keeps it for the person', async () => {
    const root = tmp('parmanu-skills-flag-');
    const parmanuHome = tmp('parmanu-skills-flag-home-');
    skill(join(root, '.claude', 'skills'), 'review', '---\ndescription: Review a change\n---\nRead the diff.\n');
    skill(join(root, '.claude', 'skills'), 'secret', '---\nname: secret\ndescription: Person-only cleanup\ndisable-model-invocation: true\n---\nPerson-only body.\n');
    const { skills } = discoverSkills({ env: { ANU_HOME: parmanuHome }, root, trusted: true, includeGlobal: false, home: root });
    expect(skills.find((k) => k.name === 'secret')?.disableModelInvocation).toBe(true);
    expect(skillsSection(skills)).not.toContain('secret');
    expect(skillsSection(skills)).toContain('- review: Review a change');
    const tool = skillToolFor(skills);
    await expect(tool.run({ name: 'secret' }, {} as ToolContext)).rejects.toThrow('unknown skill: secret');
    expect(await tool.run({ name: 'review' }, {} as ToolContext)).toBe('Read the diff.');
    // The person's slash command still reaches it.
    expect(skillMessage(skills.find((k) => k.name === 'secret')!, '')).toContain('Person-only body.');
  });

  test('the section, the tool and the message', async () => {
    const s = setup();
    const { skills } = discoverSkills({ env: s.env, root: s.root, trusted: true, includeGlobal: false, home: s.home });
    expect(skillsSection([])).toBe('');
    const section = skillsSection(skills);
    expect(section.startsWith('# Skills\n')).toBe(true);
    expect(section).toContain('- review: Review a change');
    const tool = skillToolFor(skills);
    expect(tool.schema.name).toBe('skill');
    expect(await tool.run({ name: 'review' }, {} as ToolContext)).toBe('Read the diff.');
    await expect(tool.run({ name: 'nope' }, {} as ToolContext)).rejects.toThrow('unknown skill: nope');
    const msg = skillMessage(skills.find((k) => k.name === 'review')!, 'only src/');
    expect(msg.startsWith('Use the skill "review"')).toBe(true);
    expect(msg).toContain('Read the diff.');
    expect(msg.endsWith('\n\nonly src/')).toBe(true);
  });
});
