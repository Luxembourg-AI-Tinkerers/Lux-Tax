import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AdminService } from '../src/modules/admin/admin.service';
import {
  BUILTIN_RULE_PARSER_ID,
  BUILTIN_TESSERACT_OCR_ID,
  DEFAULT_BUILT_IN_ROUTES,
} from '../src/modules/admin/builtin-engines';
import {
  MODEL_KEY_ENCRYPTION_ENV,
  decryptModelApiKey,
  encryptModelApiKey,
} from '../src/modules/admin/model-key-cipher';

const TEST_ENCRYPTION_KEY = 'b2'.repeat(32);

interface Executed {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function makeDefaultRouteRows() {
  return DEFAULT_BUILT_IN_ROUTES.map((route) => ({
    id: route.id,
    task_name: route.taskName,
    primary_model_id: route.primaryModelId,
    fallback_model_ids: JSON.stringify(route.fallbackModelIds),
    prompt_version: route.promptVersion,
    output_schema_version: route.outputSchemaVersion,
    timeout_ms: route.timeoutMs,
    max_data_class: route.maxDataClass,
    active_rollout_percentage: route.activeRolloutPercentage,
  }));
}

class FakePrisma {
  readonly executed: Executed[] = [];
  readonly auditCreates: unknown[] = [];
  readonly models: any[];
  readonly routes: any[];

  constructor(routes: readonly any[] = makeDefaultRouteRows(), models: readonly any[] = []) {
    this.routes = routes.map((r) => ({ ...r }));
    this.models = models.map((m) => ({ ...m }));
  }

  async $queryRawUnsafe(sql: string, ...params: unknown[]): Promise<any[]> {
    if (sql.includes('to_regclass')) {
      return [{ models: 'custom_ai_models', routes: 'custom_ai_routes' }];
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM custom_ai_routes')) {
      return [{ count: String(this.routes.length) }];
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM custom_ai_models')) {
      return [{ count: String(this.models.length) }];
    }
    if (sql.includes('FROM custom_ai_routes')) {
      if (sql.includes('WHERE id = $1 OR task_name = $1')) {
        return this.routes.filter((r) => r.id === params[0] || r.task_name === params[0]);
      }
      return [...this.routes];
    }
    if (sql.includes('FROM custom_ai_models')) {
      if (sql.includes('WHERE id =')) {
        return this.models.filter((m) => m.id === params[0]);
      }
      return [...this.models];
    }
    return [];
  }

  async $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number> {
    this.executed.push({ sql, params });

    if (sql.includes('INSERT INTO custom_ai_models')) {
      this.models.unshift({
        id: params[0],
        display_name: params[1],
        provider_type: params[2],
        model_identifier: params[3],
        endpoint_url: params[4],
        api_key: params[5],
        capabilities: params[6],
        permitted_data_class: params[7],
        hosting_region: params[8],
        status: params[9],
        healthy: params[10],
        is_custom: params[11],
        latency_ms: params[12],
      });
    } else if (sql.includes('UPDATE custom_ai_models SET')) {
      const id = params[10];
      const row = this.models.find((m) => m.id === id);
      if (row) {
        row.display_name = params[0];
        row.provider_type = params[1];
        row.model_identifier = params[2];
        row.endpoint_url = params[3];
        row.api_key = params[4];
        row.capabilities = params[5];
        row.permitted_data_class = params[6];
        row.hosting_region = params[7];
        row.status = params[8];
        row.healthy = params[9];
      }
    } else if (sql.includes('UPDATE custom_ai_routes SET primary_model_id = $1, fallback_model_ids = $2::jsonb, timeout_ms = $3')) {
      const [primaryModelId, fallbackJson, timeoutMs, routeId] = params as [string, string, number, string];
      const row = this.routes.find((r) => r.id === routeId);
      if (row) {
        row.primary_model_id = primaryModelId;
        row.fallback_model_ids = fallbackJson;
        row.timeout_ms = timeoutMs;
      }
    }

    return 1;
  }

  readonly taxYearWorkspace = { count: async () => 1 };
  readonly auditEvent = {
    count: async () => this.auditCreates.length,
    create: async (arg: unknown) => {
      this.auditCreates.push(arg);
      return {};
    },
  };

  get routeUpdates(): Executed[] {
    return this.executed.filter((e) => e.sql.includes('UPDATE custom_ai_routes'));
  }
}

let originalFetch: typeof globalThis.fetch | undefined;
let savedNodeEnv: string | undefined;

describe('AdminService live model discovery, editing, and auto-route assignment', () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    savedNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
    delete process.env[MODEL_KEY_ENCRYPTION_ENV];
  });

  test('M1 SSRF: discoverEndpointModels blocks https://169.254.169.254/v1 before fetch', async () => {
    const prisma = new FakePrisma();
    const service = new AdminService(prisma as any);
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called for blocked metadata IP');
    }) as any;

    const result = await service.discoverEndpointModels({
      endpointUrl: 'https://169.254.169.254/v1',
    });

    assert.strictEqual(result.success, false);
    assert.strictEqual(result.latencyMs, 0);
    assert.deepStrictEqual(result.models, []);
    assert.match(result.message, /outbound URL policy/);
    assert.strictEqual(fetchCalls, 0);
  });

  test('discoverEndpointModels queries http://127.0.0.1:1234/v1/models, parses OpenAI data list with vision hints, and rejects 302 redirects', async () => {
    const prisma = new FakePrisma();
    const service = new AdminService(prisma as any);
    const seenRequests: Array<{ url: string; init: RequestInit | undefined }> = [];

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seenRequests.push({ url, init });
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          data: [
            { id: 'qwen/qwen3-vl-4b' },
            { id: 'qwen/qwen3.5-4b' },
            { id: 'qwen/qwen3-vl-4b' },
          ],
        }),
      } as any;
    }) as any;

    const okResult = await service.discoverEndpointModels({
      endpointUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'lm-studio',
    });

    assert.strictEqual(seenRequests.length, 1);
    assert.strictEqual(seenRequests[0].url, 'http://127.0.0.1:1234/v1/models');
    assert.strictEqual(seenRequests[0].init?.method, 'GET');
    assert.strictEqual(seenRequests[0].init?.redirect, 'manual');
    assert.strictEqual((seenRequests[0].init?.headers as Record<string, string>)['Authorization'], 'Bearer lm-studio');

    assert.strictEqual(okResult.success, true);
    assert.deepStrictEqual(okResult.models, [
      { id: 'qwen/qwen3-vl-4b', supportsVisionHint: true },
      { id: 'qwen/qwen3.5-4b', supportsVisionHint: false },
    ]);
    assert.match(okResult.message, /2/);

    // Explicit 302 redirect rejection
    globalThis.fetch = (async () => ({
      ok: false,
      status: 302,
      statusText: 'Found',
      headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data' }),
      json: async () => ({}),
    })) as any;

    const redirectResult = await service.discoverEndpointModels({
      endpointUrl: 'http://127.0.0.1:1234/v1',
    });

    assert.strictEqual(redirectResult.success, false);
    assert.deepStrictEqual(redirectResult.models, []);
    assert.match(redirectResult.message, /redirect/i);
  });

  test('discoverEndpointModels supports Ollama/Gemini { models: [{ name }] } format and empty server state', async () => {
    const prisma = new FakePrisma();
    const service = new AdminService(prisma as any);

    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({
        models: [
          { name: 'llama3.2:latest' },
          { name: 'llava:13b' },
          { name: 'models/gemini-2.5-flash' },
        ],
      }),
    })) as any;

    const ollamaResult = await service.discoverEndpointModels({
      endpointUrl: 'http://localhost:11434/v1',
    });

    assert.strictEqual(ollamaResult.success, true);
    assert.deepStrictEqual(ollamaResult.models, [
      { id: 'llama3.2:latest', supportsVisionHint: false },
      { id: 'llava:13b', supportsVisionHint: true },
      { id: 'models/gemini-2.5-flash', supportsVisionHint: true },
    ]);

    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      json: async () => ({ data: [] }),
    })) as any;

    const emptyResult = await service.discoverEndpointModels({
      endpointUrl: 'http://127.0.0.1:1234/v1',
    });

    assert.strictEqual(emptyResult.success, true);
    assert.deepStrictEqual(emptyResult.models, []);
    assert.match(emptyResult.message, /no models/i);
  });

  test('assignModelToCompatibleRoutes assigns an active CUSTOMER_DOCUMENT TEXT+VISION LOCAL model to all 7 routes with proper fallbacks and 90000ms timeout', async () => {
    const lmStudioRow = {
      id: 'mdl-lmstudio-qwen-vl',
      display_name: 'LM Studio Qwen3-VL',
      provider_type: 'LOCAL',
      model_identifier: 'qwen/qwen3-vl-4b',
      endpoint_url: 'http://127.0.0.1:1234/v1',
      api_key: null,
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'EU_LOCAL',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [lmStudioRow]);
    const service = new AdminService(prisma as any);

    const result = await service.assignModelToCompatibleRoutes(
      'mdl-lmstudio-qwen-vl',
      'admin-1',
      'admin@luxembourg-tax.local',
    );

    assert.strictEqual(result.modelId, 'mdl-lmstudio-qwen-vl');
    assert.strictEqual(result.updatedTasks.length, 7);
    assert.deepStrictEqual(result.skippedTasks, []);

    const routesAfter = await service.getModelRoutes();
    const byTask = new Map(routesAfter.map((r) => [r.taskName, r]));

    for (const visionTask of ['document.ocr.receipt_scan', 'document.extract.business_expense']) {
      const route = byTask.get(visionTask);
      assert.ok(route);
      assert.strictEqual(route.primaryModelId, 'mdl-lmstudio-qwen-vl');
      assert.deepStrictEqual(route.fallbackModelIds, [BUILTIN_TESSERACT_OCR_ID]);
      assert.strictEqual(route.timeoutMs, 90_000);
    }

    for (const textTask of [
      'document.extract.salary_certificate',
      'document.extract.mortgage_certificate',
      'document.extract.freelance_invoice',
      'return.missing_information',
      'assessment.compare_bulletin',
    ]) {
      const route = byTask.get(textTask);
      assert.ok(route);
      assert.strictEqual(route.primaryModelId, 'mdl-lmstudio-qwen-vl');
      assert.deepStrictEqual(route.fallbackModelIds, [BUILTIN_RULE_PARSER_ID]);
      assert.strictEqual(route.timeoutMs, 90_000);
    }
  });

  test('M3: assignModelToCompatibleRoutes assigns a TEXT-only REDACTED_CUSTOMER model ONLY to return.missing_information and skips CUSTOMER_DOCUMENT + VISION routes', async () => {
    const redactedTextRow = {
      id: 'mdl-groq-redacted',
      display_name: 'Groq Llama 3.3 70B',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'llama-3.3-70b-versatile',
      endpoint_url: 'https://api.groq.com/openai/v1',
      api_key: null,
      capabilities: JSON.stringify(['TEXT']),
      permitted_data_class: 'REDACTED_CUSTOMER',
      hosting_region: 'GLOBAL_PUBLIC',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [redactedTextRow]);
    const service = new AdminService(prisma as any);

    const result = await service.assignModelToCompatibleRoutes('mdl-groq-redacted', 'admin-1');

    assert.deepStrictEqual(result.updatedTasks, ['return.missing_information']);
    assert.strictEqual(result.skippedTasks.length, 6);

    const skippedByTask = new Map(result.skippedTasks.map((s) => [s.taskName, s.reason]));
    assert.match(skippedByTask.get('document.ocr.receipt_scan') ?? '', /VISION/i);
    assert.match(skippedByTask.get('document.extract.business_expense') ?? '', /VISION/i);
    assert.match(skippedByTask.get('document.extract.salary_certificate') ?? '', /REDACTED_CUSTOMER/);
    assert.match(skippedByTask.get('document.extract.mortgage_certificate') ?? '', /REDACTED_CUSTOMER/);
    assert.match(skippedByTask.get('document.extract.freelance_invoice') ?? '', /REDACTED_CUSTOMER/);
    assert.match(skippedByTask.get('assessment.compare_bulletin') ?? '', /REDACTED_CUSTOMER/);

    // Verify non-LOCAL preserved original timeout (5000ms) on return.missing_information
    const routesAfter = await service.getModelRoutes();
    const missingInfo = routesAfter.find((r) => r.taskName === 'return.missing_information');
    assert.ok(missingInfo);
    assert.strictEqual(missingInfo.primaryModelId, 'mdl-groq-redacted');
    assert.deepStrictEqual(missingInfo.fallbackModelIds, [BUILTIN_RULE_PARSER_ID]);
    assert.strictEqual(missingInfo.timeoutMs, 5000);
  });

  test('M3: assignModelToCompatibleRoutes skips ALL routes for a PUBLIC model', async () => {
    const publicRow = {
      id: 'mdl-public-vision',
      display_name: 'Public Benchmark Model',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'public-vl',
      endpoint_url: 'https://api.openai.com/v1',
      api_key: null,
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'PUBLIC',
      hosting_region: 'GLOBAL_PUBLIC',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [publicRow]);
    const service = new AdminService(prisma as any);

    const result = await service.assignModelToCompatibleRoutes('mdl-public-vision', 'admin-1');

    assert.deepStrictEqual(result.updatedTasks, []);
    assert.strictEqual(result.skippedTasks.length, 7);
    assert.deepStrictEqual(prisma.routeUpdates, []);
  });

  test('assignModelToCompatibleRoutes validates model existence, ACTIVE status, and endpointUrl', async () => {
    const disabledRow = {
      id: 'mdl-disabled',
      display_name: 'Disabled Model',
      provider_type: 'LOCAL',
      model_identifier: 'disabled-v1',
      endpoint_url: 'http://127.0.0.1:1234/v1',
      api_key: null,
      capabilities: JSON.stringify(['TEXT']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'EU_LOCAL',
      status: 'DISABLED',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [disabledRow]);
    const service = new AdminService(prisma as any);

    await assert.rejects(
      () => service.assignModelToCompatibleRoutes('mdl-does-not-exist', 'admin-1'),
      (err: unknown) => err instanceof NotFoundException,
    );
    await assert.rejects(
      () => service.assignModelToCompatibleRoutes('mdl-disabled', 'admin-1'),
      (err: unknown) => err instanceof BadRequestException,
    );
    await assert.rejects(
      () => service.assignModelToCompatibleRoutes(BUILTIN_RULE_PARSER_ID, 'admin-1'),
      (err: unknown) => err instanceof BadRequestException,
    );
  });

  test('createModel with autoAssignRoutes: true returns runtimeKind HTTP_ENDPOINT and auto-wires compatible routes', async () => {
    const prisma = new FakePrisma(makeDefaultRouteRows(), []);
    const service = new AdminService(prisma as any);

    const created = await service.createModel(
      {
        displayName: 'LM Studio Qwen3-VL',
        providerType: 'LOCAL',
        modelIdentifier: 'qwen/qwen3-vl-4b',
        endpointUrl: 'http://127.0.0.1:1234/v1',
        capabilities: ['TEXT', 'VISION'],
        permittedDataClass: 'CUSTOMER_DOCUMENT',
        hostingRegion: 'EU_LOCAL',
        status: 'ACTIVE',
        autoAssignRoutes: true,
      },
      'admin-1',
      'admin@luxembourg-tax.local',
    );

    assert.strictEqual(created.runtimeKind, 'HTTP_ENDPOINT');
    assert.strictEqual(created.isCustom, true);

    const routesAfter = await service.getModelRoutes();
    assert.strictEqual(routesAfter.length, 7);
    assert.ok(routesAfter.every((r) => r.primaryModelId === created.id));
    assert.ok(routesAfter.every((r) => r.timeoutMs === 90_000));
  });

  test('M2: updateModel preserves existing encrypted API key when apiKey is omitted or blank, and returns runtimeKind HTTP_ENDPOINT', async () => {
    process.env[MODEL_KEY_ENCRYPTION_ENV] = TEST_ENCRYPTION_KEY;
    const encrypted = encryptModelApiKey('sk-original-secret-1234', TEST_ENCRYPTION_KEY);
    const existingRow = {
      id: 'mdl-openai-1',
      display_name: 'OpenAI GPT-4o',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'gpt-4o',
      endpoint_url: 'https://api.openai.com/v1',
      api_key: encrypted,
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'GLOBAL_PUBLIC',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [existingRow]);
    const service = new AdminService(prisma as any);

    const updatedBlank = await service.updateModel(
      'mdl-openai-1',
      { displayName: 'OpenAI GPT-4o Updated', apiKey: '' },
      'admin-1',
    );

    assert.strictEqual(updatedBlank.runtimeKind, 'HTTP_ENDPOINT');
    assert.strictEqual(updatedBlank.displayName, 'OpenAI GPT-4o Updated');
    assert.strictEqual(updatedBlank.apiKeyMasked, '••••••••');
    assert.strictEqual(prisma.models[0].api_key, encrypted);
    assert.strictEqual(decryptModelApiKey(prisma.models[0].api_key, TEST_ENCRYPTION_KEY), 'sk-original-secret-1234');
  });

  test('M2: discoverEndpointModels with modelId decrypts stored key and sends Authorization Bearer or Anthropic x-api-key when origins match', async () => {
    process.env[MODEL_KEY_ENCRYPTION_ENV] = TEST_ENCRYPTION_KEY;
    const openaiRow = {
      id: 'mdl-openai-keyed',
      display_name: 'OpenAI GPT-4o',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'gpt-4o',
      endpoint_url: 'https://api.openai.com/v1',
      api_key: encryptModelApiKey('sk-openai-decrypted', TEST_ENCRYPTION_KEY),
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'GLOBAL_PUBLIC',
      status: 'ACTIVE',
      healthy: true,
    };
    const anthropicRow = {
      id: 'mdl-anthropic-keyed',
      display_name: 'Claude Sonnet 4',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'claude-sonnet-4-20250514',
      endpoint_url: 'https://api.anthropic.com/v1',
      api_key: encryptModelApiKey('sk-ant-decrypted', TEST_ENCRYPTION_KEY),
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'US_EAST_1',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [openaiRow, anthropicRow]);
    const service = new AdminService(prisma as any);

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ data: [{ id: 'gpt-4o' }] }),
      } as any;
    }) as any;

    const openaiResult = await service.discoverEndpointModels({
      modelId: 'mdl-openai-keyed',
      endpointUrl: 'https://api.openai.com/v1/chat/completions',
    } as any);
    assert.strictEqual(openaiResult.success, true);
    assert.strictEqual(seen[0].url, 'https://api.openai.com/v1/models');
    assert.strictEqual(seen[0].headers['Authorization'], 'Bearer sk-openai-decrypted');

    const anthropicResult = await service.discoverEndpointModels({
      modelId: 'mdl-anthropic-keyed',
      endpointUrl: 'https://api.anthropic.com/v1',
    } as any);
    assert.strictEqual(anthropicResult.success, true);
    assert.strictEqual(seen[1].url, 'https://api.anthropic.com/v1/models');
    assert.strictEqual(seen[1].headers['x-api-key'], 'sk-ant-decrypted');
    assert.strictEqual(seen[1].headers['anthropic-version'], '2023-06-01');
  });

  test('M1/M2: discoverEndpointModels refuses cross-origin endpointUrl override for keyed stored model before fetch', async () => {
    process.env[MODEL_KEY_ENCRYPTION_ENV] = TEST_ENCRYPTION_KEY;
    const mistralRow = {
      id: 'mdl-mistral-keyed',
      display_name: 'Mistral Large',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'mistral-large-latest',
      endpoint_url: 'https://api.mistral.ai/v1',
      api_key: encryptModelApiKey('sk-mistral-secret', TEST_ENCRYPTION_KEY),
      capabilities: JSON.stringify(['TEXT']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'EU_WEST_1',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [mistralRow]);
    const service = new AdminService(prisma as any);

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must not run on cross-origin credential override');
    }) as any;

    const result = await service.discoverEndpointModels({
      modelId: 'mdl-mistral-keyed',
      endpointUrl: 'https://api.openai.com/v1',
    } as any);

    assert.strictEqual(result.success, false);
    assert.strictEqual(result.latencyMs, 0);
    assert.deepStrictEqual(result.models, []);
    assert.match(result.message, /different origin/i);
    assert.strictEqual(fetchCalls, 0);
  });

  test('M2: discoverEndpointModels fails cleanly without calling fetch when stored API key cannot be decrypted', async () => {
    const foreignCiphertext = encryptModelApiKey('sk-foreign-key', '9d'.repeat(32));
    const openaiRow = {
      id: 'mdl-openai-bad-key',
      display_name: 'OpenAI Bad Key',
      provider_type: 'CUSTOM_PUBLIC',
      model_identifier: 'gpt-4o',
      endpoint_url: 'https://api.openai.com/v1',
      api_key: foreignCiphertext,
      capabilities: JSON.stringify(['TEXT', 'VISION']),
      permitted_data_class: 'CUSTOMER_DOCUMENT',
      hosting_region: 'GLOBAL_PUBLIC',
      status: 'ACTIVE',
      healthy: true,
    };
    const prisma = new FakePrisma(makeDefaultRouteRows(), [openaiRow]);
    const service = new AdminService(prisma as any);

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must not run when stored credential cannot be decrypted');
    }) as any;

    const result = await service.discoverEndpointModels({
      modelId: 'mdl-openai-bad-key',
    } as any);

    assert.strictEqual(result.success, false);
    assert.strictEqual(result.latencyMs, 0);
    assert.deepStrictEqual(result.models, []);
    assert.match(result.message, /cannot be decrypted/i);
    assert.match(result.message, /MODEL_KEY_ENCRYPTION_KEY/);
    assert.strictEqual(fetchCalls, 0);
  });
});
