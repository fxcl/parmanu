import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyCatalog, catalogEntry, fetchModelsDev, loadCatalog, syncCatalog, trimModelsDev } from '../../src/models/catalog';
import { resolveModel, type Registry } from '../../src/models/registry';

const home = () => mkdtempSync(join(tmpdir(), 'parmanu-catalog-'));

describe('trimModelsDev', () => {
  test('dedupes by canonical id keeping the smallest limits, and drops models without a context', () => {
    const raw = {
      a: {
        models: {
          'x-1': { id: 'x-1', canonical_model_id: 'acme/x-1', reasoning: true, modalities: { input: ['text', 'image', 'audio'] }, limit: { context: 128000, output: 8192 } },
          nolimit: { id: 'nolimit' },
        },
      },
      b: {
        models: {
          'x-1-copy': { id: 'x-1-copy', canonical_model_id: 'acme/x-1', limit: { context: 64000, output: 4096 } },
        },
      },
    };
    const cat = trimModelsDev(raw);
    expect(Object.keys(cat.models)).toEqual(['acme/x-1']);
    expect(cat.models['acme/x-1']).toEqual({ c: 64000, o: 4096, r: true, i: ['text', 'image'] });
  });

  test('prices are kept per million tokens, duplicates take the smallest, zero is a price', () => {
    const raw = {
      a: { models: { 'x-1': { id: 'x-1', limit: { context: 128000 }, cost: { input: 3, output: 15, cache_read: 0.3 } } } },
      b: { models: { 'x-1-copy': { id: 'x-1-copy', canonical_model_id: 'x-1', limit: { context: 64000 }, cost: { input: 2.5, output: 20 } } } },
      c: { models: { free: { id: 'free', limit: { context: 32000 }, cost: { input: 0, output: 0 } } } },
    };
    const cat = trimModelsDev(raw);
    expect(cat.models['x-1']).toEqual({ c: 64000, pi: 2.5, po: 15, pc: 0.3 });
    expect(cat.models.free).toEqual({ c: 32000, pi: 0, po: 0 });
  });
});

describe('catalogEntry', () => {
  const cat = {
    models: {
      'acme/x-1': { c: 1 },
      'other/x-1': { c: 2 },
      'acme/y-2': { c: 3 },
    },
  };
  test('exact wins; a unique suffix matches; an ambiguous suffix does not', () => {
    expect(catalogEntry(cat, 'acme/x-1')?.c).toBe(1);
    expect(catalogEntry(cat, 'y-2')?.c).toBe(3);
    expect(catalogEntry(cat, 'x-1')).toBeUndefined();
    expect(catalogEntry(cat, 'missing')).toBeUndefined();
  });
});

describe('applyCatalog', () => {
  const entry = { c: 200000, o: 8192, r: true, i: ['text', 'image'] };
  test('manual values win; missing fields fill on a hosted provider', () => {
    const out = applyCatalog({ id: 'm', contextWindow: 32768 }, entry, false);
    expect(out.contextWindow).toBe(32768);
    expect(out.maxTokens).toBe(8192);
    expect(out.reasoning).toBe(true);
    expect(out.input).toEqual(['text', 'image']);
  });
  test('local models keep the server-probed window and output limit', () => {
    const out = applyCatalog({ id: 'm' }, entry, true);
    expect(out.contextWindow).toBeUndefined();
    expect(out.maxTokens).toBeUndefined();
    expect(out.reasoning).toBe(true);
    expect(out.input).toEqual(['text', 'image']);
  });
  test('catalog prices fill a hosted model cost; a manual cost wins; local models get none', () => {
    const priced = { c: 200000, pi: 3, po: 15, pc: 0.3 };
    expect(applyCatalog({ id: 'm' }, priced, false).cost).toEqual({ input: 3, output: 15, cacheRead: 0.3 });
    expect(applyCatalog({ id: 'm', cost: { input: 1, output: 2 } }, priced, false).cost).toEqual({ input: 1, output: 2 });
    expect(applyCatalog({ id: 'm' }, priced, true).cost).toBeUndefined();
  });
});

describe('resolveModel with a catalog', () => {
  const reg: Registry = {
    warnings: [],
    providers: {
      local: { baseUrl: 'http://localhost:8080/v1', api: 'openai-completions', models: [{ id: 'mine', contextWindow: 8192 }] },
      acme: { baseUrl: 'https://acme.example/v1', api: 'openai-completions', models: [] },
    },
    catalog: { models: { 'acme/x-1': { c: 200000, o: 8192 }, mine: { c: 999999 } } },
  };
  test('an unlisted hosted model gets catalog fields; a manual local window is untouched', () => {
    expect(resolveModel(reg, 'acme/x-1').model.contextWindow).toBe(200000);
    expect(resolveModel(reg, 'acme/x-1').model.maxTokens).toBe(8192);
    expect(resolveModel(reg, 'mine').model.contextWindow).toBe(8192);
    expect(resolveModel(reg, 'acme/unknown-9').model).toEqual({ id: 'unknown-9' });
  });
});

describe('syncCatalog', () => {
  const payload = { p: { models: { m1: { id: 'm1', limit: { context: 32000, output: 4096 } } } } };
  const okFetch = (async () => Response.json(payload)) as unknown as typeof fetch;

  test('the fetch carries an abort signal, so a stalled sync times out instead of parking', async () => {
    let signal: unknown;
    const spy = (async (_url: unknown, init?: { signal?: unknown }) => {
      signal = init?.signal;
      return Response.json(payload);
    }) as unknown as typeof fetch;
    await fetchModelsDev(spy);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  test('the fetch identifies itself with a parmanu User-Agent', async () => {
    let ua: string | undefined;
    const spy = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      ua = init?.headers?.['user-agent'];
      return Response.json(payload);
    }) as unknown as typeof fetch;
    await fetchModelsDev(spy);
    expect(ua).toBe('parmanu');
  });

  test('writes the user catalog and loadCatalog prefers it over the bundle', async () => {
    const env = { ANU_HOME: home() };
    const r = await syncCatalog(env, okFetch);
    expect(r.models).toBe(1);
    expect(existsSync(r.path)).toBe(true);
    expect(loadCatalog(env).models['m1']).toEqual({ c: 32000, o: 4096 });
  });

  test('ANU_MODEL_CATALOG_URL points the sync at a mirror; a bad override fails before any fetch', async () => {
    let url: unknown;
    const spy = (async (u: unknown) => {
      url = u;
      return Response.json(payload);
    }) as unknown as typeof fetch;
    const env = { ANU_HOME: home(), ANU_MODEL_CATALOG_URL: 'http://mirror.local:8080/api.json' };
    await syncCatalog(env, spy);
    expect(String(url)).toBe('http://mirror.local:8080/api.json');
    await expect(syncCatalog({ ...env, ANU_MODEL_CATALOG_URL: 'https://user:pass@mirror.local/api.json' }, spy)).rejects.toThrow(
      'without credentials or a fragment',
    );
    await expect(syncCatalog({ ...env, ANU_MODEL_CATALOG_URL: 'not a url' }, spy)).rejects.toThrow('is not a valid URL');
  });

  test('a failed sync leaves the previous catalog byte-identical', async () => {
    const env = { ANU_HOME: home() };
    mkdirSync(env.ANU_HOME, { recursive: true });
    const path = join(env.ANU_HOME, 'catalog.json');
    writeFileSync(path, '{"models":{"keep":{"c":1}}}\n');
    const boom = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(syncCatalog(env, boom)).rejects.toThrow('offline');
    expect(readFileSync(path, 'utf8')).toBe('{"models":{"keep":{"c":1}}}\n');
    expect(loadCatalog(env).models.keep).toEqual({ c: 1 });
  });
});

test('an unreadable user catalog falls back to the bundle instead of throwing', () => {
  const env = { ANU_HOME: home() };
  mkdirSync(join(env.ANU_HOME, 'catalog.json'), { recursive: true }); // a directory where the file belongs: reading it throws
  expect(Object.keys(loadCatalog(env).models).length).toBeGreaterThan(1000);
});

test('malformed catalog entries are dropped, sound fields kept', () => {
  const env = { ANU_HOME: home() };
  mkdirSync(env.ANU_HOME, { recursive: true });
  writeFileSync(join(env.ANU_HOME, 'catalog.json'), '{"models":{"good":{"c":100,"o":"x","i":["audio"],"pi":2.5,"po":-1,"pc":"x"},"bad":{"c":"big"}}}\n');
  expect(loadCatalog(env).models).toEqual({ good: { c: 100, pi: 2.5 } });
});

test('the bundled catalog is a real snapshot', () => {
  const cat = loadCatalog({ ANU_HOME: home() });
  expect(Object.keys(cat.models).length).toBeGreaterThan(1000);
  // The bundled snapshot carries prices, so a hosted model's cost meter works without a sync.
  expect(Object.values(cat.models).some((m) => m.pi !== undefined || m.po !== undefined)).toBe(true);
});
