import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCompaction, recentTail, Session, shrinkToolResults } from '../../src/agent/session';
import type { Message } from '../../src/llm/types';

const path = () => join(mkdtempSync(join(tmpdir(), 'parmanu-sess-')), 'session.jsonl');
const sys: Message = { role: 'system', content: 'sys' };
const user: Message = { role: 'user', content: 'task' };
const asst = (id: string): Message => ({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read', args: { path: 'a' } }] });
const tool = (id: string, content = 'ok'): Message => ({ role: 'tool', toolCallId: id, content });
const META = { task: 't', model: 'm', base: 'abc', window: 8000 };

describe('session', () => {
  test('a reloaded session has the same messages, state and compaction count', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    s.setState({ turn: 1, check: 'x' });
    s.rebase([sys, { role: 'user', content: 'handover' }], [], 'compact-soft', 5000);
    s.push(asst('2'));
    s.push(tool('2'));
    s.setState({ turn: 2 });
    const r = Session.load(p);
    expect(r.messages).toEqual(s.messages);
    expect(r.state).toEqual({ turn: 2, check: 'x' });
    expect(r.compactions).toBe(1);
    expect(r.meta?.task).toBe('t');
  });

  test('a reply whose tool calls never got results is completed on load, and a torn last line is ignored', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    s.push(asst('2'));
    appendFileSync(p, '{"k":"msg","m":{"role":"tool"');
    const loaded = Session.load(p);
    expect(loaded.messages).toHaveLength(6);
    expect(loaded.messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: '2', isError: true });
    expect(Session.load(p).messages).toHaveLength(6);
  });

  test('a compaction writes only its head: every message stays in the file and the view is rebuilt on load', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    s.rebase([sys, { role: 'user', content: 'handover' }], [asst('1'), tool('1')], 'compact-soft', 0);
    s.push(asst('2'));
    s.push(tool('2'));
    expect(s.messages).toHaveLength(6);
    const raw = readFileSync(p, 'utf8');
    expect(raw.match(/"k":"msg"/g)).toHaveLength(4);
    expect(raw).not.toContain('"k":"base"');
    expect(raw).toContain('"keepFrom":2');
    const r = Session.load(p);
    expect(r.messages).toEqual(s.messages);
    expect(r.compactions).toBe(1);
  });

  test('a rebase asked to keep messages the conversation does not end with is refused before anything is written', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    const before = readFileSync(p, 'utf8');
    // The file records only where the kept messages start: keeping these would make a resumed run hold other messages.
    expect(() => s.rebase([sys, { role: 'user', content: 'handover' }], [asst('2'), tool('2')], 'compact-soft', 0)).toThrow('cannot rebase');
    expect(readFileSync(p, 'utf8')).toBe(before);
    expect(s.messages).toEqual([sys, user, asst('1'), tool('1')]);
    expect(s.compactions).toBe(0);
  });

  test('a partially answered batch keeps the answers it has and gets error results for the rest', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    s.push({
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: '2', name: 'read', args: { path: 'a' } },
        { id: '3', name: 'read', args: { path: 'b' } },
      ],
    });
    s.push(tool('2', 'done'));
    const loaded = Session.load(p);
    expect(loaded.messages).toHaveLength(7);
    expect(loaded.messages[5]).toEqual(tool('2', 'done'));
    const repaired = loaded.messages.at(-1)!;
    expect(repaired).toMatchObject({ role: 'tool', toolCallId: '3', isError: true });
    expect(repaired.content).toContain('interrupted');
    expect(readFileSync(p, 'utf8')).not.toContain('"k":"truncate"');
    expect(Session.load(p).messages).toHaveLength(7);
  });

  test('a prefix of the file (a fork) replays the view as it was at that line', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.push(asst('1'));
    s.push(tool('1'));
    s.rebase([sys, { role: 'user', content: 'handover' }], [asst('1'), tool('1')], 'compact-soft', 0);
    s.push(asst('2'));
    // The fork copies the first four lines: the view then was the seed plus the first turn.
    const fork = join(mkdtempSync(join(tmpdir(), 'parmanu-sess-')), 'session.jsonl');
    writeFileSync(fork, readFileSync(p, 'utf8').split('\n').slice(0, 4).join('\n') + '\n');
    expect(Session.load(fork).messages).toEqual([sys, user, asst('1'), tool('1')]);
  });

  test('a v1 file whose compactions carry whole arrays still loads', () => {
    const p = path();
    writeFileSync(
      p,
      [
        JSON.stringify({ k: 'meta', ...META }),
        JSON.stringify({ k: 'base', messages: [sys, user], reason: 'start', tokensBefore: 0 }),
        JSON.stringify({ k: 'msg', m: asst('1') }),
        JSON.stringify({ k: 'msg', m: tool('1') }),
        JSON.stringify({
          k: 'base',
          messages: [sys, { role: 'user', content: 'handover' }, asst('1'), tool('1')],
          reason: 'compact-soft',
          tokensBefore: 0,
        }),
        JSON.stringify({ k: 'msg', m: asst('2') }),
        JSON.stringify({ k: 'msg', m: tool('2') }),
        '',
      ].join('\n'),
    );
    const r = Session.load(p);
    expect(r.messages).toEqual([sys, { role: 'user', content: 'handover' }, asst('1'), tool('1'), asst('2'), tool('2')]);
    expect(r.compactions).toBe(1);
  });

  test('tokens() uses the server count and estimates only what came after it', () => {
    const s = new Session(path());
    s.start(META, [sys, user]);
    s.observe(1000, 2);
    expect(s.tokens()).toBe(1000);
    s.push(tool('1', 'x'.repeat(320)));
    expect(s.tokens()).toBe(1000 + 106);
  });

  test('observe can discount request-only tokens, and the discount survives a reload', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.observe(1000, 2, 100);
    expect(s.tokens()).toBe(900);
    expect(s.tokens({ tools: 80, harness: 20 })).toBe(1000);
    expect(Session.load(p).tokens()).toBe(900);
  });

  test('an old usage record without unpersisted still adds harness once and tools once', () => {
    const p = path();
    writeFileSync(p, [JSON.stringify({ k: 'meta', ...META }), JSON.stringify({ k: 'start', messages: [sys, user] }), JSON.stringify({ k: 'usage', prompt: 1000, count: 2 })].join('\n') + '\n');
    expect(Session.load(p).tokens({ tools: 100, harness: 50 })).toBe(1050);
  });

  test('a measured count stops being trusted when its prefix is edited or its request shape changes', () => {
    const p = path();
    const s = new Session(p);
    s.start(META, [sys, user]);
    s.observe(1000, 2, undefined, 'request-a');
    expect(s.tokens(undefined, 'request-a')).toBe(1000);
    // The fingerprint survives a reload, so a resumed run on the same shape still trusts the count.
    expect(Session.load(p).tokens(undefined, 'request-a')).toBe(1000);
    // Another model, prompt or tool set is another request: the old count does not describe it.
    expect(s.tokens(undefined, 'request-b')).toBeLessThan(1000);
    // Editing a counted message at the same length still invalidates the count.
    s.messages[0] = { role: 'system', content: 'XYZ' };
    expect(s.tokens(undefined, 'request-a')).toBeLessThan(1000);
  });

  test('shrinkToolResults keeps the newest results and the head and tail of old ones', () => {
    const ms = [tool('1', 'A'.repeat(50) + 'B'.repeat(1000) + 'C'.repeat(50)), tool('2', 'D'.repeat(2000))];
    const out = shrinkToolResults(ms, 200, 1);
    expect(out[0].content.startsWith('A'.repeat(50))).toBe(true);
    expect(out[0].content.endsWith('C'.repeat(50))).toBe(true);
    expect(out[0].content).toContain('characters cut');
    expect(out[1]).toBe(ms[1]);
  });

  test('prepareCompaction reports a cut inside a turn as history, prefix and kept tail', () => {
    const cur: Message = { role: 'user', content: 'current task' };
    const msgs: Message[] = [
      sys, user, asst('1'), tool('1', 'old'), cur,
      asst('2'), tool('2', 'p'.repeat(5000)), asst('3'), tool('3', 'q'.repeat(1200)),
    ];
    // Keeping ~1500 tokens ends the tail at the second current-turn reply, inside the current turn.
    const prepared = prepareCompaction(msgs, 1500);
    expect(prepared.split).toBe(true);
    expect(prepared.turnStart).toBe(4);
    expect(prepared.history).toEqual([asst('1'), tool('1', 'old')]);
    expect(prepared.prefix).toEqual([cur, asst('2'), tool('2', 'p'.repeat(5000))]);
    expect(prepared.kept).toEqual([asst('3'), tool('3', 'q'.repeat(1200))]);
  });

  test('prepareCompaction never cuts between parallel tool calls and their results', () => {
    const both: Message = {
      role: 'assistant', content: '',
      toolCalls: [{ id: '1', name: 'read', args: {} }, { id: '2', name: 'read', args: {} }],
    };
    const msgs: Message[] = [sys, user, asst('0'), tool('0', 'old'), both, tool('1', 'r'.repeat(4000)), tool('2', 's'.repeat(4000))];
    // Whichever clean cut the budget allows, the call and both of its results travel together or not at all.
    const prepared = prepareCompaction(msgs, 2600);
    expect(prepared.kept).toContain(both);
    expect(prepared.kept.indexOf(both)).toBeLessThan(prepared.kept.indexOf(msgs[5]!));
    expect(prepared.kept.indexOf(both)).toBeLessThan(prepared.kept.indexOf(msgs[6]!));
    expect(prepared.prefix.map((m) => m.content)).not.toContain('r'.repeat(4000));
  });

  test('recentTail keeps the newest complete turns that fit, never the head or a dangling reply', () => {
    const msgs = [sys, user, asst('1'), tool('1'), asst('2'), tool('2')];
    expect(recentTail(msgs, 100_000)).toEqual([asst('1'), tool('1'), asst('2'), tool('2')]);
    expect(recentTail(msgs, 1)).toEqual([]);
    expect(recentTail([sys, user, { role: 'assistant', content: 'hi' }], 100_000)).toEqual([{ role: 'assistant', content: 'hi' }]);
    expect(recentTail([sys, user, asst('1'), tool('1'), asst('2')], 100_000)).toEqual([]);
  });
});
