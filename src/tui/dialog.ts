import type { Asker, ToolAnswer, ToolRequest } from '../ask/asker';
import type { PlanAnswer } from '../perm/plan-tool';
import type { Mode } from '../perm/policy';
import type { AskAnswer, AskTrigger } from '../signals/types';
import { Editor } from './editor';
import type { Key } from './keys';
import { clean } from './clean';
import { bold, cite, inverse, muted } from './style';
import { pad, wrap } from './width';

export interface DialogSpec {
  title: string;
  body?: string;
  options: string[];
  /** The option selected when the dialog opens. */
  initial?: number;
  /** When true, typing writes a free answer instead of picking an option. */
  freeText?: boolean;
  /** Typing narrows the options (case-insensitive substring) instead of picking by digit. */
  filter?: boolean;
  /** Extra keys that close the dialog with an action: key name ('delete', 'ctrl+r', …) → action name. */
  actions?: Record<string, string>;
  /** A line under the options listing the action keys, e.g. 'Ctrl+R rename  Del delete'. */
  hint?: string;
  /** Show typed text as dots (API keys). */
  mask?: boolean;
}

/** An option picked, a typed answer, or null when the user pressed Esc. */
export type DialogResult = { choice?: string; text: string; action?: string } | null;

/** A boxed question with numbered options; arrows or digits pick, Enter confirms, Esc cancels. */
export class Dialog {
  sel: number;
  private editor = new Editor();
  private typing = false;
  private query = '';

  constructor(
    readonly spec: DialogSpec,
    private done: (r: DialogResult) => void,
  ) {
    this.sel = Math.max(0, Math.min(spec.initial ?? 0, spec.options.length - 1));
  }

  /** The options the filter lets through, in their original order. */
  shown(): string[] {
    if (!this.spec.filter || !this.query) return this.spec.options;
    const q = this.query.toLowerCase();
    return this.spec.options.filter((o) => o.toLowerCase().includes(q));
  }

  /** Handles one key; the dialog calls done exactly once, on Enter or Esc. */
  handle(k: Key): void {
    if (k.name === 'escape') {
      if (this.typing) {
        this.typing = false;
        this.editor.clear();
        return;
      }
      return this.done(null);
    }
    const keyName = `${k.ctrl ? 'ctrl+' : ''}${k.name}`;
    const action = this.spec.actions?.[keyName];
    if (action && !this.typing) {
      const o = this.shown()[this.sel];
      if (o !== undefined) this.done({ choice: o, text: o, action });
      return;
    }
    if (this.spec.filter && !this.typing) {
      if (k.name === 'backspace') {
        this.query = this.query.slice(0, -1);
        this.sel = 0;
        return;
      }
      if (k.text && !k.ctrl && !k.alt && k.name !== 'enter' && k.name !== 'tab') {
        this.query += k.text;
        this.sel = 0;
        return;
      }
    }
    if (this.typing) {
      if (this.editor.handle(k) === 'submit') {
        const text = this.editor.value().trim();
        if (text) this.done({ text });
      }
      if (this.editor.isEmpty()) this.typing = false;
      return;
    }
    const shown = this.shown();
    const n = shown.length;
    if (k.name === 'up') {
      if (n > 0) this.sel = (this.sel + n - 1) % n;
    } else if (k.name === 'down' || k.name === 'tab') {
      if (n > 0) this.sel = (this.sel + 1) % n;
    } else if (k.name === 'enter') {
      if (n > 0) this.done({ choice: shown[this.sel], text: shown[this.sel]! });
    } else if (!this.spec.filter && k.text && /^[1-9]$/.test(k.text) && Number(k.text) <= n && !k.ctrl && !k.alt) {
      const o = shown[Number(k.text) - 1]!;
      this.done({ choice: o, text: o });
    } else if (this.spec.freeText && k.text && !k.ctrl && !k.alt) {
      this.typing = true;
      this.editor.handle(k);
    }
  }

  /**
   * The dialog box, every line exactly width columns. Given the terminal's height, the options are windowed: when
   * there are more of them than fit, a window around the selected one.
   */
  render(width: number, height?: number): string[] {
    const inner = Math.max(10, width - 4);
    const line = (s: string) => `${cite('│')} ${pad(s, inner)} ${cite('│')}`;
    const head = `─ ${clean(this.spec.title)} `;
    const before = [cite(`╭${head}${'─'.repeat(Math.max(0, inner + 2 - head.length))}╮`)];
    for (const para of clean(this.spec.body ?? '').split('\n').filter(Boolean)) for (const w of wrap(para, inner)) before.push(line(w));
    if (this.spec.body) before.push(line(''));
    const shown = this.shown();
    const mid: string[] = [];
    if (this.spec.filter) mid.push(line(muted(this.query ? `filter: ${this.query}  ${shown.length ? this.sel + 1 : 0}/${shown.length}` : 'type to filter')));
    if (this.spec.filter && shown.length === 0) mid.push(line(muted('no match')));
    const after: string[] = [];
    if (this.spec.hint) {
      after.push(line(''));
      after.push(line(muted(clean(this.spec.hint))));
    }
    if (this.spec.freeText) {
      after.push(line(''));
      const typed = this.spec.mask ? '•'.repeat(this.editor.text().length) : this.editor.text();
      if (this.typing) for (const w of wrap(`> ${typed}${inverse(' ')}`, inner)) after.push(line(w));
      else after.push(line(muted('or type an answer')));
    }
    after.push(line(muted(this.typing ? 'Enter send  Esc back' : '↑↓ or 1-9 pick  Enter confirm  Esc skip')));
    after.push(cite(`╰${'─'.repeat(inner + 2)}╯`));
    const rows = shown.flatMap((o, i) => wrap(`${i + 1}) ${clean(o)}`, inner - 2).map((w, j) => ({ i, w, first: j === 0 })));
    // The transcript keeps at least one row above the box (the header and the footer take two).
    const room = height === undefined ? rows.length : Math.max(1, height - 3 - before.length - mid.length - after.length);
    const at = rows.findIndex((r) => r.i === this.sel);
    const first = rows.length > room ? Math.max(0, Math.min((at < 0 ? 0 : at) - Math.floor(room / 2), rows.length - room)) : 0;
    const out = [...before, ...mid];
    for (const r of rows.slice(first, first + room)) {
      const row = (r.first ? (r.i === this.sel && !this.typing ? '› ' : '  ') : '  ') + r.w;
      out.push(line(r.i === this.sel && !this.typing ? bold(row) : row));
    }
    return [...out, ...after];
  }
}

/** Opens a dialog and waits for its result. */
export type OpenDialog = (spec: DialogSpec) => Promise<DialogResult>;

/** The chat's Asker: questions and destructive commands become dialogs instead of readline prompts. */
export class TuiAsker implements Asker {
  /** notify: told each time parmanu waits on the user (Notification hooks), with Claude Code's notification type. */
  constructor(
    private open: OpenDialog,
    private notify?: (message: string, type: 'permission_prompt' | 'elicitation_dialog') => void,
  ) {}

  async ask(t: AskTrigger): Promise<AskAnswer> {
    const options = t.options.length ? t.options : [t.default];
    const body = [t.summary, ...t.tried.map((x) => `tried: ${x}`)].join('\n');
    this.notify?.(`parmanu needs your answer: ${t.summary}`, 'elicitation_dialog');
    const r = await this.open({
      title: `parmanu needs you (${t.kind})`,
      body,
      options,
      initial: Math.max(0, options.indexOf(t.default)),
      freeText: true,
    });
    if (!r) return { text: `The user skipped the question. Proceed with: ${t.default}.`, choice: t.default, auto: true };
    return r.choice !== undefined ? { text: r.choice, choice: r.choice, auto: false } : { text: r.text, auto: false };
  }

  async approveDestructive(cmd: string): Promise<boolean> {
    this.notify?.(`parmanu needs your permission to run: ${cmd}`, 'permission_prompt');
    const r = await this.open({
      title: 'Destructive command',
      body: `The model wants to run:\n${cmd}`,
      options: ['No, refuse', 'Yes, run it'],
      initial: 0,
    });
    return r?.choice === 'Yes, run it';
  }

  /** Yes, yes and don't ask again, or no; typing an answer refuses with that text for the model. */
  async approveTool(q: ToolRequest): Promise<ToolAnswer> {
    this.notify?.(`parmanu needs your permission to use ${q.tool}: ${q.detail}`, 'permission_prompt');
    const always = q.always ? `Yes, and ${q.always}` : null;
    const no = 'No (or type what to do instead)';
    const r = await this.open({
      title: `Allow ${q.tool}?`,
      body: q.rule ? `${q.detail}\n(asked because of the rule ${q.rule})` : q.detail,
      options: always ? ['Yes', always, no] : ['Yes', no],
      initial: 0,
      freeText: true,
    });
    if (r?.choice === 'Yes') return 'yes';
    if (always && r?.choice === always) return 'always';
    return { no: r && r.choice === undefined ? r.text.trim() : '' };
  }

  /** Approve the plan (back to `back`, or into acceptEdits), or keep planning; typing an answer keeps planning with it. */
  async approvePlan(plan: string, back: Mode): Promise<PlanAnswer> {
    this.notify?.('parmanu has a plan for you to approve', 'permission_prompt');
    const go = `Yes, go ahead (${back})`;
    const edits = 'Yes, and accept edits';
    const keep = 'No, keep planning (or type feedback)';
    const r = await this.open({
      title: 'Approve the plan?',
      body: plan,
      options: back === 'acceptEdits' ? [go, keep] : [go, edits, keep],
      initial: 0,
      freeText: true,
    });
    if (r?.choice === go) return { go: back };
    if (r?.choice === edits) return { go: 'acceptEdits' };
    return { keep: r && r.choice === undefined ? r.text.trim() : '' };
  }
}
