import { describe, expect, test } from 'bun:test';
import { validateArgs } from '../../src/agent/schemas';
import type { ToolSchema } from '../../src/llm/types';

const schema: ToolSchema = {
  name: 'demo',
  description: 'demo tool',
  parameters: {
    type: 'object',
    properties: {
      mode: { enum: [{ fast: true, level: 2 }, [1, 2]] },
      level: { enum: [1, { deep: true }, 'x'] },
      kind: { type: 'string', enum: ['read', 'write'] },
      ratio: { enum: [null] },
    },
  },
};

describe('validateArgs enum', () => {
  test('a value in a primitive enum passes, one outside it is rejected with the entries readable', () => {
    expect(validateArgs(schema, { kind: 'read' })).toBeNull();
    expect(validateArgs(schema, { kind: 'delete' })).toBe('Tool demo: argument "kind" must be one of: read, write.');
    expect(validateArgs(schema, { ratio: null })).toBeNull();
  });

  // The schemas this codebase offers hold only primitive enum values; an enum holding objects is outside the
  // supported subset and is left alone rather than half-checked against values identity comparison cannot match.
  // Its primitive entries, where an enum mixes the two, are still the values that can be checked.
  test('an enum holding objects is not checked, but its primitive entries are', () => {
    expect(validateArgs(schema, { mode: { fast: true, level: 3 } })).toBeNull();
    expect(validateArgs(schema, { mode: [9, 9] })).toBeNull();
    expect(validateArgs(schema, { level: 2 })).toBe('Tool demo: argument "level" must be one of: 1, x.');
    expect(validateArgs(schema, { level: 'x' })).toBeNull();
    expect(validateArgs(schema, { level: { deep: true } })).toBeNull();
  });
});
