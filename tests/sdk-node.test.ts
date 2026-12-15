// The SDK as Node sees it: scripts/release.ts bundles src/sdk-node.ts into dist/sdk.js with its types, and a plain
// `node` process imports it.
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunResult } from '../src/run/types';
import type { RpcRunResult } from '../src/sdk-rpc';
import { buildNodeSdk } from '../scripts/release';

setDefaultTimeout(60_000);

// The standalone Node declarations deliberately copy the result type without importing agent dependencies.
// Mutual assignability alone misses optional fields, so compare the keys too.
const sameShape: [RunResult, RpcRunResult] = [{} as RpcRunResult, {} as RunResult];
const sameKeys: [Exclude<keyof RunResult, keyof RpcRunResult>, Exclude<keyof RpcRunResult, keyof RunResult>] extends [never, never] ? true : false = true;
void sameShape;
void sameKeys;

const repo = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'parmanu-sdk-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

const node = Bun.which('node');

describe('the Node SDK bundle', () => {
  test('builds dist/sdk.js and dist/sdk.d.ts', () => {
    expect(buildNodeSdk(repo, out)).toEqual([]);
    const js = readFileSync(join(out, 'dist', 'sdk.js'), 'utf8');
    expect(js).not.toMatch(/from\s*["']bun:|\bBun\./);
    expect(readFileSync(join(out, 'dist', 'sdk.d.ts'), 'utf8')).toBe("export * from './types/sdk-node.js';\n");
    const entry = readFileSync(join(out, 'dist', 'types', 'sdk-node.d.ts'), 'utf8');
    expect(entry).toContain('RpcClient');
    expect(entry).toContain('createSession');
    expect(readFileSync(join(out, 'dist', 'types', 'sdk-rpc.d.ts'), 'utf8')).toContain('export declare class RpcClient');
  });

  test.skipIf(!node)('imports under node: RpcClient works, createSession points at it', async () => {
    const url = pathToFileURL(join(out, 'dist', 'sdk.js')).href;
    const script = `
      const m = await import(${JSON.stringify(url)});
      let sent; const wrote = new Promise((r) => (sent = r));
      const lines = (async function* () {
        yield JSON.stringify({ type: 'ready', session_id: 's1' });
        const c = JSON.parse(await wrote);
        yield JSON.stringify({ type: 'response', id: c.id, ok: true, result: { summary: 'ok' } });
      })();
      const c = new m.RpcClient({ write: (l) => sent(l), lines });
      console.log(await c.ready, (await c.prompt('hi')).summary);
      await m.createSession().catch((e) => console.log(e.message));
    `;
    const p = Bun.spawn([node!, '--input-type=module', '-e', script], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout.trim().split(/\r?\n/)).toEqual(['s1 ok', 'createSession needs bun; from Node, use RpcClient']);
  });
});
