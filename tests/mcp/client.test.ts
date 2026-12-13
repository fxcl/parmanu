import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentText, HttpTransport, McpClient, spillMedia, sseData, StdioTransport, type Transport } from '../../src/mcp/client';
import { handle } from '../helpers/mcp-server';

const SERVER = join(import.meta.dir, '..', 'helpers', 'mcp-server.ts');

/** A server script in a file of its own, as tests/helpers/hooks.ts runs hooks: a long `-e` may not survive a shell. */
function serverScript(body: string): string[] {
  const file = join(mkdtempSync(join(tmpdir(), 'parmanu-mcp-test-')), 'server.mjs');
  writeFileSync(file, `${body}\n`);
  return [file];
}

const INIT_REPLY = '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}';

/**
 * A server that writes `output`, shuts its stdout for good and then lives on. It is the shell: bun and node keep
 * their own copy of the pipe open, so nothing they do short of exiting ends it.
 */
const goesQuiet = (output: string) => `printf '%s' '${output}'; printf 'gone quiet' 1>&2; exec 1>&-; sleep 60`;

/** An in-process server whose tools/list page comes from `page`; `asks` lists every method it was asked for. */
function pagedTools(page: (cursor: string | undefined) => { tools: { name: string }[]; nextCursor?: string }) {
  let onMessage: (m: Record<string, unknown>) => void = () => {};
  const asks: string[] = [];
  const transport: Transport = {
    listen: (m) => {
      onMessage = m;
    },
    send: async (msg) => {
      asks.push(String(msg.method));
      const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : page((msg.params as { cursor?: string } | undefined)?.cursor);
      queueMicrotask(() => onMessage({ jsonrpc: '2.0', id: msg.id, result }));
    },
    close: async () => {},
  };
  return { transport, asks };
}

describe('MCP client', () => {
  test('stdio: the handshake, paged tools/list, a tool call, a resource and a prompt', async () => {
    const c = new McpClient(new StdioTransport(process.execPath, [SERVER], {}, process.cwd()), 10_000, process.cwd());
    try {
      await c.initialize();
      expect(c.serverInfo.name).toBe('test-server');
      expect((await c.listTools()).map((t) => t.name)).toEqual(['echo', 'fail']);
      expect(contentText((await c.callTool('echo', { text: 'hi' })).content)).toBe('echo: hi');
      expect((await c.callTool('fail', {})).isError).toBe(true);
      // Plain then() here: bun's expect().rejects stalls the child's stdout events on Windows.
      expect(await c.callTool('nope', {}).then(() => '', (e: Error) => e.message)).toBe('Unknown tool nope');
      expect((await c.readResource('note://hello'))[0]!.text).toBe('hello world');
      expect(contentText([(await c.getPrompt('review', { file: 'a.ts' }))[0]!.content])).toBe('Review a.ts.');
    } finally {
      await c.close();
    }
  }, 20_000);

  test('a stdio server that exits fails its pending and later requests with the reason', async () => {
    const c = new McpClient(new StdioTransport(process.execPath, ['-e', 'console.error("boom"); process.exit(3)'], {}, process.cwd()), 10_000, process.cwd());
    expect(await c.initialize().then(() => '', (e: Error) => e.message)).toMatch(/exited with code 3/);
    expect(c.closedReason).toContain('boom');
  }, 20_000);

  test('tools/list: pages are merged until the cursor ends', async () => {
    const { transport, asks } = pagedTools((cursor) => (cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'p2' }));
    const c = new McpClient(transport, 10_000, process.cwd());
    await c.initialize();
    expect((await c.listTools()).map((t) => t.name)).toEqual(['a', 'b']);
    expect(asks).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  });

  test('tools/list: a cursor the server sends again is an error, not an endless loop', async () => {
    const { transport, asks } = pagedTools(() => ({ tools: [{ name: 'a' }], nextCursor: 'stuck' }));
    const c = new McpClient(transport, 10_000, process.cwd());
    await c.initialize();
    expect(await c.listTools().then(() => '', (e: Error) => e.message)).toBe('tools/list: the server sent cursor "stuck" again, so the list never ends');
    expect(asks).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  });

  test('tools/list: more than 50 pages is an error that says the list is incomplete', async () => {
    let n = 0;
    const { transport, asks } = pagedTools(() => ({ tools: [{ name: `t${n++}` }], nextCursor: `p${n}` }));
    const c = new McpClient(transport, 10_000, process.cwd());
    await c.initialize();
    expect(await c.listTools().then(() => '', (e: Error) => e.message)).toBe('tools/list: more than 50 pages, so the list is incomplete');
    expect(asks).toHaveLength(52);
  });

  test('tools/list: a list that is not a list is an error, not one tool per character', async () => {
    let onMessage: (m: Record<string, unknown>) => void = () => {};
    const transport: Transport = {
      listen: (m) => {
        onMessage = m;
      },
      send: async (msg) => {
        const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : { tools: 'abc' };
        queueMicrotask(() => onMessage({ jsonrpc: '2.0', id: msg.id, result }));
      },
      close: async () => {},
    };
    const c = new McpClient(transport, 10_000, process.cwd());
    await c.initialize();
    expect(await c.listTools().then(() => '', (e: Error) => e.message)).toBe("tools/list: the server's tools is not a list");
  });

  // The shell server needs `sh` on the PATH, which a Windows run does not promise.
  test.skipIf(process.platform === 'win32')('a stdio server that closes its output without exiting fails the pending request at once', async () => {
    const c = new McpClient(new StdioTransport('sh', ['-c', goesQuiet('{"jsonrpc":"2.0","id":')], {}, process.cwd()), 5000, process.cwd());
    try {
      const t = Date.now();
      const why = await c.initialize().then(() => '', (e: Error) => e.message);
      expect(why).toBe('the server closed its output without exiting: gone quiet');
      // 5000 is what the request would have waited: only the output closing can have ended it this early.
      expect(Date.now() - t).toBeLessThan(2000);
      expect(await c.callTool('echo', { text: 'hi' }).then(() => '', (e: Error) => e.message)).toBe(why);
      expect(c.closedReason).toBe(why);
    } finally {
      await c.close();
    }
  }, 20_000);

  test.skipIf(process.platform === 'win32')('a last message without its newline is still read when the output closes', async () => {
    const c = new McpClient(new StdioTransport('sh', ['-c', goesQuiet(INIT_REPLY)], {}, process.cwd()), 5000, process.cwd());
    try {
      await c.initialize();
      expect(await c.callTool('echo', { text: 'hi' }).then(() => '', (e: Error) => e.message)).toBe('the server closed its output without exiting: gone quiet');
    } finally {
      await c.close();
    }
  }, 20_000);

  test('a stdio server that exits right after a message without its newline still ends with `exited with code`', async () => {
    const c = new McpClient(new StdioTransport(process.execPath, serverScript(`process.stdin.once('data', () => process.stdout.write(${JSON.stringify(INIT_REPLY)}, () => process.exit(3)));`), {}, process.cwd()), 5000, process.cwd());
    await c.initialize();
    expect(await c.callTool('echo', { text: 'hi' }).then(() => '', (e: Error) => e.message)).toMatch(/^exited with code 3/);
    expect(c.closedReason).toMatch(/^exited with code 3/);
  }, 20_000);

  test('sseData splits events and keeps the unfinished tail', () => {
    expect(sseData('event: message\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\n\ndata: {"c"')).toEqual({ events: ['{"a":1}', '{"b":\n2}'], rest: 'data: {"c"' });
  });

  test('http: JSON and event-stream answers; the session id and protocol version go back on later requests', async () => {
    const seen: Array<{ session: string | null; protocol: string | null }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') return new Response(null, { status: 200 });
        seen.push({ session: req.headers.get('mcp-session-id'), protocol: req.headers.get('mcp-protocol-version') });
        const msg = (await req.json()) as Record<string, unknown>;
        const r = handle(msg);
        if (!r) return new Response(null, { status: 202 });
        const headers = { 'Mcp-Session-Id': 'sess-1' };
        if (msg.method === 'tools/call') {
          return new Response(`event: message\ndata: ${JSON.stringify(r)}\n\n`, { headers: { ...headers, 'Content-Type': 'text/event-stream' } });
        }
        return Response.json(r, { headers });
      },
    });
    const c = new McpClient(new HttpTransport(`http://127.0.0.1:${server.port}/mcp`, { 'X-Key': 'k' }), 10_000, process.cwd());
    try {
      await c.initialize();
      expect(contentText((await c.callTool('echo', { text: 'web' })).content)).toBe('echo: web');
      expect(seen[0]).toEqual({ session: null, protocol: null });
      expect(seen.at(-1)).toEqual({ session: 'sess-1', protocol: '2025-06-18' });
    } finally {
      await c.close();
      server.stop(true);
    }
  });

  test('http: a 401 says where the key goes', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('no', { status: 401 }) });
    const c = new McpClient(new HttpTransport(`http://127.0.0.1:${server.port}/mcp`, {}), 10_000, process.cwd());
    try {
      await expect(c.initialize()).rejects.toThrow('HTTP 401 (the server wants a key: set headers in its MCP config)');
    } finally {
      server.stop(true);
    }
  });
});

describe('rich media results', () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');

  test('image and audio parts are filed and only their path reaches the model', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-mcp-media-')), 'out');
    const text = contentText(
      [
        { type: 'text', text: 'here:' },
        { type: 'image', mimeType: 'image/png', data: pngB64 },
        { type: 'audio', mimeType: 'audio/mpeg', data: Buffer.from('sound').toString('base64') },
      ],
      dir,
    );
    expect(text).not.toContain(pngB64);
    const pngPath = /saved at (\S+\.png)/.exec(text)![1]!;
    expect(readFileSync(pngPath)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    expect(statSync(pngPath).mode & 0o777).toBe(0o600);
    expect(text).toContain('.mp3]');
    // The same payload files to the same content-addressed name.
    expect(spillMedia(pngB64, 'image/png', dir)).toBe(pngPath);
  });

  test('unknown types, empty and oversized payloads fall back to the note, never the bytes', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-mcp-media-')), 'out');
    expect(spillMedia(pngB64, 'application/x-msdownload', dir)).toBeNull();
    expect(spillMedia('', 'image/png', dir)).toBeNull();
    expect(spillMedia(Buffer.alloc(11 * 1024 * 1024).toString('base64'), 'image/png', dir)).toBeNull();
    expect(contentText([{ type: 'image', mimeType: 'image/png', data: pngB64 }])).toBe('[image image/png, not shown]');
    expect(existsSync(dir)).toBe(false);
  });

  test('a binary resource blob is filed the same way', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-mcp-media-')), 'out');
    const text = contentText([{ type: 'resource', resource: { uri: 'file:///x.png', blob: pngB64, mimeType: 'image/png' } }], dir);
    expect(text).toContain('saved at');
    expect(text).not.toContain(pngB64);
  });
});
