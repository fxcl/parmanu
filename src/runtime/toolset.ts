import type { BrowserHolder } from '../tools/browser';
import { browserTool } from '../tools/browser';
import { type BackgroundShells, backgroundTools } from '../tools/background';
import { notebookEditTool, notebookReadTool } from '../tools/notebook';
import { webSearchTool } from '../tools/search';
import type { Tool } from '../tools/types';
import { type Fetch, webFetchTool } from '../tools/web';
import { lspTool } from '../tools/lsp';
import type { LspManager } from '../lsp/manager';
import { toolsFor, type Resources } from '../resources/load';

/** Everything the chat offers beyond the built-in tools, in offer order. */
export interface ExtraToolInputs {
  env: Record<string, string | undefined>;
  fetch?: Fetch;
  resources?: Resources;
  extTools: Tool[];
  mcpTools: Tool[];
  lsp?: LspManager | null;
  browser?: BrowserHolder | null;
  shells: BackgroundShells;
  planTool: Tool[];
  agentTools: Tool[];
}

/**
 * The chat's tool assembly, extracted from ChatRuntime so the runtime only
 * orchestrates. Order is observable (the model sees tools in this sequence):
 * resources, extensions, MCP, web, notebooks, LSP, browser, background
 * shells, plan mode, then the subagent/task tools.
 */
export function assembleExtraTools(o: ExtraToolInputs): Tool[] {
  // Web tools ask before they run (perm ASK_FIRST); ANU_WEB=0 leaves them out.
  const webTools = o.env.ANU_WEB === '0' ? [] : [webFetchTool({ fetch: o.fetch }), webSearchTool({ env: o.env, fetch: o.fetch })];
  return [
    ...(o.resources ? toolsFor(o.resources) : []),
    ...o.extTools,
    ...o.mcpTools,
    ...webTools,
    notebookReadTool,
    notebookEditTool,
    ...(o.lsp ? [lspTool(o.lsp)] : []),
    ...(o.browser ? [browserTool(o.browser)] : []),
    ...backgroundTools(o.shells),
    ...o.planTool,
    ...o.agentTools,
  ];
}
