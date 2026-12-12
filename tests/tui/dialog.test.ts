import { describe, expect, test } from 'bun:test';
import { Dialog, type DialogResult, type DialogSpec, TuiAsker } from '../../src/tui/dialog';
import { decode } from '../../src/tui/keys';
import { stripAnsi, width } from '../../src/tui/width';

function run(spec: DialogSpec, input: string): { result: DialogResult | undefined; d: Dialog } {
  let result: DialogResult | undefined;
  const d = new Dialog(spec, (r) => (result = r));
  for (const k of decode(input, true).keys) if (result === undefined) d.handle(k);
  return { result, d };
}

const SPEC: DialogSpec = { title: 'Pick', body: 'Which one?', options: ['alpha', 'beta', 'gamma'], initial: 1 };

describe('Dialog', () => {
  test('Enter confirms the initial option; arrows move and wrap', () => {
    expect(run(SPEC, '\r').result).toEqual({ choice: 'beta', text: 'beta' });
    expect(run(SPEC, '\x1b[B\x1b[B\r').result).toEqual({ choice: 'alpha', text: 'alpha' });
    expect(run(SPEC, '\x1b[A\r').result).toEqual({ choice: 'alpha', text: 'alpha' });
  });

  test('a digit picks that option; Esc cancels', () => {
    expect(run(SPEC, '3').result).toEqual({ choice: 'gamma', text: 'gamma' });
    expect(run(SPEC, '\x1b').result).toBeNull();
  });

  test('with freeText, typing writes an answer and Esc returns to the options', () => {
    const spec = { ...SPEC, freeText: true };
    expect(run(spec, 'use delta\r').result).toEqual({ text: 'use delta' });
    const { result, d } = run(spec, 'xy\x1b');
    expect(result).toBeUndefined();
    expect(stripAnsi(d.render(40).join('\n'))).toContain('or type an answer');
  });

  test('render is a box of exact width with the selected row marked', () => {
    const lines = run(SPEC, '').d.render(40);
    for (const l of lines) expect(width(l)).toBe(40);
    const text = lines.map(stripAnsi);
    expect(text[0]).toStartWith('╭─ Pick ');
    expect(text.some((l) => l.includes('› 2) beta'))).toBe(true);
    expect(text.some((l) => l.includes('  1) alpha'))).toBe(true);
  });

  test("escapes in a title, a body or an option are not written; the choice is the option as it was given", () => {
    const { result, d } = run({ title: 'Allow\x1b[2J this?', body: 'run\x1b]52;c;z\x07 rm', options: ['Yes\x1b[31m', 'No'] }, '\r');
    const raw = d.render(40).join('\n');
    const text = d.render(40).map(stripAnsi).join('\n');
    expect(text).toContain('Allow this?');
    expect(text).toContain('run rm');
    expect(text).toContain('1) Yes');
    expect(raw).not.toContain('\x1b]');
    expect(raw).not.toContain('\x1b[2J');
    expect(result?.choice).toBe('Yes\x1b[31m');
  });
});

describe('TuiAsker', () => {
  const trigger = { kind: 'stall' as const, summary: 'Tests keep failing', tried: ['a fix'], options: ['retry', 'stop'], default: 'stop' };

  test('ask opens a dialog on the default and maps the answer', async () => {
    let seen: DialogSpec | undefined;
    const pick = (r: DialogResult) =>
      new TuiAsker(async (s) => {
        seen = s;
        return r;
      });
    expect(await pick({ choice: 'retry', text: 'retry' }).ask(trigger)).toEqual({ text: 'retry', choice: 'retry', auto: false });
    expect(seen!.initial).toBe(1);
    expect(seen!.body).toContain('tried: a fix');
    expect(await pick({ text: 'do X' }).ask(trigger)).toEqual({ text: 'do X', auto: false });
    const skipped = await pick(null).ask(trigger);
    expect(skipped.choice).toBe('stop');
    expect(skipped.auto).toBe(true);
  });

  test('approveDestructive is yes only when "Yes, run it" is picked', async () => {
    expect(await new TuiAsker(async () => ({ choice: 'Yes, run it', text: 'Yes, run it' })).approveDestructive('rm -rf x')).toBe(true);
    expect(await new TuiAsker(async () => ({ choice: 'No, refuse', text: 'No, refuse' })).approveDestructive('rm -rf x')).toBe(false);
    expect(await new TuiAsker(async () => null).approveDestructive('rm -rf x')).toBe(false);
  });
});

describe('filtering picker', () => {
  const keyOf = (text: string) => ({ name: text, text });
  test('typing filters, Enter picks among the shown options, Backspace widens again', () => {
    let got: DialogResult | undefined;
    const d = new Dialog({ title: 'Pick', options: ['alpha one', 'beta two', 'gamma one'], filter: true }, (r) => (got = r));
    for (const ch of 'one') d.handle(keyOf(ch));
    expect(d.shown()).toEqual(['alpha one', 'gamma one']);
    expect(d.render(60).join('\n')).toContain('filter: one');
    d.handle({ name: 'down' });
    d.handle({ name: 'enter' });
    expect(got).toEqual({ choice: 'gamma one', text: 'gamma one' });
  });

  test('Backspace removes filter text; digits are filter text, not picks', () => {
    let got: DialogResult | undefined;
    const d = new Dialog({ title: 'Pick', options: ['run 1', 'run 2'], filter: true }, (r) => (got = r));
    d.handle(keyOf('2'));
    expect(d.shown()).toEqual(['run 2']);
    d.handle({ name: 'backspace' });
    expect(d.shown()).toEqual(['run 1', 'run 2']);
    expect(got).toBeUndefined();
  });

  test('an action key closes the dialog with the action and the selected option', () => {
    let got: DialogResult | undefined;
    const d = new Dialog({ title: 'Pick', options: ['a', 'b'], filter: true, actions: { delete: 'delete', 'ctrl+r': 'rename' } }, (r) => (got = r));
    d.handle({ name: 'down' });
    d.handle({ name: 'delete' });
    expect(got).toEqual({ choice: 'b', text: 'b', action: 'delete' });
    const d2 = new Dialog({ title: 'Pick', options: ['a', 'b'], actions: { 'ctrl+r': 'rename' } }, (r) => (got = r));
    d2.handle({ name: 'r', ctrl: true });
    expect(got).toEqual({ choice: 'a', text: 'a', action: 'rename' });
  });

  test('a filter with no match shows a note and Enter does nothing', () => {
    let got: DialogResult | undefined;
    const d = new Dialog({ title: 'Pick', options: ['a'], filter: true }, (r) => (got = r));
    d.handle(keyOf('z'));
    expect(d.render(40).join('\n')).toContain('no match');
    d.handle({ name: 'enter' });
    expect(got).toBeUndefined();
  });

  test('given a height, a window of the options around the selected one is drawn and the filter line counts them', () => {
    const options = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const d = new Dialog({ title: 'Find', options, filter: true }, () => {});
    expect(d.render(60).length).toBeGreaterThan(30);
    d.handle(keyOf('line'));
    const first = d.render(60, 12);
    expect(first.length).toBeLessThanOrEqual(12);
    expect(first.map((l) => stripAnsi(l)).some((l) => l.includes('1) line 1'))).toBe(true);
    expect(first.map((l) => stripAnsi(l)).join('\n')).not.toContain('line 30');
    expect(first.map((l) => stripAnsi(l)).join('\n')).toContain('filter: line  1/30');
    for (let i = 0; i < 29; i++) d.handle({ name: 'down' });
    const last = d.render(60, 12).map((l) => stripAnsi(l)).join('\n');
    expect(last).toContain('30) line 30');
    expect(last).toContain('30/30');
    expect(last).not.toContain('1) line 1');
  });
});

describe('permission dialogs', () => {
  const answer = (r: DialogResult, seen: DialogSpec[] = []) =>
    new TuiAsker(async (s) => {
      seen.push(s);
      return r;
    });

  test('approveTool: yes, always, no, and a typed refusal; the notification says what waits', async () => {
    const q = { tool: 'Bash', detail: 'npm test', always: "don't ask again for Bash(npm test)" };
    const seen: DialogSpec[] = [];
    expect(await answer({ choice: 'Yes', text: 'Yes' }, seen).approveTool(q)).toBe('yes');
    expect(seen[0]!.options).toEqual(['Yes', "Yes, and don't ask again for Bash(npm test)", 'No (or type what to do instead)']);
    expect(await answer({ choice: "Yes, and don't ask again for Bash(npm test)", text: '' }).approveTool(q)).toBe('always');
    expect(await answer({ choice: 'No (or type what to do instead)', text: '' }).approveTool(q)).toEqual({ no: '' });
    expect(await answer({ text: ' use bun test ' }).approveTool(q)).toEqual({ no: 'use bun test' });
    expect(await answer(null).approveTool(q)).toEqual({ no: '' });
    const ruled: DialogSpec[] = [];
    await answer(null, ruled).approveTool({ tool: 'Bash', detail: 'git push', rule: 'Bash(git push *)' });
    expect(ruled[0]!.options).toEqual(['Yes', 'No (or type what to do instead)']);
    expect(ruled[0]!.body).toContain('Bash(git push *)');
    const told: string[] = [];
    await new TuiAsker(async () => null, (m, t) => told.push(`${t}: ${m}`)).approveTool(q);
    expect(told).toEqual(['permission_prompt: parmanu needs your permission to use Bash: npm test']);
  });

  test('approvePlan: go back, go into acceptEdits, or keep planning with feedback', async () => {
    expect(await answer({ choice: 'Yes, go ahead (default)', text: '' }).approvePlan('the plan', 'default')).toEqual({ go: 'default' });
    expect(await answer({ choice: 'Yes, and accept edits', text: '' }).approvePlan('the plan', 'default')).toEqual({ go: 'acceptEdits' });
    expect(await answer({ text: 'test first' }).approvePlan('the plan', 'auto')).toEqual({ keep: 'test first' });
    expect(await answer(null).approvePlan('the plan', 'auto')).toEqual({ keep: '' });
    const seen: DialogSpec[] = [];
    await answer(null, seen).approvePlan('the plan', 'acceptEdits');
    expect(seen[0]!.options).toEqual(['Yes, go ahead (acceptEdits)', 'No, keep planning (or type feedback)']);
    expect(seen[0]!.body).toBe('the plan');
  });
});
