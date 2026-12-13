import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setKey } from '../../src/models/auth';
import { keyFor, loadRegistry, resolveModel } from '../../src/models/registry';
import { isTrusted, trustProject } from '../../src/config/trust';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'parmanu-home-'));
  const root = mkdtempSync(join(tmpdir(), 'parmanu-proj-'));
  mkdirSync(join(root, '.anu'), { recursive: true });
  return { env: { ANU_HOME: home } as Record<string, string | undefined>, home, root };
}

describe('registry', () => {
  test('presets, then the global file, then a trusted project file; models merge by id', () => {
    const { env, home, root } = setup();
    writeFileSync(
      join(home, 'models.json'),
      JSON.stringify({ providers: { openai: { models: [{ id: 'gpt-a', contextWindow: 1000 }] }, mine: { baseUrl: 'http://h:1/v1', models: [{ id: 'm1' }] } } }),
    );
    writeFileSync(join(root, '.anu', 'models.json'), JSON.stringify({ providers: { openai: { models: [{ id: 'gpt-a', contextWindow: 2000 }, { id: 'gpt-b' }] } } }));
    const untrusted = loadRegistry(env, root);
    expect(untrusted.providers.openai!.models.map((m) => [m.id, m.contextWindow])).toEqual([['gpt-a', 1000]]);
    expect(untrusted.warnings.join('\n')).toContain('not trusted');
    expect(isTrusted(env, root)).toBe(false);
    trustProject(env, root);
    expect(isTrusted(env, root)).toBe(true);
    const r = loadRegistry(env, root);
    expect(r.providers.openai!.models.map((m) => [m.id, m.contextWindow])).toEqual([['gpt-a', 2000], ['gpt-b', undefined]]);
    expect(r.providers.openai!.baseUrl).toBe('https://api.openai.com/v1');
    expect(r.providers.mine).toMatchObject({ baseUrl: 'http://h:1/v1', api: 'openai-completions' });
    expect(r.providers.local).toMatchObject({ baseUrl: 'http://localhost:8080/v1', api: 'openai-completions', models: [] });
  });

  test('invalid entries warn with the file name and are skipped', () => {
    const { env, home, root } = setup();
    const f = join(home, 'models.json');
    writeFileSync(f, JSON.stringify({ providers: { nourl: { models: [{ id: 'x' }] }, ok: { baseUrl: 'http://h/v1', api: 'grpc', models: [{ name: 'no id' }, { id: 'good' }] } } }));
    const r = loadRegistry(env, root);
    expect(r.providers.nourl).toBeUndefined();
    expect(r.providers.ok!.api).toBe('openai-completions');
    expect(r.providers.ok!.models.map((m) => m.id)).toEqual(['good']);
    const w = r.warnings.join('\n');
    expect(w).toContain(`${f}: provider nourl: baseUrl is required`);
    expect(w).toContain(`${f}: provider ok: unknown api grpc`);
    expect(w).toContain(`${f}: provider ok: a model without an id`);
    writeFileSync(f, '{broken');
    expect(loadRegistry(env, root).warnings.join('\n')).toContain(`${f}: not valid JSON`);
  });

  test('model refs: provider/model, or a local id that may contain a slash', () => {
    const { env, root } = setup();
    const r = loadRegistry({ ...env, ANU_BASE_URL: 'http://127.0.0.1:9/v1' }, root);
    expect(resolveModel(r, 'anthropic/claude-x')).toMatchObject({ providerName: 'anthropic', model: { id: 'claude-x' } });
    expect(resolveModel(r, 'qwen3.5-9b-q8-0')).toMatchObject({ providerName: 'local', model: { id: 'qwen3.5-9b-q8-0' } });
    expect(resolveModel(r, 'unsloth/qwen-x')).toMatchObject({ providerName: 'local', model: { id: 'unsloth/qwen-x' } });
    expect(resolveModel(r, 'qwen').provider.baseUrl).toBe('http://127.0.0.1:9/v1');
  });

  test('keys: auth.json, then the provider apiKey, then the preset variable; local uses the parmanu key', () => {
    const { env, home, root } = setup();
    writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: { groq: { apiKey: '$MY_GROQ' } } }));
    const r = loadRegistry(env, root);
    expect(keyFor({ ...env, OPENAI_API_KEY: 'sk-env' }, r, 'openai')).toBe('sk-env');
    setKey(env, 'openai', 'sk-auth');
    expect(keyFor({ ...env, OPENAI_API_KEY: 'sk-env' }, r, 'openai')).toBe('sk-auth');
    expect(keyFor({ ...env, MY_GROQ: 'sk-groq', GROQ_API_KEY: 'other' }, r, 'groq')).toBe('sk-groq');
    expect(keyFor(env, r, 'together')).toBeNull();
    expect(keyFor({ ...env, ANU_API_KEY: 'sk-local' }, r, 'local')).toBe('sk-local');
  });
});

describe('cloud auth', () => {
  test('aws-sigv4: the region, then AWS_REGION, then us-east-1; the Bedrock URL and the Anthropic api by default', () => {
    const { env, home, root } = setup();
    const f = join(home, 'models.json');
    writeFileSync(
      f,
      JSON.stringify({
        providers: {
          bedrock: { auth: 'aws-sigv4', models: [{ id: 'anthropic.claude-sonnet-4-v1:0' }] },
          'bedrock-eu': { auth: 'aws-sigv4', region: 'eu-central-1', models: [] },
          azure: { auth: 'azure-ad', baseUrl: 'https://res.openai.azure.com/openai/v1', models: [{ id: 'gpt-4.1' }] },
          wrong: { auth: 'aws-sigv4', api: 'openai-completions', models: [] },
          odd: { auth: 'kerberos', baseUrl: 'http://h/v1', models: [] },
        },
      }),
    );
    const r = loadRegistry({ ...env, AWS_REGION: 'ap-south-1' }, root);
    expect(r.providers.bedrock).toMatchObject({ auth: 'aws-sigv4', region: 'ap-south-1', api: 'anthropic-messages', baseUrl: 'https://bedrock-runtime.ap-south-1.amazonaws.com' });
    expect(r.providers['bedrock-eu']).toMatchObject({ region: 'eu-central-1', baseUrl: 'https://bedrock-runtime.eu-central-1.amazonaws.com' });
    expect(r.providers.azure).toMatchObject({ auth: 'azure-ad', api: 'openai-completions', baseUrl: 'https://res.openai.azure.com/openai/v1' });
    expect(r.providers.azure!.region).toBeUndefined();
    expect(r.providers.wrong).toBeUndefined();
    expect(r.providers.odd!.auth).toBeUndefined();
    expect(r.warnings).toEqual([`${f}: provider wrong: auth aws-sigv4 needs api anthropic-messages`, `${f}: provider odd: unknown auth kerberos`]);
    expect(loadRegistry(env, root).providers.bedrock!.region).toBe('us-east-1');
  });
});
