import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { settingsHome } from '../config/settings';
import { USER_AGENT } from '../llm/transport';
import bundledText from './catalog.json' with { type: 'text' };
import type { ModelDef } from './registry';

type Env = Record<string, string | undefined>;

/** One trimmed models.dev entry; the one-letter keys keep the bundled file small. */
export interface CatalogEntry {
  /** Context window, tokens. */
  c: number;
  /** Output limit, tokens. */
  o?: number;
  /** Whether the model reasons. */
  r?: boolean;
  /** Input modalities parmanu can use ('text' | 'image'); absent means text. */
  i?: string[];
  /** Input price, US dollars per million tokens; absent means no price is known. */
  pi?: number;
  /** Output price, US dollars per million tokens. */
  po?: number;
  /** Cache-read price, US dollars per million tokens. */
  pc?: number;
}

export interface Catalog {
  /** When the bundled snapshot was generated (ISO date), or when the user's copy was synced. */
  generated?: string;
  /** Canonical model id -> entry. Conflicts already took the smallest limits at trim time. */
  models: Record<string, CatalogEntry>;
}

export const MODELS_DEV_URL = 'https://models.dev/api.json';

/**
 * Where a catalog sync fetches from: ANU_MODEL_CATALOG_URL (a mirror inside your own network, say) or models.dev.
 * The override must be a plain http(s) URL — no embedded credentials or fragment to leak into logs or error text.
 */
export function catalogUrl(env: Env): string {
  const raw = env.ANU_MODEL_CATALOG_URL?.trim();
  if (!raw) return MODELS_DEV_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('ANU_MODEL_CATALOG_URL is not a valid URL; keeping the current catalog');
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.hash) {
    throw new Error('ANU_MODEL_CATALOG_URL must be an http(s) URL without credentials or a fragment; keeping the current catalog');
  }
  return u.toString();
}

function parseCatalog(text: string): Catalog | null {
  try {
    const j = JSON.parse(text) as Catalog;
    if (!j || typeof j !== 'object' || !j.models || typeof j.models !== 'object') return null;
    // Entries are checked field by field: a hand-edited or half-synced file drops its bad entries
    // instead of feeding wrong-typed limits into resolved model definitions.
    const models: Record<string, CatalogEntry> = {};
    for (const [id, raw] of Object.entries(j.models)) {
      const e = raw as CatalogEntry | null;
      if (!e || typeof e !== 'object' || typeof e.c !== 'number' || !Number.isFinite(e.c) || e.c <= 0) continue;
      const entry: CatalogEntry = { c: e.c };
      if (typeof e.o === 'number' && Number.isFinite(e.o) && e.o > 0) entry.o = e.o;
      if (typeof e.r === 'boolean') entry.r = e.r;
      // A price of zero is a price (a free model); a negative or non-numeric one is not.
      for (const [from, to] of [['pi', 'pi'], ['po', 'po'], ['pc', 'pc']] as const) {
        const v = (e as unknown as Record<string, unknown>)[from];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) entry[to] = v;
      }
      if (Array.isArray(e.i)) {
        const inputs = e.i.filter((x): x is 'text' | 'image' => x === 'text' || x === 'image');
        if (inputs.length) entry.i = inputs;
      }
      models[id] = entry;
    }
    return { ...(typeof j.generated === 'string' ? { generated: j.generated } : {}), models };
  } catch {
    return null;
  }
}

// The text import is typed as the parsed JSON literal; what we want is the file's text.
const bundled: Catalog = parseCatalog(bundledText as unknown as string) ?? { models: {} };

/** The user's synced catalog when it parses, else the bundled snapshot. A broken sync never breaks startup. */
export function loadCatalog(env: Env): Catalog {
  const mine = join(settingsHome(env), 'catalog.json');
  if (existsSync(mine)) {
    try {
      const parsed = parseCatalog(readFileSync(mine, 'utf8'));
      if (parsed) return parsed;
    } catch {
      // An unreadable user copy (bad permissions, a directory in its place, a race with a sync)
      // falls through to the bundled snapshot like a broken one does.
    }
  }
  return bundled;
}

/**
 * Looks an entry up by the id the person typed. Canonical ids match exactly; a bare id matches when exactly
 * one canonical id ends with it, so `deepseek-r1` finds `deepseek/deepseek-r1` but an ambiguous suffix finds nothing.
 */
export function catalogEntry(cat: Catalog, id: string): CatalogEntry | undefined {
  const direct = cat.models[id];
  if (direct) return direct;
  let found: CatalogEntry | undefined;
  let hits = 0;
  for (const [key, entry] of Object.entries(cat.models)) {
    if (key.endsWith(`/${id}`)) {
      found = entry;
      if (++hits > 1) return undefined;
    }
  }
  return found;
}

/**
 * Fills a model's missing fields from the catalog; a manual models.json value always wins. The window and the
 * output limit are model properties only on hosted providers: on the local provider the server was started with
 * a context size of its own, and the probe (or ANU_CTX) must keep the last word there.
 */
export function applyCatalog(def: ModelDef, entry: CatalogEntry | undefined, local: boolean): ModelDef {
  if (!entry) return def;
  const out: ModelDef = { ...def };
  if (!local) {
    out.contextWindow ??= entry.c;
    if (entry.o !== undefined) out.maxTokens ??= entry.o;
    // A local server's tokens are not billed at a hosted model's rates; a manual cost still wins everywhere.
    if (!out.cost && (entry.pi !== undefined || entry.po !== undefined)) {
      out.cost = { input: entry.pi ?? 0, output: entry.po ?? 0, ...(entry.pc !== undefined ? { cacheRead: entry.pc } : {}) };
    }
  }
  if (entry.r !== undefined) out.reasoning ??= entry.r;
  const inputs = entry.i?.filter((x): x is 'text' | 'image' => x === 'text' || x === 'image');
  if (inputs?.length && !out.input) out.input = inputs;
  return out;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const price = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * models.dev's api.json, trimmed to what parmanu reads: deduplicated by canonical id across providers, and
 * when providers disagree the smallest context/output wins, so a copied-down hosted limit cannot overstate.
 */
export function trimModelsDev(raw: unknown): Catalog {
  const models: Record<string, CatalogEntry> = {};
  if (!raw || typeof raw !== 'object') return { models };
  for (const p of Object.values(raw as Record<string, unknown>)) {
    const list = (p as { models?: unknown } | null)?.models;
    if (!list || typeof list !== 'object') continue;
    for (const [mid, m] of Object.entries(list as Record<string, unknown>)) {
      const mm = m as Record<string, any>;
      const ctx = num(mm?.limit?.context);
      if (!ctx) continue;
      const id = typeof mm?.canonical_model_id === 'string' && mm.canonical_model_id ? mm.canonical_model_id : mid;
      const entry: CatalogEntry = { c: ctx };
      const out = num(mm?.limit?.output);
      if (out) entry.o = out;
      if (mm?.reasoning === true) entry.r = true;
      const pi = price(mm?.cost?.input);
      if (pi !== undefined) entry.pi = pi;
      const po = price(mm?.cost?.output);
      if (po !== undefined) entry.po = po;
      const pc = price(mm?.cost?.cache_read);
      if (pc !== undefined) entry.pc = pc;
      const inputs = (mm?.modalities?.input as unknown[] | undefined)?.filter((x) => x === 'text' || x === 'image') as string[] | undefined;
      if (inputs?.length && !(inputs.length === 1 && inputs[0] === 'text')) entry.i = inputs;
      const prev = models[id];
      if (!prev) {
        models[id] = entry;
      } else {
        prev.c = Math.min(prev.c, entry.c);
        if (entry.o !== undefined) prev.o = prev.o === undefined ? entry.o : Math.min(prev.o, entry.o);
        prev.r = prev.r || entry.r;
        if (!prev.i && entry.i) prev.i = entry.i;
        if (entry.pi !== undefined) prev.pi = prev.pi === undefined ? entry.pi : Math.min(prev.pi, entry.pi);
        if (entry.po !== undefined) prev.po = prev.po === undefined ? entry.po : Math.min(prev.po, entry.po);
        if (entry.pc !== undefined) prev.pc = prev.pc === undefined ? entry.pc : Math.min(prev.pc, entry.pc);
      }
    }
  }
  return { generated: new Date().toISOString().slice(0, 10), models };
}

export async function fetchModelsDev(fetchFn: typeof fetch = fetch, url: string = MODELS_DEV_URL): Promise<unknown> {
  // Bounded: a stalled connection must fail (and keep the current catalog) instead of parking forever.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetchFn(url, { signal: ctl.signal, headers: { 'user-agent': USER_AGENT } });
    if (!res.ok) throw new Error(`the model catalog answered HTTP ${res.status}; keeping the current catalog`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the trimmed catalog to the user's settings home atomically; a failed fetch leaves the old copy untouched. */
export async function syncCatalog(env: Env, fetchFn: typeof fetch = fetch): Promise<{ path: string; models: number }> {
  const catalog = trimModelsDev(await fetchModelsDev(fetchFn, catalogUrl(env)));
  if (!Object.keys(catalog.models).length) throw new Error('the model catalog returned no models; keeping the current catalog');
  const home = settingsHome(env);
  mkdirSync(home, { recursive: true });
  const path = join(home, 'catalog.json');
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(catalog)}\n`);
  renameSync(tmp, path);
  return { path, models: Object.keys(catalog.models).length };
}
