import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LedgerRecord } from '../../src/ledger/ledger';
import { COMMANDS, HELP, INIT_PROMPT, REVIEW_PROMPT } from '../../src/tui/command-defs';
import { type CommandHost, resumableRuns, runCommand } from '../../src/tui/commands';
import type { DialogResult, DialogSpec } from '../../src/tui/dialog';
import { type Mode, Permissions } from '../../src/perm/policy';
import { parseRule } from '../../src/perm/rules';
import { repoWithRuns } from '../helpers/runs';

function writeRun(root: string, id: string, task: string, session = true) {
  const dir = join(root, '.anu', 'runs', id);
  mkdirSync(dir, { recursive: true });
  if (session) writeFileSync(join(dir, 'session.jsonl'), '{}\n');
  const recs = [
    { t: 'run_start', ts: 1, task, mode: 'agent' },
    { t: 'check', ts: 2, code: 0 },
    { t: 'final', ts: 3, summary: `did ${task}` },
  ];
  writeFileSync(join(dir, 'ledger.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function host(over: Partial<CommandHost> = {}, answer: DialogResult | DialogResult[] = null) {
  const root = mkdtempSync(join(tmpdir(), 'parmanu-cmd-'));
  const notes: string[] = [];
  const picked: DialogSpec[] = [];
  const replayed: LedgerRecord[][] = [];
  /** What the fake restoreFiles reports as changed again since the message and overlapping it. */
  const conflicts: string[] = [];
  const st = { runId: 'run-now', model: 'm1', busy: false, turns: 2 };
  const calls: string[] = [];
  const h: CommandHost = {
    runtime: {
      state: () => ({ ...st }),
      setModel: (m: string) => {
        st.model = m;
        calls.push(`model ${m}`);
      },
      newSession: () => {
        st.runId = 'run-new';
        calls.push('new');
      },
      resume: (id: string) => {
        st.runId = id;
        calls.push(`resume ${id}`);
      },
      busy: false,
      turns: [{ line: 0, text: 'first msg', at: 1 }, { line: 4, text: 'second msg', at: 2 }] as Array<{ line: number; text: string; at: number }>,
      labels: {} as Record<string, string>,
      turnList(this: { turns: Array<{ line: number; text: string; at: number }> }) {
        return this.turns;
      },
      info(this: { labels: Record<string, string> }) {
        return { labels: this.labels };
      },
      runDir: (id: string = st.runId) => join(root, '.anu', 'runs', id),
      runsDir: join(root, '.anu', 'runs'),
      fork: (t: number) => {
        calls.push(`fork ${t}`);
        return ['first msg', 'second msg'][t]!;
      },
      clone: () => {
        calls.push('clone');
        return 'run-clone';
      },
      navigate: (t: number, o: { restoreFiles?: boolean; summary?: string } = {}) => {
        calls.push(`navigate ${t} ${o.restoreFiles ? 'restore' : 'keep'} ${o.summary ?? '-'}`);
        return ['first msg', 'second msg'][t]!;
      },
      restoreFiles: (t: number, o: { force?: boolean } = {}) => {
        calls.push(`restore ${t}${o.force ? ' force' : ''}`);
        return { changes: [], conflicts: o.force ? [] : conflicts.splice(0) };
      },
      restorePreview: () => ({ whole: false, changes: [], conflicts: [...conflicts] }),
      branchSummary: async (t: number, focus?: string) => {
        calls.push(`summary ${t} ${focus ?? '-'}`);
        return 'S';
      },
      compact: async (focus?: string) => {
        calls.push(`compact ${focus ?? '-'}`);
        return { before: 900, after: 300 };
      },
      name: (n: string) => calls.push(`name ${n}`),
      label(t: number, l: string) {
        calls.push(`label ${t} ${l}`);
      },
    } as unknown as CommandHost['runtime'],
    note: (t) => notes.push(t),
    pick: async (s) => {
      picked.push(s);
      return Array.isArray(answer) ? (answer.shift() ?? null) : answer;
    },
    clearTranscript: () => calls.push('clear'),
    replay: (r) => replayed.push(r),
    setEditor: (t: string) => calls.push(`editor ${t}`),
    quit: () => calls.push('quit'),
    env: { ANU_HOME: join(root, 'home'), ANU_MODEL: 'm1', ANU_API_KEY: 'secret', PATH: '/bin' },
    root,
    baseUrl: 'http://localhost:1/v1',
    apiKey: undefined,
    ...over,
  };
  return { h, root, notes, picked, replayed, calls, conflicts };
}

describe('runCommand', () => {
  test('plain text is not a command; unknown commands say so and go back in the editor', async () => {
    const { h, notes, calls } = host();
    expect(await runCommand('hello /there', h)).toBe(false);
    // A leading space escapes command handling: the text is a literal message.
    expect(await runCommand(' /help', h)).toBe(false);
    expect(await runCommand('/nope', h)).toBe(true);
    expect(notes).toEqual(['Unknown command /nope. /help lists them.']);
    expect(calls).toEqual(['editor /nope']);
    await runCommand('/reivew fix auth', h);
    expect(notes.at(-1)).toContain('Did you mean /review?');
    expect(calls.at(-1)).toBe('editor /reivew fix auth');
  });

  test('a mistyped command offers the closest one', async () => {
    const { h, notes } = host();
    await runCommand('/hep', h);
    expect(notes.at(-1)).toBe('Unknown command /hep. Did you mean /help? /help lists them.');
    await runCommand('/modle', h);
    expect(notes.at(-1)).toContain('Did you mean /model?');
    await runCommand('/rese', h);
    expect(notes.at(-1)).toContain('Did you mean /resume?');
  });

  test('/diff lists what the last message changed, optionally for one path', async () => {
    const { h, notes } = host();
    // Preview counts are the undo direction (current tree -> before the message); /diff shows the message's own.
    h.runtime.restorePreview = () => ({
      whole: false,
      changes: [
        { path: 'src/a.ts', add: 3, del: 12, binary: false },
        { path: 'src/b.ts', add: 0, del: 1, binary: false },
        { path: 'img.png', add: 0, del: 0, binary: true },
      ],
      conflicts: ['src/c.ts'],
    });
    await runCommand('/diff', h);
    expect(notes.at(-1)).toContain('src/a.ts  +12 −3');
    expect(notes.at(-1)).toContain('src/c.ts  (changed again since, on the same lines)');
    expect(notes.at(-1)).toContain('img.png  (not a text file)');
    await runCommand('/diff src/a.ts', h);
    expect(notes.at(-1)).toContain('src/a.ts');
    expect(notes.at(-1)).not.toContain('src/b.ts');
    await runCommand('/diff nope.ts', h);
    expect(notes.at(-1)).toContain('No changes to nope.ts');
  });

  test('/help lists every command; /quit and /exit quit', async () => {
    const { h, notes, calls } = host();
    await runCommand('/help', h);
    for (const c of COMMANDS) expect(notes[0]).toContain(`/${c.name}`);
    expect(notes[0]).toBe(HELP);
    await runCommand('/quit', h);
    await runCommand('/exit', h);
    expect(calls).toEqual(['quit', 'quit']);
  });

  test('/model with a name sets it; without one it picks from the server list', async () => {
    const a = host();
    await runCommand('/model big', a.h);
    expect(a.calls).toEqual(['model big']);
    const b = host({ listModels: async () => ['m0', 'm1', 'm2'] }, { choice: 'm2', text: 'm2' });
    await runCommand('/model', b.h);
    expect(b.picked[0]!.initial).toBe(1);
    expect(b.calls).toEqual(['model m2']);
    const c = host({ listModels: async () => { throw new Error('GET /models: HTTP 401'); } });
    await runCommand('/model', c.h);
    expect(c.notes).toEqual(['GET /models: HTTP 401']);
  });

  test('/new and /clear start a new session and clear the screen', async () => {
    const { h, calls, notes } = host();
    await runCommand('/clear', h);
    expect(calls).toEqual(['new', 'clear']);
    expect(notes).toEqual(['New session run-new']);
  });

  test('/resume lists earlier sessions newest first and replays the chosen ledger', async () => {
    const { h, root, picked, replayed, calls } = host({}, { choice: 'first job  0 msg  run-a', text: 'first job  0 msg  run-a' });
    writeRun(root, 'run-a', 'first job');
    writeRun(root, 'run-b', 'second job');
    writeRun(root, 'run-c', 'no session', false);
    expect(resumableRuns(root).map((r) => r.id)).toEqual(['run-b', 'run-a']);
    await runCommand('/resume', h);
    expect(picked[0]!.options).toEqual(['second job  0 msg  run-b', 'first job  0 msg  run-a']);
    expect(calls).toEqual(['resume run-a']);
    expect(replayed[0]!.map((r) => r.t)).toEqual(['run_start', 'check', 'final']);
  });

  test('/ledger and /session describe the current run', async () => {
    const { h, root, notes } = host();
    writeRun(root, 'run-now', 'job');
    await runCommand('/ledger', h);
    expect(notes[0]).toContain('✓ check exit 0');
    expect(notes[0]).toContain('did job');
    await runCommand('/session', h);
    expect(notes[1]).toContain('Run: run-now');
    expect(notes[1]).toContain('Messages this session: 2');
  });

  test('/settings hides the API key; /settings set writes the global file', async () => {
    const { h, notes } = host();
    await runCommand('/settings', h);
    expect(notes[0]).toContain('ANU_MODEL=m1');
    expect(notes[0]).not.toContain('secret');
    expect(notes[0]).not.toContain('PATH');
    await runCommand('/settings set model other', h);
    expect(JSON.parse(readFileSync(join(h.env.ANU_HOME!, 'settings.json'), 'utf8')).model).toBe('other');
  });
});

describe('session commands', () => {
  test('/name, /clone, /compact with a focus', async () => {
    const { h, calls, notes } = host();
    await runCommand('/name parser work', h);
    await runCommand('/clone', h);
    await runCommand('/compact the failing test', h);
    expect(calls).toEqual(['name parser work', 'clone', 'compact the failing test']);
    expect(notes.join('\n')).toContain('Named this session: parser work');
    expect(notes.join('\n')).toContain('Cloned into run-clone');
    expect(notes.join('\n')).toContain('Compacted: about 900 → 300 tokens');
  });

  test('/name with no name says how to use it', async () => {
    const { h, notes } = host();
    await runCommand('/name', h);
    expect(notes.at(-1)).toContain('Usage: /name <name>');
  });

  test('/fork picks a message, forks before it and puts its text in the editor', async () => {
    const { h, calls, picked } = host({}, [{ choice: '2) second msg', text: '2) second msg' }]);
    await runCommand('/fork', h);
    expect(picked[0]!.options).toEqual(['1) first msg', '2) second msg']);
    expect(calls).toEqual(['fork 1', 'editor second msg']);
  });

  test('/tree: go back restoring files, with a summary that has a focus', async () => {
    const { h, calls } = host({}, [
      { choice: '1) first msg', text: '1) first msg' },
      { choice: 'Go back here and restore the files', text: '' },
      { choice: 'Summarize the branch, with a focus', text: '' },
      { text: 'the parser bug' },
    ]);
    await runCommand('/tree', h);
    expect(calls).toEqual(['summary 0 the parser bug', 'restore 0', 'navigate 0 keep S', 'editor first msg']);
  });

  test('/tree: go back keeping files and no summary; labels show in the list', async () => {
    const { h, calls, picked } = host({}, [
      { choice: '2) [try B] second msg', text: '' },
      { choice: 'Go back here, keep the files as they are', text: '' },
      { choice: 'No summary', text: '' },
    ]);
    (h.runtime as unknown as { labels: Record<string, string> }).labels = { '1': 'try B' };
    await runCommand('/tree', h);
    expect(picked[0]!.options[1]).toBe('2) [try B] second msg');
    expect(calls).toEqual(['navigate 1 keep -', 'editor second msg']);
  });

  test('/tree: label a message', async () => {
    const { h, calls } = host({}, [{ choice: '1) first msg', text: '' }, { choice: 'Label this message', text: '' }, { text: 'start' }]);
    await runCommand('/tree', h);
    expect(calls).toEqual(['label 0 start']);
  });

  test('/rewind: the code and the conversation, the conversation only, or the code only', async () => {
    const both = host({}, [{ choice: '1) first msg', text: '' }, { choice: 'Restore the code and the conversation', text: '' }]);
    await runCommand('/rewind', both.h);
    expect(both.calls).toEqual(['restore 0', 'navigate 0 keep -', 'editor first msg']);
    const chat = host({}, [{ choice: '2) second msg', text: '' }, { choice: 'Restore the conversation, keep the code', text: '' }]);
    await runCommand('/checkpoint', chat.h);
    expect(chat.calls).toEqual(['navigate 1 keep -', 'editor second msg']);
    const code = host({}, [{ choice: '2) second msg', text: '' }, { choice: 'Restore the code, keep the conversation', text: '' }]);
    await runCommand('/rewind', code.h);
    expect(code.calls).toEqual(['restore 1']);
    expect(code.notes.at(-1)).toContain('the conversation is unchanged');
    const no = host({}, [{ choice: '1) first msg', text: '' }, { choice: 'Never mind', text: '' }]);
    await runCommand('/rewind', no.h);
    expect(no.calls).toEqual([]);
  });

  test('/rewind shows what it would change first, and asks before replacing a file changed again since the message', async () => {
    const shown = host({}, [{ choice: '1) first msg', text: '' }, { choice: 'Restore the code, keep the conversation', text: '' }]);
    shown.h.runtime.restorePreview = () => ({ whole: false, changes: [{ path: 'src/a.ts', add: 12, del: 3, binary: false }, { path: 'img.png', add: 0, del: 0, binary: true }], conflicts: ['src/b.ts'] });
    shown.conflicts.push('src/b.ts');
    await runCommand('/rewind', shown.h);
    expect(shown.picked[1]!.body).toContain('src/a.ts  +12 −3');
    expect(shown.picked[1]!.body).toContain('img.png  (not a text file)');
    expect(shown.picked[1]!.body).toContain('src/b.ts');
    expect(shown.picked[2]!.title).toBe('1 file changed again since message 1');
    expect(shown.calls).toEqual(['restore 0']);
    expect(shown.notes.at(-1)).toContain('the conversation is unchanged');
    expect(shown.notes.at(-1)).toContain('src/b.ts');

    const insist = host(
      {},
      [
        { choice: '1) first msg', text: '' },
        { choice: 'Restore the code and the conversation', text: '' },
        { choice: 'Put them back as they were before that message', text: '' },
      ],
    );
    insist.conflicts.push('src/b.ts');
    await runCommand('/rewind', insist.h);
    expect(insist.picked[2]!.title).toContain('1 file changed again since message 1');
    expect(insist.calls).toEqual(['restore 0', 'restore 0 force', 'navigate 0 keep -', 'editor first msg']);
  });

  test('/rewind says when a file is in the way and nothing was put back', async () => {
    const blocked = host({}, [{ choice: '1) first msg', text: '' }, { choice: 'Restore the code, keep the conversation', text: '' }]);
    blocked.h.runtime.restorePreview = () => ({ whole: false, changes: [], conflicts: [], refused: 'a.ts: it is a directory now' });
    blocked.h.runtime.restoreFiles = () => {
      throw new Error('Nothing was restored: a.ts: it is a directory now');
    };
    await runCommand('/rewind', blocked.h);
    expect(blocked.picked[1]!.body).toContain('Nothing can be put back: a.ts: it is a directory now');
    expect(blocked.notes.at(-1)).toBe('Nothing was restored: a.ts: it is a directory now');
    expect(blocked.calls).toEqual([]);
  });

  test('/tree with no messages yet', async () => {
    const { h, notes } = host();
    (h.runtime as unknown as { turns: unknown[] }).turns = [];
    await runCommand('/tree', h);
    expect(notes.at(-1)).toContain('No messages in this session yet');
  });
});

describe('/memory', () => {
  test('/memory add asks where and appends the line', async () => {
    const { h, notes, picked, root } = host({}, [{ choice: 'Project memory (AGENTS.md, shared with the team)', text: '' }]);
    await runCommand('/memory add run tests with bun test', h);
    expect(picked[0]!.options).toHaveLength(3);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('- run tests with bun test\n');
    expect(notes.at(-1)).toContain('Saved to');
    const none = host();
    await runCommand('/memory add', none.h);
    expect(none.notes.at(-1)).toContain('Usage: /memory add <text>');
  });

  test('/memory lists the files and opens the one picked, creating it', async () => {
    const opened: string[] = [];
    const { h, picked, root } = host({ openFile: (p) => opened.push(p) > 0 }, [{ choice: '', text: '' }]);
    writeFileSync(join(root, 'CLAUDE.md'), 'Rules.\n');
    const first = picked.length;
    (h as { pick: CommandHost['pick'] }).pick = async (s) => {
      picked.push(s);
      return { choice: s.options[1]!, text: '' };
    };
    await runCommand('/memory', h);
    const options = picked[first]!.options;
    expect(options[0]).toBe(`Project memory: ${join(root, 'CLAUDE.md')}`);
    expect(options[1]).toBe(`Local memory: ${join(root, 'AGENTS.local.md')} (new)`);
    expect(options[2]).toStartWith('User memory: ');
    expect(options.filter((o) => o.includes(join(root, 'CLAUDE.md')))).toHaveLength(1);
    expect(opened).toEqual([join(root, 'AGENTS.local.md')]);
    expect(readFileSync(join(root, 'AGENTS.local.md'), 'utf8')).toBe('');
  });
});

describe('export, import, share commands', () => {
  test('/export html writes the file; /export with a bad format says how', async () => {
    const { h, notes, root } = host();
    const dir = join(root, '.anu', 'runs', 'run-now');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify({ k: 'meta', task: 't', model: 'm', base: 'b', window: 1 })}\n${JSON.stringify({ k: 'base', messages: [{ role: 'user', content: 'hello there' }], reason: 'start', tokensBefore: 0 })}\n`);
    await runCommand('/export html out.html', h);
    expect(readFileSync(join(root, 'out.html'), 'utf8')).toContain('hello there');
    await runCommand('/export pdf', h);
    expect(notes.at(-1)).toContain('Usage: /export');
  });

  test('/share asks first and only calls gh on yes', async () => {
    const ghCalls: string[][] = [];
    const ghRun = async (argv: string[]) => {
      ghCalls.push(argv);
      return { code: 0, out: 'https://gist.github.com/x/1\n', err: '' };
    };
    const no = host({ ghRun }, [{ choice: 'No', text: 'No' }]);
    const dir = join(no.root, '.anu', 'runs', 'run-now');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify({ k: 'base', messages: [], reason: 'start', tokensBefore: 0 })}\n`);
    await runCommand('/share', no.h);
    expect(ghCalls).toEqual([]);
    expect(no.notes.at(-1)).toBe('Not shared.');
    const yes = host({ ghRun }, [{ choice: 'Yes, upload it', text: '' }]);
    const dir2 = join(yes.root, '.anu', 'runs', 'run-now');
    mkdirSync(dir2, { recursive: true });
    writeFileSync(join(dir2, 'session.jsonl'), `${JSON.stringify({ k: 'base', messages: [], reason: 'start', tokensBefore: 0 })}\n`);
    await runCommand('/share', yes.h);
    expect(ghCalls).toHaveLength(1);
    expect(yes.notes.at(-1)).toBe('Shared: https://gist.github.com/x/1');
  });
});

describe('/permissions', () => {
  const perms = () => {
    const p = new Permissions({ allow: [parseRule('Bash(npm test *)', '.anu/settings.json')!], ask: [], deny: [], warnings: ['a.json: bad rule'] }, '/r');
    const modes: string[] = [];
    const runtime = { permissions: () => p, setMode: (m: Mode) => (p.setMode(m), modes.push(m)) } as unknown as CommandHost['runtime'];
    return { p, modes, runtime };
  };

  test('lists the mode, the rules with where they came from, and warnings', async () => {
    const { runtime } = perms();
    const { h, notes } = host({ runtime });
    await runCommand('/permissions', h);
    expect(notes.at(-1)).toBe(['Mode: auto', 'deny: none', 'ask: none', 'allow:', '  Bash(npm test *)  (.anu/settings.json)', 'warning: a.json: bad rule'].join('\n'));
  });

  test('adds session rules and sets the mode; refuses what is not a rule or a mode', async () => {
    const { p, modes, runtime } = perms();
    const { h, notes } = host({ runtime });
    await runCommand('/permissions deny Bash(git push *)', h);
    expect(p.rules().deny.map((r) => `${r.text} ${r.source}`)).toEqual(['Bash(git push *) session']);
    expect(notes.at(-1)).toBe('Added for this session: deny Bash(git push *)');
    await runCommand('/permissions mode plan', h);
    expect(modes).toEqual(['plan']);
    await runCommand('/permissions mode yolo', h);
    expect(notes.at(-1)).toContain('Modes: auto, default, acceptEdits, plan, bypassPermissions');
    await runCommand('/permissions allow (', h);
    expect(notes.at(-1)).toContain('Not a rule');
    await runCommand('/permissions frob', h);
    expect(notes.at(-1)).toContain('Use /permissions');
  });

  test('off without permissions', async () => {
    const { h, notes } = host({ runtime: { permissions: () => undefined } as unknown as CommandHost['runtime'] });
    await runCommand('/permissions', h);
    expect(notes.at(-1)).toBe('Permissions are off in this chat.');
  });
});

describe('/context, /cost, /doctor and /init', () => {
  test('/context shows the parts, the free room and the memory files', async () => {
    const { h, notes } = host({ usage: () => ({ tokensIn: 0, tokensOut: 0, cost: 0, ctxUsed: 2100 }) });
    (h.runtime as unknown as Record<string, unknown>).contextUsage = async () => ({
      window: 10000,
      system: 1000,
      tools: 1500,
      toolCount: 12,
      messages: 500,
      messageCount: 4,
      harness: 200,
      files: [{ path: '/r/AGENTS.md', tokens: 40 }],
    });
    await runCommand('/context', h);
    const text = notes.at(-1)!;
    expect(text).toContain('Context: about 3,200 of 10,000 tokens (32%)');
    expect(text).toContain(`[${'█'.repeat(10)}${'░'.repeat(20)}]`);
    expect(text).toContain('tools (12)');
    expect(text).toContain('messages (4)');
    expect(text).toContain('harness state    200');
    expect(text).toContain('free              6,800');
    expect(text).toContain('The server counted 2,100 prompt tokens on the last request.');
    expect(text).toContain('/r/AGENTS.md  40');
  });

  test('/cost shows the tokens and the cost', async () => {
    const { h, notes } = host({ usage: () => ({ tokensIn: 12345, tokensOut: 678, cost: 0 }) });
    await runCommand('/cost', h);
    expect(notes.at(-1)).toBe('This session: 12,345 tokens in, 678 out; cost $0 (no price set for this model).');
  });

  test('/init sends the AGENTS.md request as a message', async () => {
    const sent: string[][] = [];
    const { h } = host({ submit: (text, shown) => sent.push([text, shown]) });
    await runCommand('/init', h);
    expect(sent).toEqual([[INIT_PROMPT, '/init']]);
    expect(INIT_PROMPT).toContain('AGENTS.md');
  });

  test('/doctor asks the server and lists the checks', async () => {
    const { h, notes } = host({ listModels: async () => ['m1'] });
    await runCommand('/doctor', h);
    expect(notes.at(-1)).toContain('Doctor:');
    expect(notes.at(-1)).toContain('server http://localhost:1/v1 answers; model m1');
  });
});

describe('/output-style', () => {
  test('by name it sets the style and saves it; without a name it picks', async () => {
    const set: string[] = [];
    const { h, notes } = host({}, { choice: 'learning  leaves small, meaningful pieces for you to write (TODO(human))', text: '' });
    Object.assign(h.runtime, { outputStyle: () => 'default', setOutputStyle: (s: { name: string }) => set.push(s.name) });
    await runCommand('/output-style explanatory', h);
    expect(set).toEqual(['explanatory']);
    expect(notes.at(-1)).toContain('Output style: explanatory. It applies from the next session (/new)');
    expect(readFileSync(join(h.env.ANU_HOME!, 'settings.json'), 'utf8')).toContain('"ANU_OUTPUT_STYLE": "explanatory"');
    await runCommand('/output-style', h);
    expect(set).toEqual(['explanatory', 'learning']);
    await runCommand('/output-style nope', h);
    expect(notes.at(-1)).toContain('No output style "nope". Styles: default, explanatory, learning');
  });
});

describe('/bashes', () => {
  test('lists the background shells and kills one by id', async () => {
    const killed: string[] = [];
    const { h, notes } = host();
    Object.assign(h.runtime, {
      backgroundJobs: () => [
        { id: 'bg1', code: null, cmd: 'npm run dev' },
        { id: 'bg2', code: 0, cmd: 'make' },
      ],
      killBackground: (id: string) => (killed.push(id), `${id} killed`),
    });
    await runCommand('/bashes', h);
    expect(notes.at(-1)).toBe('  bg1  running  npm run dev\n  bg2  exit 0  make');
    await runCommand('/bashes kill bg1', h);
    expect(killed).toEqual(['bg1']);
    expect(notes.at(-1)).toBe('bg1 killed');
    Object.assign(h.runtime, { backgroundJobs: () => [] });
    await runCommand('/bashes', h);
    expect(notes.at(-1)).toContain('No background shells');
  });
});

describe('/learn', () => {
  const twice = { r1: [{ t: 'check', cmd: 'bun test', code: 0 }], r2: [{ t: 'check', cmd: 'bun test', code: 0 }] };

  test('picks a learned skill, shows it, approves it; then nothing is new', async () => {
    const root = repoWithRuns(twice);
    const { h, notes, picked } = host({ root }, [
      { choice: 'learned-checks  1 new, 1 in all', text: '' },
      { choice: 'Show', text: '' },
      { choice: 'Approve', text: '' },
    ]);
    await runCommand('/learn', h);
    expect(picked.map((p) => p.title)).toEqual([
      'Learned skills to review',
      'learned-checks: How to check changes in this project, learned from past sessions',
      'learned-checks: How to check changes in this project, learned from past sessions',
    ]);
    expect(notes[0]).toContain('- Check changes with `bun test`.');
    expect(notes[1]).toBe(
      `Approved learned-checks: ${join(root, '.anu', 'skills', 'learned-checks', 'SKILL.md')}. /reload or a new session loads it.`,
    );
    expect(existsSync(join(root, '.anu', 'skills', 'learned-checks', 'SKILL.md'))).toBe(true);
    await runCommand('/learn', h);
    expect(notes.at(-1)).toBe('Nothing new to learn: a lesson needs to show up in two sessions.');
  });

  test('reject keeps it out; never mind changes nothing', async () => {
    const root = repoWithRuns(twice);
    const keep = host({ root }, [{ choice: 'learned-checks  1 new, 1 in all', text: '' }, { choice: 'Never mind', text: '' }]);
    await runCommand('/learn', keep.h);
    expect(keep.notes).toEqual([]);
    const drop = host({ root }, [{ choice: 'learned-checks  1 new, 1 in all', text: '' }, { choice: 'Reject', text: '' }]);
    await runCommand('/learn', drop.h);
    expect(drop.notes).toEqual(['Rejected learned-checks; its lessons are not proposed again.']);
    expect(existsSync(join(root, '.anu', 'skills', 'learned-checks'))).toBe(false);
  });
});

describe('/copy, /diff all and /review', () => {
  const sessionWithReplies = (root: string) => {
    const dir = join(root, '.anu', 'runs', 'run-now');
    mkdirSync(dir, { recursive: true });
    const msgs = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'first reply\n```ts\nconst a = 1;\n```' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'second reply\n```js\nconst b = 2;\n```\nbetween\n```py\nprint(3)\n```' },
    ];
    writeFileSync(
      join(dir, 'session.jsonl'),
      [
        JSON.stringify({ k: 'meta', task: 't', model: 'm', base: 'b'.repeat(40), window: 1000 }),
        JSON.stringify({ k: 'base', messages: msgs, reason: 'start', tokensBefore: 0 }),
      ].join('\n') + '\n',
    );
  };

  test('/copy copies the last reply, N back, and a picked code block', async () => {
    const copied: string[] = [];
    const a = host({ copy: (t) => { copied.push(t); } });
    sessionWithReplies(a.root);
    await runCommand('/copy', a.h);
    expect(copied).toEqual(['second reply\n```js\nconst b = 2;\n```\nbetween\n```py\nprint(3)\n```']);
    await runCommand('/copy 2', a.h);
    expect(copied.at(-1)).toBe('first reply\n```ts\nconst a = 1;\n```');
    await runCommand('/copy 9', a.h);
    expect(a.notes.at(-1)).toContain('Only 2 replies to copy');
    expect(copied).toHaveLength(2);
    await runCommand('/copy x', a.h);
    expect(a.notes.at(-1)).toContain('Usage: /copy [N|code]');

    const b = host({ copy: (t) => { copied.push(t); } }, { choice: '2) print(3)', text: '' });
    sessionWithReplies(b.root);
    await runCommand('/copy code', b.h);
    expect(copied.at(-1)).toBe('print(3)');
    expect(b.picked[0]!.options).toEqual(['1) const b = 2;', '2) print(3)']);
  });

  test('/diff all shows the whole session as a patch plus new files', async () => {
    const { h, notes, root } = host();
    const g = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    g('init', '-q');
    writeFileSync(join(root, 'a.ts'), 'v1\n');
    g('add', '-A');
    g('commit', '-qm', 'init');
    const base = g('rev-parse', 'HEAD').stdout.toString().trim();
    writeFileSync(join(root, 'a.ts'), 'v1\nv2\n');
    writeFileSync(join(root, 'new.txt'), 'fresh\n');
    const dir = join(root, '.anu', 'runs', 'run-now', 'checkpoints');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cp0.json'), JSON.stringify({ base, files: {}, diff: '' }));
    (h.runtime as unknown as { turns: unknown[] }).turns = [{ line: 0, text: 'first', at: 1, cp: 'cp0.json' }];
    await runCommand('/diff all', h);
    const text = notes.at(-1)!;
    expect(text).toContain('Changes since the session began');
    expect(text).toContain('+v2');
    expect(text).toContain('New files:');
    expect(text).toContain('new.txt');
  });

  test('/review sends the read-only review request as a message', async () => {
    const sent: string[][] = [];
    const { h } = host({ submit: (text, shown) => sent.push([text, shown]) });
    await runCommand('/review', h);
    expect(sent).toEqual([[REVIEW_PROMPT, '/review']]);
    expect(REVIEW_PROMPT).toContain('Read-only');
    expect(REVIEW_PROMPT).toContain('git diff --staged');
  });
});
