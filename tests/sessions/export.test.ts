import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../../src/agent/session';
import { exportHtml, exportJsonl, exportMarkdown, importJsonl } from '../../src/sessions/export';
import { shareGist } from '../../src/sessions/share';
import { addTurn, readInfo, readTurns, writeInfo } from '../../src/sessions/turns';

function sample(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-exp-')), '20261101T000000-aaaa');
  const s = new Session(join(dir, 'session.jsonl'));
  s.start({ task: 'fix <b>it</b>', model: 'm', base: 'abc', window: 1000 }, [
    { role: 'system', content: 'you are parmanu' },
    { role: 'user', content: 'fix <b>it</b>' },
  ]);
  s.push({ role: 'assistant', content: 'reading', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }] });
  s.push({ role: 'tool', toolCallId: 'c1', content: 'const a = 1 && 2;' });
  s.push({ role: 'assistant', content: 'done: see https://example.com/x' });
  s.push({ role: 'user', content: 'with pic', images: [{ mime: 'image/png', data: 'aGVsbG8=' }] });
  writeFileSync(join(dir, 'ledger.jsonl'), `${JSON.stringify({ t: 'llm', prompt: 100, completion: 20, cached: 80, cost: 0.0012 })}\n`);
  addTurn(dir, { line: 0, text: 'fix <b>it</b>', at: 5 });
  writeInfo(dir, { name: 'the fix' });
  return dir;
}

describe('export and import', () => {
  test('HTML holds every message, escaped, with no external assets', () => {
    const html = exportHtml(sample());
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('the fix');
    expect(html).toContain('fix &lt;b&gt;it&lt;/b&gt;');
    expect(html).toContain('const a = 1 &amp;&amp; 2;');
    expect(html).toContain('reading');
    expect(html).toContain('read');
    expect(html).not.toMatch(/<(link|script|img)[^>]+(href|src)=["']?https?:/i);
    expect(html).not.toContain('you are parmanu');
  });

  test('JSONL round trip gives the same messages, turns and name', () => {
    const src = sample();
    const file = join(mkdtempSync(join(tmpdir(), 'parmanu-exp-')), 'out.jsonl');
    writeFileSync(file, exportJsonl(src));
    const runs = mkdtempSync(join(tmpdir(), 'parmanu-runs-'));
    const id = importJsonl(file, runs);
    const dst = join(runs, id);
    expect(Session.load(join(dst, 'session.jsonl')).messages).toEqual(Session.load(join(src, 'session.jsonl')).messages);
    expect(readTurns(dst)).toEqual(readTurns(src));
    expect(readInfo(dst).name).toBe('the fix');
  });

  test('importJsonl rejects a file that is not a anu export', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'parmanu-exp-')), 'bad.jsonl');
    writeFileSync(file, '{"k":"meta"}\n');
    expect(() => importJsonl(file, mkdtempSync(join(tmpdir(), 'parmanu-runs-')))).toThrow('not a parmanu session export');
  });
});

describe('share', () => {
  test('runs gh gist create --secret only after the confirm says yes, and returns the URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'parmanu-share-'));
    const html = join(dir, 's.html');
    mkdirSync(dir, { recursive: true });
    writeFileSync(html, '<!doctype html>');
    const calls: string[][] = [];
    const run = async (argv: string[]) => {
      calls.push(argv);
      return { code: 0, out: 'https://gist.github.com/u/123\n', err: '' };
    };
    expect(await shareGist(html, { confirm: async () => false, run })).toBeNull();
    expect(calls).toEqual([]);
    expect(await shareGist(html, { confirm: async () => true, run })).toBe('https://gist.github.com/u/123');
    expect(calls).toEqual([['gh', 'gist', 'create', '--secret', '--desc', 'parmanu session', html]]);
    const fail = async () => ({ code: 1, out: '', err: 'not logged in' });
    expect(shareGist(html, { confirm: async () => true, run: fail })).rejects.toThrow('gh gist create failed: not logged in');
    expect(readFileSync(html, 'utf8')).toBe('<!doctype html>');
  });
});

describe('rich exports', () => {
  test('HTML folds tool activity, colours diff lines, inlines images and summarises usage', () => {
    const dir = sample();
    const s = new Session(join(dir, 'session.jsonl'));
    s.push({ role: 'tool', toolCallId: 'c9', content: '@@ -1 +1 @@\n-old line\n+new line\n--- not a deletion' });
    const html = exportHtml(dir);
    expect(html).toContain('<details>');
    expect(html).toContain('tool result');
    expect(html).toContain('<span class="add">+new line</span>');
    expect(html).toContain('<span class="del">-old line</span>');
    expect(html).toContain('--- not a deletion');
    expect(html).toContain('src="data:image/png;base64,aGVsbG8="');
    expect(html).toContain('100 tokens in');
    expect(html).toContain('80 cache hits');
    expect(html).toContain('$0.0012');
    expect(html).not.toMatch(/<script/i);
  });

  test('Markdown carries headings, folded tool cards and inline images', () => {
    const md = exportMarkdown(sample());
    expect(md).toContain('# the fix');
    expect(md).toContain('- Model: m');
    expect(md).toContain('## assistant');
    expect(md).toContain('<details>');
    expect(md).toContain('const a = 1');
    expect(md).toContain('![image](data:image/png;base64,aGVsbG8=)');
    expect(md).not.toContain('you are parmanu');
  });

  test('HTML truncates a long tool result to head and tail, and names the compaction history', () => {
    const dir = sample();
    const s = new Session(join(dir, 'session.jsonl'));
    const big = Array.from({ length: 500 }, (_, i) => `line${i}`).join('\n');
    s.push({ role: 'tool', toolCallId: 'c7', content: big });
    s.push({ role: 'assistant', content: 'after' });
    // A truncate record as the live loop writes it (a fresh Session's in-memory list is empty, so its
    // truncate() guard would swallow this): replay keeps the first 7 messages, the big tool result among them.
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify({ k: 'truncate', count: 7, reason: 'repeated reply' })}\n`);
    const html = exportHtml(dir);
    expect(html).toContain('line0');
    expect(html).toContain('line499');
    expect(html).toContain('[100 lines omitted]');
    expect(html).not.toContain('\nline250\n');
    expect(html).toContain('compactions (1)');
    expect(html).toContain('history truncated (repeated reply): kept the first 7 messages');
    // Markdown stays the archival copy: the whole tool result is there.
    expect(exportMarkdown(dir)).toContain('line250');
  });

  test('Markdown escapes summaries and titles and fences tool text the content cannot close', () => {
    const dir = sample();
    writeInfo(dir, { name: '<script>title</script>\ninjected heading' });
    const s = new Session(join(dir, 'session.jsonl'));
    s.push({ role: 'assistant', content: 'x', toolCalls: [{ id: 'c8', name: '<b>read</b>', args: { path: 'a`b' } }] });
    s.push({ role: 'tool', toolCallId: 'c8', content: '```\n</details><script>alert(1)</script>\n````' });
    const md = exportMarkdown(dir);
    expect(md).toContain('# &lt;script&gt;title&lt;/script&gt;');
    expect(md).not.toContain('\ninjected heading');
    expect(md).toContain('<summary>&lt;b&gt;read&lt;/b&gt;');
    // The tool text sits in a fence longer than its own longest backtick run (4), so it stays literal.
    expect(md).toContain('\n`````\n```\n</details><script>alert(1)</script>\n````\n`````\n');
  });
});
