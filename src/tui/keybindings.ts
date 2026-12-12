import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Env, settingsHome } from '../config/settings';

/** The app's actions and their default keys, in keyId form ('ctrl+shift+p'). The input box's editing keys are fixed. */
export const ACTIONS: Readonly<Record<string, { keys: string[]; help: string }>> = {
  'parmanu.interrupt': { keys: ['escape'], help: 'stop the running turn (queued messages go back in the box); close the menu' },
  'parmanu.clear': { keys: ['ctrl+c'], help: 'stop the turn, clear the box, or quit when pressed twice on an empty box' },
  'parmanu.exit': { keys: ['ctrl+d'], help: 'quit when the box is empty' },
  'parmanu.tools.expand': { keys: ['ctrl+o'], help: 'show thinking and tool output' },
  'parmanu.mode.cycle': { keys: ['shift+tab'], help: 'the next permission mode: auto, default, acceptEdits, plan' },
  'parmanu.thinking.cycle': { keys: ['alt+t'], help: 'the next thinking level' },
  'parmanu.model.select': { keys: ['ctrl+l'], help: 'pick a model' },
  'parmanu.model.next': { keys: ['ctrl+p'], help: 'the next scoped model' },
  'parmanu.model.prev': { keys: ['ctrl+shift+p'], help: 'the previous scoped model' },
  'parmanu.followUp': { keys: ['alt+enter'], help: 'while a turn runs: send the message after it ends' },
  'parmanu.editor.external': { keys: ['ctrl+g'], help: 'edit the message in $VISUAL or $EDITOR' },
  'parmanu.copy': { keys: ['ctrl+x'], help: 'copy the last answer' },
  'parmanu.find': { keys: ['ctrl+f'], help: 'find a line of the conversation; Enter shows it' },
  'parmanu.history.search': { keys: ['ctrl+r'], help: 'search the messages sent before; Enter puts one in the box' },
  'parmanu.image.paste': { keys: ['alt+v'], help: 'attach the image on the clipboard to the next message' },
  'parmanu.scroll.pageUp': { keys: ['pageup'], help: 'scroll up a page' },
  'parmanu.scroll.pageDown': { keys: ['pagedown'], help: 'scroll down a page' },
  'parmanu.scroll.lineUp': { keys: ['shift+up'], help: 'scroll up a line' },
  'parmanu.scroll.lineDown': { keys: ['shift+down'], help: 'scroll down a line' },
};

const MODS = ['ctrl', 'alt', 'shift'];
const NAMES = new Set([
  'enter', 'escape', 'tab', 'space', 'backspace', 'delete', 'insert', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);
const ALIAS: Record<string, string> = { esc: 'escape', return: 'enter', pgup: 'pageup', pgdn: 'pagedown', del: 'delete' };

/** 'Shift+Ctrl+P' → 'ctrl+shift+p', the order keyId writes; null when it is not a key. */
export function normalizeKey(s: string): string | null {
  const parts = s.toLowerCase().split('+').map((p) => p.trim());
  const last = parts.pop() ?? '';
  const name = ALIAS[last] ?? last;
  if (!(name.length === 1 || NAMES.has(name)) || parts.some((p) => !MODS.includes(p))) return null;
  return [...MODS.filter((m) => parts.includes(m)), name].join('+');
}

export interface Keybindings {
  /** keyId → action id. */
  byKey: Map<string, string>;
  warnings: string[];
}

export const keybindingsPath = (env: Env): string => join(settingsHome(env), 'keybindings.json');

/**
 * The default keys with ~/.anu/keybindings.json on top: { "parmanu.model.select": "ctrl+k" }, or a list of keys.
 * An action named in the file loses its default keys ([] unbinds it), and its keys win over any default that uses
 * them. Unknown actions and keys are skipped with a warning.
 */
export function loadKeybindings(env: Env): Keybindings {
  const path = keybindingsPath(env);
  const warnings: string[] = [];
  const user = new Map<string, string[]>();
  if (existsSync(path)) {
    let raw: unknown = null;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      warnings.push(`${path}: not valid JSON (${(e as Error).message}); using the default keys`);
    }
    if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) warnings.push(`${path}: expected a JSON object; using the default keys`);
    else if (raw) {
      for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!ACTIONS[id]) {
          warnings.push(`${path}: unknown action ${id}`);
          continue;
        }
        const list = typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
        if (!list) {
          warnings.push(`${path}: ${id}: expected a key or a list of keys`);
          continue;
        }
        const ok: string[] = [];
        for (const k of list) {
          const n = normalizeKey(k);
          if (n) ok.push(n);
          else warnings.push(`${path}: ${id}: unknown key ${k}`);
        }
        user.set(id, ok);
      }
    }
  }
  const byKey = new Map<string, string>();
  for (const [id, a] of Object.entries(ACTIONS)) if (!user.has(id)) for (const k of a.keys) byKey.set(k, id);
  const taken = new Map<string, string>();
  for (const [id, keys] of user) {
    for (const k of keys) {
      const had = taken.get(k);
      if (had) warnings.push(`${path}: ${k} is bound to both ${had} and ${id}; ${id} wins`);
      taken.set(k, id);
      byKey.set(k, id);
    }
  }
  return { byKey, warnings };
}
