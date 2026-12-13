import { AnthropicClient } from '../llm/anthropic';
import { WireTrace } from '../llm/calltrace';
import { OpenAIClient } from '../llm/client';
import { type Profile, profileFor } from '../llm/profiles';
import type { LLM } from '../llm/types';
import { azureFetch } from './azure';
import { bedrockFetch } from './bedrock';
import type { ModelDef, ProviderDef } from './registry';

/** The built-in profile for the id, with the model's models.json fields on top. */
export function profileForModel(m: ModelDef): Profile {
  const p = profileFor(m.id);
  return {
    ...p,
    ...(m.maxTokens ? { maxOutput: m.maxTokens, maxOutputCeiling: Math.max(m.maxTokens, p.maxOutputCeiling) } : {}),
    ...(m.temperature !== undefined ? { temperature: m.temperature } : {}),
    ...(m.toolMode ? { toolMode: m.toolMode } : {}),
    ...(m.chatTemplateKwargs ? { chatTemplateKwargs: { ...p.chatTemplateKwargs, ...m.chatTemplateKwargs } } : {}),
    ...(m.cost ? { cost: m.cost } : {}),
  };
}

/** The fetch a provider's auth needs: Bedrock's InvokeModel with SigV4, or an Azure AD bearer token; none for a key. */
function authFetch(provider: ProviderDef, env: Record<string, string | undefined>): typeof fetch | undefined {
  if (provider.auth === 'aws-sigv4') return bedrockFetch({ region: provider.region ?? 'us-east-1', env });
  if (provider.auth === 'azure-ad') return azureFetch({ env });
  return undefined;
}

export function makeClient(
  provider: ProviderDef,
  model: ModelDef,
  key: string | null,
  profile: Profile,
  env: Record<string, string | undefined> = {},
  traceDir?: string,
): LLM {
  const fetchFn = authFetch(provider, env);
  const trace = traceDir && env.ANU_CALLTRACE === '1' ? new WireTrace(traceDir) : undefined;
  if (provider.api === 'anthropic-messages') {
    return new AnthropicClient({
      baseUrl: provider.baseUrl,
      apiKey: key ?? undefined,
      model: model.id,
      maxOutput: profile.maxOutput,
      headers: provider.headers,
      temperature: profile.temperature,
      timeoutMs: profile.timeoutMs,
      ...(fetchFn ? { fetchFn } : {}),
      ...(trace ? { trace } : {}),
    });
  }
  return new OpenAIClient({ baseUrl: provider.baseUrl, apiKey: key ?? undefined, profile, headers: provider.headers, ...(fetchFn ? { fetchFn } : {}), ...(trace ? { trace } : {}) });
}
