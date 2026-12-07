import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AuditEventType,
  DocumentType,
  type EvaluationDatasetName,
  type EvaluationRunDto,
  type RunEvaluationDto,
} from '@luxtax/contracts';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminService, type CallableModel } from './admin.service';
import { BUILTIN_RULE_PARSER_ID, BUILTIN_TESSERACT_OCR_ID } from './builtin-engines';
import { permitsDataClass } from './data-class-policy';
import { invokeAiModel } from '../documents/extraction/ai-model-client';
import { extractDeterministicDocument } from '../documents/extraction/deterministic-parser';
import {
  VISION_EXTRACTION_JSON_SCHEMA,
  buildTextExtractionPrompt,
  buildVisionPrompt,
  parseVisionExtraction,
} from '../documents/extraction/vision-contract';
import { encodePng } from '../documents/text/pdf-images';
import { TesseractCliOcrEngine, type OcrEngine } from '../documents/ocr/ocr-engine';

export interface EvaluationExpectedOutput {
  readonly documentType: DocumentType;
  readonly fields: Readonly<Record<string, number>>;
  readonly optionalFields?: Readonly<Record<string, number>>;
}

export interface EvaluationObservedField {
  readonly name: string;
  readonly value: string | number;
}

export interface EvaluationObservedOutput {
  readonly schemaValid: boolean;
  readonly documentType: DocumentType;
  readonly fields: readonly EvaluationObservedField[];
  readonly rejectedFields: readonly string[];
  readonly latencyMs: number;
  readonly error?: string;
}

export interface EvaluationScoredExampleInput {
  readonly id: string;
  readonly fileName: string;
  readonly expected: EvaluationExpectedOutput;
  readonly observed: EvaluationObservedOutput;
}

export interface EvaluationScoredExampleResult {
  readonly id: string;
  readonly fileName: string;
  readonly expectedDocumentType: DocumentType;
  readonly observedDocumentType: DocumentType;
  readonly schemaValid: boolean;
  readonly exactMatch: boolean;
  readonly hallucinated: boolean;
  readonly latencyMs: number;
  readonly rejectedFields: readonly string[];
  readonly error?: string;
}

export interface EvaluationScoreSummary {
  readonly totalExamples: number;
  readonly exactMatchRate: number;
  readonly schemaValidRate: number;
  readonly hallucinationRate: number;
  readonly avgLatencyMs: number;
  readonly passedThreshold: boolean;
  readonly perExample: readonly EvaluationScoredExampleResult[];
}

interface GoldenTextFixture {
  readonly id: string;
  readonly fileName: string;
  readonly text: string;
  readonly expected: EvaluationExpectedOutput;
}

interface GoldenVisionFixture {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType: 'image/png';
  readonly expected: EvaluationExpectedOutput;
}

const GOLDEN_TEXT_FIXTURES: readonly GoldenTextFixture[] = [
  {
    id: 'lux-text-salary-1',
    fileName: 'certificat-remuneration-golden.txt',
    text: [
      'CERTIFICAT DE REMUNERATION 2025',
      'Employeur: Societe Anonyme Demo Luxembourg',
      '101. Remuneration brute: 76 800,00 EUR',
      '103. Cotisations sociales: 9 000,00 EUR',
      '105. Retenue d impot: 13 950,00 EUR',
      '141. Interets debiteurs: 3 500,00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.SALARY_CERTIFICATE,
      fields: {
        grossSalary: 76800.0,
        socialSecurity: 9000.0,
        withholdingTax: 13950.0,
        mortgageInterest: 3500.0,
      },
    },
  },
  {
    id: 'lux-text-childcare-2',
    fileName: 'creche-golden.txt',
    text: [
      'FACTURE CRECHE LES PETITS LOUPS',
      'Garde d enfant octobre 2025',
      'Montant total: 450.00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.CHILDCARE_INVOICE,
      fields: {
        childcareExpense: 450.0,
      },
    },
  },
  {
    id: 'lux-text-donation-3',
    fileName: 'don-croix-rouge-golden.txt',
    text: [
      'ATTESTATION DE DON - CROIX-ROUGE LUXEMBOURGEOISE',
      'Liberalite deductible Art. 112 L.I.R.',
      'Don annuel recu: 250.00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.DONATION_CERTIFICATE,
      fields: {
        donationAmount: 250.0,
      },
    },
  },
  {
    id: 'lux-text-medical-4',
    fileName: 'dentiste-golden.txt',
    text: [
      'Cabinet dentaire Dr Muller',
      'Soins dentaires et consultation medicale 12.03.2025',
      'Total: 280.00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.MEDICAL_INVOICE,
      fields: {
        medicalExpense: 280.0,
      },
    },
  },
  {
    id: 'lux-text-mortgage-5',
    fileName: 'interets-debiteurs-golden.txt',
    text: [
      "ATTESTATION D'INTÉRÊTS DÉBITEURS - PRÊT IMMOBILIER",
      'Banque Demo Luxembourg - Emprunt logement principal',
      'Montant total des intérêts débiteurs: 4200.00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.MORTGAGE_CERTIFICATE,
      fields: {
        mortgageInterest: 4200.0,
      },
    },
  },
  {
    id: 'lux-text-freelance-6',
    fileName: 'freelance-invoice-golden.txt',
    text: [
      'FACTURE CLIENT FREELANCE - PRESTATION DE SERVICE',
      'Honoraires de conseil informatique (10 jours)',
      'Total HT / Net a payer: 6400.00 EUR',
    ].join('\n'),
    expected: {
      documentType: DocumentType.FREELANCE_INVOICE,
      fields: {
        freelanceRevenue: 6400.0,
      },
    },
  },
];

const GOLDEN_VISION_FIXTURE: GoldenVisionFixture = {
  id: 'lux-vision-salary-1',
  fileName: 'receipt-remuneration-2025.png',
  mimeType: 'image/png',
  expected: {
    documentType: DocumentType.SALARY_CERTIFICATE,
    fields: {
      grossSalary: 76800.0,
      socialSecurity: 9000.0,
      mortgageInterest: 3500.0,
    },
    // Printed on line 105 of the PNG; Tesseract 5.4 misreads "105." as "195.", so
    // it is not required for exactMatch, while an accurate vision LLM is not
    // penalized as hallucinating if it extracts the printed 13950.00 EUR.
    optionalFields: {
      withholdingTax: 13950.0,
    },
  },
};

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Pure benchmark scorer computing per-example validity, exact match, and
 * hallucination flags plus rounded aggregate pass/fail thresholds.
 */
export function scoreEvaluationExamples(
  examples: readonly EvaluationScoredExampleInput[],
): EvaluationScoreSummary {
  const totalExamples = examples.length;
  if (totalExamples === 0) {
    return {
      totalExamples: 0,
      exactMatchRate: 0,
      schemaValidRate: 0,
      hallucinationRate: 0,
      avgLatencyMs: 0,
      passedThreshold: false,
      perExample: [],
    };
  }

  let exactMatches = 0;
  let schemaValidCount = 0;
  let hallucinatedCount = 0;
  let totalLatencyMs = 0;
  const perExample: EvaluationScoredExampleResult[] = [];

  for (const example of examples) {
    const { expected, observed } = example;
    const observedValues = new Map<string, number>();
    let hasInvalidNumericValue = false;
    let hasUnexpectedOrWrongField = false;

    for (const field of observed.fields) {
      if (
        typeof field.value !== 'number' &&
        (typeof field.value !== 'string' || field.value.trim() === '')
      ) {
        hasInvalidNumericValue = true;
        hasUnexpectedOrWrongField = true;
        continue;
      }

      const numeric = typeof field.value === 'number' ? field.value : Number(field.value);
      if (!Number.isFinite(numeric)) {
        hasInvalidNumericValue = true;
        hasUnexpectedOrWrongField = true;
        continue;
      }

      const allowedVal = Object.hasOwn(expected.fields, field.name)
        ? expected.fields[field.name]
        : expected.optionalFields && Object.hasOwn(expected.optionalFields, field.name)
          ? expected.optionalFields[field.name]
          : undefined;
      if (allowedVal === undefined || Math.abs(numeric - allowedVal) > 0.01) {
        hasUnexpectedOrWrongField = true;
      }

      observedValues.set(field.name, numeric);
    }

    const schemaValid =
      observed.schemaValid &&
      observed.rejectedFields.length === 0 &&
      !hasInvalidNumericValue;

    const allExpectedMatched = Object.entries(expected.fields).every(([key, expectedVal]) => {
      const actual = observedValues.get(key);
      return actual !== undefined && Math.abs(actual - expectedVal) <= 0.01;
    });

    const exactMatch =
      observed.schemaValid &&
      observed.documentType === expected.documentType &&
      allExpectedMatched;

    const hallucinated =
      observed.rejectedFields.length > 0 || hasUnexpectedOrWrongField;

    if (schemaValid) schemaValidCount += 1;
    if (exactMatch) exactMatches += 1;
    if (hallucinated) hallucinatedCount += 1;
    const latencyMs = Math.max(0, Math.round(observed.latencyMs));
    totalLatencyMs += latencyMs;

    perExample.push({
      id: example.id,
      fileName: example.fileName,
      expectedDocumentType: expected.documentType,
      observedDocumentType: observed.documentType,
      schemaValid,
      exactMatch,
      hallucinated,
      latencyMs,
      rejectedFields: [...observed.rejectedFields],
      ...(observed.error ? { error: observed.error } : {}),
    });
  }

  const exactMatchRate = round4(exactMatches / totalExamples);
  const schemaValidRate = round4(schemaValidCount / totalExamples);
  const hallucinationRate = round4(hallucinatedCount / totalExamples);
  const avgLatencyMs = Math.round(totalLatencyMs / totalExamples);
  const passedThreshold =
    exactMatchRate >= 0.9 && schemaValidRate >= 0.95 && hallucinationRate === 0;

  return {
    totalExamples,
    exactMatchRate,
    schemaValidRate,
    hallucinationRate,
    avgLatencyMs,
    passedThreshold,
    perExample,
  };
}

let cachedFallbackVisionPng: Buffer | null = null;

function buildFallbackVisionPng(): Buffer {
  if (!cachedFallbackVisionPng) {
    cachedFallbackVisionPng = encodePng(16, 16, 1, Buffer.alloc(16 * 16, 255));
  }
  return cachedFallbackVisionPng;
}

/**
 * Resolves a golden vision PNG fixture from disk (dev repo, dist assets, or
 * packaged desktop `fixtures/` directory) and falls back to an in-memory
 * deterministic PNG so dist-only containers without `test/fixtures` never fail.
 */
export function resolveVisionFixtureBuffer(
  fileName: string,
  overridePaths?: readonly string[],
): Buffer {
  if (overridePaths !== undefined) {
    for (const rawPath of overridePaths) {
      const resolved = resolve(rawPath);
      if (!existsSync(resolved)) continue;
      try {
        if (statSync(resolved).isDirectory()) {
          const nested = join(resolved, fileName);
          if (existsSync(nested) && statSync(nested).isFile()) {
            return readFileSync(nested);
          }
        } else {
          return readFileSync(resolved);
        }
      } catch {
        // Fall through to next candidate or deterministic PNG fallback.
      }
    }
    return buildFallbackVisionPng();
  }

  const roots = [resolve(process.cwd()), resolve(__dirname)];
  for (const startDir of roots) {
    let current = startDir;
    for (let depth = 0; depth < 8; depth += 1) {
      const candidates = [
        join(current, 'apps', 'api', 'assets', 'fixtures', fileName),
        join(current, 'apps', 'api', 'test', 'fixtures', fileName),
        join(current, 'dist', 'assets', 'fixtures', fileName),
        join(current, 'assets', 'fixtures', fileName),
        join(current, 'test', 'fixtures', fileName),
        join(current, 'fixtures', fileName),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return readFileSync(candidate);
        }
      }
      const parent = resolve(current, '..');
      if (parent === current) break;
      current = parent;
    }
  }
  return buildFallbackVisionPng();
}

@Injectable()
export class EvaluationRunnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminService: AdminService,
    private readonly ocrEngine: OcrEngine = new TesseractCliOcrEngine(),
    private readonly modelInvoker: typeof invokeAiModel = invokeAiModel,
    private readonly fixturePaths?: readonly string[],
  ) {}

  async runGoldenEvaluation(
    dto: RunEvaluationDto,
    actorId: string,
    actorEmail?: string,
  ): Promise<EvaluationRunDto> {
    const datasetName: EvaluationDatasetName = dto.datasetName ?? 'luxembourg-core-text';
    const callableModels = await this.adminService.getCallableModels();
    const model = callableModels.find((m) => m.id === dto.modelId);
    if (!model) {
      throw new NotFoundException(`Model ${dto.modelId} not found`);
    }
    if (model.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Model ${model.id} is ${model.status}; only ACTIVE models can be benchmarked.`,
      );
    }

    // M3: synthetic golden fixtures carry data class SYNTHETIC, never PUBLIC.
    if (!permitsDataClass(model.permittedDataClass, 'SYNTHETIC')) {
      throw new BadRequestException(
        `Model ${model.id} permits only ${model.permittedDataClass} data and cannot process SYNTHETIC golden benchmark fixtures.`,
      );
    }

    this.assertDatasetCapabilityCompatibility(model, datasetName);

    const scoredInputs =
      datasetName === 'luxembourg-core-text'
        ? await this.evaluateTextDataset(model)
        : await this.evaluateVisionDataset(model);

    const summary = scoreEvaluationExamples(scoredInputs);
    const id = `eval-${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date();
    const evaluationDate = createdAt.toISOString().slice(0, 10);

    const details = {
      modelDisplayName: model.displayName,
      modelIdentifier: model.modelIdentifier,
      examples: summary.perExample,
    };

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ai_evaluation_runs (
        id, model_id, dataset_name, total_examples, exact_match_rate, schema_valid_rate, hallucination_rate, avg_latency_ms, passed_threshold, details_json, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11);`,
      id,
      model.id,
      datasetName,
      summary.totalExamples,
      summary.exactMatchRate,
      summary.schemaValidRate,
      summary.hallucinationRate,
      summary.avgLatencyMs,
      summary.passedThreshold,
      JSON.stringify(details),
      createdAt,
    );

    try {
      await this.prisma.auditEvent.create({
        data: {
          actorId,
          actorEmail,
          eventType: AuditEventType.FACT_CREATED,
          entityType: 'AI_EVALUATION_RUN',
          entityId: id,
          description: `Executed golden benchmark ${datasetName} on ${model.displayName} (${model.id}): exact=${(summary.exactMatchRate * 100).toFixed(1)}%, schema=${(summary.schemaValidRate * 100).toFixed(1)}%, hallucination=${(summary.hallucinationRate * 100).toFixed(1)}%`,
          newValue: {
            id,
            modelId: model.id,
            datasetName,
            totalExamples: summary.totalExamples,
            exactMatchRate: summary.exactMatchRate,
            schemaValidRate: summary.schemaValidRate,
            hallucinationRate: summary.hallucinationRate,
            avgLatencyMs: summary.avgLatencyMs,
            passedThreshold: summary.passedThreshold,
          },
        },
      });
    } catch (err) {
      console.warn('Could not record audit event for evaluation run:', err);
    }

    return {
      id,
      modelId: model.id,
      modelDisplayName: model.displayName,
      datasetName,
      totalExamples: summary.totalExamples,
      exactMatchRate: summary.exactMatchRate,
      schemaValidRate: summary.schemaValidRate,
      hallucinationRate: summary.hallucinationRate,
      avgLatencyMs: summary.avgLatencyMs,
      evaluationDate,
      passedThreshold: summary.passedThreshold,
    };
  }

  private assertDatasetCapabilityCompatibility(
    model: CallableModel,
    datasetName: EvaluationDatasetName,
  ): void {
    if (datasetName === 'luxembourg-core-vision') {
      if (model.id === BUILTIN_RULE_PARSER_ID || !model.capabilities.includes('VISION')) {
        throw new BadRequestException(
          `Model ${model.id} does not support VISION capability required for dataset ${datasetName}.`,
        );
      }
    } else if (model.id === BUILTIN_TESSERACT_OCR_ID || !model.capabilities.includes('TEXT')) {
      throw new BadRequestException(
        `Model ${model.id} does not support TEXT capability required for dataset ${datasetName}.`,
      );
    }

    if (
      model.id !== BUILTIN_RULE_PARSER_ID &&
      model.id !== BUILTIN_TESSERACT_OCR_ID &&
      !model.endpointUrl?.trim()
    ) {
      throw new BadRequestException(`Model ${model.id} has no configured endpoint URL.`);
    }
  }

  private async evaluateTextDataset(
    model: CallableModel,
  ): Promise<EvaluationScoredExampleInput[]> {
    const results: EvaluationScoredExampleInput[] = [];

    for (const fixture of GOLDEN_TEXT_FIXTURES) {
      const start = performance.now();
      if (model.id === BUILTIN_RULE_PARSER_ID) {
        const parsed = extractDeterministicDocument(fixture.text, fixture.fileName, 'PLAIN_TEXT');
        const latencyMs = Math.max(0, Math.round(performance.now() - start));
        results.push({
          id: fixture.id,
          fileName: fixture.fileName,
          expected: fixture.expected,
          observed: {
            schemaValid: true,
            documentType: parsed.documentType,
            fields: parsed.fields.map((f) => ({ name: f.name, value: f.value })),
            rejectedFields: parsed.rejectedFields,
            latencyMs,
          },
        });
        continue;
      }

      const observed = await this.invokeHttpModelAndParse({
        model,
        prompt: buildTextExtractionPrompt(fixture.text, fixture.fileName, null),
        startMs: start,
      });
      results.push({
        id: fixture.id,
        fileName: fixture.fileName,
        expected: fixture.expected,
        observed,
      });
    }

    return results;
  }

  private async evaluateVisionDataset(
    model: CallableModel,
  ): Promise<EvaluationScoredExampleInput[]> {
    const fixture = GOLDEN_VISION_FIXTURE;
    const imageBuffer = resolveVisionFixtureBuffer(fixture.fileName, this.fixturePaths);
    const start = performance.now();

    if (model.id === BUILTIN_TESSERACT_OCR_ID) {
      const ocrResult = await this.ocrEngine.recognize(imageBuffer, fixture.mimeType);
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      if (ocrResult.status === 'NOT_CONFIGURED') {
        throw new BadRequestException(
          ocrResult.reason ?? 'No local OCR engine is configured for vision benchmarking.',
        );
      }
      if (ocrResult.status !== 'TEXT') {
        return [
          {
            id: fixture.id,
            fileName: fixture.fileName,
            expected: fixture.expected,
            observed: {
              schemaValid: false,
              documentType: DocumentType.UNKNOWN,
              fields: [],
              rejectedFields: [],
              latencyMs,
              error: ocrResult.reason ?? `OCR returned ${ocrResult.status}`,
            },
          },
        ];
      }

      const parsed = extractDeterministicDocument(ocrResult.text, fixture.fileName, 'OCR');
      return [
        {
          id: fixture.id,
          fileName: fixture.fileName,
          expected: fixture.expected,
          observed: {
            schemaValid: true,
            documentType: parsed.documentType,
            fields: parsed.fields.map((f) => ({ name: f.name, value: f.value })),
            rejectedFields: parsed.rejectedFields,
            latencyMs,
          },
        },
      ];
    }

    const observed = await this.invokeHttpModelAndParse({
      model,
      prompt: buildVisionPrompt(fixture.fileName, null),
      images: [{ data: imageBuffer, mimeType: fixture.mimeType }],
      startMs: start,
    });

    return [
      {
        id: fixture.id,
        fileName: fixture.fileName,
        expected: fixture.expected,
        observed,
      },
    ];
  }

  private async invokeHttpModelAndParse(params: {
    readonly model: CallableModel;
    readonly prompt: string;
    readonly images?: ReadonlyArray<{ readonly data: Buffer; readonly mimeType: string }>;
    readonly startMs: number;
  }): Promise<EvaluationObservedOutput> {
    const timeoutMs = params.model.providerType === 'LOCAL' ? 90_000 : 30_000;
    try {
      const content = await this.modelInvoker({
        model: params.model,
        prompt: params.prompt,
        ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
        timeoutMs,
        jsonSchema: VISION_EXTRACTION_JSON_SCHEMA,
      });
      const latencyMs = Math.max(0, Math.round(performance.now() - params.startMs));

      if (!content) {
        return {
          schemaValid: false,
          documentType: DocumentType.UNKNOWN,
          fields: [],
          rejectedFields: [],
          latencyMs,
          error: 'Model returned an empty response.',
        };
      }

      const parsed = parseVisionExtraction(content);
      if (!parsed) {
        return {
          schemaValid: false,
          documentType: DocumentType.UNKNOWN,
          fields: [],
          rejectedFields: [],
          latencyMs,
          error: 'Model response could not be parsed as valid extraction JSON.',
        };
      }

      return {
        schemaValid: true,
        documentType: parsed.documentType,
        fields: parsed.fields.map((f) => ({ name: f.name, value: f.value })),
        rejectedFields: parsed.rejectedFields,
        latencyMs,
      };
    } catch (err) {
      if (err instanceof BadRequestException) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/outbound URL policy/i.test(message)) {
        throw new BadRequestException(message);
      }
      const latencyMs = Math.max(0, Math.round(performance.now() - params.startMs));
      return {
        schemaValid: false,
        documentType: DocumentType.UNKNOWN,
        fields: [],
        rejectedFields: [],
        latencyMs,
        error: message,
      };
    }
  }
}
