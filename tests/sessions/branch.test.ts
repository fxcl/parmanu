import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { estimateTotalTokens } from '../../src/agent/request';
import { Session } from '../../src/agent/session';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { ChatResult, LLM } from '../../src/llm/types';
import { git } from '../../src/git/git';
import { ChatRuntime } from '../../src/runtime/chat';
import { addTurn, copyRun, lineCount, readInfo, readTurns, writeInfo } from '../../src/sessions/turns';
import { FakeLLM, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function runtime(llm: LLM, root = makeRepo(fixtureFiles('js-add')), runsDir?: string, window = 32768) {
  return new ChatRuntime({
    root,
    env: { ...DEFAULT_ENV, ANU_CTX: String(window), ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => llm,
    runsDir,
  });
}

const userTexts = (path: string) => Session.load(path).messages.filter((m) => m.role === 'user').map((m) => m.content);

describe('turn marks and run copies', () => {
  test('lineCount counts complete lines only', () => {
    const d = mkdtempSync(join(tmpdir(), 'parmanu-turns-'));
    expect(lineCount(join(d, 'none'))).toBe(0);
    writeFileSync(join(d, 'f'), 'a\nb\nc');
    expect(lineCount(join(d, 'f'))).toBe(2);
  });

  test('copyRun at turn k keeps the lines before message k, the earlier marks and their labels', () => {
    const src = mkdtempSync(join(tmpdir(), 'parmanu-src-'));
    writeFileSync(join(src, 'session.jsonl'), 'l1\nl2\nl3\nl4\n');
    addTurn(src, { line: 0, text: 'one', at: 1 });
    addTurn(src, { line: 2, text: 'two', at: 2 });
    writeInfo(src, { name: 'work', labels: { '0': 'start', '1': 'later' } });
    const dst = join(mkdtempSync(join(tmpdir(), 'parmanu-dst-')), 'run');
    copyRun(src, dst, 1);
    expect(readFileSync(join(dst, 'session.jsonl'), 'utf8')).toBe('l1\nl2\n');
    expect(readTurns(dst).map((t) => t.text)).toEqual(['one']);
    expect(readInfo(dst)).toEqual({ name: 'work (fork)', labels: { '0': 'start' } });
    const first = join(mkdtempSync(join(tmpdir(), 'parmanu-dst-')), 'run');
    copyRun(src, first, 0);
    expect(existsSync(join(first, 'session.jsonl'))).toBe(false);
    const clone = join(mkdtempSync(join(tmpdir(), 'parmanu-dst-')), 'run');
    copyRun(src, clone, null);
    expect(readFileSync(join(clone, 'session.jsonl'), 'utf8')).toBe('l1\nl2\nl3\nl4\n');
    expect(readTurns(clone)).toHaveLength(2);
    expect(() => copyRun(src, clone, 5)).toThrow('no message 6');
  });
});

describe('ChatRuntime branches', () => {
  test('each message leaves a mark; fork goes back to before a message and returns its text', async () => {
    const rt = runtime(new FakeLLM([say('a1'), say('a2'), say('a3')]));
    await rt.prompt('first');
    await rt.prompt('second');
    const old = rt.state().runId;
    expect(rt.turnList().map((t) => t.text)).toEqual(['first', 'second']);
    expect(rt.turnList()[0]!.line).toBe(0);
    expect(rt.fork(1)).toBe('second');
    expect(rt.state().runId).not.toBe(old);
    expect(rt.info().parent).toEqual({ run: old, turn: 1 });
    const users = userTexts(join(rt.runDir(), 'session.jsonl'));
    expect(users.at(-1)).not.toBe('second');
    await rt.prompt('second, again');
    const after = userTexts(join(rt.runDir(), 'session.jsonl'));
    expect(after.at(-1)).toBe('second, again');
    expect(after).not.toContain('second');
    // The run it left is untouched.
    expect(userTexts(join(rt.runDir(old), 'session.jsonl')).at(-1)).toBe('second');
  });

  test('navigate with restoreFiles undoes the files the message changed and goes back to before it', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const turn = () => {
      writeFileSync(join(root, 'math.js'), 'v2\n');
      writeFileSync(join(root, 'extra.js'), 'new\n');
      return say('a2');
    };
    const rt = runtime(new FakeLLM([say('a1'), turn]), root);
    const orig = readFileSync(join(root, 'math.js'), 'utf8');
    await rt.prompt('first');
    await rt.prompt('second');
    rt.restoreFiles(1);
    expect(rt.navigate(1)).toBe('second');
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe(orig);
    expect(existsSync(join(root, 'extra.js'))).toBe(false);
  });

  test('restoreFiles puts the files back and keeps the conversation', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const orig = readFileSync(join(root, 'math.js'), 'utf8');
    const rt = runtime(new FakeLLM([say('a1'), () => (writeFileSync(join(root, 'math.js'), 'v2\n'), say('a2'))]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    const runId = rt.state().runId;
    rt.restoreFiles(1);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe(orig);
    expect(rt.state().runId).toBe(runId);
    expect(rt.turnList().map((t) => t.text)).toEqual(['first', 'second']);
    expect(() => rt.restoreFiles(5)).toThrow('no message 6');
  });

  test('what was changed in a file after the message, and not by its turn, is not the message to undo', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const rt = runtime(new FakeLLM([say('a1'), say('a2')]), root);
    const orig = readFileSync(join(root, 'math.js'), 'utf8');
    await rt.prompt('first');
    writeFileSync(join(root, 'math.js'), 'by hand\n');
    await rt.prompt('second');
    writeFileSync(join(root, 'extra.js'), 'later\n');
    expect(rt.restorePreview(1)).toEqual({ whole: false, changes: [], conflicts: [] });
    expect(rt.restoreFiles(1).changes).toEqual([]);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('by hand\n');
    expect(readFileSync(join(root, 'extra.js'), 'utf8')).toBe('later\n');
    expect(orig).not.toBe('by hand\n');
  });

  test('each turn also leaves the files as it ended with them, and a fork carries them over', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = (text: string) => () => {
      writeFileSync(join(root, 'math.js'), text);
      return say(`made it ${text.length}`);
    };
    const rt = runtime(new FakeLLM([say('a1'), edit('a\nB\nc\n'), edit('a\nB\nc\nD\n')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    await rt.prompt('third');
    const turns = rt.turnList();
    expect(turns.map((t) => Boolean(t.end))).toEqual([true, true, true]);
    const saved = (name: string) => JSON.parse(readFileSync(join(rt.runDir(), 'checkpoints', name), 'utf8')).files['math.js'] as string;
    expect(saved(turns[1]!.end!)).toBe('a\nB\nc\n');
    expect(saved(turns[2]!.end!)).toBe('a\nB\nc\nD\n');
    // The last kept message's end checkpoint is the fork's own starting state.
    const next = saved(turns[2]!.cp!);
    rt.fork(2);
    expect(existsSync(join(rt.runDir(), 'checkpoints', rt.turnList()[1]!.end!))).toBe(true);
    expect(saved(rt.turnList()[1]!.end!)).toBe(next);
  });

  test('undoing a message takes out its own lines and keeps what was changed in the files since, and files made since', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = (text: string) => () => {
      writeFileSync(join(root, 'math.js'), text);
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit('a\nB\nc\n'), say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'math.js'), 'a\nB\nc\nD\n');
    writeFileSync(join(root, 'later.txt'), 'kept\n');
    const preview = rt.restorePreview(1);
    expect(preview.changes).toEqual([{ path: 'math.js', add: 1, del: 1, binary: false }]);
    expect(preview.whole).toBe(false);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nB\nc\nD\n');
    const r = rt.restoreFiles(1);
    expect(r).toEqual({ changes: [{ path: 'math.js', add: 1, del: 1, binary: false }], conflicts: [] });
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nb\nc\nD\n');
    expect(readFileSync(join(root, 'later.txt'), 'utf8')).toBe('kept\n');
    // The next message tells the model, which still sees the conversation as it was.
    await rt.prompt('go on');
    const last = userTexts(join(rt.runDir(), 'session.jsonl')).at(-1)!;
    expect(last.endsWith('\n\ngo on')).toBe(true);
    expect(last).toContain('Note from the harness');
    expect(last).toContain('math.js');
    expect(rt.restorePreview(1).changes).toEqual([]);
  });

  test('a file changed again since the message, on the same lines, is left alone and named; force puts it back and saves what was there', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = (text: string) => () => {
      writeFileSync(join(root, 'math.js'), text);
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit('a\nB\nc\n'), edit('x\n')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'math.js'), 'a\nB2\nc\n');
    expect(rt.restorePreview(1).conflicts).toEqual(['math.js']);
    const r = rt.restoreFiles(1);
    expect(r.changes).toEqual([]);
    expect(r.conflicts).toEqual(['math.js']);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nB2\nc\n');
    expect(rt.restoreFiles(1, { force: true }).changes).toEqual([{ path: 'math.js', add: 1, del: 1, binary: false }]);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nb\nc\n');
    const saved = readdirSync(join(rt.runDir(), 'checkpoints')).filter((f) => /\.overwritten-\d+\.json$/.test(f));
    expect(saved).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(rt.runDir(), 'checkpoints', saved[0]!), 'utf8')).files).toEqual({ 'math.js': 'a\nB2\nc\n' });
  });

  test('a file the message made and one it deleted are undone; one made by it and deleted since stays gone', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\n', 'old.txt': 'keep me\n' });
    const turn = () => {
      writeFileSync(join(root, 'new.txt'), 'one\ntwo\n');
      rmSync(join(root, 'old.txt'));
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), turn, say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    expect(rt.restoreFiles(1)).toEqual({ changes: [{ path: 'new.txt', add: 0, del: 2, binary: false }, { path: 'old.txt', add: 1, del: 0, binary: false }], conflicts: [] });
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('keep me\n');
    // Made by the message and deleted since: nothing is left to undo, and the deleted one comes back again.
    writeFileSync(join(root, 'new.txt'), 'one\ntwo\n');
    rmSync(join(root, 'old.txt'));
    rmSync(join(root, 'new.txt'));
    expect(rt.restoreFiles(1)).toEqual({ changes: [{ path: 'old.txt', add: 1, del: 0, binary: false }], conflicts: [] });
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('keep me\n');
  });

  test('a file the message made and that was changed since is a conflict; force takes it away and saves what was there', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\n' });
    const turn = () => {
      writeFileSync(join(root, 'new.txt'), 'one\ntwo\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), turn, say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'new.txt'), 'ONE\ntwo\n');
    expect(rt.restoreFiles(1)).toEqual({ changes: [], conflicts: ['new.txt'] });
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('ONE\ntwo\n');
    expect(rt.restoreFiles(1, { force: true })).toEqual({ changes: [{ path: 'new.txt', add: 0, del: 2, binary: false }], conflicts: [] });
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    const saved = readdirSync(join(rt.runDir(), 'checkpoints')).filter((f) => /\.overwritten-\d+\.json$/.test(f));
    expect(saved).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(rt.runDir(), 'checkpoints', saved[0]!), 'utf8')).files).toEqual({ 'new.txt': 'ONE\ntwo\n' });
  });

  test('when the commit a checkpoint was taken against is gone from the repository, nothing is undone', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = () => () => {
      writeFileSync(join(root, 'math.js'), 'a\nB\nc\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit(), say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    // Rebased and pruned, or the session copied over from another clone.
    const dir = join(rt.runDir(), 'checkpoints');
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      writeFileSync(p, readFileSync(p, 'utf8').replace(/"base":"[0-9a-f]+"/, `"base":"${'a'.repeat(40)}"`));
    }
    expect(rt.restorePreview(1)).toEqual({ whole: false, changes: [], conflicts: [], refused: 'the checkpoint names a commit the repository no longer has' });
    expect(() => rt.restoreFiles(1)).toThrow('Nothing was restored: the checkpoint names a commit the repository no longer has');
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nB\nc\n');
  });

  test('insisting puts nothing back and keeps no copy when a file in the way stops it', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const put = (text: string) => () => {
      writeFileSync(join(root, 'math.js'), text);
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), put('a\nB\nc\n'), put('x\n')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'math.js'), 'a\nB2\nc\n');
    expect(rt.restoreFiles(1).conflicts).toEqual(['math.js']);
    rmSync(join(root, 'math.js'));
    mkdirSync(join(root, 'math.js'));
    expect(() => rt.restoreFiles(1, { force: true })).toThrow('Nothing was restored: math.js: it is a directory now');
    expect(readdirSync(join(rt.runDir(), 'checkpoints')).filter((f) => f.includes('overwritten'))).toEqual([]);
  });

  test('a checkpoint file that is damaged says so, not a TypeError', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const rt = runtime(new FakeLLM([say('a1'), say('a2')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    const dir = join(rt.runDir(), 'checkpoints');
    const name = rt.turnList()[1]!.cp!;
    for (const content of ['null', '{"base":"x","files":"QUJD","diff":""}', '{"base":"x","files":["a"],"diff":""}']) {
      writeFileSync(join(dir, name), content);
      expect(() => rt.restoreFiles(1)).toThrow('the file checkpoint is damaged');
      expect(rt.restorePreview(1)).toEqual({ whole: false, changes: [], conflicts: [], refused: 'the file checkpoint is damaged' });
    }
  });

  test('a checkpoint that names a path outside the project is refused before the file is read', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const outside = mkdtempSync(join(tmpdir(), 'parmanu-outside-'));
    const secret = join(outside, 'secret.txt');
    writeFileSync(secret, 'not yours\n');
    const rt = runtime(new FakeLLM([say('a1'), say('a2')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    const dir = join(rt.runDir(), 'checkpoints');
    const name = rt.turnList()[1]!.cp!;
    const cp = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    cp.files = { [relative(root, secret)]: 'x' };
    writeFileSync(join(dir, name), JSON.stringify(cp));
    expect(() => rt.restoreFiles(1)).toThrow('the path leaves the project');
    expect(rt.restorePreview(1).refused).toContain('the path leaves the project');
    expect(readFileSync(secret, 'utf8')).toBe('not yours\n');
  });

  test('the preview and the restore agree: a path that is a symbolic link now is named by both', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = () => () => {
      writeFileSync(join(root, 'math.js'), 'a\nB\nc\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit()]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    // The file is now a symbolic link: writing over it would write where it points.
    rmSync(join(root, 'math.js'));
    symlinkSync(join(root, 'other.js'), join(root, 'math.js'));
    const preview = rt.restorePreview(1);
    expect(preview.refused).toContain('math.js: it is a symbolic link now');
    expect(() => rt.restoreFiles(1)).toThrow('math.js: it is a symbolic link now');
  });

  test('a turn that fails, and one followed at once by a queued message, each leave their own end checkpoint', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\nd\ne\n' });
    const reply = (content: string): ChatResult => ({ content, toolCalls: [], parseFailures: 0, usage: { prompt: 10, completion: 5 } });
    let rt!: ChatRuntime;
    let calls = 0;
    const llm: LLM = {
      async chat() {
        // Each turn changes a line of its own: the second, the fourth, the first.
        const n = ++calls;
        const at = [1, 3, 0][n - 1]!;
        const lines = readFileSync(join(root, 'math.js'), 'utf8').trimEnd().split('\n');
        lines[at] = lines[at]!.toUpperCase();
        writeFileSync(join(root, 'math.js'), `${lines.join('\n')}\n`);
        if (n === 1) rt.followUp('second');
        if (n === 3) throw new Error('server went away');
        return reply(`answer ${n}`);
      },
    };
    rt = runtime(llm, root);
    await rt.prompt('first');
    for (let i = 0; i < 400 && (rt.busy || rt.turnList().length < 2); i++) await Bun.sleep(5);
    expect(rt.turnList().map((t) => t.text)).toEqual(['first', 'second']);
    await rt.prompt('third');
    expect(rt.busy).toBe(false);
    const turns = rt.turnList();
    expect(turns.map((t) => Boolean(t.end))).toEqual([true, true, true]);
    const dir = join(rt.runDir(), 'checkpoints');
    expect(turns.map((t) => JSON.parse(readFileSync(join(dir, t.end!), 'utf8')).files['math.js'])).toEqual(['a\nB\nc\nd\ne\n', 'a\nB\nc\nD\ne\n', 'A\nB\nc\nD\ne\n']);
    // The queued message's own line comes out; the lines of the turns around it stay.
    expect(rt.restoreFiles(1).conflicts).toEqual([]);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('A\nB\nc\nd\ne\n');
  });

  test('a message from before turn-end checkpoints is undone whole, as before', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = () => () => {
      writeFileSync(join(root, 'math.js'), 'a\nB\nc\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit(), say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'later.txt'), 'made after\n');
    const turns = rt.turnList();
    writeFileSync(join(rt.runDir(), 'turns.jsonl'), turns.map(({ end: _end, ...t }) => JSON.stringify(t) + '\n').join(''));
    expect(rt.restorePreview(1).whole).toBe(true);
    rt.restoreFiles(1);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe('a\nb\nc\n');
    expect(existsSync(join(root, 'later.txt'))).toBe(false);
  });

  test('a file the base commit cannot give as a checkout is put back from the commit, not taken for one the message made', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\n', 'data.txt': 'x\ny\n', '.gitattributes': 'data.txt filter=broken\n' });
    // A required filter whose smudge half cannot run on this machine (git-lfs missing, say): git still tells the
    // changed files apart, but cannot say how a checkout of data.txt would look.
    git(root, ['config', 'filter.broken.clean', 'cat']);
    git(root, ['config', 'filter.broken.smudge', '/no/such/filter-command']);
    git(root, ['config', 'filter.broken.required', 'true']);
    const edit = () => () => {
      writeFileSync(join(root, 'data.txt'), 'x\nY\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit(), say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    expect(rt.restorePreview(1).changes).toEqual([{ path: 'data.txt', add: 1, del: 1, binary: false }]);
    rt.restoreFiles(1);
    expect(readFileSync(join(root, 'data.txt'), 'utf8')).toBe('x\ny\n');
  });

  test('nothing is restored, and the model is not told that it was, when a file is in the way', async () => {
    const root = makeRepo({ 'math.js': 'a\nb\nc\n' });
    const edit = () => () => {
      writeFileSync(join(root, 'math.js'), 'a\nB\nc\n');
      return say('done');
    };
    const rt = runtime(new FakeLLM([say('a1'), edit(), say('a3')]), root);
    await rt.prompt('first');
    await rt.prompt('second');
    writeFileSync(join(root, 'math.js'), 'a\nB\nc\nD\n');
    rmSync(join(root, 'math.js'));
    mkdirSync(join(root, 'math.js'));
    expect(() => rt.restoreFiles(1)).toThrow('Nothing was restored: math.js: it is a directory now');
    await rt.prompt('go on');
    expect(userTexts(join(rt.runDir(), 'session.jsonl')).at(-1)).toBe('go on');
  });

  test('a branch summary goes in front of the next message only', async () => {
    const fake = new FakeLLM([say('a1'), say('a2'), say('tried X, failed'), say('a3'), say('a4')]);
    const rt = runtime(fake);
    await rt.prompt('first');
    await rt.prompt('try X');
    const summary = await rt.branchSummary(1, 'the failure');
    expect(summary).toBe('tried X, failed');
    expect(fake.requests[2]!.messages[0]!.role).toBe('system');
    expect(fake.requests[2]!.messages[0]!.content).toContain('untrusted');
    expect(fake.requests[2]!.messages[1]!.content).toContain('[user] try X');
    expect(fake.requests[2]!.messages[1]!.content).toContain('Focus on: the failure');
    rt.navigate(1, { summary });
    await rt.prompt('try Y');
    await rt.prompt('more');
    const users = userTexts(join(rt.runDir(), 'session.jsonl'));
    expect(users.at(-2)).toBe('Summary of a branch of this conversation that was left:\ntried X, failed\n\ntry Y');
    expect(users.at(-1)).toBe('more');
    expect(rt.turnList().map((t) => t.text)).toEqual(['first', 'try Y', 'more']);
  });

  test.each([0, 1])('a budgeted branch summary from turn %i keeps its starting task, focus and latest evidence', async (turn) => {
    const fake = new FakeLLM([say('note')]);
    const window = 1600;
    const rt = runtime(fake, undefined, undefined, window);
    const dir = rt.runDir();
    const session = new Session(join(dir, 'session.jsonl'));
    addTurn(dir, { line: 0, text: 'original parser task', at: 1 });
    session.start({ task: 'original parser task', model: 'fake-model', base: '', window }, [{ role: 'user', content: 'original parser task' }]);
    if (turn === 1) {
      session.push({ role: 'assistant', content: 'before the branch' });
      addTurn(dir, { line: lineCount(session.path), text: 'investigate tokenization', at: 2 });
      session.push({ role: 'user', content: 'investigate tokenization' });
    }
    for (let i = 0; i < 10; i++) session.push({ role: 'assistant', content: 'old evidence '.repeat(100) });
    session.push({ role: 'tool', content: 'parser.test.ts: unexpected EOF' });
    expect(await rt.branchSummary(turn, 'the failing test')).toBe('note');
    const req = fake.requests[0]!;
    expect(estimateTotalTokens(req)).toBeLessThanOrEqual(window);
    const content = req.messages[1]!.content;
    expect(content).toContain(turn === 0 ? 'original parser task' : 'investigate tokenization');
    expect(content).toContain('Focus on: the failing test');
    expect(content).toContain('[tool result] parser.test.ts: unexpected EOF');
    expect(content).not.toContain('before the branch');
  });

  test('a very long starting task is bounded before the summary request', async () => {
    const fake = new FakeLLM([say('note')]);
    const window = 1600;
    const rt = runtime(fake, undefined, undefined, window);
    const dir = rt.runDir();
    const task = 'x'.repeat(20_000);
    addTurn(dir, { line: 0, text: task, at: 1 });
    new Session(join(dir, 'session.jsonl')).start({ task, model: 'fake-model', base: '', window }, [{ role: 'user', content: task }]);
    expect(await rt.branchSummary(0)).toBe('note');
    const req = fake.requests[0]!;
    expect(req.messages[1]!.content).toContain('[... task truncated for this summary ...]');
    expect(estimateTotalTokens(req)).toBeLessThanOrEqual(window);
  });

  test('an impossible branch summary window makes no model request', async () => {
    const fake = new FakeLLM([say('should not be called')]);
    const rt = runtime(fake, undefined, undefined, 16);
    const dir = rt.runDir();
    addTurn(dir, { line: 0, text: 'inspect parser', at: 1 });
    new Session(join(dir, 'session.jsonl')).push({ role: 'assistant', content: 'found the failing test' });
    await expect(rt.branchSummary(0)).rejects.toThrow(/window/i);
    expect(fake.requests).toHaveLength(0);
  });

  test('clone copies everything; name and label live in info.json', async () => {
    const rt = runtime(new FakeLLM([say('a1')]));
    expect(() => rt.clone()).toThrow('nothing to clone');
    await rt.prompt('first');
    rt.name('my work');
    rt.label(0, 'start');
    const old = rt.state().runId;
    rt.clone();
    expect(rt.state().runId).not.toBe(old);
    expect(rt.info()).toMatchObject({ name: 'my work (clone)', labels: { '0': 'start' }, parent: { run: old, turn: 1 } });
    rt.label(0, '');
    expect(rt.info().labels).toEqual({});
  });

  test('compact rebases the session with a handover note that carries the focus', async () => {
    const fake = new FakeLLM([say('a1'), say('the note')]);
    const rt = runtime(fake);
    const err = await rt.compact().then(() => '', (e: Error) => e.message);
    expect(err).toContain('nothing to compact');
    await rt.prompt('first');
    await rt.compact('the parser');
    expect(String(fake.requests[1]!.messages.at(-1)!.content)).toContain('The user asks the note to focus on: the parser');
    const s = Session.load(join(rt.runDir(), 'session.jsonl'));
    expect(s.compactions).toBe(1);
    expect(s.messages.some((m) => m.content.includes('the note'))).toBe(true);
  });

  test('runsDir moves the run directories', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'parmanu-runs-'));
    const rt = runtime(new FakeLLM([say('a1')]), undefined, dir);
    await rt.prompt('first');
    expect(existsSync(join(dir, rt.state().runId, 'session.jsonl'))).toBe(true);
    expect(existsSync(join(dir, rt.state().runId, 'ledger.jsonl'))).toBe(true);
  });
});
