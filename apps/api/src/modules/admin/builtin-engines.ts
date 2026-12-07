import type { ModelDefinitionDto, ModelRouteDto } from '@luxtax/contracts';
import { resolveTesseractPath } from '../documents/ocr/ocr-engine';

export const BUILTIN_RULE_PARSER_ID = 'builtin-rule-parser';
export const BUILTIN_TESSERACT_OCR_ID = 'builtin-tesseract-ocr';

export const LEGACY_PLACEHOLDER_MODEL_IDS: ReadonlySet<string> = new Set([
  'mdl-docling-v2',
  'mdl-paddle-v3',
  'mdl-qwen35-4b',
  'mdl-qwen3-vl-4b',
]);

/**
 * Returns the real in-process built-in engines shipped with the API.
 *
 * Unlike the retired catalog placeholders, each entry corresponds directly to an
 * execution backend inside this process (`local-rule-parser-v1` and `tesseract-cli`),
 * with live availability derived from `OCR_TESSERACT_PATH` when inspected.
 */
export function getBuiltInEngines(
  env: NodeJS.ProcessEnv = process.env,
): readonly ModelDefinitionDto[] {
  const resolved = resolveTesseractPath(env);

  return [
    {
      id: BUILTIN_RULE_PARSER_ID,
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
    },
    {
      id: BUILTIN_TESSERACT_OCR_ID,
      displayName: 'Local Tesseract OCR Engine',
      providerType: 'LOCAL',
      modelIdentifier: 'tesseract-cli',
      capabilities: ['VISION'],
      permittedDataClass: 'CUSTOMER_DOCUMENT',
      hostingRegion: 'EU_LOCAL',
      status: resolved.path ? 'ACTIVE' : 'DISABLED',
      healthy: Boolean(resolved.path),
      isCustom: false,
      runtimeKind: 'IN_PROCESS',
      statusDetail: resolved.path
        ? 'Local Tesseract OCR binary ready for scanned PDFs and receipt photos.'
        : (resolved.reason ?? 'Set OCR_TESSERACT_PATH to enable local OCR.'),
    },
  ];
}

export const DEFAULT_BUILT_IN_ROUTES: readonly ModelRouteDto[] = [
  {
    id: 'route-salary-cert',
    taskName: 'document.extract.salary_certificate',
    primaryModelId: BUILTIN_RULE_PARSER_ID,
    fallbackModelIds: [],
    promptVersion: 'salary-cert-v2.0',
    outputSchemaVersion: 'schema-salary-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-mortgage-interest',
    taskName: 'document.extract.mortgage_certificate',
    primaryModelId: BUILTIN_RULE_PARSER_ID,
    fallbackModelIds: [],
    promptVersion: 'mortgage-cert-v1.4',
    outputSchemaVersion: 'schema-mortgage-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-receipt-ocr',
    taskName: 'document.ocr.receipt_scan',
    primaryModelId: BUILTIN_TESSERACT_OCR_ID,
    fallbackModelIds: [BUILTIN_RULE_PARSER_ID],
    promptVersion: 'ocr-v1.0',
    outputSchemaVersion: 'schema-receipt-v1',
    timeoutMs: 15000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-missing-info',
    taskName: 'return.missing_information',
    primaryModelId: BUILTIN_RULE_PARSER_ID,
    fallbackModelIds: [],
    promptVersion: 'missing-info-v1.2',
    outputSchemaVersion: 'schema-tasks-v1',
    timeoutMs: 5000,
    maxDataClass: 'REDACTED_CUSTOMER',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-assessment-diff',
    taskName: 'assessment.compare_bulletin',
    primaryModelId: BUILTIN_RULE_PARSER_ID,
    fallbackModelIds: [],
    promptVersion: 'assessment-v1.0',
    outputSchemaVersion: 'schema-assessment-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-freelance-invoice',
    taskName: 'document.extract.freelance_invoice',
    primaryModelId: BUILTIN_RULE_PARSER_ID,
    fallbackModelIds: [],
    promptVersion: 'freelance-inv-v1.0',
    outputSchemaVersion: 'schema-freelance-v1',
    timeoutMs: 12000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-business-expense',
    taskName: 'document.extract.business_expense',
    primaryModelId: BUILTIN_TESSERACT_OCR_ID,
    fallbackModelIds: [BUILTIN_RULE_PARSER_ID],
    promptVersion: 'expense-v1.0',
    outputSchemaVersion: 'schema-expense-v1',
    timeoutMs: 12000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
];

/** Remaps a retired catalog placeholder ID to the matching real built-in engine. */
export function remapLegacyModelId(modelId: string, taskName: string): string {
  if (!LEGACY_PLACEHOLDER_MODEL_IDS.has(modelId)) {
    return modelId;
  }
  if (
    modelId === 'mdl-paddle-v3' ||
    modelId === 'mdl-qwen3-vl-4b' ||
    taskName === 'document.ocr.receipt_scan'
  ) {
    return BUILTIN_TESSERACT_OCR_ID;
  }
  return BUILTIN_RULE_PARSER_ID;
}

/**
 * Remaps fallback IDs, deduplicating in order and removing any entry that matches
 * the resolved primary model.
 */
export function remapLegacyFallbackIds(
  fallbackIds: readonly string[],
  primaryModelId: string,
  taskName?: string,
): readonly string[] {
  const seen = new Set<string>();
  const remapped: string[] = [];

  for (const id of fallbackIds) {
    const nextId = remapLegacyModelId(id, taskName ?? '');
    if (nextId === primaryModelId || seen.has(nextId)) {
      continue;
    }
    seen.add(nextId);
    remapped.push(nextId);
  }

  return remapped;
}

interface RawSqlClient {
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<any>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
}

interface StoredRouteRow {
  readonly id?: unknown;
  readonly task_name?: unknown;
  readonly primary_model_id?: unknown;
  readonly fallback_model_ids?: unknown;
}

function parseFallbackIds(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Idempotently rewrites persisted `custom_ai_routes` rows that still reference
 * retired placeholder IDs, leaving real model assignments (e.g. LM Studio or custom
 * endpoints) untouched.
 */
export async function migrateLegacyAiRoutes(prisma: RawSqlClient): Promise<number> {
  const rows = (await prisma.$queryRawUnsafe(
    'SELECT id, task_name, primary_model_id, fallback_model_ids FROM custom_ai_routes;',
  )) as StoredRouteRow[];

  let updatedCount = 0;
  for (const row of rows || []) {
    if (!row || typeof row.id !== 'string' || typeof row.primary_model_id !== 'string') {
      continue;
    }

    const fallbacks = parseFallbackIds(row.fallback_model_ids);
    const hasLegacy =
      LEGACY_PLACEHOLDER_MODEL_IDS.has(row.primary_model_id) ||
      fallbacks.some((id) => LEGACY_PLACEHOLDER_MODEL_IDS.has(id));
    if (!hasLegacy) {
      continue;
    }

    const taskName = typeof row.task_name === 'string' ? row.task_name : '';
    const nextPrimary = remapLegacyModelId(row.primary_model_id, taskName);
    const nextFallbacks = remapLegacyFallbackIds(fallbacks, nextPrimary, taskName);

    await prisma.$executeRawUnsafe(
      `UPDATE custom_ai_routes SET primary_model_id = $1, fallback_model_ids = $2::jsonb, updated_at = NOW() WHERE id = $3;`,
      nextPrimary,
      JSON.stringify(nextFallbacks),
      row.id,
    );
    updatedCount += 1;
  }

  return updatedCount;
}
