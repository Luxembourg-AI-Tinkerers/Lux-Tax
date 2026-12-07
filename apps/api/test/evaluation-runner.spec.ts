import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DocumentType } from '@luxtax/contracts';
import { AdminService } from '../src/modules/admin/admin.service';
import {
  BUILTIN_RULE_PARSER_ID,
  BUILTIN_TESSERACT_OCR_ID,
} from '../src/modules/admin/builtin-engines';
import { encryptModelApiKey } from '../src/modules/admin/model-key-cipher';
import {
  EvaluationRunnerService,
  scoreEvaluationExamples,
} from '../src/modules/admin/evaluation-runner.service';
import type { AiInferenceRequest } from '../src/modules/documents/extraction/ai-model-client';
import type { OcrEngine } from '../src/modules/documents/ocr/ocr-engine';

const TEST_ENCRYPTION_KEY = 'c3'.repeat(32);

interface ExecutedSql {
  readonly sql: string;
  readonly params: readonly unknown[];
}

class FakeEvaluationPrisma {
  readonly executed: ExecutedSql[] = [];
  readonly auditCreates: Array<Record<string, unknown>> = [];
  readonly evaluationRows: Array<Record<string, unknown>> = [];
  readonly models: Array<Record<string, unknown>>;
  hasEvaluationsTable = true;
  throwOnEvaluationsRead = false;

  constructor(
    models: ReadonlyArray<Record<string, unknown>> = [],
    initialEvaluations: ReadonlyArray<Record<string, unknown>> = [],
  ) {
    this.models = models.map((m) => ({ ...m }));
    this.evaluationRows.push(...initialEvaluations.map((e) => ({ ...e })));
  }

  async $queryRawUnsafe(sql: string, ..._params: unknown[]): Promise<any[]> {
    if (sql.includes('to_regclass')) {
      return [
        {
          models: 'custom_ai_models',
          routes: 'custom_ai_routes',
          evaluations: this.hasEvaluationsTable ? 'ai_evaluation_runs' : null,
        },
      ];
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM custom_ai_routes')) {
      return [{ count: '7' }];
    }
    if (sql.includes('FROM custom_ai_routes')) {
      return [];
    }
    if (sql.includes('FROM custom_ai_models')) {
      return [...this.models];
    }
    if (sql.includes('FROM ai_evaluation_runs')) {
      if (this.throwOnEvaluationsRead) {
        throw new Error('relation "ai_evaluation_runs" does not exist');
      }
      return [...this.evaluationRows].sort(
        (a, b) => new Date(String(b.created_at)).getTime() - new Date(String(a.created_at)).getTime(),
      );
    }
    return [];
  }

  async $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number> {
    this.executed.push({ sql, params });
    if (sql.includes('INSERT INTO ai_evaluation_runs')) {
      this.evaluationRows.unshift({
        id: params[0],
        model_id: params[1],
        dataset_name: params[2],
        total_examples: params[3],
        exact_match_rate: params[4],
        schema_valid_rate: params[5],
        hallucination_rate: params[6],
        avg_latency_ms: params[7],
        passed_threshold: params[8],
        details_json: typeof params[9] === 'string' ? JSON.parse(params[9]) : params[9],
        created_at: params[10] instanceof Date ? params[10] : new Date(String(params[10] ?? Date.now())),
      });
    }
    return 1;
  }

  readonly auditEvent = {
    create: async (args: { data: Record<string, unknown> }) => {
      this.auditCreates.push(args.data);
      return args.data;
    },
  };
}

function makeCustomModelRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'mdl-custom-eval',
    display_name: 'Custom Eval Model',
    provider_type: 'PRIVATE_CLOUD',
    model_identifier: 'eval-model-v1',
    endpoint_url: 'https://models.example.com/v1',
    api_key: null,
    capabilities: JSON.stringify(['TEXT']),
    permitted_data_class: 'SYNTHETIC',
    hosting_region: 'EU_WEST',
    status: 'ACTIVE',
    healthy: true,
    is_custom: true,
    latency_ms: 42,
    ...overrides,
  };
}

const unconfiguredOcr: OcrEngine = {
  name: 'unconfigured',
  recognize: async () => ({
    status: 'NOT_CONFIGURED',
    text: '',
    engine: 'unconfigured',
    reason: 'No OCR binary configured in test.',
  }),
};

describe('scoreEvaluationExamples (pure scoring)', () => {
  test('computes rounded aggregate rates and strict pass thresholds', () => {
    const passing = scoreEvaluationExamples([
      {
        id: 'ex-1',
        fileName: 'doc1.txt',
        expected: { documentType: DocumentType.CHILDCARE_INVOICE, fields: { childcareExpense: 450 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.CHILDCARE_INVOICE,
          fields: [{ name: 'childcareExpense', value: '450.00' }],
          rejectedFields: [],
          latencyMs: 12,
        },
      },
      {
        id: 'ex-2',
        fileName: 'doc2.txt',
        expected: { documentType: DocumentType.DONATION_CERTIFICATE, fields: { donationAmount: 250 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.DONATION_CERTIFICATE,
          fields: [{ name: 'donationAmount', value: '250.00' }],
          rejectedFields: [],
          latencyMs: 18,
        },
      },
    ]);

    assert.equal(passing.totalExamples, 2);
    assert.equal(passing.exactMatchRate, 1);
    assert.equal(passing.schemaValidRate, 1);
    assert.equal(passing.hallucinationRate, 0);
    assert.equal(passing.avgLatencyMs, 15);
    assert.equal(passing.passedThreshold, true);

    const hallucinating = scoreEvaluationExamples([
      {
        id: 'ex-1',
        fileName: 'doc1.txt',
        expected: { documentType: DocumentType.CHILDCARE_INVOICE, fields: { childcareExpense: 450 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.CHILDCARE_INVOICE,
          fields: [
            { name: 'childcareExpense', value: '450.00' },
            { name: 'donationAmount', value: '99.00' },
          ],
          rejectedFields: [],
          latencyMs: 10,
        },
      },
      {
        id: 'ex-2',
        fileName: 'doc2.txt',
        expected: { documentType: DocumentType.DONATION_CERTIFICATE, fields: { donationAmount: 250 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.DONATION_CERTIFICATE,
          fields: [{ name: 'donationAmount', value: '250.00' }],
          rejectedFields: ['magicBonus'],
          latencyMs: 10,
        },
      },
      {
        id: 'ex-3',
        fileName: 'doc3.txt',
        expected: { documentType: DocumentType.MEDICAL_INVOICE, fields: { medicalExpense: 280 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.MEDICAL_INVOICE,
          fields: [{ name: 'medicalExpense', value: '280.00' }],
          rejectedFields: [],
          latencyMs: 10,
        },
      },
    ]);

    assert.equal(hallucinating.totalExamples, 3);
    assert.equal(hallucinating.hallucinationRate, 0.6667);
    assert.equal(hallucinating.schemaValidRate, 0.6667);
    assert.equal(hallucinating.passedThreshold, false);
  });

  test('flags empty/whitespace field values and prototype keys like "constructor" instead of accepting them', () => {
    const emptyVal = scoreEvaluationExamples([
      {
        id: 'ex-empty',
        fileName: 'empty.txt',
        expected: { documentType: DocumentType.CHILDCARE_INVOICE, fields: { childcareExpense: 0 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.CHILDCARE_INVOICE,
          fields: [{ name: 'childcareExpense', value: '   ' }],
          rejectedFields: [],
          latencyMs: 5,
        },
      },
    ]);

    assert.equal(emptyVal.schemaValidRate, 0);
    assert.equal(emptyVal.exactMatchRate, 0);
    assert.equal(emptyVal.hallucinationRate, 1);
    assert.equal(emptyVal.passedThreshold, false);

    const protoKey = scoreEvaluationExamples([
      {
        id: 'ex-proto',
        fileName: 'proto.txt',
        expected: { documentType: DocumentType.DONATION_CERTIFICATE, fields: { donationAmount: 250 } },
        observed: {
          schemaValid: true,
          documentType: DocumentType.DONATION_CERTIFICATE,
          fields: [
            { name: 'donationAmount', value: '250.00' },
            { name: 'constructor', value: '1.00' },
          ],
          rejectedFields: [],
          latencyMs: 5,
        },
      },
    ]);

    assert.equal(protoKey.hallucinationRate, 1);
    assert.equal(protoKey.passedThreshold, false);
    assert.equal(protoKey.perExample[0].hallucinated, true);
  });
});

describe('AdminService.getEvaluations & initDatabase', () => {
  test('getEvaluations returns [] when ai_evaluation_runs is empty (never fake 2026-09-20 fixtures)', async () => {
    const prisma = new FakeEvaluationPrisma();
    const adminService = new AdminService(prisma as any);

    const runs = await adminService.getEvaluations();
    assert.deepEqual(runs, []);
  });

  test('getEvaluations returns [] gracefully if reading ai_evaluation_runs fails', async () => {
    const prisma = new FakeEvaluationPrisma();
    prisma.throwOnEvaluationsRead = true;
    const adminService = new AdminService(prisma as any);

    const runs = await adminService.getEvaluations();
    assert.deepEqual(runs, []);
  });

  test('getEvaluations falls back gracefully when created_at is an invalid timestamp', async () => {
    const prisma = new FakeEvaluationPrisma([], [
      {
        id: 'eval-bad-date',
        model_id: BUILTIN_RULE_PARSER_ID,
        dataset_name: 'luxembourg-core-text',
        total_examples: 6,
        exact_match_rate: 1,
        schema_valid_rate: 1,
        hallucination_rate: 0,
        avg_latency_ms: 12,
        passed_threshold: true,
        details_json: { modelDisplayName: 'Built-in Luxembourg Document Parser' },
        created_at: 'not-a-valid-date',
      },
    ]);
    const adminService = new AdminService(prisma as any);

    const runs = await adminService.getEvaluations();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, 'eval-bad-date');
    assert.match(runs[0].evaluationDate, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('initDatabase checks to_regclass(public.ai_evaluation_runs) before creating table', async () => {
    const prismaExisting = new FakeEvaluationPrisma();
    const serviceExisting = new AdminService(prismaExisting as any);
    await serviceExisting.initDatabase();
    assert.equal(
      prismaExisting.executed.some((e) => e.sql.includes('CREATE TABLE IF NOT EXISTS ai_evaluation_runs')),
      false,
    );

    const prismaMissing = new FakeEvaluationPrisma();
    prismaMissing.hasEvaluationsTable = false;
    const serviceMissing = new AdminService(prismaMissing as any);
    await serviceMissing.initDatabase();
    assert.equal(
      prismaMissing.executed.some((e) => e.sql.includes('CREATE TABLE IF NOT EXISTS ai_evaluation_runs')),
      true,
    );
  });
});

describe('EvaluationRunnerService', () => {
  test('evaluates all 6 luxembourg-core-text fixtures on builtin-rule-parser, passes thresholds, and persists to ai_evaluation_runs', async () => {
    const prisma = new FakeEvaluationPrisma();
    const adminService = new AdminService(prisma as any);
    const runner = new EvaluationRunnerService(prisma as any, adminService, unconfiguredOcr);

    const result = await runner.runGoldenEvaluation(
      { modelId: BUILTIN_RULE_PARSER_ID, datasetName: 'luxembourg-core-text' },
      'admin-1',
      'admin@luxtax.local',
    );

    assert.equal(result.modelId, BUILTIN_RULE_PARSER_ID);
    assert.equal(result.datasetName, 'luxembourg-core-text');
    assert.equal(result.totalExamples, 6);
    assert.equal(result.exactMatchRate, 1);
    assert.equal(result.schemaValidRate, 1);
    assert.equal(result.hallucinationRate, 0);
    assert.equal(result.passedThreshold, true);
    assert.ok(result.avgLatencyMs >= 0);
    assert.match(result.evaluationDate, /^\d{4}-\d{2}-\d{2}$/);

    const inserts = prisma.executed.filter((e) => e.sql.includes('INSERT INTO ai_evaluation_runs'));
    assert.equal(inserts.length, 1);
    assert.equal(prisma.auditCreates.length, 1);

    const listed = await adminService.getEvaluations();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, result.id);
    assert.equal(listed[0].exactMatchRate, 1);
    assert.equal(listed[0].passedThreshold, true);
  });

  test('detects hallucinations when an HTTP model invents an extra unprinted field on a salary certificate', async () => {
    const prevKey = process.env.MODEL_KEY_ENCRYPTION_KEY;
    process.env.MODEL_KEY_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    try {
      const sealedKey = encryptModelApiKey('sk-eval-secret-key', TEST_ENCRYPTION_KEY);
      const prisma = new FakeEvaluationPrisma([
        makeCustomModelRow({ id: 'mdl-hallucinator', api_key: sealedKey }),
      ]);
      const adminService = new AdminService(prisma as any);

      const seenRequests: AiInferenceRequest[] = [];
      const stubInvoker = async (request: AiInferenceRequest): Promise<string | null> => {
        seenRequests.push(request);
        if (request.prompt.includes('certificat-remuneration-golden.txt')) {
          return JSON.stringify({
            documentType: 'SALARY_CERTIFICATE',
            confidence: 0.95,
            snippet: '101. Remuneration brute: 76 800,00 EUR',
            fields: [
              { name: 'grossSalary', value: '76800.00', confidence: 0.95, snippet: '101' },
              { name: 'socialSecurity', value: '9000.00', confidence: 0.95, snippet: '103' },
              { name: 'withholdingTax', value: '13950.00', confidence: 0.95, snippet: '105' },
              { name: 'mortgageInterest', value: '3500.00', confidence: 0.95, snippet: '141' },
              { name: 'magicBonus', value: '1000.00', confidence: 0.9, snippet: 'invented' },
              { name: 'donationAmount', value: '500.00', confidence: 0.9, snippet: 'invented' },
            ],
          });
        }
        if (request.prompt.includes('creche-golden.txt')) {
          return JSON.stringify({
            documentType: 'CHILDCARE_INVOICE',
            confidence: 0.95,
            snippet: '450.00 EUR',
            fields: [{ name: 'childcareExpense', value: '450.00', confidence: 0.95, snippet: '450.00' }],
          });
        }
        if (request.prompt.includes('don-croix-rouge-golden.txt')) {
          return JSON.stringify({
            documentType: 'DONATION_CERTIFICATE',
            confidence: 0.95,
            snippet: '250.00 EUR',
            fields: [{ name: 'donationAmount', value: '250.00', confidence: 0.95, snippet: '250.00' }],
          });
        }
        if (request.prompt.includes('dentiste-golden.txt')) {
          return JSON.stringify({
            documentType: 'MEDICAL_INVOICE',
            confidence: 0.95,
            snippet: '280.00 EUR',
            fields: [{ name: 'medicalExpense', value: '280.00', confidence: 0.95, snippet: '280.00' }],
          });
        }
        if (request.prompt.includes('interets-debiteurs-golden.txt')) {
          return JSON.stringify({
            documentType: 'MORTGAGE_CERTIFICATE',
            confidence: 0.95,
            snippet: '4200.00 EUR',
            fields: [{ name: 'mortgageInterest', value: '4200.00', confidence: 0.95, snippet: '4200.00' }],
          });
        }
        return JSON.stringify({
          documentType: 'FREELANCE_INVOICE',
          confidence: 0.95,
          snippet: '6400.00 EUR',
          fields: [{ name: 'freelanceRevenue', value: '6400.00', confidence: 0.95, snippet: '6400.00' }],
        });
      };

      const runner = new EvaluationRunnerService(
        prisma as any,
        adminService,
        unconfiguredOcr,
        stubInvoker,
      );

      const result = await runner.runGoldenEvaluation(
        { modelId: 'mdl-hallucinator', datasetName: 'luxembourg-core-text' },
        'admin-1',
        'admin@luxtax.local',
      );

      assert.equal(seenRequests.length, 6);
      // M2: decrypted key passed to modelInvoker, never stored in DB or audit
      assert.equal(seenRequests[0].model.decryptedApiKey, 'sk-eval-secret-key');
      const serializedDetails = JSON.stringify(prisma.evaluationRows[0].details_json);
      const serializedAudit = JSON.stringify(prisma.auditCreates[0]);
      assert.equal(serializedDetails.includes('sk-eval-secret-key'), false);
      assert.equal(serializedAudit.includes('sk-eval-secret-key'), false);

      assert.equal(result.totalExamples, 6);
      assert.ok(result.hallucinationRate > 0, `expected hallucinationRate > 0, got ${result.hallucinationRate}`);
      assert.equal(result.passedThreshold, false);
    } finally {
      if (prevKey === undefined) delete process.env.MODEL_KEY_ENCRYPTION_KEY;
      else process.env.MODEL_KEY_ENCRYPTION_KEY = prevKey;
    }
  });

  test('flags a mismatched numeric amount as hallucinated and fails threshold', async () => {
    const prisma = new FakeEvaluationPrisma([makeCustomModelRow({ id: 'mdl-wrong-num' })]);
    const adminService = new AdminService(prisma as any);
    const stubInvoker = async (request: AiInferenceRequest): Promise<string | null> => {
      if (request.prompt.includes('creche-golden.txt')) {
        return JSON.stringify({
          documentType: 'CHILDCARE_INVOICE',
          confidence: 0.95,
          snippet: '450.00 EUR',
          fields: [{ name: 'childcareExpense', value: '999.00', confidence: 0.95, snippet: '999.00' }],
        });
      }
      return JSON.stringify({
        documentType: 'UNKNOWN',
        confidence: 0.5,
        snippet: '',
        fields: [],
      });
    };

    const runner = new EvaluationRunnerService(
      prisma as any,
      adminService,
      unconfiguredOcr,
      stubInvoker,
    );
    const result = await runner.runGoldenEvaluation(
      { modelId: 'mdl-wrong-num', datasetName: 'luxembourg-core-text' },
      'admin-1',
    );

    assert.ok(result.hallucinationRate > 0);
    assert.equal(result.passedThreshold, false);
  });

  test('M3 & status guard: rejects DISABLED or PUBLIC-only models with BadRequestException before invoking modelInvoker', async () => {
    const prisma = new FakeEvaluationPrisma([
      makeCustomModelRow({ id: 'mdl-disabled', status: 'DISABLED', permitted_data_class: 'SYNTHETIC' }),
      makeCustomModelRow({ id: 'mdl-public-only', status: 'ACTIVE', permitted_data_class: 'PUBLIC' }),
    ]);
    const adminService = new AdminService(prisma as any);

    let invokerCalls = 0;
    const stubInvoker = async () => {
      invokerCalls += 1;
      return null;
    };

    const runner = new EvaluationRunnerService(
      prisma as any,
      adminService,
      unconfiguredOcr,
      stubInvoker,
    );

    await assert.rejects(
      () => runner.runGoldenEvaluation({ modelId: 'mdl-disabled', datasetName: 'luxembourg-core-text' }, 'admin-1'),
      (err: unknown) => err instanceof BadRequestException,
    );

    await assert.rejects(
      () => runner.runGoldenEvaluation({ modelId: 'mdl-public-only', datasetName: 'luxembourg-core-text' }, 'admin-1'),
      (err: unknown) => err instanceof BadRequestException && /PUBLIC|SYNTHETIC/i.test((err as Error).message),
    );

    await assert.rejects(
      () => runner.runGoldenEvaluation({ modelId: 'mdl-missing', datasetName: 'luxembourg-core-text' }, 'admin-1'),
      (err: unknown) => err instanceof NotFoundException,
    );

    assert.equal(invokerCalls, 0);
  });

  test('rejects dataset/capability mismatch cleanly with BadRequestException', async () => {
    const prisma = new FakeEvaluationPrisma([
      makeCustomModelRow({ id: 'mdl-vision-only', capabilities: JSON.stringify(['VISION']) }),
    ]);
    const adminService = new AdminService(prisma as any);
    const runner = new EvaluationRunnerService(prisma as any, adminService, unconfiguredOcr);

    await assert.rejects(
      () => runner.runGoldenEvaluation({ modelId: BUILTIN_RULE_PARSER_ID, datasetName: 'luxembourg-core-vision' }, 'admin-1'),
      (err: unknown) => err instanceof BadRequestException,
    );

    await assert.rejects(
      () => runner.runGoldenEvaluation({ modelId: 'mdl-vision-only', datasetName: 'luxembourg-core-text' }, 'admin-1'),
      (err: unknown) => err instanceof BadRequestException,
    );
  });

  test('evaluates luxembourg-core-vision on an ACTIVE VISION HTTP model with receipt-remuneration-2025.png', async () => {
    const prisma = new FakeEvaluationPrisma([
      makeCustomModelRow({
        id: 'mdl-vision-eval',
        capabilities: JSON.stringify(['TEXT', 'VISION']),
        permitted_data_class: 'CUSTOMER_DOCUMENT',
      }),
    ]);
    const adminService = new AdminService(prisma as any);

    let capturedImagesCount = 0;
    const stubInvoker = async (request: AiInferenceRequest): Promise<string | null> => {
      capturedImagesCount = request.images?.length ?? 0;
      return JSON.stringify({
        documentType: 'SALARY_CERTIFICATE',
        confidence: 0.96,
        snippet: '101. Remuneration brute 76800.00 EUR',
        fields: [
          { name: 'grossSalary', value: '76800.00', confidence: 0.96, snippet: '101' },
          { name: 'socialSecurity', value: '9000.00', confidence: 0.96, snippet: '103' },
          { name: 'withholdingTax', value: '13950.00', confidence: 0.96, snippet: '105' },
          { name: 'mortgageInterest', value: '3500.00', confidence: 0.95, snippet: '141' },
        ],
      });
    };

    const runner = new EvaluationRunnerService(
      prisma as any,
      adminService,
      unconfiguredOcr,
      stubInvoker,
    );

    const result = await runner.runGoldenEvaluation(
      { modelId: 'mdl-vision-eval', datasetName: 'luxembourg-core-vision' },
      'admin-1',
    );

    assert.equal(capturedImagesCount, 1);
    assert.equal(result.datasetName, 'luxembourg-core-vision');
    assert.equal(result.totalExamples, 1);
    assert.equal(result.exactMatchRate, 1);
    assert.equal(result.schemaValidRate, 1);
    assert.equal(result.hallucinationRate, 0);
    assert.equal(result.passedThreshold, true);
  });

  test('evaluates luxembourg-core-vision via OcrEngine when modelId is builtin-tesseract-ocr', async () => {
    const prevTesseract = process.env.OCR_TESSERACT_PATH;
    // Point OCR_TESSERACT_PATH to an existing file so getBuiltInEngines() marks builtin-tesseract-ocr ACTIVE
    process.env.OCR_TESSERACT_PATH = __filename;
    try {
      const prisma = new FakeEvaluationPrisma();
      const adminService = new AdminService(prisma as any);
      const stubOcr: OcrEngine = {
        name: 'stub-tesseract',
        recognize: async () => ({
          status: 'TEXT',
          engine: 'stub-tesseract',
          reason: null,
          text: [
            'CERTIFICAT DE REMUNERATION 2025',
            '101. Remuneration brute 76800.00 EUR',
            '103. Cotisations sociales 9000.00 EUR',
            '195. Retenue d impot 13950.00 EUR',
            '141. Interets debiteurs 3500.00 EUR',
          ].join('\n'),
        }),
      };

      const runner = new EvaluationRunnerService(prisma as any, adminService, stubOcr);
      const result = await runner.runGoldenEvaluation(
        { modelId: BUILTIN_TESSERACT_OCR_ID, datasetName: 'luxembourg-core-vision' },
        'admin-1',
      );

      assert.equal(result.modelId, BUILTIN_TESSERACT_OCR_ID);
      assert.equal(result.exactMatchRate, 1);
      assert.equal(result.schemaValidRate, 1);
      assert.equal(result.hallucinationRate, 0);
      assert.equal(result.passedThreshold, true);
    } finally {
      if (prevTesseract === undefined) delete process.env.OCR_TESSERACT_PATH;
      else process.env.OCR_TESSERACT_PATH = prevTesseract;
    }
  });

  test('falls back to deterministic in-memory PNG when fixturePaths point to a non-existent directory', async () => {
    const prisma = new FakeEvaluationPrisma([
      makeCustomModelRow({
        id: 'mdl-vision-fallback',
        capabilities: JSON.stringify(['VISION']),
        permitted_data_class: 'SYNTHETIC',
      }),
    ]);
    const adminService = new AdminService(prisma as any);

    let capturedBuffer: Buffer | undefined;
    const stubInvoker = async (request: AiInferenceRequest): Promise<string | null> => {
      capturedBuffer = request.images?.[0]?.data;
      return JSON.stringify({
        documentType: 'SALARY_CERTIFICATE',
        confidence: 0.96,
        snippet: '101. Remuneration brute 76800.00 EUR',
        fields: [
          { name: 'grossSalary', value: '76800.00', confidence: 0.96, snippet: '101' },
          { name: 'socialSecurity', value: '9000.00', confidence: 0.96, snippet: '103' },
          { name: 'mortgageInterest', value: '3500.00', confidence: 0.95, snippet: '141' },
        ],
      });
    };

    const runner = new EvaluationRunnerService(
      prisma as any,
      adminService,
      unconfiguredOcr,
      stubInvoker,
      ['/non-existent-fixtures-dir-only'],
    );

    const result = await runner.runGoldenEvaluation(
      { modelId: 'mdl-vision-fallback', datasetName: 'luxembourg-core-vision' },
      'admin-1',
    );

    assert.ok(capturedBuffer && Buffer.isBuffer(capturedBuffer), 'expected PNG buffer passed to modelInvoker');
    assert.deepEqual(
      [...capturedBuffer.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      'fallback image must be a valid PNG header',
    );
    assert.ok(
      capturedBuffer.length < 4096,
      `expected compact in-memory fallback PNG when fixturePaths do not exist, got ${capturedBuffer.length} bytes`,
    );
    assert.equal(result.datasetName, 'luxembourg-core-vision');
    assert.equal(result.exactMatchRate, 1);
    assert.equal(result.passedThreshold, true);
  });
});
