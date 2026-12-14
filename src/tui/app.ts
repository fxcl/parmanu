import type { Env } from '../config/settings';
import type { ChatRuntime } from '../runtime/chat';
import type { ChatEvent } from '../runtime/chat-api';
import { banner } from './banner';
import { costOf, formatCost, nextLevel, type Registry } from '../models';
import type { Resources } from '../resources/load';
import type { McpManager } from '../mcp/manager';
import { expandInput, resourceCommands } from './slash';
import { COMMANDS } from './command-defs';
import { type CommandHost, runCommand, scopedModels } from './commands';
import { copyToClipboard, osc52 } from './clipboard';
import { levelBorder } from './levels';
import { commonPrefix, fileIndexFor, FileIndex, fileItems, type Item, pathItems, slashItems } from './complete';
import { clean } from './clean';
import { Dialog, type DialogResult, type DialogSpec } from './dialog';
import { Editor } from './editor';
import { type Attachment, atImages, imageMime, readClipboardImage, toAttachment } from './images';
import { editInEditor, openInEditor } from './external';
import { renderFooter } from './footer';
import { MODE_LABEL } from '../perm/policy';
import { type Keybindings, loadKeybindings } from './keybindings';
import { type Key, keyId, KeyReader } from './keys';
import { InlineRenderer, Renderer } from './render';
import { bold, inverse, muted, setPalette } from './style';
import type { Terminal } from './terminal';
import { loadTheme } from './themes';
import { Transcript } from './transcript';
import { todoLines } from '../agents/tools';

/** The task list shows at most this many rows above the input box. */
const TODO_ROWS = 6;
import { stripAnsi, truncate } from './width';
import { runShell } from '../tools/shell';
import { type RunStatus, runStatusCommand, StatusLine } from './statusline';

/** Lines one notch of the mouse wheel scrolls the transcript. */
const WHEEL_LINES = 3;
/** A streamed step's tokens are estimated from its characters until the server reports the real count. */
const CHARS_PER_TOKEN = 4;

/** A !command's output is cut to this many characters. */
const SHELL_OUTPUT_MAX = 20_000;
const SHELL_TIMEOUT_MS = 120_000;

/** What the app needs from the chat runtime; tests may pass a real ChatRuntime with a fake model. */
export type AppRuntime = Pick<
  ChatRuntime,
  | 'subscribe'
  | 'cycleMode'
  | 'permissionMode'
  | 'permissions'
  | 'setMode'
  | 'prompt'
  | 'abort'
  | 'state'
  | 'setModel'
  | 'newSession'
  | 'resume'
  | 'busy'
  | 'close'
  | 'fork'
  | 'clone'
  | 'navigate'
  | 'restoreFiles'
  | 'restorePreview'
  | 'contextUsage'
  | 'outputStyle'
  | 'setOutputStyle'
  | 'backgroundJobs'
  | 'killBackground'
  | 'branchSummary'
  | 'compact'
  | 'name'
  | 'label'
  | 'turnList'
  | 'info'
  | 'runDir'
  | 'runsDir'
  | 'thinkingLevel'
  | 'setThinking'
  | 'costRates'
  | 'steer'
  | 'followUp'
  | 'clearQueue'
  | 'queued'
  | 'remember'
  | 'setResources'
  | 'takesImages'
  | 'todos'
  | 'agents'
  | 'agentList'
  | 'stopAgent'
  | 'mcpChanged'
>;

export interface AppOptions {
  root: string;
  /** Tests replace the ANU_STATUS_LINE command run. */
  runStatus?: RunStatus;
  version: string;
  env: Env;
  baseUrl: string;
  apiKey: string | undefined;
  /** Earlier messages in this project, oldest first. */
  history: string[];
  saveHistory(text: string): void;
  /** Tests replace GET /models. */
  listModels?(): Promise<string[]>;
  /** The providers and models (the chat loads them once at launch). */
  registry?(): Registry;
  /** Skills and prompt templates: /skill:name and /name expand, and show in the slash menu after the commands. */
  resources?: Resources;
  /** /reload: skills, prompt templates and system prompt read again (main.ts loads them as at launch). */
  reloadResources?(): Resources;
  /** Ctrl+G: edits the text in an external editor; null leaves the box as it was. Tests replace $VISUAL. */
  editExternal?(text: string): Promise<string | null>;
  /** /memory: opens a file in $VISUAL or $EDITOR. Tests replace it. */
  openFile?(path: string): boolean;
  /** Alt+V: the clipboard's image bytes, or null when it holds none. Tests replace the OS clipboard. */
  readClipboardImage?(): Uint8Array | null;
  /** ANU_TUI=inline: no alternate screen; the transcript goes into the terminal's own scrollback. */
  inline?: boolean;
  /** Slash commands from extensions. */
  extCommands?: CommandHost['extCommands'];
  /** /hooks: the hook commands and extensions loaded. */
  hooksInfo?(): string[];
  /** MCP servers: /mcp, their prompts as /mcp__server__prompt, their resources in the @ menu. */
  mcp?: McpManager;
}

/** How a pasted image shows above the box and in the transcript. */
const label = (i: Attachment) => `[image: ${i.name}, ${Math.max(1, Math.round(i.bytes / 1024))} KB]`;

/** Frames are drawn at most this often. */
const FRAME_MS = 16;
/** A turn that ran this long rings the bell when it ends: the user has looked away. ANU_BELL=0 turns it off. */
const BELL_AFTER_MS = 30_000;
/** A second Ctrl+C on an empty box within this time quits. */
const QUIT_MS = 1500;
const MENU_ROWS = 8;

/** The fullscreen chat: transcript, input box or dialog, completion menu, footer. */
export class App {
  readonly transcript = new Transcript();
  readonly editor: Editor;
  private renderer: Renderer;
  /** Inline mode's renderer; null in fullscreen mode. */
  private inline: InlineRenderer | null;
  /** Inline mode: transcript lines already written above the live area (they are never drawn again). */
  private committed = 0;
  private keys: KeyReader;
  private dialogs: Array<{ d: Dialog; resolve: (r: DialogResult) => void }> = [];
  private menu: { items: Item[]; sel: number; start: number } | null = null;
  private scroll = 0;
  private fileIndex: FileIndex;
  /** Pasted images waiting for the next message; shown above the box, cleared with it. */
  private images: Attachment[] = [];
  private lastCtrlC = 0;
  private lastEsc = 0;
  private frame: ReturnType<typeof setTimeout> | null = null;
  private spinner: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private stats = { tokensIn: 0, tokensOut: 0, cost: 0, ctxUsed: undefined as number | undefined, window: undefined as number | undefined };
  /** The run the stats belong to: a model change keeps them, a new or resumed session starts them again. */
  private statsRun: string;
  private statusLine: StatusLine | null = null;
  private startedAt: number | undefined;
  private phase = 'working';
  /** The running turn's output: real completion tokens of its finished steps, and characters streamed in this step. */
  private turnDone = 0;
  private stepChars = 0;
  private done = false;
  private resolveClosed!: () => void;
  /** Resolves when the app has quit and the terminal is restored. */
  readonly closed = new Promise<void>((r) => (this.resolveClosed = r));
  private host: CommandHost;
  /** ~/.anu/keybindings.json over the default keys; /reload reads it again. */
  private bindings: Keybindings;
  private readonly onData = (s: string) => this.keys.feed(s);
  private readonly onResize = () => {
    this.renderer.invalidate();
    this.schedule();
  };

  constructor(
    private runtime: AppRuntime,
    private term: Terminal,
    private o: AppOptions,
  ) {
    this.fileIndex = fileIndexFor(o.root);
    this.editor = new Editor([...o.history]);
    this.statsRun = runtime.state().runId;
    this.renderer = new Renderer(term);
    this.inline = o.inline ? new InlineRenderer(term) : null;
    this.keys = new KeyReader((k) => this.onKey(k));
    this.host = {
      runtime,
      note: (t, tone) => {
        this.transcript.note(t, tone);
        this.scroll = 0;
        this.schedule();
      },
      pick: (spec) => this.pick(spec),
      clearTranscript: () => {
        this.transcript.clear();
        this.scroll = 0;
        this.committed = 0;
      },
      replay: (records) => this.transcript.replay(records),
      setEditor: (t) => {
        this.editor.setText(t);
        this.schedule();
      },
      quit: () => this.quit(),
      openFile: (path) => (o.openFile ? o.openFile(path) : this.handOver(() => openInEditor(path, o.env))),
      env: o.env,
      root: o.root,
      baseUrl: o.baseUrl,
      apiKey: o.apiKey,
      listModels: o.listModels,
      registry: o.registry,
      reload: () => this.reload(),
      extCommands: o.extCommands,
      hooksInfo: o.hooksInfo,
      usage: () => ({ ...this.stats }),
      submit: (text, shown) => void this.runtime.prompt(text, shown),
      copy: (text) => this.copyText(text),
      ...(o.mcp ? { mcp: o.mcp } : {}),
    };
    this.bindings = loadKeybindings(o.env);
    if (o.env.ANU_STATUS_LINE) this.statusLine = new StatusLine(o.env.ANU_STATUS_LINE, () => this.schedule(), o.runStatus ?? runStatusCommand(o.env));
    if (o.env.ANU_QUIET_STARTUP !== '1') this.transcript.raw(banner(runtime.state().model, o.baseUrl));
    this.transcript.note('Type a message and press Enter. /help lists commands and keys.');
  }

  start(): void {
    this.unsubscribe = this.runtime.subscribe((e) => this.onEvent(e));
    this.term.start(this.onData, this.onResize);
    for (const w of this.bindings.warnings) this.transcript.note(w, 'yellow');
    this.render();
  }

  /** /reload: keybindings, theme, skills, prompt templates and system prompt, read again. */
  reload(): void {
    if (this.runtime.busy) throw new Error('A turn is running: /reload when it ends.');
    this.bindings = loadKeybindings(this.o.env);
    const theme = loadTheme(this.o.env, (this.o.resources?.packages ?? []).flatMap((p) => p.themes));
    setPalette(theme.palette);
    const warnings = [...this.bindings.warnings, ...theme.warnings];
    if (this.o.reloadResources) {
      const resources = this.o.reloadResources();
      this.o.resources = resources;
      this.runtime.setResources(resources);
      warnings.push(...resources.warnings);
    }
    this.renderer.invalidate();
    this.host.note('Reloaded keybindings, theme, skills and prompts.');
    for (const w of warnings) this.host.note(w, 'yellow');
  }

  /** Sends a message (or runs a slash command) as if it were typed. */
  async send(text: string): Promise<void> {
    const value = text.trim();
    if (!value) return;
    if (this.o.history.at(-1) !== value) {
      this.o.history.push(value);
      this.o.saveHistory(value);
    }
    this.editor.setHistory([...this.o.history]);
    this.scroll = 0;
    if (value.startsWith('!')) return this.shell(value);
    // "# text" on one line is a note to remember, as in Claude Code: it goes to an AGENTS.md the user picks.
    if (/^#\s+\S.*$/.test(value) && !this.runtime.busy) {
      await runCommand(`/memory add ${value.replace(/^#\s+/, '')}`, this.host);
      return this.schedule();
    }
    // A leading space (" /foo") is the escape hatch: the text goes to the model literally, slash and all.
    const literal = /^\s+\//.test(text);
    let expanded = !literal && this.o.resources ? expandInput(value, this.o.resources) : null;
    // An MCP prompt (/mcp__server__prompt args) is fetched from its server and sent as the message.
    const mcpCmd = !literal && expanded === null && /^\/mcp__\S/.test(value) ? this.o.mcp?.promptCommands().get(value.slice(1).split(/\s/)[0]!) : undefined;
    if (mcpCmd) {
      try {
        expanded = await mcpCmd.run(value.slice(1).replace(/^\S+\s*/, ''));
      } catch (e) {
        this.host.note((e as Error).message, 'red');
        return this.schedule();
      }
    }
    if (!literal && expanded === null && (await runCommand(value, this.host))) return this.schedule();
    const pasted = this.images;
    if (this.runtime.busy && pasted.length) {
      this.editor.setText(value);
      return this.host.note('Images go with a new message: send it when the turn ends.', 'yellow');
    }
    // While a turn runs, Enter steers it: the agent reads the message after its current step.
    if (this.runtime.busy) return this.runtime.steer(expanded ?? value);
    this.images = [];
    // @path images go along only when the model takes pictures; otherwise the path is left to the model's tools.
    const at = this.runtime.takesImages() ? atImages(value, this.o.root) : { images: [], errors: [] };
    for (const e of at.errors) this.host.note(e, 'yellow');
    const images = [...pasted, ...at.images].map(({ mime, data }) => ({ mime, data }));
    const shown = [value, ...pasted.map(label)].join('\n');
    void this.runtime.prompt(expanded ?? value, shown, images.length ? images : undefined);
  }

  /** Alt+V: the clipboard's image waits above the box and goes with the next message. */
  private pasteImage(): void {
    if (!this.runtime.takesImages()) {
      return this.transcript.note(`${this.runtime.state().model} does not take images (its models.json entry needs "input": ["text", "image"]).`, 'yellow');
    }
    const bytes = (this.o.readClipboardImage ?? readClipboardImage)();
    if (!bytes) return this.transcript.note('The clipboard has no image.', 'yellow');
    try {
      const ext = imageMime(bytes)?.split('/')[1] ?? 'png';
      this.images.push(toAttachment(`clipboard-${this.images.length + 1}.${ext}`, bytes));
    } catch (e) {
      this.transcript.note((e as Error).message, 'yellow');
    }
  }

  /** Alt+Enter while a turn runs: the message waits for the turn to end. */
  private followUp(): void {
    const value = this.editor.value().trim();
    if (!value) return;
    this.editor.clear();
    this.menu = null;
    if (this.o.history.at(-1) !== value) {
      this.o.history.push(value);
      this.o.saveHistory(value);
    }
    this.editor.setHistory([...this.o.history]);
    const expanded = this.o.resources ? expandInput(value, this.o.resources) : null;
    this.runtime.followUp(expanded ?? value);
  }

  /** !cmd runs in the project and its output goes in front of the next message; !!cmd only shows it. */
  private async shell(value: string): Promise<void> {
    const quiet = value.startsWith('!!');
    const cmd = value.slice(quiet ? 2 : 1).trim();
    if (!cmd) return this.host.note('Usage: !<command> (the output goes with your next message) or !!<command> (only shown)', 'yellow');
    this.host.note(`$ ${cmd}`);
    const r = await runShell(cmd, this.o.root, SHELL_TIMEOUT_MS);
    let out = r.output.replace(/\s+$/, '');
    if (out.length > SHELL_OUTPUT_MAX) out = `${out.slice(0, SHELL_OUTPUT_MAX)}\n… (cut at ${SHELL_OUTPUT_MAX} characters)`;
    const status = r.timedOut ? `timed out after ${SHELL_TIMEOUT_MS / 1000} s` : r.code ? `exit ${r.code}` : '';
    const shown = [out, status && `(${status})`].filter(Boolean).join('\n') || '(no output)';
    this.host.note(shown, r.code || r.timedOut ? 'yellow' : 'dim');
    if (!quiet) this.runtime.remember(`$ ${cmd}\n${shown}`);
  }

  /** Opens a dialog; questions asked while one is open wait their turn. */
  pick(spec: DialogSpec): Promise<DialogResult> {
    return new Promise((resolve) => {
      const d = new Dialog(spec, (r) => {
        this.dialogs.shift();
        resolve(r);
        this.schedule();
      });
      this.dialogs.push({ d, resolve });
      this.schedule();
    });
  }

  quit(): void {
    if (this.done) return;
    this.done = true;
    if (this.runtime.busy) this.runtime.abort();
    for (const { resolve } of this.dialogs.splice(0)) resolve(null);
    if (this.frame) clearTimeout(this.frame);
    if (this.spinner) clearInterval(this.spinner);
    this.keys.dispose();
    this.unsubscribe?.();
    this.runtime.close();
    // Inline: what is still in the live area is written out for good, and the box and footer go away.
    if (this.inline) this.inline.draw(this.transcript.render(this.width()).slice(this.committed), []);
    this.term.stop();
    this.resolveClosed();
  }

  /** The last answer the model gave, printed after the chat closes. */
  lastAnswer(): string {
    return this.transcript.answer();
  }

  private onEvent(e: ChatEvent): void {
    switch (e.t) {
      case 'busy':
        if (e.busy) {
          this.startedAt = Date.now();
          this.phase = 'working';
          this.turnDone = 0;
          this.stepChars = 0;
          this.spinner ??= setInterval(() => this.schedule(), 100);
        } else {
          if (this.spinner) clearInterval(this.spinner);
          this.spinner = null;
          if (!this.done && this.startedAt !== undefined && Date.now() - this.startedAt >= BELL_AFTER_MS && this.o.env.ANU_BELL !== '0') this.term.write('\x07');
        }
        break;
      case 'delta':
        this.stepChars += (e.content?.length ?? 0) + (e.reasoning?.length ?? 0) + (e.toolArgs?.length ?? 0);
        this.phase = e.toolArgs ? `writing ${clean(e.tool || 'a tool call')}` : e.content ? 'answering' : 'thinking';
        break;
      case 'assistant':
        if (e.toolCalls.length) this.phase = e.toolCalls.map((c) => clean(c.name)).join(', ');
        break;
      case 'ledger':
        if (e.r.t === 'llm') {
          const prompt = Number(e.r.prompt ?? 0);
          const completion = Number(e.r.completion ?? 0);
          this.stats.tokensIn += prompt;
          this.stats.tokensOut += completion;
          this.turnDone += completion;
          this.stepChars = 0;
          this.stats.ctxUsed = prompt;
          // The ledger record was priced when written (loop.ts, server-reported cost wins); sum it as stored
          // rather than repricing at today's rates, so the footer matches the harness meter line.
          this.stats.cost += typeof e.r.cost === 'number' ? e.r.cost : costOf({ prompt, completion, cacheHit: Number(e.r.cached ?? 0) }, this.runtime.costRates());
        } else if ((e.r.t === 'run_start' || e.r.t === 'model_change') && typeof e.r.window === 'number') this.stats.window = e.r.window;
        break;
      case 'agent': {
        const r = e.run;
        const what = `${r.agent} agent: ${r.description}`;
        if (r.state === 'running') this.transcript.note(`▸ ${what}${r.background ? ' (background)' : ''}`);
        else {
          const secs = Math.round((r.ms ?? 0) / 1000);
          if (r.state === 'done') this.transcript.note(`✓ ${what} finished (${secs}s)`);
          else this.transcript.note(`✗ ${what} ${r.state === 'stopped' ? 'stopped' : 'failed'} (${secs}s)`, r.state === 'stopped' ? 'yellow' : 'red');
        }
        break;
      }
      case 'mode':
        this.transcript.note(`Permission mode: ${e.mode}${MODE_LABEL[e.mode] ? ` (${MODE_LABEL[e.mode]})` : ''}`);
        break;
      case 'session':
        if (e.runId !== this.statsRun) {
          this.statsRun = e.runId;
          this.stats = { tokensIn: 0, tokensOut: 0, cost: 0, ctxUsed: undefined, window: this.stats.window };
        }
        break;
    }
    this.transcript.apply(e);
    // Turn end draws now, not at the next frame: the busy footer must not linger past the turn, and
    // files the turn created belong in @ completion straight away.
    if (e.t === 'busy' && !e.busy) {
      this.fileIndex.refresh();
      this.flush();
    } else this.schedule();
  }

  private onKey(k: Key): void {
    if (this.done) return;
    const dialog = this.dialogs[0]?.d;
    if (k.name === 'wheelup' || k.name === 'wheeldown') {
      const up = k.name === 'wheelup';
      if (dialog) dialog.handle({ name: up ? 'up' : 'down' });
      else if (!this.inline) this.scroll = Math.max(0, this.scroll + (up ? WHEEL_LINES : -WHEEL_LINES));
      return this.schedule();
    }
    const action = this.bindings.byKey.get(keyId(k));
    if (dialog) {
      dialog.handle(action === 'parmanu.clear' ? { name: 'escape' } : k);
      return this.schedule();
    }
    if (action && this.act(action)) return this.schedule();
    if (this.menu && (k.name === 'up' || k.name === 'down') && !k.shift) {
      const n = this.menu.items.length;
      this.menu.sel = (this.menu.sel + (k.name === 'up' ? n - 1 : 1)) % n;
      return this.schedule();
    }
    if (k.name === 'tab' && !k.shift) {
      this.complete();
      return this.schedule();
    }
    if (k.name === 'enter' && this.menu && !k.shift && !k.ctrl && !k.alt) {
      const item = this.menu.items[this.menu.sel]!;
      // A slash command runs at once; anything else is put in the box.
      this.accept(item);
      if (!item.value.startsWith('/')) return this.schedule();
    }
    const r = this.editor.handle(k);
    if (r === 'submit') {
      const value = this.editor.value();
      this.editor.clear();
      this.menu = null;
      void this.send(value);
    } else if (r === 'changed') this.updateMenu();
    this.schedule();
  }

  /** Runs a bound action (keybindings.ts); false lets the key go on to the input box. */
  private act(action: string): boolean {
    switch (action) {
      case 'parmanu.clear':
        this.ctrlC();
        return true;
      case 'parmanu.exit':
        if (!this.editor.isEmpty()) return false;
        this.quit();
        return true;
      case 'parmanu.interrupt':
        if (this.menu) this.menu = null;
        else if (this.runtime.busy) this.stop();
        else if (this.editor.isEmpty()) this.escEsc();
        return true;
      case 'parmanu.tools.expand':
        this.transcript.expanded = !this.transcript.expanded;
        return true;
      case 'parmanu.scroll.pageUp':
      case 'parmanu.scroll.pageDown':
      case 'parmanu.scroll.lineUp':
      case 'parmanu.scroll.lineDown': {
        // Inline, the terminal's own scrollback holds the transcript.
        if (this.inline) return true;
        const step = action.includes('.line') ? 1 : Math.max(1, this.bodyHeight() - 2);
        this.scroll = Math.max(0, this.scroll + (action.endsWith('Up') ? step : -step));
        return true;
      }
      case 'parmanu.mode.cycle':
        if (this.runtime.cycleMode() === null) this.transcript.note('Permission modes are off in this chat.');
        return true;
      case 'parmanu.thinking.cycle': {
        const level = nextLevel(this.runtime.thinkingLevel());
        this.runtime.setThinking(level);
        this.transcript.note(`Thinking: ${level}`);
        return true;
      }
      case 'parmanu.model.select':
        void runCommand('/model', this.host).then(() => this.schedule());
        return true;
      case 'parmanu.model.next':
      case 'parmanu.model.prev':
        this.cycleModel(action === 'parmanu.model.next' ? 1 : -1);
        return true;
      case 'parmanu.followUp':
        // Idle, Alt+Enter is the input box's new line.
        if (!this.runtime.busy) return false;
        this.followUp();
        return true;
      case 'parmanu.editor.external':
        void this.externalEdit();
        return true;
      case 'parmanu.copy':
        this.copy();
        return true;
      case 'parmanu.find':
        void this.find();
        return true;
      case 'parmanu.history.search':
        void this.searchHistory();
        return true;
      case 'parmanu.image.paste':
        this.pasteImage();
        return true;
    }
    return false;
  }

  /** Ctrl+X: the last answer to the clipboard — a local tool when one works, the terminal (OSC 52) otherwise. */
  private copy(): void {
    const text = this.transcript.answer();
    if (!text) return this.transcript.note('Nothing to copy yet.', 'yellow');
    this.transcript.note(this.copyText(text) === 'local' ? 'Copied the last answer.' : 'Copied the last answer (if nothing pastes, the terminal does not allow clipboard writes).');
  }

  /** Text to the clipboard through a local tool when one works, the terminal (OSC 52) otherwise. */
  private copyText(text: string): 'local' | 'osc52' {
    const how = copyToClipboard(text);
    if (how === 'osc52') this.term.write(osc52(text));
    return how;
  }

  /** Ctrl+F: a line of the conversation as the screen shows it; picking one scrolls it into view. */
  private async find(): Promise<void> {
    if (this.inline) return this.transcript.note("Inline mode keeps the conversation in the terminal's own scrollback; use its search.", 'yellow');
    const lines = this.transcript.render(this.width());
    const found = lines.map((text, i) => ({ text: stripAnsi(text).trim(), i })).filter((l) => l.text);
    if (!found.length) return this.transcript.note('Nothing to find in yet.', 'yellow');
    const times = new Map<string, number>();
    for (const l of found) times.set(l.text, (times.get(l.text) ?? 0) + 1);
    // A line that occurs more than once says which one it is, so that each option is its own.
    const label = (l: { text: string; i: number }) => (times.get(l.text)! > 1 ? `${l.text}  (line ${l.i + 1})` : l.text);
    const r = await this.pick({ title: 'Find in the conversation', options: found.map(label), filter: true, hint: 'Enter shows the line' });
    if (this.done || !r?.choice) return;
    // The conversation may have grown while the dialog was open (a running turn): the line is looked up where it is now,
    // by its text and which occurrence of that text it is.
    const wanted = found.findIndex((l) => label(l) === r.choice);
    const nth = found.slice(0, wanted).filter((l) => l.text === found[wanted]!.text).length;
    const now = this.transcript.render(this.width());
    let at = -1;
    for (let i = 0, seen = 0; i < now.length && at < 0; i++) {
      if (stripAnsi(now[i]!).trim() !== found[wanted]!.text) continue;
      if (seen++ === nth) at = i;
    }
    if (at < 0) return;
    const bodyH = Math.max(1, this.term.rows - 2 - this.bottom().length);
    // A third of the way down the transcript, as far back as it scrolls.
    this.scroll = Math.max(0, Math.min(now.length - bodyH + Math.floor(bodyH / 3) - at, now.length - bodyH));
    this.schedule();
  }

  /** Ctrl+R: the messages sent in this project, newest first; picking one puts it in the box. */
  private async searchHistory(): Promise<void> {
    const options = new Map<string, string>();
    for (const text of [...this.o.history].reverse()) {
      const one = text.replace(/\s+/g, ' ').trim();
      if (one && !options.has(one)) options.set(one, text);
    }
    if (!options.size) return this.transcript.note('No messages sent in this project yet.', 'yellow');
    const r = await this.pick({ title: 'Messages sent before, newest first', options: [...options.keys()], filter: true, hint: 'Enter puts it in the box' });
    if (this.done || !r?.choice) return;
    this.editor.setText(options.get(r.choice)!);
    this.menu = null;
    this.schedule();
  }

  /** Ctrl+G: the box's text in $VISUAL or $EDITOR; what is saved comes back into the box. */
  private async externalEdit(): Promise<void> {
    const edit = this.o.editExternal ?? ((t: string) => Promise.resolve(this.handOver(() => editInEditor(t, this.o.env))));
    const after = await edit(this.editor.value());
    if (this.done) return;
    if (after === null) this.transcript.note('The editor did not exit cleanly; the message is unchanged.', 'yellow');
    else {
      this.editor.setText(after);
      this.menu = null;
    }
    this.schedule();
  }

  /** Gives the terminal to a program that needs it (the external editor) and takes it back when it returns. */
  private handOver<T>(run: () => T): T {
    this.term.stop();
    try {
      return run();
    } finally {
      this.term.start(this.onData, this.onResize);
      this.renderer.invalidate();
    }
  }

  /** Esc twice on an empty box while idle opens /rewind, as in Claude Code. */
  private escEsc(): void {
    if (Date.now() - this.lastEsc >= QUIT_MS) {
      this.lastEsc = Date.now();
      return;
    }
    this.lastEsc = 0;
    void runCommand('/rewind', this.host).then(() => this.schedule());
  }

  private ctrlC(): void {
    if (this.runtime.busy) this.stop();
    else if (!this.editor.isEmpty() || this.images.length) {
      this.editor.clear();
      this.images = [];
      this.menu = null;
    } else if (Date.now() - this.lastCtrlC < QUIT_MS) return this.quit();
    else {
      this.lastCtrlC = Date.now();
      this.transcript.note('Press Ctrl+C again to quit.');
    }
    this.schedule();
  }

  /** Ctrl+P / Shift+Ctrl+P: the next or previous scoped model; a running turn finishes on the old one. */
  private cycleModel(step: number): void {
    const list = scopedModels(this.o.env);
    if (!list.length) return this.transcript.note('No models to cycle. Set them: /scoped-models <model> <model> …', 'yellow');
    const cur = list.indexOf(this.runtime.state().model);
    const i = cur < 0 ? (step > 0 ? 0 : list.length - 1) : (cur + step + list.length) % list.length;
    const next = list[i]!;
    const busy = this.runtime.busy;
    this.runtime.setModel(next);
    this.transcript.note(busy ? `Model after this turn: ${next}` : `Model: ${next}`);
  }

  /** Stops the turn. Messages still queued go back in the box, before what is typed there, so nothing is lost. */
  private stop(): void {
    const queued = this.runtime.clearQueue();
    if (queued.length) {
      const typed = this.editor.value();
      this.editor.setText([...queued, ...(typed.trim() ? [typed] : [])].join('\n'));
      this.menu = null;
    }
    this.phase = 'stopping';
    this.runtime.abort();
  }

  private projectFiles(): string[] {
    return this.fileIndex.files();
  }

  /** The menu follows what is typed: commands at the start of the box, files after '@'. */
  private updateMenu(): void {
    const tok = this.editor.tokenAt();
    let items: Item[] = [];
    if (tok.text.startsWith('/') && this.editor.row === 0 && tok.start === 0) {
      const prompts = [...(this.o.mcp?.promptCommands() ?? [])].map(([name, c]) => ({ name, help: c.description }));
      items = slashItems(tok.text, [...COMMANDS, ...(this.o.resources ? resourceCommands(this.o.resources) : []), ...prompts]);
    }
    else if (tok.text.startsWith('@')) {
      const resources = (this.o.mcp?.resourceMentions() ?? [])
        .filter((r) => r.value.startsWith(tok.text))
        .map((r) => ({ label: r.value, detail: r.description, value: `${r.value} ` }));
      items = [...resources, ...fileItems(tok.text, this.projectFiles())];
    }
    this.menu = items.length ? { items, sel: 0, start: tok.start } : null;
  }

  private accept(item: Item): void {
    const start = this.menu?.start ?? this.editor.tokenAt().start;
    this.editor.replaceRange(start, item.value);
    this.menu = null;
  }

  /** Tab: take the menu's choice, else complete a path (the common prefix when several match). */
  private complete(): void {
    if (this.menu) return this.accept(this.menu.items[this.menu.sel]!);
    const tok = this.editor.tokenAt();
    if (!tok.text) return;
    const items = pathItems(tok.text, this.o.root);
    if (items.length === 1) return this.accept(items[0]!);
    const prefix = commonPrefix(items.map((i) => i.label));
    if (prefix.length > tok.text.length) this.editor.replaceRange(tok.start, prefix);
    else if (items.length) this.menu = { items: items.slice(0, 50), sel: 0, start: tok.start };
  }

  private schedule(): void {
    if (this.done || this.frame) return;
    this.frame = setTimeout(() => {
      this.frame = null;
      this.render();
    }, FRAME_MS);
  }

  /** Draws the pending frame now instead of at the next tick. */
  private flush(): void {
    if (this.done) return;
    if (this.frame) clearTimeout(this.frame);
    this.frame = null;
    this.render();
  }

  private width(): number {
    return Math.max(20, this.term.columns - 1);
  }

  private bottom(): string[] {
    const w = this.width();
    const dialog = this.dialogs[0]?.d;
    if (dialog) return dialog.render(w, this.term.rows);
    const q = this.runtime.queued();
    const queue = [
      ...q.steer.map((t) => muted(truncate(`  steer: ${clean(t).replace(/\s+/g, ' ')}`, w))),
      ...q.followUp.map((t) => muted(truncate(`  after this turn: ${clean(t).replace(/\s+/g, ' ')}`, w))),
      ...this.images.map((i) => muted(truncate(`  ${label(i)}`, w))),
      ...this.todoRows(w),
    ];
    const title = !this.runtime.busy ? '' : w >= 64 ? 'Esc to stop · Enter steers · Alt+Enter after the turn' : 'Esc to stop';
    const box = [...queue, ...this.editor.render(w, title, levelBorder(this.runtime.thinkingLevel()))];
    if (!this.menu) return box;
    const first = Math.max(0, this.menu.sel - MENU_ROWS + 1);
    const menu = this.menu.items.slice(first, first + MENU_ROWS).map((it, i) => {
      const line = truncate(`  ${clean(it.label)}${it.detail ? `  ${muted(clean(it.detail))}` : ''}`, w);
      return first + i === this.menu!.sel ? inverse(line) : line;
    });
    return [...box, ...menu];
  }

  /** The model's task list while any item is open: the item in progress and the ones around it, up to TODO_ROWS. */
  private todoRows(w: number): string[] {
    const todos = this.runtime.todos();
    if (!todos.some((t) => t.status !== 'completed')) return [];
    const lines = todoLines(todos);
    const at = Math.max(0, todos.findIndex((t) => t.status !== 'completed'));
    const first = Math.min(Math.max(0, at - 1), Math.max(0, lines.length - TODO_ROWS));
    return lines.slice(first, first + TODO_ROWS).map((l) => muted(truncate(`  ${clean(l)}`, w)));
  }

  private bodyHeight(): number {
    return Math.max(1, this.term.rows - 2 - this.bottom().length);
  }

  /** Draws one frame now. */
  render(): void {
    if (this.done) return;
    if (this.inline) return this.renderInline();
    const w = this.width();
    const bottom = this.bottom();
    const bodyH = Math.max(1, this.term.rows - 2 - bottom.length);
    const lines = this.transcript.render(w);
    this.scroll = Math.min(this.scroll, Math.max(0, lines.length - bodyH));
    const end = lines.length - this.scroll;
    const view = lines.slice(Math.max(0, end - bodyH), end);
    while (view.length < bodyH) view.push('');
    const more = this.scroll ? muted(`  ↓ ${this.scroll} more lines (PgDn)`) : '';
    const header = truncate(`${bold(`parmanu ${this.o.version}`)}${more}`, w);
    this.renderer.draw([header, ...view, ...bottom, this.footer(w)].slice(0, this.term.rows));
  }

  /**
   * Inline frame: transcript lines that no longer fit above the box are written once, for good; the rest of the
   * transcript, the box and the footer are the live area, redrawn in place.
   */
  private renderInline(): void {
    const w = this.width();
    const bottom = this.bottom();
    const lines = this.transcript.render(w);
    if (this.committed > lines.length) this.committed = lines.length;
    // One row is kept free so the live area never fills the screen and the cursor can always get back to its top.
    const room = Math.max(0, this.term.rows - bottom.length - 2);
    const pending = lines.slice(this.committed);
    const cut = Math.max(0, pending.length - room);
    this.committed += cut;
    this.inline!.draw(pending.slice(0, cut), [...pending.slice(cut), ...bottom, this.footer(w)].slice(-(this.term.rows - 1)));
  }

  private footer(w: number): string {
    const st = this.runtime.state();
    const mode = MODE_LABEL[this.runtime.permissionMode() ?? 'auto'];
    this.statusLine?.update({
      version: this.o.version,
      cwd: this.o.root,
      model: st.model,
      session_id: st.runId,
      ...(mode ? { mode } : {}),
      tokens_in: this.stats.tokensIn,
      tokens_out: this.stats.tokensOut,
      cost_usd: this.stats.cost,
      ...(this.stats.ctxUsed !== undefined ? { context_used: this.stats.ctxUsed } : {}),
      ...(this.stats.window !== undefined ? { context_window: this.stats.window } : {}),
    });
    return renderFooter(
      {
        cwd: this.o.root,
        model: st.model,
        runId: st.runId,
        tokensIn: this.stats.tokensIn,
        tokensOut: this.stats.tokensOut,
        ctxUsed: this.stats.ctxUsed,
        window: this.stats.window,
        busy: st.busy,
        startedAt: this.startedAt,
        phase: this.phase,
        turnTokens: this.turnDone + Math.round(this.stepChars / CHARS_PER_TOKEN),
        level: this.runtime.thinkingLevel(),
        cost: formatCost(this.stats.cost),
        mode,
        ...(this.statusLine?.text ? { custom: this.statusLine.text } : {}),
      },
      w,
    );
  }
}
