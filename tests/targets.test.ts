import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { binName, HOMEPAGE, launcherTable, mainPackageJson, platformPackageJson, TARGETS, targetFor } from '../scripts/targets';

describe('targets', () => {
  test('eight targets, each with its package and bun compile target', () => {
    expect(TARGETS.map((t) => [t.key, t.pkg, t.bun])).toEqual([
      ['win32-x64', '@parmanu/cli-win32-x64', 'bun-windows-x64'],
      ['win32-arm64', '@parmanu/cli-win32-arm64', 'bun-windows-arm64'],
      ['darwin-arm64', '@parmanu/cli-darwin-arm64', 'bun-darwin-arm64'],
      ['darwin-x64', '@parmanu/cli-darwin-x64', 'bun-darwin-x64'],
      ['linux-x64', '@parmanu/cli-linux-x64', 'bun-linux-x64'],
      ['linux-arm64', '@parmanu/cli-linux-arm64', 'bun-linux-arm64'],
      ['linux-x64-musl', '@parmanu/cli-linux-x64-musl', 'bun-linux-x64-musl'],
      ['linux-arm64-musl', '@parmanu/cli-linux-arm64-musl', 'bun-linux-arm64-musl'],
    ]);
  });

  test('targetFor maps platform, arch and libc; unknown hosts get null', () => {
    expect(targetFor('win32', 'x64')?.key).toBe('win32-x64');
    expect(targetFor('linux', 'x64', false)?.key).toBe('linux-x64');
    expect(targetFor('linux', 'arm64', true)?.key).toBe('linux-arm64-musl');
    expect(targetFor('freebsd', 'x64')).toBeNull();
    expect(targetFor('linux', 'ia32')).toBeNull();
  });

  test('the binary is anu.exe on Windows targets only', () => {
    expect(binName(targetFor('win32', 'arm64')!)).toBe('anu.exe');
    expect(binName(targetFor('darwin', 'arm64')!)).toBe('anu');
  });

  test('a platform package declares os, cpu and, on linux, libc', () => {
    expect(platformPackageJson(targetFor('linux', 'x64', true)!, '1.2.3')).toEqual({
      name: '@parmanu/cli-linux-x64-musl',
      version: '1.2.3',
      description: 'The anu binary of parmanu for linux-x64-musl.',
      homepage: HOMEPAGE,
      license: 'MIT',
      os: ['linux'],
      cpu: ['x64'],
      libc: ['musl'],
      files: ['bin/'],
    });
    const win = platformPackageJson(targetFor('win32', 'x64')!, '1.2.3');
    expect(win.libc).toBeUndefined();
    expect(win.os).toEqual(['win32']);
  });

  test('the main package pins every platform package and has no scripts', () => {
    const pj = mainPackageJson({ description: 'd' }, '1.2.3');
    expect(pj.name).toBe('parmanu');
    expect(pj.bin).toEqual({ anu: 'bin/anu.js', parmanu: 'bin/anu.js' });
    expect(pj.files).toEqual(['bin/', 'src/', 'dist/', 'docs/', 'README.md', 'LICENSE']);
    expect(pj.homepage).toBe('https://parmanu.dev');
    expect(pj.optionalDependencies).toEqual(Object.fromEntries(TARGETS.map((t) => [t.pkg, '1.2.3'])));
    expect(pj.scripts).toBeUndefined();
    expect(pj.devDependencies).toBeUndefined();
    const one = mainPackageJson({ description: 'd' }, '1.2.3', [targetFor('win32', 'x64')!]);
    expect(one.optionalDependencies).toEqual({ '@parmanu/cli-win32-x64': '1.2.3' });
  });

  test('the main package exports the SDK: types and node get the bundle, bun the source', () => {
    const sdk = { types: './dist/sdk.d.ts', bun: './src/sdk.ts', default: './dist/sdk.js' };
    const expected = {
      '.': sdk,
      './sdk': sdk,
      './sdk-node': { types: './dist/sdk.d.ts', bun: './src/sdk-node.ts', default: './dist/sdk.js' },
      './src/*': './src/*',
      './package.json': './package.json',
    };
    expect(mainPackageJson({ description: 'd' }, '1.2.3').exports).toEqual(expected);
    // The committed root package.json carries the same exports by hand; keep the copies from drifting.
    const root = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')) as { exports: unknown };
    expect(root.exports).toEqual(expected);
  });

  test('the launcher table is one line of key and package pairs', () => {
    const line = launcherTable();
    expect(line.startsWith('const TARGETS = [')).toBe(true);
    expect(line.endsWith('];')).toBe(true);
    expect(JSON.parse(line.slice('const TARGETS = '.length, -1))).toEqual(TARGETS.map((t) => ({ key: t.key, pkg: t.pkg })));
  });
});