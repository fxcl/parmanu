import { describe, expect, test } from 'bun:test';
import { slashPrompt } from '../../src/headless/slash';
import { INIT_PROMPT, REVIEW_PROMPT } from '../../src/tui/command-defs';

const resources = {
  skills: [{ name: 'review-tests', description: 'check tests', path: '/s', body: 'Look at the tests.' }],
  prompts: [{ name: 'deploy', description: 'deploy', argumentHint: '<env>', path: '/p', body: 'Deploy to $ARGUMENTS now.' }],
};

describe('slashPrompt', () => {
  test('a skill and a template expand into their message', () => {
    const s = slashPrompt('/skill:review-tests extra', resources);
    expect(s).toEqual({ text: 'Use the skill "review-tests" (/s):\n\nLook at the tests.\n\nextra' });
    expect(slashPrompt('/deploy prod', resources)).toEqual({ text: 'Deploy to prod now.' });
  });

  test('/init and /review become their built-in prompts', () => {
    expect(slashPrompt('/init', resources)).toEqual({ text: INIT_PROMPT });
    expect(slashPrompt('/review', resources)).toEqual({ text: REVIEW_PROMPT });
    expect(slashPrompt('/review please focus on tests', resources)).toEqual({ text: REVIEW_PROMPT });
  });

  test('a session or screen command is refused, not sent to the model', () => {
    for (const cmd of ['/compact', '/rewind', '/model qwen', '/new', '/help']) {
      const s = slashPrompt(cmd, resources);
      expect('error' in s).toBe(true);
      if ('error' in s) expect(s.error).toContain('chat UI');
    }
  });

  test('an unknown slash prompt and a leading space are sent literally', () => {
    expect(slashPrompt('/nope please', resources)).toEqual({ text: '/nope please' });
    expect(slashPrompt(' /init', resources)).toEqual({ text: ' /init' });
  });
});
