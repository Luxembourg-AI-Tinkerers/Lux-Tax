import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AdminService, type CallableModel } from '../src/modules/admin/admin.service';
import {
  MODEL_KEY_ENCRYPTION_ENV,
  encryptModelApiKey,
} from '../src/modules/admin/model-key-cipher';
import type { EndpointPolicyOptions } from '../src/modules/admin/outbound-url-policy';
import { invokeAiModel } from '../src/modules/documents/extraction/ai-model-client';
import { VISION_EXTRACTION_JSON_SCHEMA } from '../src/modules/documents/extraction/vision-contract';

const KEY = 'b2'.repeat(32);

const resolveTo =
  (...addresses: string[]): NonNullable<EndpointPolicyOptions['resolveHost']> =>
  async () =>
    addresses;

function makeModel(overrides: Partial<CallableModel> = {}): CallableModel {
  return {
    id: 'mdl-test',
    displayName: 'Test Model',
    providerType: 'HOSTED',
    modelIdentifier: 'gpt-4o-mini',
    capabilities: ['VISION', 'TEXT'],
    permittedDataClass: 'CUSTOMER_DOCUMENT',
    hostingRegion: 'EU_WEST',
    status: 'ACTIVE',
    healthy: true,
    endpointUrl: 'https://api.openai.com/v1',
    isCustom: true,
    runtimeKind: 'HTTP_ENDPOINT',
    ...overrides,
  };
}

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, any>;
}

function makeRecorder(responses: Array<Response | (() => Response)>): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchImpl: typeof fetch = async (input, init?: RequestInit) => {
    const resolvedInit: RequestInit = init ?? {};
    const rawBody =
      typeof resolvedInit.body === 'string'
        ? (JSON.parse(resolvedInit.body) as Record<string, any>)
        : {};
    calls.push({ url: String(input), init: resolvedInit, body: rawBody });
    const entry = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return typeof entry === 'function' ? entry() : entry;
  };
  return { fetchImpl, calls };
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

describe('ai-model-client — invokeAiModel()', () => {
  test('OpenAI-compatible vision call sends decrypted Bearer key and image data URLs', async () => {
    const imgData = Buffer.from('fake-png-bytes');
    const recorder = makeRecorder([
      jsonResponse(200, {
        choices: [{ message: { content: '{"documentType":"RECEIPT","fields":[]}' } }],
      }),
    ]);

    const result = await invokeAiModel(
      {
        model: makeModel({
          providerType: 'HOSTED',
          modelIdentifier: 'gpt-4o',
          endpointUrl: 'https://api.openai.com/v1',
          decryptedApiKey: 'sk-test-openai-secret',
        }),
        prompt: 'Extract tax receipt',
        images: [{ data: imgData, mimeType: 'image/png' }],
        timeoutMs: 15000,
        jsonSchema: VISION_EXTRACTION_JSON_SCHEMA,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.1.1') },
      },
    );

    assert.equal(result, '{"documentType":"RECEIPT","fields":[]}');
    assert.equal(recorder.calls.length, 1);

    const call = recorder.calls[0];
    assert.equal(call.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.redirect, 'manual');
    assert.ok(call.init.signal instanceof AbortSignal);

    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers.Authorization, 'Bearer sk-test-openai-secret');

    assert.equal(call.body.model, 'gpt-4o');
    assert.equal(call.body.temperature, 0);
    assert.deepEqual(call.body.response_format, { type: 'json_object' });
    assert.deepEqual(call.body.messages, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Extract tax receipt' },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${imgData.toString('base64')}` },
          },
        ],
      },
    ]);
  });

  test('OpenAI-compatible array message content concatenates text parts', async () => {
    const recorder = makeRecorder([
      jsonResponse(200, {
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: '{"documentType":' },
                { type: 'text', text: '"RECEIPT"}' },
              ],
            },
          },
        ],
      }),
    ]);

    const result = await invokeAiModel(
      {
        model: makeModel({ endpointUrl: 'https://api.openai.com/v1', decryptedApiKey: 'sk-1' }),
        prompt: 'Read receipt',
        timeoutMs: 8000,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.1.1') },
      },
    );

    assert.equal(result, '{"documentType":"RECEIPT"}');
  });

  test('bare local origin resolves to /v1/chat/completions, sends json_schema for LOCAL, and retries without response_format on 400', async () => {
    const recorder = makeRecorder([
      jsonResponse(400, { error: 'response_format json_schema unsupported' }),
      jsonResponse(200, {
        choices: [{ message: { content: '{"documentType":"SALARY_CERTIFICATE","fields":[]}' } }],
      }),
    ]);

    const result = await invokeAiModel(
      {
        model: makeModel({
          providerType: 'LOCAL',
          modelIdentifier: 'qwen2.5-vl-7b',
          endpointUrl: 'http://127.0.0.1:1234',
          decryptedApiKey: undefined,
        }),
        prompt: 'Read salary cert',
        images: [{ data: Buffer.from('jpeg-bytes'), mimeType: 'image/jpeg' }],
        timeoutMs: 12000,
        jsonSchema: VISION_EXTRACTION_JSON_SCHEMA,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: false },
      },
    );

    assert.equal(result, '{"documentType":"SALARY_CERTIFICATE","fields":[]}');
    assert.equal(recorder.calls.length, 2);

    assert.equal(recorder.calls[0].url, 'http://127.0.0.1:1234/v1/chat/completions');
    assert.equal(recorder.calls[0].init.redirect, 'manual');
    assert.equal(
      (recorder.calls[0].init.headers as Record<string, string>).Authorization,
      undefined,
    );
    assert.deepEqual(recorder.calls[0].body.response_format, VISION_EXTRACTION_JSON_SCHEMA);

    assert.equal(recorder.calls[1].url, 'http://127.0.0.1:1234/v1/chat/completions');
    assert.equal(recorder.calls[1].init.redirect, 'manual');
    assert.equal('response_format' in recorder.calls[1].body, false);
  });

  test('OpenAI text-only call (no images) sends plain string content', async () => {
    const recorder = makeRecorder([
      jsonResponse(200, {
        choices: [{ message: { content: '{"summary":"ok"}' } }],
      }),
    ]);

    const result = await invokeAiModel(
      {
        model: makeModel({
          endpointUrl: 'https://api.mistral.ai/v1',
          modelIdentifier: 'mistral-large-latest',
          decryptedApiKey: 'sk-mistral',
        }),
        prompt: 'Summarize deductions',
        timeoutMs: 5000,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.1.1') },
      },
    );

    assert.equal(result, '{"summary":"ok"}');
    assert.equal(recorder.calls.length, 1);
    assert.equal(recorder.calls[0].url, 'https://api.mistral.ai/v1/chat/completions');
    assert.deepEqual(recorder.calls[0].body.messages, [
      { role: 'user', content: 'Summarize deductions' },
    ]);
  });

  test('Anthropic vision and text calls send x-api-key + anthropic-version to /v1/messages and parse content[].text', async () => {
    const scanData = Buffer.from('anthropic-scan-bytes');
    const recorder = makeRecorder([
      jsonResponse(200, {
        content: [
          { type: 'thinking', text: 'internal note' },
          { type: 'text', text: '{"documentType":"MORTGAGE_CERTIFICATE",' },
          { type: 'text', text: '"fields":[]}' },
        ],
      }),
      jsonResponse(200, {
        content: [{ type: 'text', text: '{"answer":"yes"}' }],
      }),
    ]);

    const visionResult = await invokeAiModel(
      {
        model: makeModel({
          endpointUrl: 'https://api.anthropic.com/v1',
          modelIdentifier: 'claude-sonnet-4-20250514',
          decryptedApiKey: 'sk-ant-secret-key',
        }),
        prompt: 'Extract mortgage interest',
        images: [{ data: scanData, mimeType: 'image/png' }],
        timeoutMs: 20000,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.2.2') },
      },
    );

    assert.equal(visionResult, '{"documentType":"MORTGAGE_CERTIFICATE","fields":[]}');
    assert.equal(recorder.calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(recorder.calls[0].init.redirect, 'manual');

    const headers = recorder.calls[0].init.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['x-api-key'], 'sk-ant-secret-key');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.equal(headers.Authorization, undefined);

    assert.deepEqual(recorder.calls[0].body, {
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2048,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: scanData.toString('base64'),
              },
            },
            { type: 'text', text: 'Extract mortgage interest' },
          ],
        },
      ],
    });

    const textResult = await invokeAiModel(
      {
        model: makeModel({
          endpointUrl: 'https://api.anthropic.com/v1/messages',
          modelIdentifier: 'claude-sonnet-4-20250514',
          decryptedApiKey: 'sk-ant-secret-key',
        }),
        prompt: 'Compare assessment',
        timeoutMs: 10000,
      },
      {
        fetchImpl: recorder.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.2.2') },
      },
    );

    assert.equal(textResult, '{"answer":"yes"}');
    assert.equal(recorder.calls[1].url, 'https://api.anthropic.com/v1/messages');
    assert.deepEqual(recorder.calls[1].body.messages, [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Compare assessment' }],
      },
    ]);
  });

  test('SSRF and redirect protection block disallowed endpoints before fetch and reject HTTP 302', async () => {
    let fetchCalls = 0;
    const blockingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('fetchImpl must not be called for blocked URLs');
    };

    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ endpointUrl: 'https://169.254.169.254/v1' }),
            prompt: 'hi',
            timeoutMs: 5000,
          },
          { fetchImpl: blockingFetch, policyOptions: { production: true } },
        ),
      /outbound URL policy/,
    );
    assert.equal(fetchCalls, 0);

    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ endpointUrl: 'https://evil.example/v1' }),
            prompt: 'hi',
            timeoutMs: 5000,
          },
          {
            fetchImpl: blockingFetch,
            policyOptions: { production: true, resolveHost: resolveTo('93.184.216.34') },
          },
        ),
      /outbound URL policy/,
    );
    assert.equal(fetchCalls, 0);

    const redirectRecorder = makeRecorder([
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      }),
    ]);

    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ endpointUrl: 'https://api.openai.com/v1' }),
            prompt: 'hi',
            timeoutMs: 5000,
          },
          {
            fetchImpl: redirectRecorder.fetchImpl,
            policyOptions: { production: true, resolveHost: resolveTo('104.18.1.1') },
          },
        ),
      /redirect|302/i,
    );

    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ endpointUrl: 'https://api.anthropic.com/v1' }),
            prompt: 'hi',
            timeoutMs: 5000,
          },
          {
            fetchImpl: redirectRecorder.fetchImpl,
            policyOptions: { production: true, resolveHost: resolveTo('104.18.2.2') },
          },
        ),
      /redirect|302/i,
    );
  });

  test('returns null when model has no endpointUrl without invoking fetch', async () => {
    let fetchCalls = 0;
    const result = await invokeAiModel(
      {
        model: makeModel({ endpointUrl: undefined }),
        prompt: 'hi',
        timeoutMs: 5000,
      },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse(200, {});
        },
      },
    );
    assert.equal(result, null);
    assert.equal(fetchCalls, 0);
  });

  test('handles HTTP errors, redirect after 400 retry, empty Anthropic content, and clamped timeouts', async () => {
    const emptyAnthropic = makeRecorder([jsonResponse(200, { content: [{ type: 'thinking', text: 'only thinking' }] })]);
    const emptyRes = await invokeAiModel(
      {
        model: makeModel({ endpointUrl: 'https://api.anthropic.com/v1', decryptedApiKey: 'sk-ant' }),
        prompt: 'hi',
        timeoutMs: 100, // clamped to 1000
      },
      {
        fetchImpl: emptyAnthropic.fetchImpl,
        policyOptions: { production: true, resolveHost: resolveTo('104.18.2.2') },
      },
    );
    assert.equal(emptyRes, null);

    const serverError = makeRecorder([jsonResponse(503, { error: 'unavailable' })]);
    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ endpointUrl: 'https://api.openai.com/v1', decryptedApiKey: 'sk-1' }),
            prompt: 'hi',
            timeoutMs: 999_999, // clamped to 180000
          },
          {
            fetchImpl: serverError.fetchImpl,
            policyOptions: { production: true, resolveHost: resolveTo('104.18.1.1') },
          },
        ),
      /HTTP 503/,
    );

    const retryRedirect = makeRecorder([
      jsonResponse(400, { error: 'bad format' }),
      new Response(null, { status: 302, headers: { location: 'https://169.254.169.254' } }),
    ]);
    await assert.rejects(
      () =>
        invokeAiModel(
          {
            model: makeModel({ providerType: 'LOCAL', endpointUrl: 'http://127.0.0.1:1234' }),
            prompt: 'hi',
            timeoutMs: 5000,
          },
          {
            fetchImpl: retryRedirect.fetchImpl,
            policyOptions: { production: false },
          },
        ),
      /redirect|302/i,
    );
  });
});

class FakeAdminPrisma {
  constructor(
    private readonly models: readonly any[] = [],
    private readonly shouldThrow = false,
  ) {}

  async $queryRawUnsafe(sql: string): Promise<any[]> {
    if (this.shouldThrow) throw new Error('DB connection failed');
    if (sql.includes('FROM custom_ai_models')) return [...this.models];
    return [];
  }

  async $executeRawUnsafe(): Promise<number> {
    return 1;
  }

  readonly taxYearWorkspace = { count: async () => 0 };
  readonly auditEvent = { count: async () => 0, create: async () => ({}) };
}

describe('AdminService.getCallableModels() (M2 credential seam)', () => {
  afterEach(() => {
    delete process.env[MODEL_KEY_ENCRYPTION_ENV];
  });

  test('decrypts valid v1 envelopes in getCallableModels() while getModels() never exposes decryptedApiKey', async () => {
    process.env[MODEL_KEY_ENCRYPTION_ENV] = KEY;
    const envelope = encryptModelApiKey('sk-live-runtime-secret', KEY);
    const prisma = new FakeAdminPrisma([
      {
        id: 'mdl-openai-vision',
        display_name: 'OpenAI Vision',
        provider_type: 'HOSTED',
        model_identifier: 'gpt-4o',
        endpoint_url: 'https://api.openai.com/v1',
        api_key: envelope,
        capabilities: '["VISION","TEXT"]',
        permitted_data_class: 'CUSTOMER_DOCUMENT',
        hosting_region: 'EU_WEST',
        status: 'ACTIVE',
        healthy: true,
        latency_ms: 120,
      },
      {
        id: 'mdl-local-lmstudio',
        display_name: 'Local LM Studio',
        provider_type: 'LOCAL',
        model_identifier: 'qwen2.5-vl',
        endpoint_url: 'http://127.0.0.1:1234',
        api_key: null,
        capabilities: '["VISION"]',
        permitted_data_class: 'CUSTOMER_DOCUMENT',
        hosting_region: 'EU_LOCAL',
        status: 'ACTIVE',
        healthy: true,
      },
    ]);
    const service = new AdminService(prisma as any);

    const publicModels = await service.getModels();
    const publicOpenAi = publicModels.find((m) => m.id === 'mdl-openai-vision');
    assert.ok(publicOpenAi);
    assert.equal('decryptedApiKey' in publicOpenAi, false);
    assert.equal(publicOpenAi.apiKeyMasked, '••••••••');

    const callableModels = await service.getCallableModels();
    assert.equal(callableModels.length, 4);
    const callableOpenAi = callableModels.find((m) => m.id === 'mdl-openai-vision');
    const callableLocal = callableModels.find((m) => m.id === 'mdl-local-lmstudio');

    assert.ok(callableOpenAi);
    assert.equal(callableOpenAi.status, 'ACTIVE');
    assert.equal(callableOpenAi.decryptedApiKey, 'sk-live-runtime-secret');
    assert.equal(callableOpenAi.runtimeKind, 'HTTP_ENDPOINT');

    assert.ok(callableLocal);
    assert.equal(callableLocal.status, 'ACTIVE');
    assert.equal(callableLocal.decryptedApiKey, undefined);
  });

  test('undecryptable stored key disables that model cleanly with warning naming only row.id', async () => {
    process.env[MODEL_KEY_ENCRYPTION_ENV] = KEY;
    const foreignEnvelope = encryptModelApiKey('sk-foreign-secret', '9f'.repeat(32));
    const prisma = new FakeAdminPrisma([
      {
        id: 'mdl-broken-key-row',
        display_name: 'Broken Key Model',
        provider_type: 'HOSTED',
        model_identifier: 'claude-sonnet-4-20250514',
        endpoint_url: 'https://api.anthropic.com/v1',
        api_key: foreignEnvelope,
        capabilities: '["VISION"]',
        permitted_data_class: 'CUSTOMER_DOCUMENT',
        hosting_region: 'US',
        status: 'ACTIVE',
        healthy: true,
      },
    ]);
    const service = new AdminService(prisma as any);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const callableModels = await service.getCallableModels();
      const broken = callableModels.find((m) => m.id === 'mdl-broken-key-row');
      assert.ok(broken);
      assert.equal(broken.status, 'DISABLED');
      assert.equal(broken.decryptedApiKey, undefined);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes('mdl-broken-key-row'));
      assert.equal(warnings[0].includes(foreignEnvelope), false);
      assert.equal(warnings[0].includes('sk-foreign-secret'), false);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('falls back to built-in engines when custom_ai_models query throws', async () => {
    const prisma = new FakeAdminPrisma([], true);
    const service = new AdminService(prisma as any);

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const callableModels = await service.getCallableModels();
      assert.deepEqual(
        callableModels.map((m) => m.id),
        ['builtin-rule-parser', 'builtin-tesseract-ocr'],
      );
    } finally {
      console.warn = originalWarn;
    }
  });
});
