import type { ToolSchema } from '../llm/types';

export const SET_CHECK: ToolSchema = {
  name: 'set_check',
  description:
    'Register the shell command that checks the task is done (exit code 0 = done). It runs now, and again once after any reply that changes files. For a bug it should fail before the fix.',
  parameters: {
    type: 'object',
    properties: {
      cmd: { type: 'string', description: 'for example: python repro_issue.py, or pytest tests/test_x.py::test_y -q' },
      what: { type: 'string', description: 'one line: what the check proves' },
    },
    required: ['cmd'],
  },
};

export const FINISH: ToolSchema = {
  name: 'finish',
  description: 'Call when the task is complete and verified. The run ends.',
  parameters: {
    type: 'object',
    properties: { summary: { type: 'string', description: 'what you changed and how you verified it' } },
    required: ['summary'],
  },
};

export const BASELINE: ToolSchema = {
  name: 'baseline',
  description:
    'Run existing tests on the original code and on your changed code, and report only the tests your change newly breaks (failures that exist on both are not yours). Use it instead of git stash to compare.',
  parameters: {
    type: 'object',
    properties: { cmd: { type: 'string', description: 'a test command for one module or class, for example: pytest tests/test_x.py -q' } },
    required: ['cmd'],
  },
};
