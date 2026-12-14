import { Injectable, Logger } from '@nestjs/common';
import type { ExtractedBulletinCandidateDto, ModelRouteDto } from '@luxtax/contracts';
import type { ExtractAssessmentBulletinInput } from '@luxtax/validation';
import { AdminService, type CallableModel } from '../admin/admin.service';
import { assertDeclaredMimeMatches, decodeBase64Upload } from '../documents/upload-guard';
import { readDocumentText } from '../documents/text/document-text';
import { extractPdfPageImages, type PdfPageImage } from '../documents/text/pdf-images';
import { TesseractCliOcrEngine, type OcrEngine } from '../documents/ocr/ocr-engine';
import { invokeAiModel, type AiInferenceImage } from '../documents/extraction/ai-model-client';
import { normalizeAmount, resolveExecutionChain } from '../documents/extraction/vision-contract';
import { resolveRouteTimeoutMs, stripAccents } from '../documents/receipt-ai-vision.service';

export interface ParsedBulletinFields {
  readonly bulletinDate: string | null;
  readonly assessedTaxableIncome: string | null;
  readonly assessedTaxDue: string | null;
  readonly lineNotes: readonly string[];
  readonly confidence: number;
}

const BULLETIN_ROUTE_TASK = 'assessment.compare_bulletin';
const MAX_VISION_PAGES = 4;
const MAX_TEXT_PROMPT_CHARS = 16_000;
const MAX_LINE_NOTES = 8;
const MAX_LINE_NOTE_CHARS = 200;

export const BULLETIN_EXTRACTION_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'luxtax_bulletin_extraction',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['bulletinDate', 'assessedTaxableIncome', 'assessedTaxDue', 'lineNotes', 'confidence'],
      properties: {
        bulletinDate: { type: ['string', 'null'] },
        assessedTaxableIncome: { type: ['string', 'null'] },
        assessedTaxDue: { type: ['string', 'null'] },
        lineNotes: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'number' },
      },
    },
  },
};

function normalizeForMatch(value: string): string {
  return stripAccents(value).replace(/[\u2018\u2019]/g, "'").toLowerCase();
}

function toValidIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractDateFromText(segment: string): string | null {
  const isoMatch = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(segment);
  if (isoMatch) {
    const valid = toValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (valid) return valid;
  }

  const slashOrDot = /\b(\d{2})[/.](\d{2})[/.](\d{4})\b/.exec(segment);
  if (slashOrDot) {
    const valid = toValidIsoDate(
      Number(slashOrDot[3]),
      Number(slashOrDot[2]),
      Number(slashOrDot[1]),
    );
    if (valid) return valid;
  }

  return null;
}

function extractAmountFromSegment(segment: string): string | null {
  const matches = segment.match(
    /[+-]?\d{1,3}(?:[ \u00a0\u202f.,'\u2019]\d{3})+(?:[.,]\d{1,2})?(?!\d)|[+-]?\d+[.,]\d{1,2}(?!\d)|[+-]?\d+/g,
  );
  if (!matches || matches.length === 0) return null;

  const decimalMatches = matches.filter((m) => /[.,]\d{1,2}$/.test(m));
  if (decimalMatches.length > 0) {
    return normalizeAmount(decimalMatches[decimalMatches.length - 1]);
  }

  const nonYearMatches = matches.filter((m) => {
    const num = Number(m.replace(/\s+/g, ''));
    return !(Number.isInteger(num) && num >= 2000 && num <= 2099);
  });
  const pool = nonYearMatches.length > 0 ? nonYearMatches : matches;
  return normalizeAmount(pool[pool.length - 1]);
}

function sanitizeLineNotes(notes: readonly string[]): readonly string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const note of notes) {
    if (typeof note !== 'string') continue;
    const trimmed = note.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_NOTE_CHARS);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
    if (deduped.length >= MAX_LINE_NOTES) break;
  }
  return deduped;
}

function findDateByKeywords(
  lines: readonly string[],
  normalizedLines: readonly string[],
  keywords: readonly string[],
): { value: string; line: string } | null {
  for (const keyword of keywords) {
    for (let i = 0; i < normalizedLines.length; i += 1) {
      const idx = normalizedLines[i].indexOf(keyword);
      if (idx < 0) continue;

      const afterKeyword = lines[i].slice(idx + keyword.length);
      const fromAfter = extractDateFromText(afterKeyword) ?? extractDateFromText(lines[i]);
      if (fromAfter) {
        return { value: fromAfter, line: lines[i] };
      }

      if (i + 1 < lines.length && lines[i + 1].trim()) {
        const fromNext = extractDateFromText(lines[i + 1]);
        if (fromNext) {
          return { value: fromNext, line: `${lines[i].trim()} ${lines[i + 1].trim()}` };
        }
      }
    }
  }
  return null;
}

function findAmountByKeywords(
  lines: readonly string[],
  normalizedLines: readonly string[],
  keywords: readonly string[],
): { value: string; line: string } | null {
  for (const keyword of keywords) {
    for (let i = 0; i < normalizedLines.length; i += 1) {
      const idx = normalizedLines[i].indexOf(keyword);
      if (idx < 0) continue;

      const afterKeyword = lines[i].slice(idx + keyword.length);
      const fromSameLine = extractAmountFromSegment(afterKeyword);
      if (fromSameLine !== null) {
        return { value: fromSameLine, line: lines[i] };
      }

      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        if (nextLine && /^[\s\d.,'\u2019+\-€eur]+$/i.test(nextLine)) {
          const fromNext = extractAmountFromSegment(nextLine);
          if (fromNext !== null) {
            return { value: fromNext, line: `${lines[i].trim()} ${nextLine}` };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Deterministically parses a Luxembourg ACD Bulletin d'imposition text layer or OCR output.
 */
export function parseBulletinTextDeterministically(rawText: string): ParsedBulletinFields {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const normalizedLines = lines.map(normalizeForMatch);

  const dateMatch =
    findDateByKeywords(lines, normalizedLines, ['date du bulletin', "date d'emission", 'datum']) ??
    findDateByKeywords(lines, normalizedLines, ["bulletin d'imposition"]);

  const incomeMatch = findAmountByKeywords(lines, normalizedLines, [
    'revenu imposable',
    'zu versteuerndes einkommen',
    'taxable income',
  ]);

  const taxDueMatch = findAmountByKeywords(lines, normalizedLines, [
    'impot sur le revenu du',
    'festgesetzte einkommensteuer',
    "cote d'impot",
    'impot du',
    'tax due',
  ]);

  const matchedLines = [dateMatch?.line, incomeMatch?.line, taxDueMatch?.line].filter(
    (line): line is string => Boolean(line),
  );

  const bulletinDate = dateMatch?.value ?? null;
  const assessedTaxableIncome = incomeMatch?.value ?? null;
  const assessedTaxDue = taxDueMatch?.value ?? null;

  let confidence = 0;
  if (assessedTaxableIncome !== null && assessedTaxDue !== null) {
    confidence = bulletinDate !== null ? 0.95 : 0.9;
  } else if (bulletinDate !== null || assessedTaxableIncome !== null || assessedTaxDue !== null) {
    confidence = 0.55;
  }

  return {
    bulletinDate,
    assessedTaxableIncome,
    assessedTaxDue,
    lineNotes: sanitizeLineNotes(matchedLines),
    confidence,
  };
}

function extractJsonObject(content: string): Record<string, unknown> | null {
  const cleaned = content
    .replace(/<(?:think|reasoning)>[\s\S]*?<\/(?:think|reasoning)>/gi, '')
    .replace(/<(?:think|reasoning)>[\s\S]*$/gi, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseOptionalIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  return toValidIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

function parseOptionalAmount(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  return normalizeAmount(raw);
}

/**
 * Validates and normalizes JSON returned by an AI model for `assessment.compare_bulletin`.
 */
export function parseBulletinAiResponse(content: string): ParsedBulletinFields | null {
  const json = extractJsonObject(content);
  if (!json) return null;

  const bulletinDate = parseOptionalIsoDate(json.bulletinDate);
  const assessedTaxableIncome = parseOptionalAmount(json.assessedTaxableIncome);
  const assessedTaxDue = parseOptionalAmount(json.assessedTaxDue);

  if (bulletinDate === null && assessedTaxableIncome === null && assessedTaxDue === null) {
    return null;
  }

  const rawNotes = Array.isArray(json.lineNotes)
    ? json.lineNotes.filter((item): item is string => typeof item === 'string')
    : [];

  const rawConfidence = typeof json.confidence === 'number' ? json.confidence : Number(json.confidence);
  const fallbackConfidence =
    assessedTaxableIncome !== null && assessedTaxDue !== null ? 0.85 : 0.65;
  const confidence = Number.isFinite(rawConfidence)
    ? Math.min(1, Math.max(0, rawConfidence))
    : fallbackConfidence;

  return {
    bulletinDate,
    assessedTaxableIncome,
    assessedTaxDue,
    lineNotes: sanitizeLineNotes(rawNotes),
    confidence,
  };
}

function buildBulletinPromptLines(subject: string): string[] {
  return [
    'You read Luxembourg ACD tax assessment notices (Bulletin d imposition / Steuerbescheid).',
    subject,
    '',
    'Rules:',
    '- Extract the bulletin issue date in YYYY-MM-DD format, or null if not visible.',
    '- Extract assessedTaxableIncome (Revenu imposable / Zu versteuerndes Einkommen) and assessedTaxDue (Impot sur le revenu du / Cote d impot / Festgesetzte Einkommensteuer) in EUR with "." decimal separator and no thousands separators, or null if not visible.',
    '- Copy printed figures exactly; never invent or estimate numbers.',
    '- Include up to 8 short verbatim lineNotes from the notice.',
    '',
    'Answer with JSON only, no prose and no code fence:',
    '{"bulletinDate":"2026-09-15","assessedTaxableIncome":"64300.00","assessedTaxDue":"12450.00","lineNotes":["Revenu imposable: 64 300,00 EUR"],"confidence":0.95}',
  ];
}

function buildBulletinTextPrompt(rawText: string, fileName: string): string {
  return [
    ...buildBulletinPromptLines(`Analyze the extracted text of bulletin "${fileName}".`),
    '',
    'Document text:',
    rawText.slice(0, MAX_TEXT_PROMPT_CHARS),
  ].join('\n');
}

function buildBulletinVisionPrompt(fileName: string): string {
  return buildBulletinPromptLines(`Analyze the attached bulletin image(s) "${fileName}".`).join('\n');
}

@Injectable()
export class BulletinExtractorService {
  private readonly logger = new Logger(BulletinExtractorService.name);

  constructor(
    private readonly adminService: AdminService,
    private readonly ocrEngine: OcrEngine = new TesseractCliOcrEngine(),
    private readonly modelInvoker: typeof invokeAiModel = invokeAiModel,
  ) {}

  /**
   * Extracts candidate bulletin values from an uploaded PDF, image, or plain-text notice
   * without mutating any database row.
   */
  async extractBulletin(
    input: ExtractAssessmentBulletinInput,
  ): Promise<ExtractedBulletinCandidateDto> {
    const fileBuffer = decodeBase64Upload(input.fileContentBase64);
    const mimeType = assertDeclaredMimeMatches(input.mimeType, fileBuffer);
    const docText = readDocumentText(fileBuffer, mimeType);
    const { route, models } = await this.loadRoutingContext();
    const timeoutMs = resolveRouteTimeoutMs(route?.timeoutMs);

    if (!docText.needsOcr) {
      return this.extractFromReadableText(
        docText.text,
        docText.source,
        input.fileName,
        route,
        models,
        timeoutMs,
      );
    }

    const visionResult = await this.tryVisionExtraction(
      fileBuffer,
      mimeType,
      input.fileName,
      route,
      models,
      timeoutMs,
    );
    if (visionResult) {
      return visionResult;
    }

    return this.tryOcrFallback(
      fileBuffer,
      mimeType,
      input.fileName,
      docText.reason,
      route,
      models,
      timeoutMs,
    );
  }

  private async loadCallableModels(): Promise<readonly CallableModel[]> {
    if (typeof (this.adminService as { getCallableModels?: unknown }).getCallableModels === 'function') {
      return this.adminService.getCallableModels();
    }
    return this.adminService.getModels();
  }

  private async loadRoutingContext(): Promise<{
    route: ModelRouteDto | null;
    models: readonly CallableModel[];
  }> {
    try {
      const [routes, models] = await Promise.all([
        this.adminService.getModelRoutes(),
        this.loadCallableModels(),
      ]);
      const route = routes.find((candidate) => candidate.taskName === BULLETIN_ROUTE_TASK) ?? null;
      return { route, models };
    } catch (error) {
      this.logger.warn(
        `Could not resolve ${BULLETIN_ROUTE_TASK} route: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { route: null, models: [] };
    }
  }

  private async tryAiChain(
    chain: readonly CallableModel[],
    params: {
      fileName: string;
      prompt: string;
      images?: readonly AiInferenceImage[];
      timeoutMs: number;
    },
  ): Promise<{ model: CallableModel; parsed: ParsedBulletinFields } | null> {
    const failures: string[] = [];

    for (const model of chain) {
      try {
        const content = await this.modelInvoker({
          model,
          prompt: params.prompt,
          ...(params.images && params.images.length > 0
            ? { images: params.images, imageDetail: 'high' as const }
            : {}),
          timeoutMs: params.timeoutMs,
          jsonSchema: BULLETIN_EXTRACTION_JSON_SCHEMA,
        });
        if (!content) {
          failures.push(`${model.displayName}: empty response`);
          continue;
        }
        const parsed = parseBulletinAiResponse(content);
        if (!parsed) {
          failures.push(`${model.displayName}: unreadable response`);
          continue;
        }
        return { model, parsed };
      } catch (error) {
        failures.push(
          `${model.displayName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (failures.length > 0) {
      this.logger.warn(
        `Bulletin model chain failed for ${params.fileName}: ${failures.join('; ')}`,
      );
    }
    return null;
  }

  private async extractFromReadableText(
    rawText: string,
    source: 'TEXT_LAYER' | 'EMBEDDED_TEXT' | 'PLAIN_TEXT' | 'OCR' | 'NONE',
    fileName: string,
    route: ModelRouteDto | null,
    models: readonly CallableModel[],
    timeoutMs: number,
  ): Promise<ExtractedBulletinCandidateDto> {
    const deterministic = parseBulletinTextDeterministically(rawText);
    if (deterministic.assessedTaxableIncome !== null && deterministic.assessedTaxDue !== null) {
      return {
        ...deterministic,
        source,
        modelUsed: 'local bulletin parser (no model)',
        reason: null,
      };
    }

    const textChain = resolveExecutionChain(
      route,
      models,
      'TEXT',
      `${BULLETIN_ROUTE_TASK}:${fileName}`,
    );

    if (textChain.length > 0 && rawText.trim().length > 0) {
      const aiMatch = await this.tryAiChain(textChain, {
        fileName,
        prompt: buildBulletinTextPrompt(rawText, fileName),
        timeoutMs,
      });

      if (aiMatch) {
        const merged = this.mergeFields(aiMatch.parsed, deterministic);
        return {
          ...merged,
          source,
          modelUsed: aiMatch.model.displayName,
          reason:
            merged.assessedTaxableIncome !== null && merged.assessedTaxDue !== null
              ? null
              : 'Model extracted partial bulletin fields; verify missing figures manually.',
        };
      }
    }

    const hasPartial =
      deterministic.bulletinDate !== null ||
      deterministic.assessedTaxableIncome !== null ||
      deterministic.assessedTaxDue !== null;

    return {
      ...deterministic,
      source,
      modelUsed: source === 'OCR' ? this.ocrEngine.name : 'local bulletin parser (no model)',
      reason: hasPartial
        ? 'Partial bulletin fields extracted locally; complete missing fields manually.'
        : 'No assessment figures could be extracted from this notice. Enter the figures manually or configure an AI extraction model.',
    };
  }

  private async tryVisionExtraction(
    fileBuffer: Buffer,
    mimeType: string,
    fileName: string,
    route: ModelRouteDto | null,
    models: readonly CallableModel[],
    timeoutMs: number,
  ): Promise<ExtractedBulletinCandidateDto | null> {
    const images: AiInferenceImage[] = mimeType.startsWith('image/')
      ? [{ data: fileBuffer, mimeType }]
      : mimeType === 'application/pdf'
        ? extractPdfPageImages(fileBuffer)
            .slice(0, MAX_VISION_PAGES)
            .map((image) => ({ data: image.data, mimeType: image.mimeType }))
        : [];

    if (images.length === 0) return null;

    const visionChain = resolveExecutionChain(
      route,
      models,
      'VISION',
      `${BULLETIN_ROUTE_TASK}:${fileName}`,
    );
    if (visionChain.length === 0) return null;

    const match = await this.tryAiChain(visionChain, {
      fileName,
      prompt: buildBulletinVisionPrompt(fileName),
      images,
      timeoutMs,
    });
    if (!match) return null;

    return {
      ...match.parsed,
      source: 'VISION',
      modelUsed: match.model.displayName,
      reason:
        match.parsed.assessedTaxableIncome !== null && match.parsed.assessedTaxDue !== null
          ? null
          : 'Vision model extracted partial bulletin fields; review and complete missing figures manually.',
    };
  }

  private async tryOcrFallback(
    fileBuffer: Buffer,
    mimeType: string,
    fileName: string,
    docTextReason: string | null,
    route: ModelRouteDto | null,
    models: readonly CallableModel[],
    timeoutMs: number,
  ): Promise<ExtractedBulletinCandidateDto> {
    const pages: PdfPageImage[] = mimeType.startsWith('image/')
      ? [
          {
            pageIndex: 0,
            mimeType: mimeType as 'image/jpeg' | 'image/png',
            data: fileBuffer,
            width: 0,
            height: 0,
          },
        ]
      : mimeType === 'application/pdf'
        ? extractPdfPageImages(fileBuffer)
        : [];

    if (pages.length === 0) {
      return this.unreadable(
        docTextReason ??
          'This document has no readable text or page images. Configure an OCR engine or vision model, or enter the figures manually.',
        this.ocrEngine.name,
      );
    }

    const texts: string[] = [];
    let notConfiguredReason: string | null = null;
    let notConfiguredEngine: string | null = null;
    let sawFailure = false;
    let emptyReason: string | null = null;

    for (const page of pages) {
      const result = await this.ocrEngine.recognize(page.data, page.mimeType);
      if (result.status === 'TEXT') {
        texts.push(result.text);
      } else if (result.status === 'NOT_CONFIGURED') {
        notConfiguredReason = result.reason;
        notConfiguredEngine = result.engine;
      } else if (result.status === 'EMPTY') {
        emptyReason = result.reason;
      } else if (result.status === 'FAILED') {
        sawFailure = true;
        this.logger.warn(`Local OCR failed for bulletin ${fileName}: ${result.reason}`);
      }
    }

    if (texts.length === 0) {
      if (notConfiguredReason) {
        return this.unreadable(
          `${notConfiguredReason} Alternatively, register a vision model in the admin console.`,
          notConfiguredEngine ?? this.ocrEngine.name,
        );
      }
      return this.unreadable(
        sawFailure
          ? 'The OCR engine could not read this bulletin. Try a sharper scan or enter the figures manually.'
          : emptyReason ?? docTextReason ?? 'No readable text was found in this bulletin.',
        this.ocrEngine.name,
      );
    }

    return this.extractFromReadableText(
      texts.join('\n'),
      'OCR',
      fileName,
      route,
      models,
      timeoutMs,
    );
  }

  private mergeFields(
    primary: ParsedBulletinFields,
    fallback: ParsedBulletinFields,
  ): ParsedBulletinFields {
    return {
      bulletinDate: primary.bulletinDate ?? fallback.bulletinDate,
      assessedTaxableIncome: primary.assessedTaxableIncome ?? fallback.assessedTaxableIncome,
      assessedTaxDue: primary.assessedTaxDue ?? fallback.assessedTaxDue,
      lineNotes: sanitizeLineNotes([...primary.lineNotes, ...fallback.lineNotes]),
      confidence: primary.confidence,
    };
  }

  private unreadable(reason: string, engine: string): ExtractedBulletinCandidateDto {
    return {
      bulletinDate: null,
      assessedTaxableIncome: null,
      assessedTaxDue: null,
      lineNotes: [],
      confidence: 0,
      source: 'NONE',
      modelUsed: engine,
      reason,
    };
  }
}
