/**
 * The npm targets parmanu ships prebuilt: one @parmanu/cli-<key> package per target, holding the anu binary that
 * `bun build --compile --target=<bun>` makes. bin/launch.js holds a copy of the key and package pairs; a test keeps
 * the two equal.
 */
export interface Target {
  /** process.platform-process.arch, with -musl for musl Linux. */
  key: string;
  pkg: string;
  bun: string;
  os: 'win32' | 'darwin' | 'linux';
  cpu: 'x64' | 'arm64';
  libc?: 'glibc' | 'musl';
}

export const HOMEPAGE = 'https://parmanu.dev';

function target(os: Target['os'], cpu: Target['cpu'], libc?: Target['libc']): Target {
  const musl = libc === 'musl' ? '-musl' : '';
  const key = `${os}-${cpu}${musl}`;
  const bun = `bun-${os === 'win32' ? 'windows' : os}-${cpu}${musl}`;
  return { key, pkg: `@parmanu/cli-${key}`, bun, os, cpu, ...(libc ? { libc } : {}) };
}

export const TARGETS: Target[] = [
  target('win32', 'x64'),
  target('win32', 'arm64'),
  target('darwin', 'arm64'),
  target('darwin', 'x64'),
  target('linux', 'x64', 'glibc'),
  target('linux', 'arm64', 'glibc'),
  target('linux', 'x64', 'musl'),
  target('linux', 'arm64', 'musl'),
];

export const binName = (t: Target): string => (t.os === 'win32' ? 'anu.exe' : 'anu');

/** The target for a host, or null when parmanu ships no binary for it. */
export function targetFor(platform: string, arch: string, musl = false): Target | null {
  const key = `${platform}-${arch}${musl ? '-musl' : ''}`;
  return TARGETS.find((t) => t.key === key) ?? null;
}

/** The line bin/launch.js holds between its targets:begin and targets:end comments. */
export function launcherTable(): string {
  return `const TARGETS = ${JSON.stringify(TARGETS.map(({ key, pkg }) => ({ key, pkg })))};`;
}

export function platformPackageJson(t: Target, version: string): Record<string, unknown> {
  return {
    name: t.pkg,
    version,
    description: `The anu binary of parmanu for ${t.key}.`,
    homepage: HOMEPAGE,
    license: 'MIT',
    os: [t.os],
    cpu: [t.cpu],
    ...(t.libc ? { libc: [t.libc] } : {}),
    files: ['bin/'],
  };
}

const SDK_EXPORT = { types: './dist/sdk.d.ts', bun: './src/sdk.ts', default: './dist/sdk.js' };
const SDK_NODE_EXPORT = { types: './dist/sdk.d.ts', bun: './src/sdk-node.ts', default: './dist/sdk.js' };

export function mainPackageJson(base: { description: string }, version: string, targets: Target[] = TARGETS): Record<string, unknown> {
  return {
    name: 'parmanu',
    version,
    description: base.description,
    type: 'module',
    bin: { anu: 'bin/anu.js', parmanu: 'bin/anu.js' },
    files: ['bin/', 'src/', 'dist/', 'docs/', 'README.md', 'LICENSE'],
    // The SDK: bun runs the source; Node gets RpcClient bundled into dist/sdk.js (scripts/release.ts builds it).
    // ./src/* keeps deep imports of the source working.
    exports: {
      '.': SDK_EXPORT,
      './sdk': SDK_EXPORT,
      './sdk-node': SDK_NODE_EXPORT,
      './src/*': './src/*',
      './package.json': './package.json',
    },
    homepage: HOMEPAGE,
    license: 'MIT',
    engines: { node: '>=18' },
    optionalDependencies: Object.fromEntries(targets.map((t) => [t.pkg, version])),
  };
}