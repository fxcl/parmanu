import { describe, expect, test } from 'bun:test';
import { expandInput, resourceCommands } from '../../src/tui/slash';

const R = {
  skills: [{ name: 'tidy', description: 'Tidy the code', path: '/x/tidy/SKILL.md', body: 'Remove dead code.' }],
  prompts: [
    { name: 'check', description: 'Review a file', argumentHint: '<file>', path: '/x/check.md', body: 'Review $1 carefully.' },
    { name: 'review', description: 'Shadowed by the built-in /review', argumentHint: '', path: '/x/review.md', body: 'never' },
    { name: 'help', description: 'Shadowed by the built-in', argumentHint: '', path: '/x/help.md', body: 'never' },
  ],
};

describe('slash expansion', () => {
  test('/skill:name and /template expand; built-ins, unknown names and plain text do not', () => {
    expect(expandInput('/skill:tidy only src', R)).toBe('Use the skill "tidy" (/x/tidy/SKILL.md):\n\nRemove dead code.\n\nonly src');
    expect(expandInput('/check "my file.js"', R)).toBe('Review my file.js carefully.');
    // A template named like a built-in is shadowed by it (/review is the read-only review command).
    expect(expandInput('/review "my file.js"', R)).toBeNull();
    expect(expandInput('/help', R)).toBeNull();
    expect(expandInput('/skill:nope', R)).toBeNull();
    expect(expandInput('/nope', R)).toBeNull();
    expect(expandInput('review this', R)).toBeNull();
  });

  test('menu entries: skills, then templates that no built-in shadows', () => {
    expect(resourceCommands(R)).toEqual([
      { name: 'skill:tidy', help: 'Tidy the code' },
      { name: 'check', help: '<file>  Review a file' },
    ]);
  });
});
