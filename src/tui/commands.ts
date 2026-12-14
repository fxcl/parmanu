import { isMode, MODE_LABEL, MODES } from '../perm/policy';
import type { McpManager } from '../mcp/manager';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type Env, globalSettingsPath, setSetting } from '../config/settings';
import { loadRules } from '../context/files';
import { MEMORY_SCOPES, memoryPath, remember } from '../context/memory';
import { approve, learn, reject } from '../learn/candidates';
import { Ledger, type LedgerRecord } from '../ledger/ledger';
import { formatProgress } from '../progress';
import { VERSION } from '../version';
import { discoverStyles, findStyle } from '../resources/styles';
import { doctor, formatChecks, probe } from '../doctor/doctor';
import type { ChatRuntime } from '../runtime/chat';
import type { RestorePreview } from '../runtime/restore-ops';
import { exportHtml, exportJsonl, exportMarkdown, importJsonl } from '../sessions/export';
import { listSessions, type SessionEntry, trashDir } from '../sessions/index';
import type { RestoreChange, RestoreResult } from '../sessions/restore';
import { shareGist } from '../sessions/share';
import { writeInfo } from '../sessions/turns';
import { authPath, choicesFrom, formatCost, listLocal, loadRegistry, removeKey, setKey, type LocalModel, type ModelChoice, type Registry } from '../models';
import { trustProject } from '../config/trust';
import type { DialogResult, DialogSpec } from './dialog';
import type { Tone } from './transcript';
import { Session, takeCheckpoint } from '../agent/agent';
import { changedFiles, git } from '../git/git';
import { USER_AGENT } from '../llm/transport';
import { COMMANDS, HELP, INIT_PROMPT, REVIEW_PROMPT } from './command-defs';

/** What a command can touch: the runtime, the screen, and where settings live. */
export interface CommandHost {
  runtime: Pick<
    ChatRuntime,
    'state' | 'setModel' | 'permissions' | 'setMode' | 'newSession' | 'resume' | 'busy' | 'fork' | 'clone' | 'navigate' | 'restoreFiles' | 'restorePreview' | 'branchSummary' | 'compact' | 'name' | 'label' | 'turnList' | 'info' | 'runDir' | 'runsDir' | 'agents' | 'agentList' | 'stopAgent' | 'mcpChanged' | 'contextUsage' | 'outputStyle' | 'setOutputStyle' | 'backgroundJobs' | 'killBackground'
  >;
  note(text: string, tone?: Tone): void;
  pick(spec: DialogSpec): Promise<DialogResult>;
  clearTranscript(): void;
  replay(records: LedgerRecord[]): void;
  /** Puts text in the input box (the message picked in /tree, to edit and send again). */
  setEditor(text: string): void;
  quit(): void;
  env: Env;
  root: string;
  baseUrl: string;
  apiKey: string | undefined;
  /** Tests replace the GET /models call. */
  listModels?(): Promise<string[]>;
  /** The providers and models; loaded from env and root when not given. */
  registry?(): Registry;
  /** Tests replace the recycle bin and the gh call. */
  trash?(path: string): void;
  ghRun?(argv: string[]): Promise<{ code: number; out: string; err: string }>;
  /** /reload: the app reads keybindings, theme and resources again (throws while a turn runs). */
  reload?(): void;
  /** /memory: opens a file in the user's editor; false when it did not exit cleanly. */
  openFile?(path: string): boolean;
  /** /cost and /context: what the server counted in this session. */
  usage?(): { tokensIn: number; tokensOut: number; cost: number; ctxUsed?: number; window?: number };
  /** /init and /review: sends a message to the model as if the user typed it; shown is what the transcript shows. */
  submit?(text: string, shown: string): void;
  /** /copy: a local tool when one works, otherwise the terminal (OSC 52). `osc52` is a request, not proof. */
  copy?(text: string): 'local' | 'osc52' | void;
  /** Slash commands from extensions: tried after the built-in ones. */
  extCommands?: Map<string, { description: string; run(arg: string): Promise<void> | void }>;
  /** /hooks: one line per hook command and per extension. */
  hooksInfo?(): string[];
  /** /mcp: the chat's MCP servers. */
  mcp?: Pick<McpManager, 'servers' | 'describe' | 'reconnect' | 'allTools'>;
}

/** The model ids the server offers (OpenAI GET /models), with a 5 s timeout. */
export async function listModels(baseUrl: string, apiKey: string | undefined): Promise<string[]> {
  const r = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
    headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`GET /models: HTTP ${r.status}`);
  const j = (await r.json()) as { data?: Array<{ id?: unknown }> };
  return (j.data ?? []).map((m) => String(m.id)).filter(Boolean);
}

/** The models Ctrl+P cycles (ANU_SCOPED_MODELS, comma-separated). */
export function scopedModels(env: Env): string[] {
  return (env.ANU_SCOPED_MODELS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const registryOf = (h: CommandHost): Registry => (h.registry ? h.registry() : loadRegistry(h.env, h.root));

/** The picker's models: the server's (marked when loaded), then models.json and the providers'. */
async function modelChoices(h: CommandHost): Promise<ModelChoice[]> {
  let local: LocalModel[] = [];
  let failed: Error | null = null;
  try {
    local = h.listModels ? (await h.listModels()).map((id) => ({ id })) : await listLocal(h.baseUrl, h.apiKey);
  } catch (e) {
    failed = e as Error;
  }
  const choices = choicesFrom(registryOf(h), local);
  if (failed) {
    if (!choices.length) throw failed;
    h.note(`Local models: ${failed.message}`, 'yellow');
  }
  return choices;
}

const runsDir = (root: string) => join(root, '.anu', 'runs');
const ledgerOf = (root: string, runId: string) => join(runsDir(root), runId, 'ledger.jsonl');

function readLedger(root: string, runId: string): LedgerRecord[] {
  const p = ledgerOf(root, runId);
  return existsSync(p) ? [...new Ledger(p).all()] : [];
}

/** The ledger of a run in the runtime's runs dir (which --session-dir and --session <path> can move). */
function runLedger(h: CommandHost, runId: string): LedgerRecord[] {
  const p = join(h.runtime.runDir(runId), 'ledger.jsonl');
  return existsSync(p) ? [...new Ledger(p).all()] : [];
}

/** Runs that can be resumed (they have a session file), newest first, each with its first task. */
export function resumableRuns(root: string): Array<{ id: string; task: string }> {
  const dir = runsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, 'session.jsonl')))
    .sort()
    .reverse()
    .map((id) => {
      const start = readLedger(root, id).find((r) => r.t === 'run_start');
      return { id, task: String(start?.task ?? '').split('\n')[0]!.slice(0, 60) };
    });
}

/** The settings a chat runs with: the ANU_ variables, never the API key. */
function shownSettings(env: Env): string {
  return Object.entries(env)
    .filter(([k, v]) => k.startsWith('ANU_') && k !== 'ANU_API_KEY' && v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `  ${k}=${v}`)
    .join('\n');
}

/** Damerau edit distance (an adjacent transposition costs one) between two command names. */
function editDistance(a: string, b: string): number {
  const rows: number[][] = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(rows[i - 1]![j]! + 1, cur[j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, rows[i - 2]![j - 2]! + 1);
      cur.push(v);
    }
    rows.push(cur);
  }
  return rows[a.length]![b.length]!;
}

/**
 * The closest command name to a typo: a prefix either way, one edit, or two edits that keep a three-letter
 * shared start (`/rese` for /resume). Two edits from a one-letter start (`/nope` for /name) is a different word.
 */
function closestCommand(name: string): string | undefined {
  let best: { name: string; d: number } | undefined;
  for (const c of COMMANDS) {
    for (const cand of [c.name, ...(c.aliases ?? [])]) {
      if (cand.startsWith(name) || name.startsWith(cand)) return cand;
      const d = editDistance(name, cand);
      if (!best || d < best.d) best = { name: cand, d };
    }
  }
  if (!best || best.d > 2) return undefined;
  if (best.d === 1) return best.name;
  let shared = 0;
  while (shared < Math.min(name.length, best.name.length) && name[shared] === best.name[shared]) shared++;
  return shared >= 3 ? best.name : undefined;
}

/**
 * Runs input if it is a slash command; returns false when it is not one (the input is a message).
 * Errors are shown as notes, never thrown.
 */
export async function runCommand(input: string, host: CommandHost): Promise<boolean> {
  // A leading space escapes command handling: " /foo" is sent to the model as literal text.
  if (/^\s+\//.test(input)) return false;
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(input.trim());
  if (!m) return false;
  const name = m[1]!.toLowerCase();
  const arg = m[2]!.trim();
  const cmd = COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
  if (!cmd) {
    const ext = host.extCommands?.get(name);
    if (ext) {
      await ext.run(arg);
      return true;
    }
    const near = closestCommand(name);
    host.note(near ? `Unknown command /${name}. Did you mean /${near}? /help lists them.` : `Unknown command /${name}. /help lists them.`, 'yellow');
    // The mistyped text goes back in the input box, so fixing it costs one edit, not a retype.
    host.setEditor(input.trim());
    return true;
  }
  try {
    await COMMAND_FNS[cmd.name]!(arg, host);
  } catch (e) {
    host.note((e as Error).message, 'red');
  }
  return true;
}

/** The session's messages as picker options: '1) text' or '1) [label] text', one line each. */
function turnOptions(h: CommandHost): string[] {
  const labels = h.runtime.info().labels ?? {};
  return h.runtime.turnList().map((t, i) => {
    const label = labels[String(i)];
    return `${i + 1}) ${label ? `[${label}] ` : ''}${t.text.split('\n')[0]!.slice(0, 70)}`;
  });
}

const REWIND = {
  both: 'Restore the code and the conversation',
  chat: 'Restore the conversation, keep the code',
  code: 'Restore the code, keep the conversation',
};

/** How many changed files a restore preview lists before "… and N more". */
const PREVIEW_ROWS = 8;
const PUT_BACK = 'Put them back as they were before that message';

/** What undoing a message's file changes would do, as the body of the dialog that asks for it. */
function restoreBody(p: RestorePreview): string {
  if (p.refused) return `Nothing can be put back: ${p.refused}`;
  if (!p.changes.length && !p.conflicts.length) return 'The files are already as they were before that message: nothing to put back.';
  const files = (c: RestoreChange) => `  ${c.path}  ${c.binary ? '(not a text file)' : `+${c.add} −${c.del}`}`;
  const lines = p.changes.slice(0, PREVIEW_ROWS).map(files);
  if (p.changes.length > PREVIEW_ROWS) lines.push(`  … and ${p.changes.length - PREVIEW_ROWS} more`);
  const head = p.whole
    ? 'The files go back to how they were before that message (files made since go too):'
    : "That message's own file changes are taken out; what was changed in them since stays:";
  const left = p.conflicts.length ? `Changed again since, on the same lines, so left alone unless you insist: ${p.conflicts.slice(0, 3).join(', ')}${p.conflicts.length > 3 ? ` +${p.conflicts.length - 3}` : ''}` : '';
  return [head, ...lines, left].filter(Boolean).join('\n');
}

/** Without a file checkpoint (not a git repository, or a turn still running) only the conversation can go back. */
function previewBody(h: CommandHost, i: number): string {
  try {
    return restoreBody(h.runtime.restorePreview(i));
  } catch {
    return 'No file checkpoint for that message: only the conversation can go back.';
  }
}

/**
 * Undoes message i's file changes (after: how the note ends). A file changed again since, on lines next to the
 * message's own changes, is left alone; the user is asked before it is put back over what is there.
 */
async function undoFiles(h: CommandHost, i: number, after: string): Promise<void> {
  const r = h.runtime.restoreFiles(i);
  const count = (x: RestoreResult) => `${x.changes.length} file${x.changes.length === 1 ? '' : 's'}`;
  const changed = (x: RestoreResult) => (x.changes.length ? `${count(x)} changed` : 'nothing needed changing');
  if (!r.conflicts.length) return h.note(`Undid the file changes of message ${i + 1}: ${changed(r)}${after}.`);
  const one = r.conflicts.length === 1;
  const over = await h.pick({
    title: `${r.conflicts.length} file${one ? '' : 's'} changed again since message ${i + 1}`,
    body: `Left as ${one ? 'it is' : 'they are'}: ${r.conflicts.join(', ')}. Changed after that message too, on lines next to its own. Putting ${one ? 'it' : 'them'} back replaces what is there now; a copy of that is kept in the run directory.`,
    options: ['Leave as they are', PUT_BACK],
  });
  const list = r.conflicts.join(', ');
  if (over?.choice !== PUT_BACK) return h.note(`Undid the file changes of message ${i + 1}: ${changed(r)}; ${list} left alone, changed again since${after}.`);
  const f = h.runtime.restoreFiles(i, { force: true });
  h.note(`Undid the file changes of message ${i + 1}: ${changed(f)}; ${list} put back as they were before that message${after}.`);
}

/** Picks one of the session's messages; its 0-based index, or null. */
async function pickTurn(h: CommandHost, title: string): Promise<number | null> {
  const options = turnOptions(h);
  if (!options.length) {
    h.note('No messages in this session yet.');
    return null;
  }
  const r = await h.pick({ title, options, initial: options.length - 1, filter: true });
  if (!r?.choice) return null;
  return options.indexOf(r.choice);
}

/** The assistant replies in this session, oldest first, as their text. */
export function assistantReplies(h: CommandHost): string[] {
  const path = join(h.runtime.runDir(), 'session.jsonl');
  if (!existsSync(path)) return [];
  try {
    return Session.load(path)
      .messages.filter((m) => m.role === 'assistant' && m.content.trim())
      .map((m) => m.content);
  } catch {
    return [];
  }
}

/** The fenced code blocks of a reply, without their fences or language tag. */
export function fencedCodeBlocks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/```[^\n`]*\n([\s\S]*?)(?:\n```|$)/g)) {
    const body = m[1]!.replace(/\n$/, '');
    if (body) out.push(body);
  }
  return out;
}

/** /diff all: the whole session's changes since the first message's checkpoint, as one patch. */
function diffAll(h: CommandHost): void {
  const turns = h.runtime.turnList();
  const cpName = turns[0]?.cp;
  if (!cpName) return h.note('No file checkpoint for the first message, so the whole session cannot be shown as a patch.');
  let base = '';
  try {
    base = String(JSON.parse(readFileSync(join(h.runtime.runDir(), 'checkpoints', cpName), 'utf8')).base ?? '');
  } catch {
    return h.note('The first checkpoint cannot be read.');
  }
  if (!base) return h.note('The first checkpoint names no commit.');
  const patch = takeCheckpoint(h.root, base).diff.trim();
  const tracked = new Set(git(h.root, ['diff', '--name-only', base]).out.split('\n').filter(Boolean));
  const untracked = changedFiles(h.root, base).filter((f) => !tracked.has(f));
  if (!patch && !untracked.length) return h.note('The whole session has changed no files.');
  const shown = patch.length > 30_000 ? `${patch.slice(0, 30_000)}\n… (cut; git diff ${base.slice(0, 8)} shows the rest)` : patch;
  h.note(
    [`Changes since the session began (${turns.length} messages):`, shown, untracked.length ? `New files:\n${untracked.map((f) => `  ${f}`).join('\n')}` : '']
      .filter(Boolean)
      .join('\n'),
  );
}

const COMMAND_FNS: Record<string, (arg: string, h: CommandHost) => Promise<void> | void> = {
  help: (_a, h) => h.note(HELP),
  quit: (_a, h) => h.quit(),
  async model(arg, h) {
    let model = arg;
    if (!model) {
      const choices = await modelChoices(h);
      if (!choices.length) throw new Error('the server lists no models');
      const cur = h.runtime.state().model;
      const labels = choices.map((c) => c.label);
      const r = await h.pick({ title: 'Model', options: labels, initial: Math.max(0, choices.findIndex((c) => c.ref === cur)) });
      if (!r?.choice) return;
      model = choices[labels.indexOf(r.choice)]!.ref;
    }
    const busy = h.runtime.busy;
    h.runtime.setModel(model);
    h.note(busy ? `Model after this turn: ${model}` : `Model: ${model}`);
  },
  'scoped-models'(arg, h) {
    if (!arg) {
      const list = scopedModels(h.env);
      h.note(list.length ? `Ctrl+P cycles: ${list.join(', ')}` : 'No scoped models. Set them: /scoped-models <model> <model> …');
      return;
    }
    const value = arg === 'clear' ? '' : arg.split(/[\s,]+/).filter(Boolean).join(',');
    setSetting(globalSettingsPath(h.env), 'env.ANU_SCOPED_MODELS', value);
    h.env.ANU_SCOPED_MODELS = value;
    h.note(value ? `Ctrl+P cycles: ${value.split(',').join(', ')}` : 'Scoped models cleared.');
  },
  async login(arg, h) {
    const words = arg.split(/\s+/).filter(Boolean);
    if (words.length > 1) throw new Error('type the key in the dialog, not after /login (the command line is saved in history)');
    let provider = words[0];
    if (!provider) {
      const names = Object.keys(registryOf(h).providers)
        .filter((n) => n !== 'local')
        .sort();
      const r = await h.pick({ title: 'Log in to', options: names, filter: true });
      if (!r?.choice) return;
      provider = r.choice;
    }
    const k = await h.pick({
      title: `API key for ${provider}`,
      body: 'Paste the key, or $NAME to read an environment variable, or !command to run one. It is saved in auth.json, never in the transcript.',
      options: [],
      freeText: true,
      mask: true,
    });
    if (!k?.text) return;
    setKey(h.env, provider, k.text);
    h.note(`Saved a key for ${provider} in ${authPath(h.env)}.`);
  },
  logout(arg, h) {
    const provider = arg.trim();
    if (!provider) throw new Error('usage: /logout <provider>');
    h.note(removeKey(h.env, provider) ? `Removed the key for ${provider}.` : `No saved key for ${provider}.`);
  },
  async resume(arg, h) {
    if (arg) {
      h.runtime.resume(arg);
      h.replay(runLedger(h, arg));
      h.note(`Resumed ${arg}. Send a message to continue it.`);
      return;
    }
    for (;;) {
      const all = listSessions(h.env, { runsDir: h.runtime.runsDir }).filter((s) => s.id !== h.runtime.state().runId);
      if (!all.length) throw new Error('no earlier sessions in this project');
      const label = (s: SessionEntry) => `${s.name ? `${s.name}: ` : ''}${s.first || '(no message)'}  ${s.messages} msg  ${s.id}`;
      const shown = all.slice(0, 50);
      const r = await h.pick({
        title: 'Resume a session',
        options: shown.map(label),
        filter: true,
        actions: { 'ctrl+r': 'rename', delete: 'delete' },
        hint: 'type to filter  Ctrl+R rename  Del delete',
      });
      if (!r?.choice) return;
      const s = shown[shown.map(label).indexOf(r.choice)]!;
      if (r.action === 'rename') {
        const n = await h.pick({ title: `Name for ${s.id}`, options: [], freeText: true });
        if (n) writeInfo(s.dir, { name: n.text });
        continue;
      }
      if (r.action === 'delete') {
        const ok = await h.pick({ title: `Move ${s.id} to the recycle bin?`, options: ['No', 'Yes, delete it'] });
        if (ok?.choice === 'Yes, delete it') {
          (h.trash ?? trashDir)(s.dir);
          h.note(`Deleted ${s.id}.`);
        }
        continue;
      }
      h.runtime.resume(s.id);
      h.replay(runLedger(h, s.id));
      h.note(`Resumed ${s.id}. Send a message to continue it.`);
      return;
    }
  },
  name(arg, h) {
    if (!arg) throw new Error('Usage: /name <name>');
    h.runtime.name(arg);
    h.note(`Named this session: ${arg}`);
  },
  clone(_a, h) {
    const id = h.runtime.clone();
    h.note(`Cloned into ${id}. You are in the copy now.`);
  },
  async compact(arg, h) {
    h.note('Compacting…');
    const r = await h.runtime.compact(arg || undefined);
    h.note(`Compacted: about ${r.before} → ${r.after} tokens.`);
  },
  async fork(_a, h) {
    const i = await pickTurn(h, 'Fork from before which message?');
    if (i === null) return;
    const text = h.runtime.fork(i);
    h.setEditor(text);
    h.note(`New session ${h.runtime.state().runId} from before message ${i + 1}. Edit the message and send it.`);
  },
  async memory(arg, h) {
    const add = /^add(?:\s+([\s\S]*))?$/.exec(arg);
    if (add) {
      const text = add[1]?.trim();
      if (!text) throw new Error('Usage: /memory add <text>');
      const r = await h.pick({ title: `Remember: ${text}`, options: MEMORY_SCOPES.map((s) => s.label) });
      const scope = MEMORY_SCOPES.find((s) => s.label === r?.choice)?.scope;
      if (!scope) return;
      const path = remember(scope, text, h.root, h.env);
      h.note(`Saved to ${path}. New sessions read it (/new).`);
      return;
    }
    if (arg) throw new Error('Usage: /memory, or /memory add <text>');
    const files = [
      ...MEMORY_SCOPES.map((s) => ({ path: memoryPath(s.scope, h.root, h.env), label: s.label.split(' (')[0]! })),
      ...loadRules(h.root).map((r) => ({ path: r.path, label: 'Loaded' })),
    ].filter((f, i, all) => all.findIndex((g) => resolve(g.path) === resolve(f.path)) === i);
    const options = files.map((f) => `${f.label}: ${f.path}${existsSync(f.path) ? '' : ' (new)'}`);
    const r = await h.pick({ title: 'Memory files (the system prompt of new sessions reads them)', options });
    const f = r?.choice ? files[options.indexOf(r.choice)] : undefined;
    if (!f) return;
    if (!h.openFile) return h.note(f.path);
    mkdirSync(dirname(f.path), { recursive: true });
    if (!existsSync(f.path)) writeFileSync(f.path, '');
    h.note(h.openFile(f.path) ? `Edited ${f.path}. New sessions read it (/new).` : 'The editor did not exit cleanly.');
  },
  async rewind(_a, h) {
    const i = await pickTurn(h, 'Rewind to before which message?');
    if (i === null) return;
    const what = await h.pick({
      title: `Rewind to before message ${i + 1}`,
      body: previewBody(h, i),
      options: [REWIND.both, REWIND.chat, REWIND.code, 'Never mind'],
    });
    if (!what?.choice || what.choice === 'Never mind') return;
    if (what.choice === REWIND.code) return undoFiles(h, i, '; the conversation is unchanged');
    if (what.choice === REWIND.both) await undoFiles(h, i, '');
    const text = h.runtime.navigate(i);
    h.setEditor(text);
    h.note(`Rewound to before message ${i + 1}${what.choice === REWIND.both ? ', its file changes undone' : ', files kept'}. Edit the message and send it.`);
  },
  async tree(_a, h) {
    const i = await pickTurn(h, 'Messages in this session');
    if (i === null) return;
    const what = await h.pick({
      title: `Message ${i + 1}`,
      body: previewBody(h, i),
      options: ['Go back here, keep the files as they are', 'Go back here and restore the files', 'Label this message'],
    });
    if (!what?.choice) return;
    if (what.choice === 'Label this message') {
      const l = await h.pick({ title: 'Label (empty removes it)', options: [], freeText: true });
      if (!l) return;
      h.runtime.label(i, l.text);
      return;
    }
    const restoreFiles = what.choice === 'Go back here and restore the files';
    const s = await h.pick({ title: 'The branch you are leaving', options: ['No summary', 'Summarize the branch', 'Summarize the branch, with a focus'] });
    if (!s?.choice) return;
    let summary: string | undefined;
    if (s.choice !== 'No summary') {
      let focus: string | undefined;
      if (s.choice === 'Summarize the branch, with a focus') {
        const f = await h.pick({ title: 'Focus the summary on', options: [], freeText: true });
        if (!f) return;
        focus = f.text;
      }
      h.note('Summarizing the branch…');
      summary = await h.runtime.branchSummary(i, focus);
    }
    if (restoreFiles) await undoFiles(h, i, '');
    const text = h.runtime.navigate(i, { summary });
    h.setEditor(text);
    h.note(`Back at message ${i + 1} in a new session ${h.runtime.state().runId}${restoreFiles ? ', its file changes undone' : ''}. Edit the message and send it.`);
  },
  export(arg, h) {
    const [fmt = 'html', ...rest] = arg.split(/\s+/).filter(Boolean);
    if (fmt !== 'html' && fmt !== 'jsonl' && fmt !== 'md') throw new Error('Usage: /export [html|jsonl|md] [path]');
    const id = h.runtime.state().runId;
    const path = resolve(h.root, rest.join(' ') || `parmanu-${id}.${fmt}`);
    writeFileSync(path, fmt === 'html' ? exportHtml(h.runtime.runDir()) : fmt === 'md' ? exportMarkdown(h.runtime.runDir()) : exportJsonl(h.runtime.runDir()));
    h.note(`Saved ${path}`);
  },
  import(arg, h) {
    if (!arg) throw new Error('Usage: /import <path to a .jsonl export>');
    const id = importJsonl(resolve(h.root, arg), h.runtime.runsDir);
    h.runtime.resume(id);
    h.clearTranscript();
    h.note(`Imported as ${id}. Send a message to continue it.`);
  },
  async share(_a, h) {
    const id = h.runtime.state().runId;
    const path = join(tmpdir(), `parmanu-${id}.html`);
    writeFileSync(path, exportHtml(h.runtime.runDir()));
    const url = await shareGist(path, {
      confirm: async (q) => (await h.pick({ title: 'Share', body: q, options: ['No', 'Yes, upload it'] }))?.choice === 'Yes, upload it',
      run: h.ghRun,
    });
    h.note(url ? `Shared: ${url}` : 'Not shared.');
  },
  new(_a, h) {
    h.runtime.newSession();
    h.clearTranscript();
    h.note(`New session ${h.runtime.state().runId}`);
  },
  session(_a, h) {
    const s = h.runtime.state();
    h.note(
      [
        `Run: ${s.runId}`,
        `Model: ${s.model}`,
        `Messages this session: ${s.turns}`,
        `Session file: ${join(runsDir(h.root), s.runId, 'session.jsonl')}`,
        `Ledger: ${ledgerOf(h.root, s.runId)}`,
      ].join('\n'),
    );
  },
  diff(arg, h) {
    if (arg.trim() === 'all') return diffAll(h);
    const turns = h.runtime.turnList();
    if (!turns.length) return h.note('No messages in this session yet.');
    const i = turns.length - 1;
    const p = h.runtime.restorePreview(i);
    if (p.refused) return h.note(`No file checkpoint to compare with: ${p.refused}`);
    const filter = arg.trim().replace(/^\.\//, '');
    const inFilter = (path: string) => !filter || path === filter || path.startsWith(`${filter.replace(/\/$/, '')}/`);
    const changes = p.changes.filter((c) => inFilter(c.path));
    const conflicts = p.conflicts.filter(inFilter);
    if (!changes.length && !conflicts.length) return h.note(filter ? `No changes to ${filter} from the last message.` : 'The last message changed no files.');
    // Preview counts describe putting the message back (current tree -> before it); the message did the reverse.
    const lines = [
      `Files changed by the last message (${i + 1}):`,
      ...changes.map((c) => `  ${c.path}  ${c.binary ? '(not a text file)' : `+${c.del} −${c.add}`}`),
      ...conflicts.map((path) => `  ${path}  (changed again since, on the same lines)`),
    ];
    h.note(lines.join('\n'));
  },
  ledger(_a, h) {
    const lines = runLedger(h, h.runtime.state().runId)
      .map((r) => (r.t === 'final' ? String(r.summary) : formatProgress(r)))
      .filter((l): l is string => Boolean(l));
    h.note(lines.length ? lines.join('\n') : 'Nothing in the ledger yet.');
  },
  async context(_a, h) {
    const u = await h.runtime.contextUsage();
    const used = u.system + u.tools + u.messages + u.harness;
    const win = u.window ?? h.usage?.().window;
    const n = (x: number) => x.toLocaleString('en-US');
    const lines = [win ? `Context: about ${n(used)} of ${n(win)} tokens (${Math.round((used / win) * 100)}%)` : `Context: about ${n(used)} tokens`];
    if (win) {
      const cells = 30;
      const fill = Math.min(cells, Math.round((used / win) * cells));
      lines.push(`  [${'█'.repeat(fill)}${'░'.repeat(cells - fill)}]`);
    }
    lines.push(
      `  system prompt     ${n(u.system)}`,
      `  tools (${u.toolCount})${' '.repeat(Math.max(1, 10 - String(u.toolCount).length))}${n(u.tools)}`,
      `  messages (${u.messageCount})${' '.repeat(Math.max(1, 7 - String(u.messageCount).length))}${n(u.messages)}`,
      `  harness state    ${n(u.harness)}`,
    );
    if (win) lines.push(`  free              ${n(Math.max(0, win - used))}`);
    const last = h.usage?.().ctxUsed;
    if (last !== undefined) lines.push(`The server counted ${n(last)} prompt tokens on the last request.`);
    if (u.files.length) lines.push('Memory files:', ...u.files.map((f) => `  ${f.path}  ${n(f.tokens)}`));
    lines.push('Estimates use the request budget; the server count is authoritative. /compact frees room.');
    h.note(lines.join('\n'));
  },
  cost(_a, h) {
    const u = h.usage?.();
    if (!u) throw new Error('/cost works in the chat.');
    const n = (x: number) => x.toLocaleString('en-US');
    h.note(`This session: ${n(u.tokensIn)} tokens in, ${n(u.tokensOut)} out; cost ${u.cost ? formatCost(u.cost) : '$0 (no price set for this model)'}.`);
  },
  async doctor(_a, h) {
    const state = h.runtime.state();
    const checks = await doctor({
      env: h.env,
      root: h.root,
      version: VERSION,
      model: state.model,
      baseUrl: h.baseUrl,
      listModels: () => (h.listModels ? h.listModels() : listModels(h.baseUrl, h.apiKey)),
      probe,
      ...(h.mcp ? { mcp: h.mcp.servers() } : {}),
    });
    const bad = checks.filter((c) => c.level === 'fail').length;
    h.note(`Doctor:\n${formatChecks(checks)}`, bad ? 'yellow' : undefined);
  },
  async 'output-style'(arg, h) {
    const styles = discoverStyles(h.root, h.env);
    let style = arg.trim() ? findStyle(styles, arg) : undefined;
    if (arg.trim() && !style) throw new Error(`No output style "${arg.trim()}". Styles: ${styles.map((s) => s.name).join(', ')}.`);
    if (!style) {
      const current = h.runtime.outputStyle();
      const r = await h.pick({
        title: 'Output style',
        options: styles.map((s) => `${s.name}  ${s.description}`),
        initial: Math.max(0, styles.findIndex((s) => s.name === current)),
      });
      style = r?.choice ? styles.find((s) => r.choice === `${s.name}  ${s.description}`) : undefined;
      if (!style) return;
    }
    h.runtime.setOutputStyle(style);
    const path = globalSettingsPath(h.env);
    setSetting(path, 'env.ANU_OUTPUT_STYLE', style.name);
    const now = h.runtime.state().turns === 0;
    h.note(`Output style: ${style.name}. It applies ${now ? 'from your next message' : 'from the next session (/new)'}; saved in ${path}.`);
  },
  async learn(_a, h) {
    const found = learn(h.root);
    if (!found.length) return h.note('Nothing new to learn: a lesson needs to show up in two sessions.');
    const options = found.map((c) => `${c.name}  ${c.fresh} new, ${c.lessons.length} in all`);
    const r = await h.pick({ title: 'Learned skills to review', options });
    const c = r?.choice ? found[options.indexOf(r.choice)] : undefined;
    if (!c) return;
    for (;;) {
      const a = await h.pick({ title: `${c.name}: ${c.description}`, options: ['Approve', 'Reject', 'Show', 'Never mind'] });
      if (a?.choice === 'Show') {
        h.note(c.text);
        continue;
      }
      if (a?.choice === 'Approve') h.note(`Approved ${c.name}: ${approve(h.root, c.name)}. /reload or a new session loads it.`);
      if (a?.choice === 'Reject') {
        reject(h.root, c.name);
        h.note(`Rejected ${c.name}; its lessons are not proposed again.`);
      }
      return;
    }
  },
  bashes(arg, h) {
    const m = /^kill\s+(\S+)$/.exec(arg.trim());
    if (m) {
      h.note(h.runtime.killBackground(m[1]!));
      return;
    }
    const jobs = h.runtime.backgroundJobs();
    h.note(
      jobs.length
        ? jobs.map((j) => `  ${j.id}  ${j.code === null ? 'running' : `exit ${j.code}`}  ${j.cmd}`).join('\n')
        : 'No background shells. The model starts them with bash_background.',
    );
  },
  async copy(arg, h) {
    if (!h.copy) throw new Error('/copy works in the chat.');
    const replies = assistantReplies(h);
    if (!replies.length) return h.note('Nothing to copy yet.');
    const a = arg.trim();
    let text: string | undefined;
    let what = 'the last reply';
    if (a === 'code') {
      const blocks = fencedCodeBlocks(replies.at(-1)!);
      if (!blocks.length) return h.note('The last reply has no code blocks.');
      if (blocks.length === 1) {
        text = blocks[0];
        what = 'the code block in the last reply';
      } else {
        const options = blocks.map((b, i) => `${i + 1}) ${b.split('\n')[0]!.slice(0, 60)}`);
        const r = await h.pick({ title: 'Copy which code block?', options, initial: blocks.length - 1 });
        if (!r?.choice) return;
        text = blocks[options.indexOf(r.choice)];
        what = 'the picked code block';
      }
    } else if (a) {
      const n = Number(a);
      if (!Number.isInteger(n) || n < 1) return h.note('Usage: /copy [N|code] — N counts back from the last reply (1 is the last).');
      const idx = replies.length - n;
      if (idx < 0) return h.note(`Only ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'} to copy.`);
      text = replies[idx];
      what = n === 1 ? 'the last reply' : `the reply ${n} back`;
    } else {
      text = replies.at(-1);
    }
    if (text === undefined) return;
    const how = h.copy(text);
    h.note(`Copied ${what} (${text.length} characters${how === 'osc52' ? '; if nothing pastes, the terminal does not allow clipboard writes' : ''}).`);
  },
  review(_a, h) {
    if (!h.submit) throw new Error('/review works in the chat.');
    if (h.runtime.busy) throw new Error('Wait for the turn to end, then /review.');
    h.submit(REVIEW_PROMPT, '/review');
  },
  init(_a, h) {
    if (!h.submit) throw new Error('/init works in the chat.');
    if (h.runtime.busy) throw new Error('Wait for the turn to end, then /init.');
    h.submit(INIT_PROMPT, '/init');
  },
  hooks(_a, h) {
    const lines = h.hooksInfo?.() ?? [];
    h.note(
      lines.length
        ? lines.join('\n')
        : 'No hooks or extensions. Hooks come from .claude/settings.json and .anu/settings.json; extensions from .anu/extensions (trusted projects) and ~/.anu/extensions.',
    );
  },
  async mcp(a, h) {
    const [sub = '', name = ''] = a.trim().split(/\s+/);
    if (!h.mcp?.servers().length) {
      return h.note('No MCP servers. Add them to .mcp.json or .anu/mcp.json in the project, or ~/.anu/mcp.json.');
    }
    if (sub === 'reconnect') {
      if (!name) throw new Error('Which server? /mcp reconnect <server>');
      h.runtime.mcpChanged();
      const st = await h.mcp.reconnect(name);
      if (st.status === 'connected') return h.note(`Reconnected ${name}: ${st.tools.length} tools.`);
      return h.note(`${name} failed: ${st.error}`, 'red');
    }
    if (sub === 'tools') {
      const prefix = name ? `mcp__${name}__` : 'mcp__';
      const lines = h.mcp
        .allTools()
        .filter((t) => t.schema.name.startsWith(prefix))
        .map((t) => `  ${t.schema.name}${t.readOnly ? ' (read-only)' : ''}  ${t.schema.description}`);
      return h.note(lines.length ? lines.join('\n') : `No tools${name ? ` from ${name}` : ''}.`);
    }
    if (sub) throw new Error(`Unknown /mcp ${sub}. Try /mcp, /mcp tools [server] or /mcp reconnect <server>.`);
    h.note(['MCP servers:', ...h.mcp.describe(), '/mcp tools [server] lists their tools; /mcp reconnect <server> starts one again.'].join('\n'));
  },
  agents(a, h) {
    const [sub = '', id = ''] = a.trim().split(/\s+/);
    if (sub === 'stop') {
      if (!id) throw new Error('Usage: /agents stop <id>');
      if (!h.runtime.stopAgent(id)) throw new Error(`No running agent ${id}. /agents lists them.`);
      return h.note(`Stopping ${id}.`);
    }
    if (sub) throw new Error('Use /agents or /agents stop <id>.');
    const lines = ['Agents (the model starts them with the task tool):'];
    for (const d of h.runtime.agents()) lines.push(`  ${d.name}  ${d.description}  (${d.source}${d.tools ? `; tools: ${d.tools.join(', ')}` : ''})`);
    const runs = h.runtime.agentList();
    if (runs.length) {
      lines.push('Started in this chat:');
      for (const r of runs) {
        const secs = Math.round((r.ms ?? Date.now() - r.started) / 1000);
        lines.push(`  ${r.id}  ${r.state}${r.background ? ', background' : ''}  ${secs}s  ${r.description}`);
      }
    }
    lines.push('Agent files: .claude/agents/<name>.md, .anu/agents (trusted projects), ~/.anu/agents, ~/.claude/agents.');
    h.note(lines.join('\n'));
  },
  permissions(a, h) {
    const p = h.runtime.permissions();
    if (!p) return h.note('Permissions are off in this chat.');
    const [sub = '', ...rest] = a.trim().split(/\s+/);
    const arg = rest.join(' ');
    if (sub === 'mode') {
      if (!isMode(arg)) throw new Error(`Modes: ${MODES.join(', ')}.`);
      return h.runtime.setMode(arg);
    }
    if (sub === 'allow' || sub === 'ask' || sub === 'deny') {
      const r = p.add(sub, arg);
      if (!r) throw new Error(`Not a rule: "${arg}". Rules look like Bash(npm test *), Edit(src/**), Read, or mcp__server__tool.`);
      return h.note(`Added for this session: ${sub} ${r.text}`);
    }
    if (sub) throw new Error('Use /permissions, /permissions allow|ask|deny <rule>, or /permissions mode <mode>.');
    const r = p.rules();
    const lines = [`Mode: ${p.mode}${MODE_LABEL[p.mode] ? ` (${MODE_LABEL[p.mode]})` : ''}`];
    for (const k of ['deny', 'ask', 'allow'] as const) {
      lines.push(`${k}:${r[k].length ? '' : ' none'}`, ...r[k].map((x) => `  ${x.text}  (${x.source})`));
    }
    lines.push(...p.warnings().map((w) => `warning: ${w}`));
    h.note(lines.join('\n'));
  },
  reload(_a, h) {
    if (!h.reload) throw new Error('/reload works in the chat.');
    h.reload();
  },
  trust(_a, h) {
    trustProject(h.env, h.root);
    h.note(`Trusted ${h.root}: its .anu models, skills, prompts and system prompt load the next time parmanu starts.`);
  },
  settings(arg, h) {
    const set = /^set\s+(\S+)\s+([\s\S]+)$/.exec(arg);
    if (set) {
      const path = globalSettingsPath(h.env);
      setSetting(path, set[1]!, set[2]!.trim());
      h.note(`${set[1]} = ${set[2]!.trim()}  (${path}; applies the next time parmanu starts)`);
      return;
    }
    if (arg) throw new Error('Usage: /settings or /settings set <model|baseUrl|env.NAME> <value>');
    h.note(`Settings:\n${shownSettings(h.env)}`);
  },
};
