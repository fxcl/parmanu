import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Session as SessionFile } from '../agent/agent';
import { newRunId } from '../ledger/ledger';
import type { Message } from '../llm/types';
import { addTurn, readInfo, readTurns, type RunInfo, sessionFile, type TurnMark, writeInfo } from './turns';

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** The receipts identity, inline: ink on paper, cite blue for tools, the highlighter for the session name. */
const CSS = `body{font:15px/1.5 system-ui,sans-serif;color:#1f2328;background:#fff;max-width:880px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.3rem}h1 mark{background:#f5d90a;color:#1f2328;padding:0 .2em}
.m{border-left:3px solid #e3e5e8;margin:1rem 0;padding:.2rem .8rem;white-space:pre-wrap;word-break:break-word}
.user{border-color:#1f2328;background:#f4f5f7}.tool{color:#4b525a;font:13px/1.4 ui-monospace,monospace}
.who{font-size:12px;color:#7c838b;text-transform:lowercase}.call{color:#2a78d6;font:13px ui-monospace,monospace}`;

/** A self-contained page: every message after the system prompt, escaped; no scripts, no external assets. */
export function exportHtml(runDir: string): string {
  const s = SessionFile.load(sessionFile(runDir));
  const info = readInfo(runDir);
  const title = info.name ?? s.meta?.task.split('\n')[0]!.slice(0, 80) ?? 'parmanu session';
  const body = s.messages
    .filter((m: Message) => m.role !== 'system')
    .map((m: Message) => {
      const calls = (m.toolCalls ?? []).map((c) => `<div class="call">→ ${esc(c.name)} ${esc(JSON.stringify(c.args))}</div>`).join('');
      return `<div class="m ${m.role}"><div class="who">${m.role}</div>${esc(m.content)}${calls}</div>`;
    })
    .join('\n');
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head>\n<body><h1><mark>${esc(title)}</mark></h1>\n<p class="who">model ${esc(s.meta?.model ?? '')}</p>\n${body}\n</body></html>\n`;
}

interface Header {
  k: 'parmanu-export';
  v: 1;
  info: RunInfo;
  turns: TurnMark[];
}

/** One JSONL file: a header line (name, labels, turn marks), then the session file's lines as they are. */
export function exportJsonl(runDir: string): string {
  const header: Header = { k: 'parmanu-export', v: 1, info: readInfo(runDir), turns: readTurns(runDir) };
  const lines = readFileSync(sessionFile(runDir), 'utf8');
  return `${JSON.stringify(header)}\n${lines.endsWith('\n') ? lines : `${lines}\n`}`;
}

/** Writes an export into a new run dir under runsDir; returns the new run id. */
export function importJsonl(file: string, runsDir: string): string {
  const text = readFileSync(file, 'utf8');
  const nl = text.indexOf('\n');
  let header: Header;
  try {
    header = JSON.parse(text.slice(0, nl < 0 ? undefined : nl)) as Header;
  } catch {
    throw new Error(`${file} is not a parmanu session export`);
  }
  if (header?.k !== 'parmanu-export') throw new Error(`${file} is not a parmanu session export`);
  const id = newRunId();
  const dir = join(runsDir, id);
  if (existsSync(dir)) throw new Error(`run ${id} already exists`);
  const { parent: _p, ...info } = header.info ?? {};
  writeInfo(dir, info);
  writeFileSync(sessionFile(dir), nl < 0 ? '' : text.slice(nl + 1));
  // Checkpoints stay behind: they describe the exporting machine's work tree.
  for (const { cp: _cp, ...t } of header.turns ?? []) addTurn(dir, t);
  return id;
}
