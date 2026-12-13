import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_AGENTS, discoverAgents, READ_ONLY_TOOLS } from '../../src/agents/defs';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function agent(dir: string, file: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
}

function setup() {
  const root = tmp('parmanu-agents-root-');
  const home = tmp('parmanu-agents-home-');
  const parmanuHome = tmp('parmanu-agents-nh-');
  const pkg = tmp('parmanu-agents-pkg-');
  agent(join(root, '.anu', 'agents'), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews a diff (parmanu)\ntools: read, grep\n---\nReview it.\n');
  agent(join(root, '.claude', 'agents'), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews (claude)\n---\nOther.\n');
  agent(join(root, '.claude', 'agents'), 'tester.md', '---\nname: tester\ndescription: Runs tests\ntools: Read, Bash, MultiEdit, mcp__ci__run\nmodel: sonnet\n---\nRun the tests.\n');
  agent(join(root, '.claude', 'agents'), 'lister.md', '---\ndescription: Lists things\ntools:\n  - Glob\n  - "Grep"\nmodel: inherit\n---\nList.\n');
  agent(join(parmanuHome, 'agents'), 'explore.md', '---\nname: explore\ndescription: My own explore\ntools: "*"\n---\nMine.\n');
  agent(join(home, '.claude', 'agents'), 'Bad_Name.md', '---\nname: Bad_Name\ndescription: x\n---\nx\n');
  agent(join(home, '.claude', 'agents'), 'nodesc.md', '---\nname: nodesc\n---\nx\n');
  agent(pkg, 'docs-writer.md', '---\nname: docs-writer\ndescription: Writes docs\n---\nWrite.\n');
  return { root, home, pkg, env: { ANU_HOME: parmanuHome } };
}

describe('agent files', () => {
  test('first name wins: .anu, .claude, parmanu home, ~/.claude, packages, then the built-in ones', () => {
    const s = setup();
    const { agents, warnings } = discoverAgents({ env: s.env, root: s.root, trusted: true, includeGlobal: true, home: s.home, packageAgents: [s.pkg] });
    expect(agents.map((a) => a.name)).toEqual(['reviewer', 'lister', 'tester', 'explore', 'docs-writer', 'general-purpose']);
    expect(agents[0]).toMatchObject({ description: 'Reviews a diff (parmanu)', tools: ['read', 'grep'], prompt: 'Review it.' });
    expect(agents[3]).toMatchObject({ description: 'My own explore', prompt: 'Mine.' });
    expect(agents[3]!.tools).toBeUndefined();
    expect(agents.at(-1)).toBe(BUILTIN_AGENTS[0]!);
    expect(warnings.some((w) => w.includes('"Bad_Name" must be lowercase'))).toBe(true);
    expect(warnings.some((w) => w.includes('nodesc') && w.includes('no description'))).toBe(true);
  });

  test('a name with an underscore loads, as a file shared with Claude Code may have; other characters are still refused', () => {
    const home = tmp('parmanu-agents-home-');
    agent(join(home, '.claude', 'agents'), 'fast_reviewer.md', '---\nname: fast_reviewer\ndescription: Reviews fast\n---\nGo.\n');
    agent(join(home, '.claude', 'agents'), 'bad.name.md', '---\nname: bad.name\ndescription: x\n---\nx\n');
    agent(join(home, '.claude', 'agents'), 'trailing.md', '---\nname: trailing-\ndescription: x\n---\nx\n');
    const { agents, warnings } = discoverAgents({ env: { ANU_HOME: tmp('parmanu-agents-nh-') }, root: tmp('parmanu-agents-root-'), trusted: false, includeGlobal: true, home });
    expect(agents.map((a) => a.name)).toEqual(['fast_reviewer', 'general-purpose', 'explore']);
    expect(warnings).toEqual([
      expect.stringContaining('"bad.name" must be lowercase letters, digits, underscores and dashes'),
      expect.stringContaining('"trailing-" must be lowercase letters, digits, underscores and dashes'),
    ]);
  });

  test("Claude Code tool names become parmanu's; a YAML list works; model inherit is the chat's model", () => {
    const s = setup();
    const { agents } = discoverAgents({ env: s.env, root: s.root, trusted: true, includeGlobal: true, home: s.home });
    const by = new Map(agents.map((a) => [a.name, a]));
    expect(by.get('tester')).toMatchObject({ tools: ['read', 'bash', 'edit', 'mcp__ci__run'], model: 'sonnet' });
    expect(by.get('lister')!.tools).toEqual(['glob', 'grep']);
    expect(by.get('lister')!.model).toBeUndefined();
  });

  test('untrusted skips .anu/agents; includeGlobal false skips the home folders; the built-in explore only reads', () => {
    const s = setup();
    const { agents } = discoverAgents({ env: s.env, root: s.root, trusted: false, includeGlobal: false, home: s.home });
    expect(agents.map((a) => a.name)).toEqual(['lister', 'reviewer', 'tester', 'general-purpose', 'explore']);
    expect(agents[1]!.description).toBe('Reviews (claude)');
    expect(agents.at(-1)!.tools).toEqual(READ_ONLY_TOOLS);
  });
});
