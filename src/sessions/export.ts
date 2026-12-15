import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Session as SessionFile } from '../agent/agent';
import { newRunId } from '../ledger/ledger';
import type { Message } from '../llm/types';
import { addTurn, readInfo, readTurns, type RunInfo, sessionFile, titleOf, type TurnMark, writeInfo } from './turns';

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** The receipts identity, inline: ink on paper, cite blue for tools, the highlighter for the session name. */
const CSS = `body{font:15px/1.5 system-ui,sans-serif;color:#1f2328;background:#fff;max-width:880px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.3rem}h1 mark{background:#f5d90a;color:#1f2328;padding:0 .2em}
.m{border-left:3px solid #e3e5e8;margin:1rem 0;padding:.2rem .8rem;white-space:pre-wrap;word-break:break-word}
.user{border-color:#1f2328;background:#f4f5f7}.tool{color:#4b525a;font:13px/1.4 ui-monospace,monospace}
.who{font-size:12px;color:#7c838b;text-transform:lowercase}.call{color:#2a78d6;font:13px ui-monospace,monospace}
.stats{display:flex;flex-wrap:wrap;gap:.4rem 1.2rem;font:13px ui-monospace,monospace;color:#57606a;border:1px solid #e3e5e8;border-radius:8px;padding:.5rem .8rem;margin:1rem 0}
details{margin:.4rem 0;font:13px ui-monospace,monospace}summary{cursor:pointer;color:#0969da}
pre{margin:.3rem 0;padding:.6rem;background:#f6f8fa;border-radius:8px;overflow-x:auto;white-space:pre-wrap}
.add{color:#1a7f37}.del{color:#cf222e}img{max-width:100%}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}.m{border-color:#30363d}.user{background:#161b22}.tool{color:#8b949e}.who{color:#8b949e}.stats{color:#8b949e;border-color:#30363d}pre{background:#161b22}.add{color:#3fb950}.del{color:#f85149}}`;

/** Ledger totals for the export header: tokens in/out, prompt-cache hits, and provider cost where recorded. */
function ledgerTotals(runDir: string): { prompt: number; completion: number; cached: number; cost: number } {
  const t = { prompt: 0, completion: 0, cached: 0, cost: 0 };
  const file = join(runDir, 'ledger.jsonl');
  if (!existsSync(file)) return t;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (r.t !== 'llm') continue;
      t.prompt += Number(r.prompt ?? 0) || 0;
      t.completion += Number(r.completion ?? 0) || 0;
      t.cached += Number(r.cached ?? 0) || 0;
      t.cost += Number(r.cost ?? 0) || 0;
    } catch {
      // a torn ledger line does not stop the export
    }
  }
  return t;
}

/** Lines of tool output an HTML export keeps whole; past this the head and tail stay and the middle is named. */
const EXPORT_TOOL_LINES = 400;

function trimForExport(text: string): string {
  const lines = text.split('\n');
  if (lines.length <= EXPORT_TOOL_LINES) return text;
  const half = EXPORT_TOOL_LINES / 2;
  return [...lines.slice(0, half), `… [${lines.length - EXPORT_TOOL_LINES} lines omitted] …`, ...lines.slice(-half)].join('\n');
}

/**
 * The compaction history the replayed messages no longer show: each rebase/truncate record in file order, as one
 * line. Sessions written before v2 deltas have none to show; JSONL export keeps the records themselves verbatim.
 */
function compactionNotes(runDir: string, n: (x: number) => string): string[] {
  const file = sessionFile(runDir);
  if (!existsSync(file)) return [];
  const out: string[] = [];
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l) as { k?: string; reason?: unknown; tokensBefore?: unknown; count?: unknown };
      if (r.k === 'rebase') out.push(`compacted${typeof r.reason === 'string' && r.reason ? ` (${r.reason})` : ''}: context was ~${n(Number(r.tokensBefore) || 0)} tokens`);
      else if (r.k === 'truncate') out.push(`history truncated${typeof r.reason === 'string' && r.reason ? ` (${r.reason})` : ''}: kept the first ${n(Number(r.count) || 0)} messages`);
    } catch {
      // a torn line does not stop the export, as in Session.load
    }
  }
  return out;
}

/** One text with diff lines coloured: green additions, red deletions, file headers left uncoloured. */
function colorDiff(text: string): string {
  return text
    .split('\n')
    .map((l) => {
      const e = esc(l);
      if (/^\+(?!\+\+)/.test(l)) return `<span class="add">${e}</span>`;
      if (/^-(?!-+)/.test(l)) return `<span class="del">${e}</span>`;
      return e;
    })
    .join('\n');
}

/** A self-contained page: every message after the system prompt, escaped; no scripts, no external assets.
 * Tool calls and results fold into details cards, diff lines are coloured, pictures are inline. */
export function exportHtml(runDir: string): string {
  const s = SessionFile.load(sessionFile(runDir));
  const info = readInfo(runDir);
  const title = info.name ?? (s.meta ? titleOf(s.meta.task) : 'parmanu session');
  const totals = ledgerTotals(runDir);
  const n = (x: number) => x.toLocaleString('en-US');
  const stats = [
    `model ${esc(s.meta?.model ?? '')}`,
    `${n(s.messages.length)} messages`,
    `${n(totals.prompt)} tokens in`,
    `${n(totals.completion)} out`,
    ...(totals.cached ? [`${n(totals.cached)} cache hits`] : []),
    ...(totals.cost ? [`$${totals.cost.toFixed(4)}`] : []),
  ]
    .map((x) => `<span>${x}</span>`)
    .join('');
  const body = s.messages
    .filter((m: Message) => m.role !== 'system')
    .map((m: Message) => {
      const calls = (m.toolCalls ?? [])
        .map(
          (c) =>
            `<details><summary>\u2192 ${esc(c.name)} ${esc(JSON.stringify(c.args).slice(0, 120))}</summary><pre>${esc(JSON.stringify(c.args, null, 2))}</pre></details>`,
        )
        .join('');
      const result =
        m.role === 'tool'
          ? `<details><summary>tool result</summary><pre>${colorDiff(trimForExport(m.content))}</pre></details>`
          : esc(m.content);
      const images = (m.images ?? []).map((i) => `<img alt="image" src="data:${esc(i.mime)};base64,${esc(i.data)}">`).join('');
      return `<div class="m ${m.role}"><div class="who">${m.role}</div>${result}${images}${calls}</div>`;
    })
    .join('\n');
  const notes = compactionNotes(runDir, n);
  const notesHtml = notes.length
    ? `<details><summary>compactions (${notes.length})</summary><pre>${notes.map(esc).join('\n')}</pre></details>\n`
    : '';
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head>\n<body><h1><mark>${esc(title)}</mark></h1>\n<div class="stats">${stats}</div>\n${notesHtml}${body}\n</body></html>\n`;
}

/** A code fence longer than any backtick run in `text`, so the text cannot close it early. */
const fenceFor = (text: string): string => {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
};

/** The session as Markdown: headings per message, tool activity folded in details blocks, pictures inline.
 * Interpolations that land in HTML contexts (title, summaries) are escaped, fenced bodies use a fence
 * the content cannot break out of, and image data URIs are rebuilt from validated parts: session and
 * tool text is untrusted input to whoever renders the exported file. */
export function exportMarkdown(runDir: string): string {
  const s = SessionFile.load(sessionFile(runDir));
  const info = readInfo(runDir);
  const title = (info.name ?? (s.meta ? titleOf(s.meta.task) : 'parmanu session')).split('\n')[0]!;
  const totals = ledgerTotals(runDir);
  const n = (x: number) => x.toLocaleString('en-US');
  const parts: string[] = [
    `# ${esc(title)}`,
    '',
    `- Model: ${esc((s.meta?.model ?? 'unknown').split('\n')[0]!)}`,
    `- Messages: ${s.messages.length}`,
    `- Tokens: ${n(totals.prompt)} in, ${n(totals.completion)} out${totals.cached ? `, ${n(totals.cached)} cache hits` : ''}${totals.cost ? `, $${totals.cost.toFixed(4)}` : ''}`,
    '',
  ];
  for (const m of s.messages.filter((x: Message) => x.role !== 'system')) {
    parts.push(`## ${m.role}`, '');
    if (m.role === 'tool') {
      const fence = fenceFor(m.content);
      parts.push('<details>', '<summary>tool result</summary>', '', fence, m.content, fence, '', '</details>', '');
    } else parts.push(m.content, '');
    for (const i of m.images ?? []) {
      const mime = /^[\w.+-]+\/[\w.+-]+$/.test(i.mime) ? i.mime : 'application/octet-stream';
      parts.push(`![image](data:${mime};base64,${i.data.replace(/[^A-Za-z0-9+/=]/g, '')})`, '');
    }
    for (const c of m.toolCalls ?? []) {
      const args = JSON.stringify(c.args, null, 2);
      const fence = fenceFor(args);
      parts.push('<details>', `<summary>${esc(c.name)} ${esc(JSON.stringify(c.args).slice(0, 120))}</summary>`, '', `${fence}json`, args, fence, '', '</details>', '');
    }
  }
  return `${parts.join('\n')}\n`;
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
