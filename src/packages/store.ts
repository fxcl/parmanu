import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { type Env, settingsHome } from '../config/settings';
import { cleanName, isEmpty, type PackageResources, packageResources } from './resources';

/** One installed package: where it came from and the directory parmanu reads. */
export interface PackageEntry {
  name: string;
  source: string;
  kind: 'path' | 'git' | 'npm';
  dir: string;
}

/** A marketplace: a catalog of plugins (.claude-plugin/marketplace.json) in a directory. */
export interface MarketEntry {
  name: string;
  source: string;
  kind: 'path' | 'git';
  dir: string;
}

export interface Manifest {
  packages: PackageEntry[];
  marketplaces: MarketEntry[];
}

/** Runs a program with no shell (npm goes through the shell on Windows, where it is npm.cmd). */
export type Runner = (cmd: string, args: string[], cwd: string) => { code: number; out: string };

export const run: Runner = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' && cmd === 'npm' });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim() };
};

export interface StoreCtx {
  env: Env;
  root: string;
  /** -l: the project's .anu/packages.json instead of parmanu home's. */
  local?: boolean;
  /** Tests pass a fake for npm. */
  run?: Runner;
}

/** The folder that holds packages.json and packages/: parmanu home, or the project's .anu with -l. */
export const storeBase = (c: StoreCtx): string => (c.local ? join(c.root, '.anu') : settingsHome(c.env));

export function readManifest(base: string): Manifest {
  const p = join(base, 'packages.json');
  if (!existsSync(p)) return { packages: [], marketplaces: [] };
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as Partial<Manifest>;
    return { packages: Array.isArray(j.packages) ? j.packages : [], marketplaces: Array.isArray(j.marketplaces) ? j.marketplaces : [] };
  } catch (e) {
    throw new Error(`${p}: not valid JSON (${(e as Error).message})`);
  }
}

export function writeManifest(base: string, m: Manifest): void {
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'packages.json'), `${JSON.stringify(m, null, 2)}\n`);
}

/** A source as typed: npm:<spec>, git:<url>, github:<owner>/<repo>, a git URL, or a local path. */
export interface Source {
  kind: 'path' | 'git' | 'npm';
  /** The path made absolute, the URL to clone, or the npm spec. */
  target: string;
  /** The name it installs under until the package says its own. */
  name: string;
}

const GIT_URL = /^(?:https?:\/\/|ssh:\/\/|git@)[^\s]+$/;

export function parseSource(s: string, cwd: string): Source {
  const t = s.trim();
  if (t.startsWith('npm:')) {
    const spec = t.slice(4).trim();
    if (!spec) throw new Error('npm: needs a package name');
    // "@scope/name@1.2" and "name@^1" are the package "@scope/name" and "name".
    const pkg = spec.startsWith('@') ? `@${spec.slice(1).split('@')[0]}` : spec.split('@')[0]!;
    return { kind: 'npm', target: spec, name: pkg };
  }
  if (t.startsWith('github:')) {
    const repo = t.slice(7).replace(/\.git$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`github: wants owner/repo, not ${repo}`);
    return { kind: 'git', target: `https://github.com/${repo}.git`, name: cleanName(repo) };
  }
  const url = t.startsWith('git:') ? t.slice(4).trim() : GIT_URL.test(t) ? t : '';
  if (url) return { kind: 'git', target: url, name: cleanName(url.replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop() ?? url) };
  const p = resolve(cwd, t);
  if (!existsSync(p)) throw new Error(`no such directory: ${p} (a git source starts with git: or https://, an npm one with npm:)`);
  return { kind: 'path', target: p, name: cleanName(p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p) };
}

/** Where npm packages go under a store: one shared prefix, so they share node_modules. */
const npmPrefix = (base: string) => join(base, 'packages', '_npm');

/** Places a source's files (clone, npm install, or nothing for a path) and returns the directory. */
function fetchSource(src: Source, dest: string, base: string, runner: Runner): string {
  if (src.kind === 'path') return src.target;
  if (src.kind === 'git') {
    if (existsSync(dest)) throw new Error(`${dest} already exists`);
    mkdirSync(join(dest, '..'), { recursive: true });
    const r = runner('git', ['-c', 'core.fsmonitor=false', 'clone', '--depth', '1', src.target, dest], base);
    if (r.code !== 0) throw new Error(`git clone ${src.target} failed: ${r.out.split('\n').pop()}`);
    return dest;
  }
  const prefix = npmPrefix(base);
  mkdirSync(prefix, { recursive: true });
  const r = runner('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', src.target], base);
  if (r.code !== 0) throw new Error(`npm install ${src.target} failed: ${r.out.split('\n').pop()}`);
  return join(prefix, 'node_modules', src.name);
}

/** Installs a package and records it. The name is the package's own (plugin.json or package.json), else the source's. */
export function installPackage(source: string, c: StoreCtx): { entry: PackageEntry; res: PackageResources } {
  const base = storeBase(c);
  const runner = c.run ?? run;
  const m = readManifest(base);
  const src = parseSource(source, c.root);
  if (m.packages.some((p) => p.name === cleanName(src.name))) throw new Error(`${cleanName(src.name)} is already installed (parmanu remove ${cleanName(src.name)} first)`);
  const dir = fetchSource(src, join(base, 'packages', cleanName(src.name)), base, runner);
  const res = packageResources(dir);
  if (m.packages.some((p) => p.name === res.name)) {
    if (src.kind === 'git') rmSync(dir, { recursive: true, force: true });
    throw new Error(`${res.name} is already installed (parmanu remove ${res.name} first)`);
  }
  if (isEmpty(res)) res.warnings.push(`${res.name}: found no skills, prompts, extensions, themes, hooks or agents in ${dir}`);
  const entry: PackageEntry = { name: res.name, source: source.trim(), kind: src.kind, dir };
  writeManifest(base, { ...m, packages: [...m.packages, entry] });
  return { entry, res };
}

/** Whether a directory is inside another (so remove only deletes what parmanu placed). */
const inside = (dir: string, parent: string) => {
  const r = relative(parent, dir);
  return Boolean(r) && !r.startsWith('..') && !isAbsolute(r);
};

/** Removes a package from the manifest; a clone parmanu made is deleted, an npm package uninstalled, a linked path left alone. */
export function removePackage(name: string, c: StoreCtx): PackageEntry {
  const base = storeBase(c);
  const m = readManifest(base);
  const entry = m.packages.find((p) => p.name === name);
  if (!entry) throw new Error(`no package named ${name}${c.local ? ' in this project' : ''}`);
  if (entry.kind === 'git' && inside(entry.dir, join(base, 'packages'))) rmSync(entry.dir, { recursive: true, force: true });
  if (entry.kind === 'npm') (c.run ?? run)('npm', ['uninstall', '--prefix', npmPrefix(base), '--no-audit', '--no-fund', parseSource(entry.source, c.root).name], base);
  writeManifest(base, { ...m, packages: m.packages.filter((p) => p !== entry) });
  return entry;
}

/** Updates one package or all: git pull --ff-only, npm update; a linked path has nothing to update. One line each. */
export function updatePackages(name: string | undefined, c: StoreCtx): string[] {
  const base = storeBase(c);
  const runner = c.run ?? run;
  const all = readManifest(base).packages;
  const list = name ? all.filter((p) => p.name === name) : all;
  if (name && !list.length) throw new Error(`no package named ${name}${c.local ? ' in this project' : ''}`);
  return list.map((p) => {
    if (p.kind === 'path') return `${p.name}: linked to ${p.dir}, nothing to update`;
    const r =
      p.kind === 'git'
        ? runner('git', ['-c', 'core.fsmonitor=false', '-C', p.dir, 'pull', '--ff-only'], base)
        : runner('npm', ['update', '--prefix', npmPrefix(base), '--no-audit', '--no-fund', parseSource(p.source, c.root).name], base);
    return r.code === 0 ? `${p.name}: updated` : `${p.name}: update failed: ${r.out.split('\n').pop()}`;
  });
}

/**
 * The packages a chat loads, as resources: the project's (.anu/packages.json, trusted projects only) before the
 * global ones (with includeGlobal). A package that cannot be read becomes a warning.
 */
export function loadPackages(o: { env: Env; root: string; trusted: boolean; includeGlobal: boolean }): { packages: PackageResources[]; warnings: string[] } {
  const bases = [...(o.trusted ? [join(o.root, '.anu')] : []), ...(o.includeGlobal ? [settingsHome(o.env)] : [])];
  const packages: PackageResources[] = [];
  const warnings: string[] = [];
  for (const base of bases) {
    let m: Manifest;
    try {
      m = readManifest(base);
    } catch (e) {
      warnings.push((e as Error).message);
      continue;
    }
    for (const p of m.packages) {
      const r = packageResources(p.dir);
      r.name = p.name;
      packages.push(r);
      warnings.push(...r.warnings);
    }
  }
  return { packages, warnings };
}
