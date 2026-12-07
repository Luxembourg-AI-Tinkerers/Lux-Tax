import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { updateModelRouteSchema } from '@luxtax/validation';
import {
  BUILTIN_RULE_PARSER_ID,
  BUILTIN_TESSERACT_OCR_ID,
  DEFAULT_BUILT_IN_ROUTES,
  LEGACY_PLACEHOLDER_MODEL_IDS,
  getBuiltInEngines,
  migrateLegacyAiRoutes,
  remapLegacyFallbackIds,
  remapLegacyModelId,
} from '../src/modules/admin/builtin-engines';

describe('builtin-engines registry and legacy migration helpers', () => {
  test('getBuiltInEngines marks rule parser ACTIVE and Tesseract DISABLED when OCR_TESSERACT_PATH is empty', () => {
    const engines = getBuiltInEngines({ OCR_TESSERACT_PATH: '' });

    assert.deepStrictEqual(
      engines.map((engine) => engine.id),
      [BUILTIN_RULE_PARSER_ID, BUILTIN_TESSERACT_OCR_ID],
    );

    const [parser, tesseract] = engines;
    assert.deepStrictEqual(parser, {
      id: 'builtin-rule-parser',
      displayName: 'Built-in Luxembourg Document Parser',
      providerType: 'LOCAL',
      modelIdentifier: 'local-rule-parser-v1',
      capabilities: ['TEXT'],
      permittedDataClass: 'CUSTOMER_DOCUMENT',
      hostingRegion: 'EU_LOCAL',
      status: 'ACTIVE',
      healthy: true,
      isCustom: false,
      runtimeKind: 'IN_PROCESS',
      statusDetail:
        'In-process deterministic PDF text-layer and Luxembourg tax certificate parser (always available offline).',
    });

    assert.strictEqual(tesseract.displayName, 'Local Tesseract OCR Engine');
    assert.strictEqual(tesseract.providerType, 'LOCAL');
    assert.strictEqual(tesseract.modelIdentifier, 'tesseract-cli');
    assert.deepStrictEqual(tesseract.capabilities, ['VISION']);
    assert.strictEqual(tesseract.permittedDataClass, 'CUSTOMER_DOCUMENT');
    assert.strictEqual(tesseract.hostingRegion, 'EU_LOCAL');
    assert.strictEqual(tesseract.status, 'DISABLED');
    assert.strictEqual(tesseract.healthy, false);
    assert.strictEqual(tesseract.isCustom, false);
    assert.strictEqual(tesseract.runtimeKind, 'IN_PROCESS');
    assert.match(tesseract.statusDetail ?? '', /OCR_TESSERACT_PATH/);
  });

  test('getBuiltInEngines marks Tesseract ACTIVE and healthy when OCR_TESSERACT_PATH exists', () => {
    const engines = getBuiltInEngines({ OCR_TESSERACT_PATH: process.execPath });
    const tesseract = engines.find((engine) => engine.id === BUILTIN_TESSERACT_OCR_ID);

    assert.ok(tesseract);
    assert.strictEqual(tesseract.status, 'ACTIVE');
    assert.strictEqual(tesseract.healthy, true);
    assert.strictEqual(tesseract.runtimeKind, 'IN_PROCESS');
    assert.strictEqual(
      tesseract.statusDetail,
      'Local Tesseract OCR binary ready for scanned PDFs and receipt photos.',
    );
  });

  test('LEGACY_PLACEHOLDER_MODEL_IDS contains exactly the four retired placeholders', () => {
    assert.deepStrictEqual(
      Array.from(LEGACY_PLACEHOLDER_MODEL_IDS).sort(),
      ['mdl-docling-v2', 'mdl-paddle-v3', 'mdl-qwen3-vl-4b', 'mdl-qwen35-4b'],
    );
  });

  test('remapLegacyModelId maps all four legacy IDs appropriately and leaves real IDs untouched', () => {
    assert.strictEqual(
      remapLegacyModelId('mdl-docling-v2', 'document.extract.salary_certificate'),
      BUILTIN_RULE_PARSER_ID,
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-qwen35-4b', 'return.missing_information'),
      BUILTIN_RULE_PARSER_ID,
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-docling-v2', 'document.ocr.receipt_scan'),
      BUILTIN_TESSERACT_OCR_ID,
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-paddle-v3', 'document.extract.business_expense'),
      BUILTIN_TESSERACT_OCR_ID,
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-qwen3-vl-4b', 'document.extract.freelance_invoice'),
      BUILTIN_TESSERACT_OCR_ID,
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-lmstudio-vision', 'document.ocr.receipt_scan'),
      'mdl-lmstudio-vision',
    );
    assert.strictEqual(
      remapLegacyModelId('mdl-custom-1', 'document.extract.salary_certificate'),
      'mdl-custom-1',
    );
  });

  test('remapLegacyFallbackIds remaps, deduplicates, drops matches against primary, and preserves real IDs', () => {
    assert.deepStrictEqual(
      remapLegacyFallbackIds(
        ['mdl-qwen35-4b'],
        BUILTIN_RULE_PARSER_ID,
        'document.extract.salary_certificate',
      ),
      [],
    );

    assert.deepStrictEqual(
      remapLegacyFallbackIds(
        ['mdl-qwen3-vl-4b', 'mdl-paddle-v3', 'mdl-custom-1', 'mdl-docling-v2', 'mdl-custom-1'],
        'mdl-lmstudio-vision',
        'document.extract.business_expense',
      ),
      [BUILTIN_TESSERACT_OCR_ID, 'mdl-custom-1', BUILTIN_RULE_PARSER_ID],
    );

    assert.deepStrictEqual(
      remapLegacyFallbackIds(
        ['mdl-lmstudio-vision', 'mdl-paddle-v3'],
        'mdl-lmstudio-vision',
        'document.ocr.receipt_scan',
      ),
      [BUILTIN_TESSERACT_OCR_ID],
    );
  });

  test('updateModelRouteSchema allows timeoutMs up to 180000ms and rejects 180001ms', () => {
    assert.strictEqual(
      updateModelRouteSchema.safeParse({
        primaryModelId: 'mdl-lmstudio-vision',
        fallbackModelIds: [],
        timeoutMs: 90000,
      }).success,
      true,
    );
    assert.strictEqual(
      updateModelRouteSchema.safeParse({
        primaryModelId: 'mdl-lmstudio-vision',
        fallbackModelIds: [],
        timeoutMs: 180000,
      }).success,
      true,
    );
    assert.strictEqual(
      updateModelRouteSchema.safeParse({
        primaryModelId: 'mdl-lmstudio-vision',
        fallbackModelIds: [],
        timeoutMs: 180001,
      }).success,
      false,
    );
  });

  test('DEFAULT_BUILT_IN_ROUTES assigns vision routes to Tesseract with rule-parser fallback and text routes to rule-parser', () => {
    assert.strictEqual(DEFAULT_BUILT_IN_ROUTES.length, 7);
    const byTask = new Map(DEFAULT_BUILT_IN_ROUTES.map((r) => [r.taskName, r]));

    for (const visionTask of ['document.ocr.receipt_scan', 'document.extract.business_expense']) {
      const route = byTask.get(visionTask);
      assert.ok(route);
      assert.strictEqual(route.primaryModelId, BUILTIN_TESSERACT_OCR_ID);
      assert.deepStrictEqual(route.fallbackModelIds, [BUILTIN_RULE_PARSER_ID]);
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
      assert.strictEqual(route.primaryModelId, BUILTIN_RULE_PARSER_ID);
      assert.deepStrictEqual(route.fallbackModelIds, []);
    }
  });

  test('migrateLegacyAiRoutes is idempotent and preserves real primary IDs while remapping legacy fallbacks', async () => {
    const rows = [
      {
        id: 'route-salary-cert',
        task_name: 'document.extract.salary_certificate',
        primary_model_id: 'mdl-docling-v2',
        fallback_model_ids: '["mdl-qwen35-4b"]',
      },
      {
        id: 'route-receipt-ocr',
        task_name: 'document.ocr.receipt_scan',
        primary_model_id: 'mdl-lmstudio-vision',
        fallback_model_ids: ['mdl-paddle-v3'],
      },
      {
        id: 'route-assessment-diff',
        task_name: 'assessment.compare_bulletin',
        primary_model_id: 'mdl-lmstudio-text',
        fallback_model_ids: '["builtin-rule-parser"]',
      },
    ];

    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const fakePrisma = {
      async $queryRawUnsafe() {
        return rows.map((r) => ({ ...r }));
      },
      async $executeRawUnsafe(sql: string, ...params: unknown[]) {
        updates.push({ sql, params });
        const [primary, fallbacksJson, id] = params as [string, string, string];
        const target = rows.find((r) => r.id === id);
        if (target) {
          target.primary_model_id = primary;
          target.fallback_model_ids = fallbacksJson;
        }
        return 1;
      },
    };

    const firstPassCount = await migrateLegacyAiRoutes(fakePrisma);
    assert.strictEqual(firstPassCount, 2);
    assert.strictEqual(updates.length, 2);
    assert.deepStrictEqual(updates[0].params, [BUILTIN_RULE_PARSER_ID, '[]', 'route-salary-cert']);
    assert.deepStrictEqual(updates[1].params, [
      'mdl-lmstudio-vision',
      JSON.stringify([BUILTIN_TESSERACT_OCR_ID]),
      'route-receipt-ocr',
    ]);

    const secondPassCount = await migrateLegacyAiRoutes(fakePrisma);
    assert.strictEqual(secondPassCount, 0);
    assert.strictEqual(updates.length, 2);
  });
});
