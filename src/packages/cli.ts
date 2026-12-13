import { resolve } from 'node:path';
import type { Env } from '../config/settings';
import { isTrusted } from '../config/trust';
import { addMarketplace, install, listMarketplaces, removeMarketplace, updateMarketplaces } from './marketplace';
import { packageResources, summary } from './resources';
import { readManifest, removePackage, type StoreCtx, storeBase, updatePackages } from './store';

export const PACKAGE_COMMANDS = ['install', 'remove', 'update', 'list', 'marketplace'];

export const PACKAGES_USAGE = `Usage:
  anu install <source> [-l]       a package or Claude Code plugin: a path, git:<url>, github:<owner>/<repo>, npm:<name>, or plugin@marketplace
  anu remove <name> [-l]          remove an installed package
  anu update [name] [-l]          git pull or npm update installed packages (a linked path is read in place)
  anu list                        installed packages, global and this project's
  anu marketplace add <source>    add a Claude Code marketplace (a path or a git source)
  anu marketplace list | update [name] | remove <name>
  -l installs into this project's .anu/packages.json, which loads once you trust the project (anu trust).`;

interface IO {
  cwd: string;
  env: Env;
  out(s: string): void;
  err(s: string): void;
}

/** `anu install | remove | update | list | marketplace ...`. Returns the exit code. */
export function packagesMain(cmd: string, argv: string[], io: IO): number {
  const local = argv.includes('-l') || argv.includes('--local');
  const args = argv.filter((a) => a !== '-l' && a !== '--local');
  if (args.includes('-h') || args.includes('--help')) {
    io.out(PACKAGES_USAGE);
    return 0;
  }
  const root = resolve(io.cwd);
  const c: StoreCtx = { env: io.env, root, local };
  try {
    if (cmd === 'install') {
      if (args.length !== 1) throw new Usage();
      const { entry, res } = install(args[0]!, c);
      io.out(`Installed ${entry.name} (${res.kind === 'claude-plugin' ? 'Claude Code plugin' : 'package'}, ${entry.kind}): ${summary(res)}`);
      for (const w of res.warnings) io.err(`warning: ${w}`);
      if (res.agents.length) io.out('Its agents load once parmanu has subagents.');
      if (local && !isTrusted(io.env, root)) io.out('It loads in this project once you trust it: anu trust');
      return 0;
    }
    if (cmd === 'remove') {
      if (args.length !== 1) throw new Usage();
      const e = removePackage(args[0]!, c);
      io.out(`Removed ${e.name}${e.kind === 'path' ? ` (${e.dir} is left in place)` : ''}`);
      return 0;
    }
    if (cmd === 'update') {
      if (args.length > 1) throw new Usage();
      const lines = updatePackages(args[0], c);
      io.out(lines.length ? lines.join('\n') : 'No packages installed.');
      return lines.some((l) => l.includes('update failed')) ? 1 : 0;
    }
    if (cmd === 'list') {
      const lines: string[] = [];
      for (const [label, ctx] of [
        ['global', { ...c, local: false }],
        ['this project', { ...c, local: true }],
      ] as const) {
        const ps = readManifest(storeBase(ctx)).packages;
        if (!ps.length) continue;
        lines.push(`${label}:`);
        for (const p of ps) lines.push(`  ${p.name}  ${summary(packageResources(p.dir))}  (${p.source})`);
      }
      io.out(lines.length ? lines.join('\n') : 'No packages installed. Add one with: anu install <source>');
      return 0;
    }
    // marketplace
    const [sub, ...rest] = args;
    if (sub === 'add' && rest.length === 1) {
      const { entry, catalog } = addMarketplace(rest[0]!, c);
      io.out(`Added marketplace ${entry.name}: ${catalog.plugins.length} plugin(s). Install one with: anu install <plugin>@${entry.name}`);
      return 0;
    }
    if (sub === 'list' && !rest.length) {
      const lines = listMarketplaces(c);
      io.out(lines.length ? lines.join('\n') : 'No marketplaces. Add one with: anu marketplace add <source>');
      return 0;
    }
    if (sub === 'update' && rest.length <= 1) {
      const lines = updateMarketplaces(rest[0], c);
      io.out(lines.length ? lines.join('\n') : 'No marketplaces.');
      return lines.some((l) => l.includes('update failed')) ? 1 : 0;
    }
    if (sub === 'remove' && rest.length === 1) {
      io.out(`Removed marketplace ${removeMarketplace(rest[0]!, c).name}`);
      return 0;
    }
    throw new Usage();
  } catch (e) {
    if (e instanceof Usage) io.err(PACKAGES_USAGE);
    else io.err(`anu ${cmd}: ${(e as Error).message}`);
    return 1;
  }
}

class Usage extends Error {}
