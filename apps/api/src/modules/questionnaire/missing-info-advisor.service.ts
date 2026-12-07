import { Injectable, Logger } from '@nestjs/common';
import { DocumentType, TaskType, type ModelRouteDto } from '@luxtax/contracts';
import { AdminService, type CallableModel } from '../admin/admin.service';
import { invokeAiModel } from '../documents/extraction/ai-model-client';
import { resolveExecutionChain } from '../documents/extraction/vision-contract';
import { resolveRouteTimeoutMs } from '../documents/receipt-ai-vision.service';

export interface RedactedReadinessInput {
  readonly taxYear: number;
  readonly taxClass: string;
  readonly residenceStatus: string;
  readonly maritalStatus: string;
  readonly householdMembersCount: number;
  readonly childrenCount: number;
  readonly flags: Readonly<Record<string, boolean>>;
  readonly confirmedCategories: readonly string[];
  readonly unconfirmedExtractedCount: number;
  readonly existingTaskTypes: readonly string[];
}

export interface AdvisoryTaskSuggestion {
  readonly taskType: TaskType;
  readonly title: string;
  readonly description: string;
  readonly relatedDocumentType?: DocumentType;
}

const MISSING_INFO_ROUTE_TASK = 'return.missing_information';
const ADVISORY_CACHE_TTL_MS = 10 * 60_000;
const ADVISORY_CACHE_MAX_ENTRIES = 200;
const MAX_ADVISORY_SUGGESTIONS = 3;
const MAX_TITLE_CHARS = 140;
const MAX_DESCRIPTION_CHARS = 400;

const VALID_TASK_TYPES = new Set<string>(Object.values(TaskType));
const VALID_DOCUMENT_TYPES = new Set<string>(Object.values(DocumentType));
const ENUM_TOKEN_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const FLAG_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export const MISSING_INFO_ADVISORY_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'luxtax_missing_info_advisory',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['suggestions'],
      properties: {
        suggestions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['taskType', 'title', 'description'],
            properties: {
              taskType: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              relatedDocumentType: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
  },
};

function sanitizeEnumToken(raw: unknown, fallback = 'UNKNOWN'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toUpperCase();
  return ENUM_TOKEN_PATTERN.test(trimmed) ? trimmed : fallback;
}

function sanitizeNonNegativeInt(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.trunc(num);
}

function sanitizeTokenList(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const token = item.trim().toUpperCase();
    if (!ENUM_TOKEN_PATTERN.test(token) || seen.has(token)) continue;
    seen.add(token);
    deduped.push(token);
  }
  return deduped;
}

/**
 * Builds an explicitly allowlisted, zero-PII structural summary for `return.missing_information`.
 * Taxpayer names, emails, employers, addresses, tax IDs, free-text notes, and euro figures are never included.
 */
export function buildRedactedReadinessSummary(
  input: RedactedReadinessInput,
): Record<string, unknown> {
  const sanitizedFlags: Record<string, boolean> = {};
  if (input.flags && typeof input.flags === 'object') {
    for (const [key, value] of Object.entries(input.flags)) {
      if (typeof value === 'boolean' && FLAG_KEY_PATTERN.test(key)) {
        sanitizedFlags[key] = value;
      }
    }
  }

  return {
    taxYear: Number.isFinite(input.taxYear) ? Math.trunc(input.taxYear) : 0,
    taxClass: sanitizeEnumToken(input.taxClass),
    residenceStatus: sanitizeEnumToken(input.residenceStatus),
    maritalStatus: sanitizeEnumToken(input.maritalStatus),
    householdMembersCount: sanitizeNonNegativeInt(input.householdMembersCount),
    childrenCount: sanitizeNonNegativeInt(input.childrenCount),
    flags: sanitizedFlags,
    confirmedCategories: sanitizeTokenList(input.confirmedCategories),
    unconfirmedExtractedCount: sanitizeNonNegativeInt(input.unconfirmedExtractedCount),
    existingTaskTypes: sanitizeTokenList(input.existingTaskTypes),
  };
}

function extractJsonObject(content: string): Record<string, unknown> | null {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed: unknown = JSON.parse(content.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cleanText(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return collapsed.slice(0, maxLength);
}

/**
 * Parses and validates advisory task suggestions returned by a `return.missing_information` model.
 */
export function parseAdvisorySuggestions(
  content: string,
  existingTaskTypes: ReadonlySet<string>,
): readonly AdvisoryTaskSuggestion[] {
  const json = extractJsonObject(content);
  if (!json || !Array.isArray(json.suggestions)) return [];

  const seenTypes = new Set<string>(existingTaskTypes);
  const suggestions: AdvisoryTaskSuggestion[] = [];

  for (const entry of json.suggestions) {
    if (suggestions.length >= MAX_ADVISORY_SUGGESTIONS) break;
    if (typeof entry !== 'object' || entry === null) continue;

    const candidate = entry as Record<string, unknown>;
    const rawType = typeof candidate.taskType === 'string' ? candidate.taskType.trim().toUpperCase() : '';
    if (!VALID_TASK_TYPES.has(rawType) || seenTypes.has(rawType)) continue;

    const title = cleanText(candidate.title, MAX_TITLE_CHARS);
    const description = cleanText(candidate.description, MAX_DESCRIPTION_CHARS);
    if (!title || !description) continue;

    let relatedDocumentType: DocumentType | undefined;
    if (typeof candidate.relatedDocumentType === 'string') {
      const normalizedDocType = candidate.relatedDocumentType.trim().toUpperCase();
      if (VALID_DOCUMENT_TYPES.has(normalizedDocType)) {
        relatedDocumentType = normalizedDocType as DocumentType;
      }
    }

    seenTypes.add(rawType);
    suggestions.push({
      taskType: rawType as TaskType,
      title,
      description,
      ...(relatedDocumentType ? { relatedDocumentType } : {}),
    });
  }

  return suggestions;
}

function buildAdvisoryPrompt(summary: Record<string, unknown>): string {
  return [
    'You are a Luxembourg personal income tax readiness assistant.',
    'Review the redacted structural return summary below and suggest up to 3 optional informational follow-up tasks.',
    'Do NOT repeat any taskType already listed in existingTaskTypes.',
    `Allowed taskType values: ${[...VALID_TASK_TYPES].join(', ')}.`,
    `Allowed relatedDocumentType values: ${[...VALID_DOCUMENT_TYPES].join(', ')}.`,
    '',
    'Redacted readiness summary (no PII):',
    JSON.stringify(summary),
    '',
    'Answer with JSON only, no prose and no code fence:',
    '{"suggestions":[{"taskType":"MISSING_FREELANCE_DOCUMENT","title":"Short title","description":"Helpful action","relatedDocumentType":"FREELANCE_INVOICE"}]}',
  ].join('\n');
}

interface CachedAdvisory {
  readonly suggestions: readonly AdvisoryTaskSuggestion[];
  readonly expiresAt: number;
}

@Injectable()
export class MissingInfoAdvisorService {
  private readonly logger = new Logger(MissingInfoAdvisorService.name);
  private readonly cache = new Map<string, CachedAdvisory>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly adminService: AdminService,
    private readonly modelInvoker: typeof invokeAiModel = invokeAiModel,
  ) {}

  /**
   * Produces optional `INFO`-only advisory task suggestions from a redacted structural summary.
   * Never throws into the questionnaire readiness flow.
   */
  async suggestAdvisoryTasks(
    input: RedactedReadinessInput,
    rolloutSeed?: string,
  ): Promise<readonly AdvisoryTaskSuggestion[]> {
    let routes: readonly ModelRouteDto[];
    let models: readonly CallableModel[];
    try {
      [routes, models] = await Promise.all([
        this.adminService.getModelRoutes(),
        this.loadCallableModels(),
      ]);
    } catch (error) {
      this.logger.warn(
        `Could not resolve ${MISSING_INFO_ROUTE_TASK} route: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }

    const route = routes.find((r) => r.taskName === MISSING_INFO_ROUTE_TASK) ?? null;
    const chain = resolveExecutionChain(
      route,
      models,
      'TEXT',
      rolloutSeed ?? `${MISSING_INFO_ROUTE_TASK}:${input.taxYear}`,
    );
    if (chain.length === 0) {
      return [];
    }

    const summary = buildRedactedReadinessSummary(input);
    const prompt = buildAdvisoryPrompt(summary);
    const timeoutMs = resolveRouteTimeoutMs(route?.timeoutMs);
    const existingSet = new Set<string>(sanitizeTokenList(input.existingTaskTypes));

    for (const model of chain) {
      try {
        const content = await this.modelInvoker({
          model,
          prompt,
          timeoutMs,
          jsonSchema: MISSING_INFO_ADVISORY_JSON_SCHEMA,
        });
        if (!content) continue;

        const parsedJson = extractJsonObject(content);
        if (!parsedJson || !Array.isArray(parsedJson.suggestions)) {
          this.logger.warn(
            `Advisory model ${model.displayName} returned malformed JSON for ${MISSING_INFO_ROUTE_TASK}`,
          );
          continue;
        }

        return parseAdvisorySuggestions(content, existingSet);
      } catch (error) {
        this.logger.warn(
          `Advisory model ${model.displayName} failed for ${MISSING_INFO_ROUTE_TASK}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return [];
  }

  /**
   * Non-blocking variant for request paths (Tax Profile load/save): returns the last
   * suggestions computed for this exact redacted summary, and schedules a background
   * refresh when none are cached or they expired. Never awaits model inference, so a
   * slow or unreachable LLM can never stall the readiness response.
   */
  getCachedSuggestions(
    input: RedactedReadinessInput,
    rolloutSeed?: string,
  ): readonly AdvisoryTaskSuggestion[] {
    const key = `${rolloutSeed ?? ''}|${JSON.stringify(buildRedactedReadinessSummary(input))}`;
    const cached = this.cache.get(key);
    const now = Date.now();

    if ((!cached || cached.expiresAt <= now) && !this.inFlight.has(key)) {
      const refresh = this.suggestAdvisoryTasks(input, rolloutSeed)
        .then((suggestions) => {
          this.cache.delete(key);
          this.cache.set(key, { suggestions, expiresAt: Date.now() + ADVISORY_CACHE_TTL_MS });
          while (this.cache.size > ADVISORY_CACHE_MAX_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey === undefined) break;
            this.cache.delete(oldestKey);
          }
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `Background ${MISSING_INFO_ROUTE_TASK} refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.inFlight.delete(key);
        });
      this.inFlight.set(key, refresh);
    }

    return cached?.suggestions ?? [];
  }

  /** Resolves once every scheduled background refresh has settled (used by tests). */
  async flushPending(): Promise<void> {
    await Promise.all([...this.inFlight.values()]);
  }

  private async loadCallableModels(): Promise<readonly CallableModel[]> {
    if (typeof (this.adminService as { getCallableModels?: unknown }).getCallableModels === 'function') {
      return this.adminService.getCallableModels();
    }
    return this.adminService.getModels();
  }
}
