/** One request, assembled from the stored prefix and the state that is true right now. */

import { createHash } from 'node:crypto';
import type { ChatRequest, Message, ToolSchema } from '../llm/types';
import { turnFacts } from './facts';
import { estimate, shrinkToolResults, type RequestOnly } from './session';
import { schemasFor } from './schemas';
import type { State } from './state';

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

const messagesTokens = (ms: Message[]) => ms.reduce((n, m) => n + estimate(m), 0);
const toolsTokens = (tools: ToolSchema[] | undefined) =>
  tools?.length ? Math.ceil(JSON.stringify(tools).length / 3.2) + 6 * tools.length : 0;

/** The input side of a request: every message, picture, tool call and tool schema. */
export function estimateInputTokens(req: ChatRequest): number {
  return messagesTokens(req.messages) + toolsTokens(req.tools);
}

/** Thinking is part of the output reserve; Anthropic also asks for a little room beyond it. */
function estimateOutputTokens(req: ChatRequest): number {
  if (req.think === false) return req.maxTokens ?? 0;
  return Math.max(req.maxTokens ?? 0, (req.thinkBudget ?? 0) + (req.thinkBudget ? 1024 : 0));
}

export function estimateTotalTokens(req: ChatRequest): number {
  return estimateInputTokens(req) + estimateOutputTokens(req);
}

interface RequestSection {
  id: string;
  tokens: number;
}

interface RequestMetadata {
  systemHash: string;
  toolsHash: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  sections: RequestSection[];
}

/** The hashes of a request's stable parts (system text, tool schemas): the one place they are computed,
 * so the ledger metadata and the measured-count fingerprint can never hash different inputs. */
const stablePartHashes = (req: ChatRequest) => ({
  systemHash: hash(req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')),
  toolsHash: hash(JSON.stringify(req.tools ?? [])),
});

/** What a request cost and which stable parts it used, for the ledger and /context. */
export function requestMetadata(req: ChatRequest, context?: Message): RequestMetadata {
  const inputTokens = estimateInputTokens(req);
  const outputTokens = estimateOutputTokens(req);
  const tools = toolsTokens(req.tools);
  const harness = context ? estimate(context) : 0;
  return {
    ...stablePartHashes(req),
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    sections: [
      { id: 'history', tokens: inputTokens - tools - harness },
      { id: 'tools', tokens: tools },
      ...(harness ? [{ id: 'harness', tokens: harness }] : []),
    ],
  };
}

/** Shrink only old tool results, never the stored prefix, until an auxiliary request fits or cannot shrink more. */
export function fitRequestToWindow(req: ChatRequest, window: number): ChatRequest {
  let messages = req.messages;
  let maxChars = 8000;
  while (estimateTotalTokens({ ...req, messages }) > window && maxChars >= 400) {
    messages = shrinkToolResults(messages, maxChars, 1);
    maxChars = Math.floor(maxChars / 2);
  }
  return { ...req, messages };
}

export type TurnRequestOptions = Omit<ChatRequest, 'messages' | 'tools'>;

export interface RequestSizes {
  requestOnly: RequestOnly;
  outputTokens: number;
  /** Identity of the stable request parts (model, system text, tool schemas) a measured count was taken under. */
  requestHash: string;
}

/** The fingerprint a measured prompt count is checked against before it is trusted for this request shape.
 * Hashes only the stable parts, never the whole history, so sizing a request for compaction stays cheap
 * as the history grows. Callers that already have the part hashes (buildTurnRequest's metadata) reuse
 * them instead of hashing the same system text and tool schemas a second time. */
const requestHashOf = (model: string, parts: { systemHash: string; toolsHash: string }) =>
  hash(`${model}|${parts.systemHash}|${parts.toolsHash}`);

/**
 * The one assembly both turn entry points share, so sizing and sending cannot drift apart.
 * Once the server has rejected a request carrying pictures, the stored messages keep them but nothing sent
 * carries them again: the copy is what changes, so a resume replays the session as it was written.
 */
function turnParts(a: State, opts: TurnRequestOptions): { context: Message; tools: ToolSchema[]; request: ChatRequest } {
  const context: Message = { role: 'user', content: turnFacts(a) };
  const tools = schemasFor(a.deps);
  let stored = a.session.messages;
  // A pending sanitization (the classified resend in loop.ts) strips exactly like the confirmed one; only the
  // promotion to the persisted flags waits for that resend to succeed.
  const dropImages = a.imagesDropped || a.pendingImages !== null;
  const stripReasoning = a.reasoningStripped || a.pendingReasoning !== null;
  if (dropImages || stripReasoning) {
    stored = stored.map((m) => {
      let next = m;
      if (dropImages && m.images?.length) next = { ...next, images: undefined };
      if (stripReasoning && (m.reasoningDetails !== undefined || m.toolCalls?.some((c) => c.extra))) {
        next = {
          ...next,
          reasoningDetails: undefined,
          ...(next.toolCalls ? { toolCalls: next.toolCalls.map((c) => (c.extra ? { ...c, extra: undefined } : c)) } : {}),
        };
      }
      return next;
    });
  }
  return { context, tools, request: { messages: [...stored, context], tools, ...opts, ...(stripReasoning ? { stripReasoning: true } : {}) } };
}

const requestOnlyOf = (context: Message, tools: ToolSchema[]) => ({ tools: toolsTokens(tools), harness: estimate(context) });

/** The sizes compaction needs, and the request fingerprint its measured count is checked against. */
export function estimateTurnRequest(a: State, opts: TurnRequestOptions): RequestSizes {
  const { context, tools, request } = turnParts(a, opts);
  return {
    requestOnly: requestOnlyOf(context, tools),
    outputTokens: estimateOutputTokens(request),
    requestHash: requestHashOf(a.deps.profile.model, stablePartHashes(request)),
  };
}

export interface BuiltTurnRequest {
  request: ChatRequest;
  /** Input tokens that are not in Session.messages: the current harness state and the tool schemas. */
  unpersistedTokens: number;
  /** The request-only parts, kept separate so an old usage record can discount only what it counted. */
  requestOnly: RequestOnly;
  metadata: RequestMetadata;
  /** The fingerprint the session stores with the server's count for this request. */
  requestHash: string;
}

/**
 * The normal turn request. The stored messages stay byte for byte as the cached prefix; current state is said once,
 * at the end, and is rebuilt next turn instead of accumulating in the history.
 */
export function buildTurnRequest(a: State, opts: TurnRequestOptions): BuiltTurnRequest {
  const { context, tools, request } = turnParts(a, opts);
  const metadata = requestMetadata(request, context);
  const requestOnly = requestOnlyOf(context, tools);
  return {
    request,
    unpersistedTokens: requestOnly.tools + requestOnly.harness,
    requestOnly,
    metadata,
    requestHash: requestHashOf(a.deps.profile.model, metadata),
  };
}
