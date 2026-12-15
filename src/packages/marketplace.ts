import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PackageResources } from './resources';
import { installPackage, type MarketEntry, type PackageEntry, parseSource, readManifest, run, type StoreCtx, storeBase, writeManifest } from './store';

export interface CatalogPlugin {
  name: string;
  /** A source installPackage takes: an absolute path or git:<url>. */
  source: string;
  description: string;
}

export interface Catalog {
  name: string;
  plugins: CatalogPlugin[];
}

/**
 * Reads a Claude Code marketplace: .claude-plugin/marketplace.json with a name and plugins. A plugin's source is a path
 * relative to the marketplace (under metadata.pluginRoot when set), { source: "github", repo }, { source: "url", url }, or
 * { source: "npm", package, version? }.
 */
export function readCatalog(dir: string): Catalog {
  const p = join(dir, '.claude-plugin', 'marketplace.json');
  if (!existsSync(p)) throw new Error(`${dir} has no .claude-plugin/marketplace.json`);
  let j: { name?: unknown; plugins?: unknown; metadata?: { pluginRoot?: unknown } };
  try {
    j = JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`${p}: not valid JSON (${(e as Error).message})`);
  }
  if (typeof j.name !== 'string' || !j.name.trim()) throw new Error(`${p}: no "name"`);
  const pluginRoot = typeof j.metadata?.pluginRoot === 'string' ? j.metadata.pluginRoot : '.';
  const plugins: CatalogPlugin[] = [];
  for (const x of (Array.isArray(j.plugins) ? j.plugins : []) as Array<Record<string, unknown> | null>) {
    if (!x || typeof x.name !== 'string') continue;
    const s = x.source as unknown;
    let source = '';
    if (typeof s === 'string') source = resolve(dir, pluginRoot, s);
    else if (s && typeof s === 'object') {
      const o = s as { source?: unknown; repo?: unknown; url?: unknown; package?: unknown; version?: unknown };
      if (o.source === 'npm' && typeof o.package === 'string') source = `npm:${o.package}${typeof o.version === 'string' && o.version ? `@${o.version}` : ''}`;
      else if (o.source === 'github' && typeof o.repo === 'string') source = `git:https://github.com/${o.repo.replace(/\.git$/, '')}.git`;
      else if ((o.source === 'url' || o.source === 'git') && typeof o.url === 'string') source = `git:${o.url}`;
    }
    if (source) plugins.push({ name: x.name, source, description: typeof x.description === 'string' ? x.description : '' });
  }
  return { name: j.name.trim(), plugins };
}

/** Adds a marketplace from a path (read in place) or a git source (cloned into <store>/marketplaces/<name>). */
export function addMarketplace(source: string, c: StoreCtx): { entry: MarketEntry; catalog: Catalog } {
  const base = storeBase(c);
  const m = readManifest(base);
  const src = parseSource(source, c.root);
  if (src.kind === 'npm') throw new Error('a marketplace is a directory or a git repository, not an npm package');
  let dir = src.target;
  if (src.kind === 'git') {
    dir = join(base, 'marketplaces', src.name);
    if (existsSync(dir)) throw new Error(`${dir} already exists`);
    mkdirSync(join(dir, '..'), { recursive: true });
    const r = (c.run ?? run)('git', ['-c', 'core.fsmonitor=false', 'clone', '--depth', '1', src.target, dir], base);
    if (r.code !== 0) throw new Error(`git clone ${src.target} failed: ${r.out.split('\n').pop()}`);
  }
  let catalog: Catalog;
  try {
    catalog = readCatalog(dir);
    if (m.marketplaces.some((x) => x.name === catalog.name)) throw new Error(`a marketplace named ${catalog.name} is already added`);
  } catch (e) {
    if (src.kind === 'git') rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const entry: MarketEntry = { name: catalog.name, source: source.trim(), kind: src.kind, dir };
  writeManifest(base, { ...m, marketplaces: [...m.marketplaces, entry] });
  return { entry, catalog };
}

export function removeMarketplace(name: string, c: StoreCtx): MarketEntry {
  const base = storeBase(c);
  const m = readManifest(base);
  const entry = m.marketplaces.find((x) => x.name === name);
  if (!entry) throw new Error(`no marketplace named ${name}`);
  if (entry.kind === 'git' && entry.dir.startsWith(join(base, 'marketplaces'))) rmSync(entry.dir, { recursive: true, force: true });
  writeManifest(base, { ...m, marketplaces: m.marketplaces.filter((x) => x !== entry) });
  return entry;
}

/** Pulls one cloned marketplace or all; a path marketplace is read in place. One line each. */
export function updateMarketplaces(name: string | undefined, c: StoreCtx): string[] {
  const base = storeBase(c);
  const all = readManifest(base).marketplaces;
  const list = name ? all.filter((x) => x.name === name) : all;
  if (name && !list.length) throw new Error(`no marketplace named ${name}`);
  return list.map((x) => {
    if (x.kind === 'path') return `${x.name}: read in place from ${x.dir}`;
    const r = (c.run ?? run)('git', ['-c', 'core.fsmonitor=false', '-C', x.dir, 'pull', '--ff-only'], base);
    return r.code === 0 ? `${x.name}: updated` : `${x.name}: update failed: ${r.out.split('\n').pop()}`;
  });
}

/** One line per marketplace and its plugins, for `anu marketplace list`. */
export function listMarketplaces(c: StoreCtx): string[] {
  const out: string[] = [];
  for (const x of readManifest(storeBase(c)).marketplaces) {
    try {
      const cat = readCatalog(x.dir);
      out.push(`${x.name}  (${x.source})`);
      for (const p of cat.plugins) out.push(`  ${p.name}@${x.name}${p.description ? `  ${p.description}` : ''}`);
    } catch (e) {
      out.push(`${x.name}  (${x.source}): ${(e as Error).message}`);
    }
  }
  return out;
}

/** "plugin@marketplace": a plugin from an added marketplace (not a path or a URL). */
export const MARKET_SPEC = /^([\w.-]+)@([\w.-]+)$/;

/** Installs a source, where plugin@marketplace is looked up in the marketplaces added globally. */
export function install(spec: string, c: StoreCtx): { entry: PackageEntry; res: PackageResources } {
  const m = MARKET_SPEC.exec(spec.trim());
  if (!m || existsSync(resolve(c.root, spec.trim()))) return installPackage(spec, c);
  const [, plugin, market] = m;
  const entry = readManifest(storeBase({ ...c, local: false })).marketplaces.find((x) => x.name === market);
  if (!entry) throw new Error(`no marketplace named ${market} (add it with: anu marketplace add <source>)`);
  const p = readCatalog(entry.dir).plugins.find((x) => x.name === plugin);
  if (!p) throw new Error(`${market} has no plugin named ${plugin}`);
  return installPackage(p.source, c);
}
