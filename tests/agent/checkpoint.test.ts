import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atCheckpoint, filesProblem, MAX_CHECKPOINT_BYTES, restoreCheckpoint, takeCheckpoint, writeFiles } from '../../src/agent/checkpoint';
import { revertFiles, snapshotBaseline } from '../../src/git/git';
import { execPrefix, runShell, shellArgv } from '../../src/tools/shell';
import * as util from '../../src/util';
import { makeRepo } from '../helpers/repo';

describe('checkpoint', () => {
  test('restores edited, new and deleted files, and removes files added after it', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const base = snapshotBaseline(root);
    writeFileSync(join(root, 'a.txt'), 'a1\n');
    writeFileSync(join(root, 'new.txt'), 'n1\n');
    const cp = takeCheckpoint(root, base);
    expect(atCheckpoint(root, base, cp)).toBe(true);

    writeFileSync(join(root, 'a.txt'), 'a2\n');
    writeFileSync(join(root, 'b.txt'), 'b2\n');
    writeFileSync(join(root, 'later.txt'), 'x\n');
    expect(atCheckpoint(root, base, cp)).toBe(false);

    restoreCheckpoint(root, base, cp);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b0\n');
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('n1\n');
    expect(existsSync(join(root, 'later.txt'))).toBe(false);
    expect(atCheckpoint(root, base, cp)).toBe(true);
  });

  test('a case-only rename in one plan lands under the new spelling on a case-insensitive volume', () => {
    const root = makeRepo({ 'Name.txt': 'old\n' });
    expect(writeFiles(root, { 'Name.txt': null, 'name.txt': 'new\n' })).toBeNull();
    expect(readdirSync(root)).toContain('name.txt');
    expect(readdirSync(root)).not.toContain('Name.txt');
    expect(readFileSync(join(root, 'name.txt'), 'utf8')).toBe('new\n');
  });

  test('a file over the snapshot limit is named, not stored, and an undo never removes it', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    const big = join(root, 'big.bin');
    writeFileSync(big, Buffer.alloc(MAX_CHECKPOINT_BYTES + 1, 0x61));
    const cp = takeCheckpoint(root, base);
    expect(cp.skipped).toEqual(['big.bin']);
    expect(cp.files['big.bin']).toBeUndefined();
    expect(cp.binary?.['big.bin']).toBeUndefined();

    // Changed after the checkpoint: an undo cannot put it back and must leave it alone.
    writeFileSync(big, Buffer.alloc(MAX_CHECKPOINT_BYTES + 2, 0x62));
    expect(restoreCheckpoint(root, base, cp)).toBeNull();
    expect(existsSync(big)).toBe(true);
    expect(readFileSync(big).length).toBe(MAX_CHECKPOINT_BYTES + 2);
  });

  test('a checkpoint whose skipped list is malformed is damaged', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    expect(restoreCheckpoint(root, base, { files: {}, diff: '', skipped: [5 as unknown as string] })).toBe('the checkpoint is damaged');
    expect(restoreCheckpoint(root, base, { files: {}, diff: '', skipped: 'big.bin' as unknown as string[] })).toBe('the checkpoint is damaged');
  });

  test('a file that is not UTF-8 is kept as its bytes and comes back byte for byte; old checkpoints still restore', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    writeFileSync(join(root, 'logo.png'), png);
    const cp = takeCheckpoint(root, base);
    expect(cp.binary).toEqual({ 'logo.png': png.toString('base64') });
    expect(cp.files).toEqual({});
    writeFileSync(join(root, 'logo.png'), 'changed');
    expect(atCheckpoint(root, base, cp)).toBe(false);
    expect(restoreCheckpoint(root, base, cp)).toBeNull();
    expect(readFileSync(join(root, 'logo.png'))).toEqual(png);
    expect(atCheckpoint(root, base, cp)).toBe(true);
    // Written before binary files were kept: text only, no `binary`.
    writeFileSync(join(root, 'a.txt'), 'a1\n');
    expect(restoreCheckpoint(root, base, { files: { 'a.txt': 'old\n' }, diff: '' })).toBeNull();
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('old\n');
  });

  test('a directory where a changed file was is not read; the checkpoint says the file is gone', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    rmSync(join(root, 'a.txt'));
    mkdirSync(join(root, 'a.txt'));
    const cp = takeCheckpoint(root, base);
    expect(cp.files['a.txt']).toBeNull();
    expect(atCheckpoint(root, base, cp)).toBe(true);
  });

  test('nothing is written when a file to put back is a directory now; the reason names it', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const base = snapshotBaseline(root);
    writeFileSync(join(root, 'a.txt'), 'a1\n');
    writeFileSync(join(root, 'b.txt'), 'b1\n');
    const cp = takeCheckpoint(root, base);
    writeFileSync(join(root, 'a.txt'), 'a2\n');
    writeFileSync(join(root, 'later.txt'), 'later\n');
    rmSync(join(root, 'b.txt'));
    mkdirSync(join(root, 'b.txt'));
    expect(restoreCheckpoint(root, base, cp)).toBe('b.txt: it is a directory now');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a2\n');
    expect(existsSync(join(root, 'later.txt'))).toBe(true);
    rmdirSync(join(root, 'b.txt'));
    writeFileSync(join(root, 'b.txt'), 'b2\n');
    expect(restoreCheckpoint(root, base, cp)).toBeNull();
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b1\n');
    expect(existsSync(join(root, 'later.txt'))).toBe(false);
  });

  test('a path behind a symbolic link, outside the project, inside .git or over a damaged checkpoint is refused', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    mkdirSync(join(root, 'dir'));
    writeFileSync(join(root, 'dir', 'f.txt'), 'f1\n');
    const cp = takeCheckpoint(root, base);
    rmSync(join(root, 'dir', 'f.txt'));
    rmdirSync(join(root, 'dir'));
    const outside = mkdtempSync(join(tmpdir(), 'parmanu-outside-'));
    symlinkSync(outside, join(root, 'dir'));
    expect(restoreCheckpoint(root, base, cp)).toBe('dir/f.txt: dir is a symbolic link now');
    expect(existsSync(join(outside, 'f.txt'))).toBe(false);
    // On their own, apart from dir/f.txt (whose dir is a symbolic link until further down).
    const alone = (files: Record<string, string | null>) => ({ files, binary: cp.binary, diff: '' });
    expect(restoreCheckpoint(root, base, alone({ '../outside.txt': 'x' }))).toBe('../outside.txt: the path leaves the project');
    expect(restoreCheckpoint(root, base, alone({ '.git/hooks/pre-commit': 'x' }))).toBe('.git/hooks/pre-commit: inside .git');
    expect(restoreCheckpoint(root, base, alone({ 'a.txt/b.txt': 'x' }))).toBe('a.txt/b.txt: a.txt is a file now, not a directory');
    expect(restoreCheckpoint(root, base, alone({ 'a.txt': 5 as unknown as string }))).toBe('the checkpoint is damaged');
    expect(restoreCheckpoint(root, base, alone({ 'a.txt': 'a1\n', '../x': null }))).toBe('../x: the path leaves the project');
    expect(restoreCheckpoint(root, 'HEAD', cp)).toBe('the checkpoint does not name a commit');
    // Writing over a path that is a symbolic link now would write wherever it points.
    rmSync(join(root, 'dir'));
    rmSync(join(root, 'a.txt'));
    writeFileSync(join(outside, 'target.txt'), 'keep\n');
    symlinkSync(join(outside, 'target.txt'), join(root, 'a.txt'));
    expect(restoreCheckpoint(root, base, alone({ 'a.txt': 'new\n' }))).toBe('a.txt: it is a symbolic link now');
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('keep\n');
    // Removing one only removes the link.
    symlinkSync(join(outside, 'target.txt'), join(root, 'link'));
    expect(restoreCheckpoint(root, base, { files: {}, diff: '' })).toBeNull();
    expect(existsSync(join(root, 'link'))).toBe(false);
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('keep\n');
  });

  test('.git by any spelling is off limits, and so is any path that is not a plain relative one', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    const config = readFileSync(join(root, '.git', 'config'), 'utf8');
    const hooks = readdirSync(join(root, '.git', 'hooks')).sort();
    const put = (path: string) => restoreCheckpoint(root, base, { files: { [path]: 'pwned\n' }, diff: '' });
    expect(put('./.git/config')).toBe('./.git/config: inside .git');
    expect(put('.GIT/hooks/pre-commit')).toBe('.GIT/hooks/pre-commit: inside .git');
    expect(put('.git\\config')).toBe('.git\\config: inside .git');
    expect(put('a\\.git\\config')).toBe('a\\.git\\config: inside .git');
    expect(put('a//b.txt')).toBe('a//b.txt: the path is not a plain one');
    expect(put('./a.txt')).toBe('./a.txt: the path is not a plain one');
    expect(put('/etc/passwd')).toBe('/etc/passwd: the path leaves the project');
    expect(put('a/../../outside.txt')).toBe('a/../../outside.txt: the path leaves the project');
    expect(put('a\nb.txt')).toBe('the checkpoint is damaged');
    expect(restoreCheckpoint(root, base, { files: { 'a.txt': 'pwned\n' }, binary: { 'b\n.png': 'AAAA' }, diff: '' })).toBe('the checkpoint is damaged');
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(config);
    expect(readdirSync(join(root, '.git', 'hooks')).sort()).toEqual(hooks);
    expect(existsSync(join(root, 'outside.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
  });

  test('a checkpoint whose commit the repository no longer has puts nothing back, and removes nothing', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    writeFileSync(join(root, 'untracked.txt'), 'keep\n');
    expect(restoreCheckpoint(root, 'a'.repeat(40), { files: {}, diff: '' })).toBe('the checkpoint names a commit the repository no longer has');
    expect(readFileSync(join(root, 'untracked.txt'), 'utf8')).toBe('keep\n');
    expect(restoreCheckpoint(root, 'a'.repeat(64), { files: { 'a.txt': null }, diff: '' })).toBe('the checkpoint names a commit the repository no longer has');
    expect(existsSync(join(root, 'a.txt'))).toBe(true);
  });

  test('a link swapped in after the plan check refuses the whole write, with nothing written', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const outside = mkdtempSync(join(tmpdir(), 'parmanu-outside-'));
    writeFileSync(join(outside, 'target.txt'), 'keep\n');
    const plan = { 'a.txt': 'a1\n', 'b.txt': 'b1\n' };
    expect(filesProblem(root, plan)).toBeNull();
    rmSync(join(root, 'b.txt'));
    symlinkSync(join(outside, 'target.txt'), join(root, 'b.txt'));
    expect(writeFiles(root, plan)).toBe('b.txt: it is a symbolic link now');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('keep\n');
    // A parent directory swapped for a link is refused the same way, before anything is made under it.
    const nested = { 'dir/f.txt': 'x\n' };
    expect(filesProblem(root, nested)).toBeNull();
    symlinkSync(outside, join(root, 'dir'));
    expect(writeFiles(root, nested)).toBe('dir/f.txt: dir is a symbolic link now');
    expect(existsSync(join(outside, 'f.txt'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a failure while preparing a plan restores earlier targets', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const ro = join(root, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      expect(writeFiles(root, { 'a.txt': 'a1\n', 'ro/b.txt': 'x\n' })).toContain('Nothing was restored');
    } finally {
      chmodSync(ro, 0o700);
    }
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(existsSync(join(root, 'ro', 'b.txt'))).toBe(false);
  });

  test('a replacement failure rolls back files already committed and removes prepared files', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const replace = util.replaceFile;
    let replacements = 0;
    const fault = spyOn(util, 'replaceFile').mockImplementation((tmp, target) => {
      if (++replacements === 2) throw new Error('simulated replacement failure');
      replace(tmp, target);
    });
    try {
      expect(writeFiles(root, { 'a.txt': 'a1\n', 'b.txt': 'b1\n' })).toContain('simulated replacement failure');
    } finally {
      fault.mockRestore();
    }
    expect(replacements).toBe(2);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b0\n');
    expect(readdirSync(root).some((name) => name.startsWith('.parmanu-restore-'))).toBe(false);
  });

  test('a refused write plan creates no files or directories and truncates nothing', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const outside = mkdtempSync(join(tmpdir(), 'parmanu-outside-'));
    writeFileSync(join(outside, 'target.txt'), 'keep\n');
    rmSync(join(root, 'b.txt'));
    symlinkSync(join(outside, 'target.txt'), join(root, 'b.txt'));
    const plan = { 'newdir/new.txt': 'x\n', 'created.txt': 'y\n', 'a.txt': 'a1\n', 'b.txt': 'b1\n' };
    expect(writeFiles(root, plan)).toBe('b.txt: it is a symbolic link now');
    expect(existsSync(join(root, 'newdir'))).toBe(false);
    expect(existsSync(join(root, 'created.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('keep\n');
  });

  test('a restore whose revert would recreate a parent path as a file still puts the checkpoint back whole', () => {
    const root = makeRepo({ 'a.txt': 'a0\n', sub: 'base\n' });
    const base = snapshotBaseline(root);
    rmSync(join(root, 'sub'));
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'f.txt'), 'x1\n');
    writeFileSync(join(root, 'a.txt'), 'a1\n');
    const cp = takeCheckpoint(root, base);
    // The tree wanders on: the checkpoint's directory is gone entirely, so the revert step would
    // recreate `sub` as the base's file before the checkpoint's own files are written.
    writeFileSync(join(root, 'a.txt'), 'a2\n');
    rmSync(join(root, 'sub', 'f.txt'));
    rmdirSync(join(root, 'sub'));
    expect(restoreCheckpoint(root, base, cp)).toBeNull();
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'sub', 'f.txt'), 'utf8')).toBe('x1\n');
  });

  test('a nested repository is never written into or removed from by a restore or a revert', () => {
    const root = makeRepo({ 'a.txt': 'a0\n' });
    const base = snapshotBaseline(root);
    const sub = join(root, 'sub');
    mkdirSync(join(sub, 'deep'), { recursive: true });
    Bun.spawnSync(['git', 'init', '-q'], { cwd: sub });
    writeFileSync(join(sub, 'file.txt'), 'nested\n');
    writeFileSync(join(sub, 'deep', 'x.txt'), 'deep\n');
    mkdirSync(join(sub, 'sub2', '.git'), { recursive: true });
    // Inside a nested repo: the string '.git' never appears in these paths, yet the outer checkpoint
    // only ever saw a gitlink, so writing or removing here could lose the nested history for good.
    expect(filesProblem(root, { 'sub/file.txt': 'changed\n' })).toBe('sub/file.txt: inside a nested repository (sub)');
    expect(writeFiles(root, { 'sub/file.txt': null })).toBe('sub/file.txt: inside a nested repository (sub)');
    expect(filesProblem(root, { 'sub/deep/x.txt': 'changed\n' })).toBe('sub/deep/x.txt: inside a nested repository (sub)');
    expect(writeFiles(root, { 'sub': 'x\n' })).toBe('sub: it is a nested repository');
    expect(readFileSync(join(sub, 'file.txt'), 'utf8')).toBe('nested\n');
    expect(readFileSync(join(sub, 'deep', 'x.txt'), 'utf8')).toBe('deep\n');
    // A plain directory with no repository of its own still restores normally.
    expect(writeFiles(root, { 'plain/f.txt': 'ok\n' })).toBeNull();
    expect(readFileSync(join(root, 'plain', 'f.txt'), 'utf8')).toBe('ok\n');
    // revertFiles deletes straight (recovery, baseline checks, scope-creep reverts): nested paths are left alone.
    writeFileSync(join(sub, 'new-in-nested.txt'), 'keep\n');
    writeFileSync(join(root, 'plain', 'new.txt'), 'gone\n');
    revertFiles(root, base, ['sub/new-in-nested.txt', 'plain/new.txt', 'sub']);
    expect(readFileSync(join(sub, 'new-in-nested.txt'), 'utf8')).toBe('keep\n');
    expect(existsSync(join(root, 'plain', 'new.txt'))).toBe(false);
    expect(existsSync(join(sub, '.git'))).toBe(true);
  });
});

describe('ANU_EXEC', () => {
  test('prefixes every shell command, so tools can run inside a container', () => {
    const env = { ANU_EXEC: 'docker exec -w /testbed box' };
    expect(execPrefix(env)).toEqual(['docker', 'exec', '-w', '/testbed', 'box']);
    expect(shellArgv('pytest -q', env)).toEqual(['docker', 'exec', '-w', '/testbed', 'box', 'bash', '-c', 'pytest -q']);
  });

  test('a timeout kills the command behind the prefix too, not only the prefix process (M2, sympy-13878)', async () => {
    // Killing `docker exec` leaves the command running in the container; `env` stands in for it here.
    const root = makeRepo({ 'a.txt': 'a' });
    const saved = process.env.ANU_EXEC;
    process.env.ANU_EXEC = 'env';
    try {
      const r = await runShell('sleep 3; echo late > late.txt', root, 1000);
      expect(r.timedOut).toBe(true);
      await Bun.sleep(3500);
      expect(existsSync(join(root, 'late.txt'))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.ANU_EXEC;
      else process.env.ANU_EXEC = saved;
    }
  }, 10_000);

  test('without it, commands run on the host shell', () => {
    expect(execPrefix({})).toEqual([]);
    expect(shellArgv('ls', { ANU_SHELL: '/bin/zsh' })).toEqual(['/bin/zsh', '-c', 'ls']);
  });
});
