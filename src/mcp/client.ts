import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killTree } from '../tools/procs';
import { VERSION } from '../version';

/** The MCP revision parmanu speaks; a server may answer with an older one it supports. */
export const PROTOCOL_VERSION = '2025-06-18';

type Json = Record<string, unknown>;

/** How JSON-RPC messages reach a server and come back. */
export interface Transport {
  send(msg: Json): Promise<void>;
  /** Called with each message the server sends, and once with a reason when the connection ends. */
  listen(onMessage: (m: Json) => void, onClose: (reason: string) => void): void;
  close(): Promise<void>;
}

/** Windows runs commands like npx through cmd, which splits on spaces: quote those arguments. */
const winQuote = (a: string) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a);

/** A server parmanu starts: one JSON message per line on its stdin and stdout; stderr is kept for errors. */
export class StdioTransport implements Transport {
  private child: ChildProcess;
  private buf = '';
  private errTail = '';
  private onMessage: (m: Json) => void = () => {};
  private onClose: (reason: string) => void = () => {};
  private closed = false;

  constructor(command: string, args: string[], env: Record<string, string>, cwd: string) {
    const win = process.platform === 'win32';
    this.child = spawn(win ? [command, ...args].map(winQuote).join(' ') : command, win ? [] : args, {
      cwd,
      shell: win,
      windowsHide: true,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (d: string) => {
      this.buf += d;
      let nl = this.buf.indexOf('\n');
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line) this.message(line);
        nl = this.buf.indexOf('\n');
      }
    });
    let exit: number | null | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    this.child.on('exit', (code) => (exit = code));
    this.child.stdout!.on('end', () => {
      // The output can close right after a whole message but before its newline: the rest is still worth reading.
      const rest = this.buf.trim();
      this.buf = '';
      if (rest) this.message(rest);
      // Exit and EOF arrive in either order, and a server that did exit should say with which code: so wait a
      // moment before blaming one that is still running.
      grace = setTimeout(() => this.end(exit === undefined ? `the server closed its output without exiting${this.said()}` : this.exited(exit)), 100);
    });
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (d: string) => (this.errTail = (this.errTail + d).slice(-2000)));
    this.child.stdin!.on('error', () => {});
    this.child.on('error', (e) => this.end(e.message));
    this.child.on('close', (code) => {
      clearTimeout(grace);
      this.end(this.exited(code));
    });
  }

  /** One line of the server's stdout as a message. */
  private message(line: string): void {
    try {
      this.onMessage(JSON.parse(line) as Json);
    } catch {
      // A server that logs to stdout breaks the protocol; such lines are skipped.
    }
  }

  private exited(code: number | null): string {
    return `exited with code ${code}${this.said()}`;
  }

  /** The last line the server wrote to stderr, to say why it ended. */
  private said(): string {
    return this.errTail.trim() ? `: ${this.errTail.trim().split('\n').at(-1)}` : '';
  }

  private end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose(reason);
  }

  listen(onMessage: (m: Json) => void, onClose: (reason: string) => void): void {
    this.onMessage = onMessage;
    this.onClose = onClose;
  }

  async send(msg: Json): Promise<void> {
    if (this.closed) throw new Error('the server has exited');
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.child.stdin!.end();
    if (this.child.pid && this.child.exitCode === null) killTree(this.child.pid);
  }
}

/** Splits a text/event-stream body into its events' data. */
export function sseData(chunk: string): { events: string[]; rest: string } {
  const events: string[] = [];
  const parts = chunk.replaceAll('\r\n', '\n').split('\n\n');
  const rest = parts.pop() ?? '';
  for (const p of parts) {
    const data = p
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) events.push(data);
  }
  return { events, rest };
}

/** A server at a URL (streamable HTTP): each message is a POST; the answer is JSON or an event stream. */
export class HttpTransport implements Transport {
  private session: string | null = null;
  private protocol: string | null = null;
  private onMessage: (m: Json) => void = () => {};
  private onClose: (reason: string) => void = () => {};

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private fetchFn: typeof fetch = fetch,
  ) {}

  listen(onMessage: (m: Json) => void, onClose: (reason: string) => void): void {
    this.onMessage = onMessage;
    this.onClose = onClose;
  }

  /** Sent on every request after initialize, as the spec asks. */
  setProtocol(v: string): void {
    this.protocol = v;
  }

  private deliver(text: string): void {
    try {
      const j = JSON.parse(text) as Json | Json[];
      for (const m of Array.isArray(j) ? j : [j]) this.onMessage(m);
    } catch {
      // Not JSON: nothing to deliver.
    }
  }

  async send(msg: Json): Promise<void> {
    const r = await this.fetchFn(this.url, {
      method: 'POST',
      headers: {
        ...this.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.session ? { 'Mcp-Session-Id': this.session } : {}),
        ...(this.protocol ? { 'MCP-Protocol-Version': this.protocol } : {}),
      },
      body: JSON.stringify(msg),
    });
    const sid = r.headers.get('mcp-session-id');
    if (sid) this.session = sid;
    if (r.status === 404 && this.session) {
      this.onClose('the server ended the session');
      throw new Error('HTTP 404: the server ended the session');
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 ? ' (the server wants a key: set headers in its MCP config)' : ''}`);
    if (r.status === 202 || !r.body) return;
    if ((r.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const { events, rest } = sseData(buf + dec.decode(value, { stream: true }));
        buf = rest;
        for (const e of events) this.deliver(e);
      }
      for (const e of sseData(`${buf}\n\n`).events) this.deliver(e);
      return;
    }
    const text = await r.text();
    if (text.trim()) this.deliver(text);
  }

  async close(): Promise<void> {
    if (!this.session) return;
    // Ending the session is a courtesy; a server that refuses DELETE is fine.
    await this.fetchFn(this.url, { method: 'DELETE', headers: { ...this.headers, 'Mcp-Session-Id': this.session } }).catch(() => {});
  }
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Json;
  annotations?: { readOnlyHint?: boolean; title?: string };
}
export interface McpResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}
export interface McpPrompt {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}
/** One part of a tool result or a prompt message. */
export interface McpContent {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  resource?: { uri: string; text?: string; blob?: string; mimeType?: string };
}

/** A JSON-RPC 2.0 client for one MCP server. */
export class McpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private ended: string | null = null;
  serverInfo: { name?: string; version?: string } = {};
  capabilities: { tools?: unknown; resources?: unknown; prompts?: unknown } = {};
  instructions = '';

  constructor(
    private transport: Transport,
    private timeoutMs: number,
    private root: string,
  ) {
    transport.listen(
      (m) => this.receive(m),
      (reason) => this.fail(reason),
    );
  }

  /** Why the connection ended, or null while it is up. */
  get closedReason(): string | null {
    return this.ended;
  }

  private fail(reason: string): void {
    this.ended = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private receive(m: Json): void {
    if (typeof m.method === 'string') {
      // The server asks something: parmanu answers ping and roots/list; it offers nothing else.
      if (m.id === undefined) return;
      const result = m.method === 'ping' ? {} : m.method === 'roots/list' ? { roots: [{ uri: `file://${this.root.replaceAll('\\', '/')}`, name: 'project' }] } : null;
      const reply = result ? { jsonrpc: '2.0', id: m.id, result } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `parmanu does not support ${m.method}` } };
      void this.transport.send(reply).catch(() => {});
      return;
    }
    const p = typeof m.id === 'number' ? this.pending.get(m.id) : undefined;
    if (!p) return;
    this.pending.delete(m.id as number);
    clearTimeout(p.timer);
    const err = m.error as { message?: string; code?: number } | undefined;
    if (err) p.reject(new Error(err.message ?? `error ${err.code}`));
    else p.resolve(m.result);
  }

  request(method: string, params: Json = {}, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (this.ended) return Promise.reject(new Error(this.ended));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send({ jsonrpc: '2.0', id, method, params }).catch((e: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  notify(method: string, params: Json = {}): Promise<void> {
    return this.transport.send({ jsonrpc: '2.0', method, params });
  }

  /** The handshake: initialize, then notifications/initialized. */
  async initialize(): Promise<void> {
    const r = (await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { roots: {} },
      clientInfo: { name: 'parmanu', version: VERSION },
    })) as { protocolVersion?: string; capabilities?: McpClient['capabilities']; serverInfo?: McpClient['serverInfo']; instructions?: string };
    this.capabilities = r.capabilities ?? {};
    this.serverInfo = r.serverInfo ?? {};
    this.instructions = typeof r.instructions === 'string' ? r.instructions : '';
    if (this.transport instanceof HttpTransport) this.transport.setProtocol(r.protocolVersion ?? PROTOCOL_VERSION);
    await this.notify('notifications/initialized');
  }

  /** Every page of a list method (tools/list, resources/list, prompts/list); one that does not end is an error. */
  private async listAll<T>(method: string, key: string): Promise<T[]> {
    const out: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = (await this.request(method, cursor ? { cursor } : {})) as Record<string, unknown>;
      const page = r?.[key];
      // A list that is not a list would be registered as so many entries: one per character.
      if (page !== undefined && !Array.isArray(page)) throw new Error(`${method}: the server's ${key} is not a list`);
      out.push(...((page as T[] | undefined) ?? []));
      cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
      if (seen.has(cursor)) throw new Error(`${method}: the server sent cursor ${JSON.stringify(cursor)} again, so the list never ends`);
      seen.add(cursor);
    }
    if (cursor) throw new Error(`${method}: more than 50 pages, so the list is incomplete`);
    return out;
  }

  listTools = () => (this.capabilities.tools ? this.listAll<McpTool>('tools/list', 'tools') : Promise.resolve([]));
  listResources = () => (this.capabilities.resources ? this.listAll<McpResource>('resources/list', 'resources') : Promise.resolve([]));
  listPrompts = () => (this.capabilities.prompts ? this.listAll<McpPrompt>('prompts/list', 'prompts') : Promise.resolve([]));

  async callTool(name: string, args: Json, timeoutMs?: number): Promise<{ content: McpContent[]; isError: boolean }> {
    const r = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as { content?: McpContent[]; isError?: boolean; structuredContent?: unknown };
    const content = r.content ?? (r.structuredContent !== undefined ? [{ type: 'text', text: JSON.stringify(r.structuredContent) }] : []);
    return { content, isError: r.isError === true };
  }

  async readResource(uri: string): Promise<Array<{ uri: string; text?: string; blob?: string; mimeType?: string }>> {
    const r = (await this.request('resources/read', { uri })) as { contents?: Array<{ uri: string; text?: string; blob?: string; mimeType?: string }> };
    return r.contents ?? [];
  }

  async getPrompt(name: string, args: Record<string, string>): Promise<Array<{ role: string; content: McpContent }>> {
    const r = (await this.request('prompts/get', { name, arguments: args })) as { messages?: Array<{ role: string; content: McpContent }> };
    return r.messages ?? [];
  }

  async close(): Promise<void> {
    this.fail('closed');
    await this.transport.close();
  }
}

const MEDIA_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
};

/** Rich media an MCP server returns is filed, never inlined: base64 in the context would crowd out the work. */
export const MCP_MEDIA_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Writes one base64 media payload under `dir` (0600) under a content-hash name, when its MIME type is a
 * known media type and it fits; returns the path, or null (unknown type, empty, or over the cap).
 */
export function spillMedia(data: string | undefined, mimeType: string | undefined, dir: string): string | null {
  const ext = MEDIA_EXT[(mimeType ?? '').toLowerCase()];
  if (!ext || !data) return null;
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > MCP_MEDIA_MAX_BYTES) return null;
  try {
    mkdirSync(dir, { recursive: true });
    const name = `mcp-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${ext}`;
    const path = join(dir, name);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

/**
 * The text of tool-result or prompt content. With `spillDir`, image/audio/binary parts are written there
 * and only their path reaches the caller; without it (or when they cannot be filed) they become a note.
 */
export function contentText(parts: McpContent[], spillDir?: string): string {
  return parts
    .map((c) => {
      if (c.type === 'text') return c.text ?? '';
      if (c.type === 'resource' && c.resource) {
        if (c.resource.text) return c.resource.text;
        const filed = spillDir ? spillMedia(c.resource.blob, c.resource.mimeType, spillDir) : null;
        return filed
          ? `[binary resource ${c.resource.uri} saved at ${filed}]`
          : `[binary resource ${c.resource.uri}${c.resource.mimeType ? `, ${c.resource.mimeType}` : ''}]`;
      }
      if (c.type === 'resource_link') return `[resource ${c.uri ?? ''}]`;
      if (c.type === 'image' || c.type === 'audio') {
        const filed = spillDir ? spillMedia(c.data, c.mimeType, spillDir) : null;
        return filed ? `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''} saved at ${filed}]` : `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''}, not shown]`;
      }
      return `[${c.type} content]`;
    })
    .filter(Boolean)
    .join('\n');
}
