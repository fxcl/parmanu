import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Exercise, Lang } from './exercise';

export const DEFAULT_IMAGE = 'parmanu-polyglot:1';

/** Top-level exercise directories the agent must never see: reference solution, docs, approach write-ups. */
const HIDDEN = new Set(['.meta', '.docs', '.approaches']);

const GITIGNORE = ['.anu/', 'node_modules/', 'build/', 'target/', '.gradle/', '__pycache__/', '.pytest_cache/', '.aider*', ''].join('\n');

export interface Prepared {
  dir: string;
  verify: string;
}

/** Turns skipped tests on, the way aider's harness does. Rust and C++ do it with flags in anu-test. */
export function unskip(lang: Lang, text: string): string {
  if (lang === 'javascript') return text.replace(/\bxtest\(/g, 'test(');
  if (lang === 'java') return text.replace(/^[ \t]*@Disabled\([^)]*\)[ \t]*\r?\n/gm, '');
  return text;
}

/** The one test command every agent gets. The mount is read-only; anu-test copies it before building. */
export function testCommand(lang: Lang, dir: string, image = DEFAULT_IMAGE): string {
  const src = resolve(dir).replaceAll('\\', '/');
  if (/\s/.test(src)) throw new Error(`exercise path has a space, which docker --mount cannot take: ${src}`);
  return `docker run --rm --network none --mount type=bind,src=${src},dst=/work,readonly ${image} anu-test ${lang}`;
}

function copyTree(from: string, to: string, skip: Set<string>): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const a = join(from, e.name);
    const b = join(to, e.name);
    if (e.isDirectory()) copyTree(a, b, new Set());
    else if (e.isFile()) copyFileSync(a, b);
  }
}

function agentsMd(verify: string): string {
  return `# Exercise\n\nRun the tests with this command from the repository root:\n\n    ${verify}\n\nThe tests run in a container without network access.\n`;
}

/** Makes `dir` a fresh git repo holding the exercise as the agent should see it. */
export function prepareExercise(ex: Exercise, dir: string, image = DEFAULT_IMAGE): Prepared {
  rmSync(dir, { recursive: true, force: true });
  copyTree(ex.dir, dir, HIDDEN);
  for (const t of ex.test) {
    const p = join(dir, t);
    if (existsSync(p)) writeFileSync(p, unskip(ex.lang, readFileSync(p, 'utf8')));
  }
  const verify = testCommand(ex.lang, dir, image);
  writeFileSync(join(dir, 'anu.toml'), `verify = ${JSON.stringify(verify)}\n`);
  writeFileSync(join(dir, 'AGENTS.md'), agentsMd(verify));
  writeFileSync(join(dir, '.gitignore'), GITIGNORE);
  const g = (...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.name=parmanu-eval', '-c', 'user.email=parmanu-eval@localhost', '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false', ...args], { cwd: dir });
  g('init', '-q');
  g('add', '-A');
  const c = g('commit', '-qm', 'pristine exercise');
  if (c.exitCode !== 0) throw new Error(`git commit failed in ${dir}: ${c.stderr.toString()}`);
  return { dir, verify };
}
