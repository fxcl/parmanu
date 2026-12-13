import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Ledger } from '../ledger/ledger';
import { buildSession, type BuiltSession, type SessionSetup } from '../session/build';
import { registerRunsDir } from '../sessions/index';
import { VERSION } from '../version';
import { App } from './app';
import { COMMANDS } from './command-defs';
import { TuiAsker } from './dialog';
import { addHistory, historyPath, loadHistory } from './history';
import { setPalette } from './style';
import { ProcessTerminal, type Terminal } from './terminal';
import { loadTheme } from './themes';

export interface ChatLaunch extends SessionSetup {
  /** A message to send as soon as the chat opens: `parmanu "fix the tests"`. */
  first?: string;
  /** Open the /resume picker as soon as the chat starts (-r). */
  pickFirst?: boolean;
  /** Name the session that opens (--name). */
  name?: string;
  /** --no-session: the runs dir is deleted on exit, so there is nothing to continue. */
  ephemeral?: boolean;
  /** Tests pass a fake terminal; otherwise stdin/stdout. */
  terminal?: Terminal;
  /** Printed after the screen is restored: the last answer and the session id. */
  out(s: string): void;
}

/** Opens the fullscreen chat and returns its exit code when the user quits. */
export async function runChat(o: ChatLaunch): Promise<number> {
  // The asker opens dialogs in the app; the app is made after the runtime, so the asker looks it up when asked.
  let app: App | null = null;
  // Notification hooks hear each time a dialog waits on the user.
  let session: BuiltSession | null = null;
  const asker = new TuiAsker(
    (spec) => (app ? app.pick(spec) : Promise.resolve(null)),
    (message, type) => {
      const hooks = session?.hooks;
      if (hooks?.has('Notification')) void hooks.fire('Notification', { message, notification_type: type }, type);
    },
  );
  session = await buildSession(o, asker, COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
  const { runtime, resources, readResources, registry, hooks, ext, mcp } = session;
  const theme = loadTheme(o.env, (resources.packages ?? []).flatMap((p) => p.themes));
  setPalette(theme.palette);
  const hist = historyPath(o.env);
  const inline = o.env.ANU_TUI === 'inline';
  const shown: App = new App(runtime, o.terminal ?? new ProcessTerminal(inline), {
    root: o.root,
    version: VERSION,
    env: o.env,
    baseUrl: o.baseUrl,
    apiKey: o.apiKey,
    history: loadHistory(hist, o.root),
    saveHistory: (text) => addHistory(hist, o.root, text),
    resources,
    reloadResources: readResources,
    inline,
    extCommands: ext.commands,
    hooksInfo: () => [...(hooks?.describe() ?? []), ...ext.describe()],
    ...(mcp ? { mcp } : {}),
    ...(registry ? { registry: () => registry } : {}),
  });
  app = shown;
  shown.start();
  for (const w of [...session.warnings, ...theme.warnings]) shown.transcript.note(w, 'yellow');
  registerRunsDir(o.env, runtime.runsDir);
  if (o.name) runtime.name(o.name);
  if (o.runId) {
    const ledger = join(runtime.runDir(), 'ledger.jsonl');
    if (existsSync(ledger)) shown.transcript.replay([...new Ledger(ledger).all()]);
  }
  if (o.pickFirst) void shown.send('/resume');
  if (o.first?.trim()) void shown.send(o.first);
  await shown.closed;
  await runtime.endSession('prompt_input_exit');
  await mcp?.close();
  // Inline, the answer is already in the terminal's scrollback.
  const answer = inline ? '' : shown.lastAnswer();
  if (answer) o.out(answer);
  // Only a session that has a saved conversation can be continued (not one left right after /tree or /fork).
  if (!o.ephemeral && existsSync(join(runtime.runDir(), 'session.jsonl')))
    o.out(`Session: ${runtime.state().runId} (continue it with: anu --session ${runtime.state().runId})`);
  return 0;
}
