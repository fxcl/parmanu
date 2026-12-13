import { describe, expect, test } from 'bun:test';
import type { BrowserHolder } from '../../src/tools/browser';
import { BackgroundShells } from '../../src/tools/background';
import type { Tool } from '../../src/tools/types';
import type { LspManager } from '../../src/lsp/manager';
import type { Resources } from '../../src/resources/load';
import { assembleExtraTools } from '../../src/runtime/toolset';

const named = (name: string): Tool => ({ schema: { name, description: 'synthetic', parameters: { type: 'object', properties: {} } }, readOnly: true, run: async () => '' });

const resources: Resources = { skills: [], prompts: [], contextFiles: false, warnings: [], untrusted: [] };

describe('assembleExtraTools', () => {
  test('offers the extra tools in order: resources, extensions, MCP, web, notebooks, LSP, browser, background, plan, agents', () => {
    const names = assembleExtraTools({
      env: {},
      resources,
      extTools: [named('ext_one'), named('ext_two')],
      mcpTools: [named('mcp_one')],
      lsp: {} as LspManager,
      browser: {} as BrowserHolder,
      shells: new BackgroundShells(),
      planTool: [named('plan')],
      agentTools: [named('task')],
    }).map((t) => t.schema.name);
    expect(names).toEqual([
      'docs',
      'ext_one',
      'ext_two',
      'mcp_one',
      'web_fetch',
      'web_search',
      'notebook_read',
      'notebook_edit',
      'lsp',
      'browser',
      'bash_background',
      'bash_output',
      'bash_kill',
      'plan',
      'task',
    ]);
  });

  test('leaves out what the chat does not have: no resources, LSP or browser, and ANU_WEB=0 drops the web tools', () => {
    const names = assembleExtraTools({
      env: { ANU_WEB: '0' },
      extTools: [],
      mcpTools: [],
      shells: new BackgroundShells(),
      planTool: [],
      agentTools: [],
    }).map((t) => t.schema.name);
    expect(names).toEqual(['notebook_read', 'notebook_edit', 'bash_background', 'bash_output', 'bash_kill']);
  });
});
