import { type Tool, ToolError } from '../tools/types';
import { join } from 'node:path';
import { contentText, HttpTransport, McpClient, type McpPrompt, type McpResource, type McpTool, spillMedia, StdioTransport, type Transport } from './client';
import type { McpServerConfig } from './config';

export interface McpServerState {
  name: string;
  type: 'stdio' | 'http';
  source: string;
  status: 'connecting' | 'connected' | 'failed';
  error?: string;
  tools: McpTool[];
  resources: McpResource[];
  prompts: McpPrompt[];
}

export interface McpManagerOptions {
  root: string;
  /** How long connecting and each list call may take (ANU_MCP_TIMEOUT, ms). */
  timeoutMs: number;
  /** How long one tool call may take (ANU_MCP_TOOL_TIMEOUT, ms). */
  toolTimeoutMs: number;
  /** Tests connect to in-process servers here. */
  connect?(cfg: McpServerConfig): Transport;
  /**
   * Experiment (ANU_MCP_LAZY=1): offer one `mcp` discovery tool instead of every server tool's schema, so a
   * large MCP server costs one line until the model asks. Off by default until an eval A/B says otherwise.
   */
  lazy?: boolean;
}

/** Tool names models accept: letters, digits, _ and -, at most 64 characters. */
export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64);

/** A prompt's slash command: /mcp__server__prompt. */
export const mcpPromptCommand = (server: string, prompt: string) => mcpToolName(server, prompt);

/** Fills a prompt's arguments in order from what follows the command; the last one takes the rest. */
export function promptArgs(p: McpPrompt, arg: string): Record<string, string> {
  const names = (p.arguments ?? []).map((a) => a.name);
  const words = arg.trim() ? arg.trim().split(/\s+/) : [];
  const out: Record<string, string> = {};
  names.forEach((n, i) => {
    const v = i === names.length - 1 ? words.slice(i).join(' ') : words[i];
    if (v) out[n] = v;
  });
  const missing = (p.arguments ?? []).filter((a) => a.required && !out[a.name]).map((a) => a.name);
  if (missing.length) throw new Error(`/${p.name} needs: ${names.map((n) => `<${n}>`).join(' ')} (missing ${missing.join(', ')})`);
  return out;
}

/** The MCP servers of one chat: started together at launch, their tools offered to the model as mcp__server__tool. */
export class McpManager {
  private states = new Map<string, McpServerState>();
  private clients = new Map<string, McpClient>();
  private started: Promise<void> | null = null;

  constructor(
    private configs: McpServerConfig[],
    private o: McpManagerOptions,
  ) {
    for (const c of configs) this.states.set(c.name, { name: c.name, type: c.type, source: c.source, status: 'connecting', tools: [], resources: [], prompts: [] });
  }

  get empty(): boolean {
    return this.configs.length === 0;
  }

  private transport(c: McpServerConfig): Transport {
    if (this.o.connect) return this.o.connect(c);
    return c.type === 'stdio' ? new StdioTransport(c.command, c.args, c.env, this.o.root) : new HttpTransport(c.url, c.headers);
  }

  private async connectOne(c: McpServerConfig): Promise<void> {
    const st = this.states.get(c.name)!;
    st.status = 'connecting';
    delete st.error;
    let client: McpClient | null = null;
    try {
      client = new McpClient(this.transport(c), this.o.timeoutMs, this.o.root);
      await client.initialize();
      const [tools, resources, prompts] = await Promise.all([client.listTools(), client.listResources(), client.listPrompts()]);
      Object.assign(st, { status: 'connected', tools, resources, prompts });
      this.clients.set(c.name, client);
    } catch (e) {
      st.status = 'failed';
      st.error = (e as Error).message;
      if (client) await client.close().catch(() => {});
    }
  }

  /** Connects every server at once; a server that fails is marked failed and the rest still work. */
  start(): Promise<void> {
    this.started ??= Promise.all(this.configs.map((c) => this.connectOne(c))).then(() => {});
    return this.started;
  }

  /** Waits for start (the chat's first message waits so the tools are there). */
  ready(): Promise<void> {
    return this.started ?? this.start();
  }

  /** /mcp reconnect <name>: closes the server and connects again. */
  async reconnect(name: string): Promise<McpServerState> {
    const c = this.configs.find((x) => x.name === name);
    if (!c) throw new Error(`No MCP server ${name}. /mcp lists them.`);
    await this.clients.get(name)?.close().catch(() => {});
    this.clients.delete(name);
    await this.connectOne(c);
    return this.states.get(name)!;
  }

  servers(): McpServerState[] {
    return [...this.states.values()];
  }

  /** The tools offered to the model: every server tool as its own schema, or (lazy) one discovery tool. */
  tools(): Tool[] {
    return this.o.lazy ? this.lazyTools() : this.allTools();
  }

  /**
   * The model-facing name and read-only flag a lazy `call` would act on. The permission layer decides on
   * these, so a rule written against `mcp__server__tool` governs lazy calls exactly as direct ones.
   */
  callTarget(server: unknown, tool: unknown): { name: string; readOnly: boolean } | undefined {
    if (typeof server !== 'string' || typeof tool !== 'string') return undefined;
    const st = this.states.get(server);
    const t = st?.tools.find((x) => x.name === tool);
    if (!st || !t || st.status !== 'connected') return undefined;
    return { name: mcpToolName(st.name, t.name), readOnly: t.annotations?.readOnlyHint === true };
  }

  /** Every connected server's tool as its own parmanu tool. A tool that says it only reads is read-only. */
  allTools(): Tool[] {
    const out: Tool[] = [];
    for (const st of this.states.values()) {
      if (st.status !== 'connected') continue;
      for (const t of st.tools) out.push(this.toolOf(st, t));
    }
    return out;
  }

  private toolOf(st: McpServerState, t: McpTool): Tool {
    return {
      schema: {
        name: mcpToolName(st.name, t.name),
        description: `${t.description ?? t.annotations?.title ?? t.name} (MCP server ${st.name})`,
        parameters: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      },
      readOnly: t.annotations?.readOnlyHint === true,
      run: (args) => this.callTool(st.name, t.name, args),
    };
  }

  /**
   * The lazy experiment's single discovery tool: list names without schemas, describe one tool to get its
   * schema, call it. Not read-only as a whole: a call may do anything the underlying tool does.
   */
  lazyTools(): Tool[] {
    const connected = [...this.states.values()].filter((st) => st.status === 'connected' && st.tools.length);
    if (!connected.length) return [];
    const find = (server: unknown, tool: unknown) => {
      const st = connected.find((s) => s.name === server);
      const t = st?.tools.find((x) => x.name === tool);
      if (!st || !t) throw new ToolError(`no such MCP tool: ${String(server)}/${String(tool)}. Call op "list" to see what exists.`);
      return { st, t };
    };
    return [
      {
        readOnly: false,
        schema: {
          name: 'mcp',
          description:
            'MCP servers are connected but their tools are not listed individually. op "list" shows each server and its tool names with one-line descriptions; op "describe" with server and tool returns that tool\'s parameters as JSON; op "call" with server, tool and args (an object) runs it. Describe a tool before calling it.',
          parameters: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['list', 'describe', 'call'], description: 'what to do' },
              server: { type: 'string', description: 'the MCP server name (from op list)' },
              tool: { type: 'string', description: 'the tool name on that server' },
              args: { type: 'object', description: 'the tool arguments, for op call' },
            },
            required: ['op'],
          },
        },
        run: async (args) => {
          const op = String(args.op ?? 'list');
          if (op === 'list') {
            return connected
              .map((st) => `${st.name}:\n${st.tools.map((t) => `- ${t.name}: ${t.description ?? t.annotations?.title ?? t.name}`).join('\n')}`)
              .join('\n');
          }
          if (op === 'describe') {
            const { st, t } = find(args.server, args.tool);
            return JSON.stringify(this.toolOf(st, t).schema, null, 2);
          }
          if (op === 'call') {
            const { st, t } = find(args.server, args.tool);
            return this.callTool(st.name, t.name, args.args && typeof args.args === 'object' && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {});
          }
          throw new ToolError(`op must be "list", "describe" or "call", not "${op}".`);
        },
      },
    ];
  }

  private client(server: string): McpClient {
    const c = this.clients.get(server);
    if (!c || c.closedReason) throw new ToolError(`MCP server ${server} is not connected${c?.closedReason ? ` (${c.closedReason})` : ''}. /mcp reconnect ${server} starts it again.`);
    return c;
  }

  private async callTool(server: string, tool: string, args: Record<string, unknown>): Promise<string> {
    let r: Awaited<ReturnType<McpClient['callTool']>>;
    try {
      r = await this.client(server).callTool(tool, args, this.o.toolTimeoutMs);
    } catch (e) {
      throw e instanceof ToolError ? e : new ToolError(`MCP ${server}/${tool}: ${(e as Error).message}`);
    }
    const text = contentText(r.content, this.mediaDir()) || '(no output)';
    if (r.isError) throw new ToolError(text);
    return text;
  }

  /** Each connected server's prompts, as slash commands. */
  promptCommands(): Map<string, { description: string; run(arg: string): Promise<string> }> {
    const out = new Map<string, { description: string; run(arg: string): Promise<string> }>();
    for (const st of this.states.values()) {
      if (st.status !== 'connected') continue;
      for (const p of st.prompts) {
        const args = (p.arguments ?? []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ');
        out.set(mcpPromptCommand(st.name, p.name), {
          description: `${p.description ?? `prompt from ${st.name}`}${args ? ` ${args}` : ''}`,
          run: async (arg) => {
            const msgs = await this.client(st.name).getPrompt(p.name, promptArgs(p, arg));
            return msgs.map((m) => contentText([m.content], this.mediaDir())).filter(Boolean).join('\n\n');
          },
        });
      }
    }
    return out;
  }

  private mediaDir(): string {
    return join(this.o.root, '.anu', 'mcp-outputs');
  }

  private mediaNote(c: { blob?: string; data?: string; mimeType?: string; uri?: string }): string {
    const filed = spillMedia(c.blob ?? c.data, c.mimeType, this.mediaDir());
    return filed ? `[binary ${c.mimeType ?? 'data'} saved at ${filed}]` : `[binary ${c.mimeType ?? 'data'}, not shown]`;
  }

  /** "@server:uri" in a message: the resource's text is added below the message, so the model reads it. */
  async expandMentions(text: string): Promise<string> {
    if (!/@[A-Za-z0-9_-]+:\S/.test(text)) return text;
    await this.ready();
    const found = [...text.matchAll(/(?:^|\s)@([A-Za-z0-9_-]+):(\S+)/g)].filter((m) => this.states.get(m[1]!)?.status === 'connected');
    if (!found.length) return text;
    const parts: string[] = [];
    for (const m of found) {
      const [server, uri] = [m[1]!, m[2]!];
      try {
        const contents = await this.client(server).readResource(uri);
        const body = contents.map((c) => c.text ?? this.mediaNote(c)).join('\n');
        parts.push(`<resource server="${server}" uri="${uri}">\n${body}\n</resource>`);
      } catch (e) {
        parts.push(`<resource server="${server}" uri="${uri}">could not read it: ${(e as Error).message}</resource>`);
      }
    }
    return `${text}\n\n${parts.join('\n\n')}`;
  }

  /** The @ menu's resource items: @server:uri. */
  resourceMentions(): Array<{ value: string; description: string }> {
    return this.servers().flatMap((st) =>
      st.status === 'connected' ? st.resources.map((r) => ({ value: `@${st.name}:${r.uri}`, description: r.name ?? r.description ?? '' })) : [],
    );
  }

  /** /mcp: one line per server. */
  describe(): string[] {
    return this.servers().map((st) => {
      if (st.status === 'failed') return `  ${st.name}  failed: ${st.error}`;
      if (st.status === 'connecting') return `  ${st.name}  connecting`;
      const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
      return `  ${st.name}  connected (${st.type})  ${n(st.tools.length, 'tool')}, ${n(st.prompts.length, 'prompt')}, ${n(st.resources.length, 'resource')}`;
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})));
    this.clients.clear();
  }
}
