import { Injectable, Logger } from '@nestjs/common';
import { AdminService, type CallableModel } from '../admin/admin.service';
import { DocumentType, FactCategory, type ModelRouteDto } from '@luxtax/contracts';
import { readDocumentText } from './text/document-text';
import {
  extractPdfPageImages,
  inspectPdfImages,
  type PdfPageImage,
} from './text/pdf-images';
import { TesseractCliOcrEngine, type OcrEngine } from './ocr/ocr-engine';
import {
  invokeAiModel,
  type AiInferenceDocument,
  type AiInferenceImage,
} from './extraction/ai-model-client';
import {
  extractDeterministicDocument,
  stripAccents,
  type DeterministicExtractionResult,
  type ExtractedField,
  type ExtractionSource,
} from './extraction/deterministic-parser';
import {
  VISION_EXTRACTION_JSON_SCHEMA,
  buildTextExtractionPrompt,
  buildVisionPrompt,
  diagnoseSkippedRouteModels,
  parseVisionExtraction,
  resolveExecutionChain,
  selectDocumentRouteTasks,
  selectFallbackDocumentTasks,
  shouldRouteByRollout,
  type VisionExtraction,
  type VisionField,
} from './extraction/vision-contract';

export type { DeterministicExtractionResult, ExtractedField, ExtractionSource };
export { extractDeterministicDocument, stripAccents };

export interface ReceiptAiExtractionResult {
  documentType: DocumentType;
  confidence: number;
  extractedSnippet: string;
  modelUsed: string;
  fields: ExtractedField[];
  source: ExtractionSource;
  pageCount: number;
  /** True when nothing could be read and the user must act (OCR or manual entry). */
  needsOcr: boolean;
  /** User-facing explanation when `needsOcr` is true, or when a model misbehaved. */
  reason: string | null;
  textCharacters: number;
  /** Field names a model returned that this application cannot store. */
  rejectedFields: string[];
}

interface RoutedModelOutcome {
  readonly match: { model: CallableModel; parsed: VisionExtraction } | null;
  readonly failures: readonly string[];
  readonly skippedDiagnostics: readonly string[];
}

interface VisionAttemptOutcome {
  readonly result: ReceiptAiExtractionResult | null;
  readonly failures: readonly string[];
  readonly skippedDiagnostics: readonly string[];
}

const DEFAULT_VISION_TIMEOUT_MS = 20_000;
const MAX_VISION_TIMEOUT_MS = 180_000;
const MAX_VISION_PAGES = 4;

function visionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.VISION_MODEL_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_VISION_TIMEOUT_MS;
}

/** Resolves a route's configured timeout in [1s, 180s], falling back to VISION_MODEL_TIMEOUT_MS. */
export function resolveRouteTimeoutMs(
  routeTimeoutMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof routeTimeoutMs === 'number' && Number.isFinite(routeTimeoutMs) && routeTimeoutMs >= 1_000) {
    return Math.min(MAX_VISION_TIMEOUT_MS, Math.round(routeTimeoutMs));
  }
  return visionTimeoutMs(env);
}

@Injectable()
export class ReceiptAiVisionService {
  private readonly logger = new Logger(ReceiptAiVisionService.name);

  constructor(
    private readonly adminService: AdminService,
    private readonly ocrEngine: OcrEngine = new TesseractCliOcrEngine(),
    private readonly modelInvoker: typeof invokeAiModel = invokeAiModel,
  ) {}

  /**
   * Turns an uploaded document into candidate tax facts.
   *
   * Pipeline:
   *  1. Text layer (PDF content/Form XObjects/AcroForm) or plain text ->
   *     deterministic parser, falling back to a routed TEXT model if empty/UNKNOWN,
   *     and to vision/OCR on embedded page images for hybrid PDFs;
   *  2. Image or scan PDF -> routed VISION models (page images, or native PDF
   *     attachment for cloud models when image codecs are unsupported);
   *  3. Local OCR fallback (Tesseract + TEXT model if layout is unfamiliar);
   *  4. Honest `NEEDS_OCR` state carrying the concrete reason why extraction failed.
   */
  async processReceiptOrDocument(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null = null,
    options: { readonly preferAiModel?: boolean } = {},
  ): Promise<ReceiptAiExtractionResult> {
    const preferAiModel = options.preferAiModel === true;
    const documentText = readDocumentText(fileBuffer, mimeType);

    if (!documentText.needsOcr) {
      const parsed = this.extractLocally(documentText.text, fileName, documentText.source);
      if (this.shouldTrustDeterministicWithoutAi(parsed, hint, preferAiModel)) {
        return { ...parsed, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
      }

      const textModel = await this.tryTextModels(
        documentText.text,
        fileName,
        hint,
        parsed.documentType,
        documentText.source,
      );
      if (textModel && (textModel.fields.length > 0 || parsed.fields.length === 0)) {
        return { ...textModel, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
      }

      // Hybrid PDF fallback: some scanned PDFs carry a short text header/footer
      // (>40 chars) with zero extractable figures while the actual amounts sit in
      // an embedded page image. Only runs when page images exist (never vector PDFs).
      if (mimeType === 'application/pdf' && (parsed.fields.length === 0 || preferAiModel)) {
        const embeddedImages = extractPdfPageImages(fileBuffer);
        if (embeddedImages.length > 0) {
          const effectiveHint =
            hint && hint !== DocumentType.UNKNOWN
              ? hint
              : parsed.documentType !== DocumentType.UNKNOWN
                ? parsed.documentType
                : null;
          const hybridVision = await this.tryVisionModels(fileBuffer, fileName, mimeType, effectiveHint);
          if (hybridVision.result && hybridVision.result.fields.length > 0) {
            return {
              ...hybridVision.result,
              pageCount: documentText.pageCount,
              textCharacters: documentText.detail.characters,
            };
          }
          if (parsed.fields.length === 0) {
            const hybridOcr = await this.tryOcr(fileBuffer, fileName, mimeType, effectiveHint, preferAiModel);
            if (hybridOcr && !hybridOcr.needsOcr && hybridOcr.fields.length > 0) {
              return {
                ...hybridOcr,
                pageCount: documentText.pageCount,
                textCharacters: hybridOcr.textCharacters,
              };
            }
          }
        }
      }

      return { ...parsed, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
    }

    const vision = await this.tryVisionModels(
      fileBuffer,
      fileName,
      mimeType,
      hint,
      documentText.detail.encrypted,
    );
    if (vision.result && !vision.result.needsOcr) {
      return {
        ...vision.result,
        pageCount: documentText.pageCount,
        textCharacters: documentText.detail.characters,
      };
    }

    const ocr = await this.tryOcr(fileBuffer, fileName, mimeType, hint, preferAiModel);
    if (ocr && !ocr.needsOcr) {
      return { ...ocr, pageCount: documentText.pageCount, textCharacters: ocr.textCharacters };
    }

    // If a vision model classified the document but extracted 0 figures and local
    // OCR could not improve on it, preserve the vision classification and reason.
    if (vision.result) {
      return {
        ...vision.result,
        pageCount: documentText.pageCount,
        textCharacters: documentText.detail.characters,
      };
    }

    const diagnosticReason = this.buildFailureReason({
      fileBuffer,
      mimeType,
      documentTextReason: documentText.reason,
      encrypted: documentText.detail.encrypted,
      visionFailures: vision.failures,
      visionSkipped: vision.skippedDiagnostics,
      ocrResult: ocr,
    });

    if (ocr && vision.failures.length === 0 && vision.skippedDiagnostics.length === 0) {
      return {
        ...ocr,
        reason: diagnosticReason,
        pageCount: documentText.pageCount,
        textCharacters: ocr.textCharacters,
      };
    }

    return {
      documentType: DocumentType.UNKNOWN,
      confidence: 0,
      extractedSnippet: '',
      modelUsed: ocr?.modelUsed ?? 'none',
      fields: [],
      source: 'NONE',
      pageCount: documentText.pageCount,
      needsOcr: true,
      reason: diagnosticReason,
      textCharacters: documentText.detail.characters,
      rejectedFields: [],
    };
  }

  private buildFailureReason(params: {
    readonly fileBuffer: Buffer;
    readonly mimeType: string;
    readonly documentTextReason: string | null;
    readonly encrypted: boolean;
    readonly visionFailures: readonly string[];
    readonly visionSkipped: readonly string[];
    readonly ocrResult: Omit<ReceiptAiExtractionResult, 'pageCount'> | null;
  }): string {
    if (params.visionFailures.length > 0) {
      return `Assigned vision model failed (${params.visionFailures.join('; ')}). Check the model in Admin Console, verify it is loaded, or enter figures manually.`;
    }

    if (params.visionSkipped.length > 0) {
      return params.visionSkipped[0];
    }

    if (params.mimeType === 'application/pdf' && params.encrypted && params.documentTextReason) {
      return params.documentTextReason;
    }

    if (params.mimeType === 'application/pdf' && !params.ocrResult) {
      const inspection = inspectPdfImages(params.fileBuffer);
      if (inspection.unsupportedFilters.length > 0) {
        return `This scanned PDF uses ${inspection.unsupportedFilters.join('/')} image compression that local OCR cannot decode directly. Upload a PNG/JPEG photo, re-save as a standard PDF, or assign a cloud vision model (Claude, OpenAI, or Gemini).`;
      }
    }

    if (params.ocrResult?.reason) {
      return params.ocrResult.reason;
    }

    return (
      params.documentTextReason ??
      'This document could not be read. Configure an OCR engine or a vision model, or enter the figures manually.'
    );
  }

  private async loadCallableModels(): Promise<readonly CallableModel[]> {
    if (typeof (this.adminService as { getCallableModels?: unknown }).getCallableModels === 'function') {
      return this.adminService.getCallableModels();
    }
    return this.adminService.getModels();
  }

  /**
   * Resolves and executes routed HTTP models across dedicated `document.extract.*`
   * tasks and the `document.ocr.receipt_scan` fallback, deduplicating model IDs.
   *
   * When primary route(s) have no eligible HTTP model (e.g. built-in OCR on
   * `receipt_scan` or a VISION-only model on `receipt_scan` during TEXT fallback),
   * checks remaining `document.extract.*` routes unless rollout explicitly blocked
   * the primary route at 0%.
   */
  private async invokeRoutedModels(params: {
    capability: 'VISION' | 'TEXT';
    fileName: string;
    hint: DocumentType | null;
    preliminaryType?: DocumentType;
    prompt: string;
    images?: readonly AiInferenceImage[];
    document?: AiInferenceDocument;
  }): Promise<RoutedModelOutcome> {
    let routes: readonly ModelRouteDto[];
    let models: readonly CallableModel[];
    try {
      [routes, models] = await Promise.all([
        this.adminService.getModelRoutes(),
        this.loadCallableModels(),
      ]);
    } catch (error) {
      this.logger.warn(`Could not resolve the ${params.capability} model chain: ${error}`);
      return { match: null, failures: [], skippedDiagnostics: [] };
    }

    const primaryTasks = selectDocumentRouteTasks(params.hint, params.preliminaryType);
    const routesByTask = new Map(routes.map((candidate) => [candidate.taskName, candidate]));
    const triedModelIds = new Set<string>();
    const failures: string[] = [];
    const skippedDiagnostics: string[] = [];

    const existingPrimaryRoutes = primaryTasks
      .map((t) => routesByTask.get(t))
      .filter((r): r is ModelRouteDto => Boolean(r));
    const blockedByRollout =
      existingPrimaryRoutes.length > 0 &&
      existingPrimaryRoutes.every(
        (r) => !shouldRouteByRollout(r.activeRolloutPercentage, `${r.taskName}:${params.fileName}`),
      );

    const runTasks = async (
      tasks: readonly string[],
      collectDiagnostics: boolean,
    ): Promise<{ model: CallableModel; parsed: VisionExtraction } | null> => {
      for (const taskName of tasks) {
        const route = routesByTask.get(taskName) ?? null;
        if (!route) continue;

        const seed = `${taskName}:${params.fileName}`;
        let chain = resolveExecutionChain(route, models, params.capability, seed);

        if (params.document && (!params.images || params.images.length === 0)) {
          const cloudOnly = chain.filter((m) => m.providerType !== 'LOCAL');
          if (chain.length > 0 && cloudOnly.length === 0 && collectDiagnostics) {
            const names = chain.map((m) => m.displayName).join(', ');
            skippedDiagnostics.push(
              `Local vision model (${names}) needs page images and cannot read this PDF directly because no standard page image could be extracted. Re-save the PDF, upload a PNG/JPEG screenshot, or assign a cloud vision model.`,
            );
          }
          chain = cloudOnly;
        }

        if (chain.length === 0) {
          if (collectDiagnostics) {
            skippedDiagnostics.push(
              ...diagnoseSkippedRouteModels(route, models, params.capability, seed),
            );
          }
          continue;
        }

        const timeoutMs = resolveRouteTimeoutMs(route.timeoutMs);
        for (const model of chain) {
          if (triedModelIds.has(model.id)) continue;
          triedModelIds.add(model.id);

          try {
            const content = await this.modelInvoker({
              model,
              prompt: params.prompt,
              ...(params.images && params.images.length > 0
                ? { images: params.images, imageDetail: 'high' as const }
                : {}),
              ...(params.document && (!params.images || params.images.length === 0)
                ? { document: params.document }
                : {}),
              timeoutMs,
              jsonSchema: VISION_EXTRACTION_JSON_SCHEMA,
            });
            if (!content) {
              failures.push(`${model.displayName}: empty response`);
              continue;
            }

            const parsed = parseVisionExtraction(content);
            if (!parsed) {
              failures.push(`${model.displayName}: response did not contain valid extraction JSON`);
              continue;
            }

            return { model, parsed };
          } catch (error) {
            failures.push(
              `${model.displayName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      return null;
    };

    const primaryMatch = await runTasks(primaryTasks, true);
    if (primaryMatch) {
      return { match: primaryMatch, failures, skippedDiagnostics };
    }

    if (!blockedByRollout && triedModelIds.size === 0) {
      const fallbackTasks = selectFallbackDocumentTasks(primaryTasks);
      const fallbackMatch = await runTasks(fallbackTasks, false);
      if (fallbackMatch) {
        return { match: fallbackMatch, failures, skippedDiagnostics: [] };
      }
    }

    if (failures.length > 0) {
      this.logger.warn(
        `Every ${params.capability} model failed for ${params.fileName}: ${failures.join('; ')}`,
      );
    }
    return { match: null, failures, skippedDiagnostics };
  }

  private async tryTextModels(
    rawText: string,
    fileName: string,
    hint: DocumentType | null,
    preliminaryType: DocumentType,
    source: ExtractionSource,
  ): Promise<Omit<ReceiptAiExtractionResult, 'pageCount' | 'textCharacters'> | null> {
    if (!rawText.trim()) return null;

    const { match } = await this.invokeRoutedModels({
      capability: 'TEXT',
      fileName,
      hint,
      preliminaryType,
      prompt: buildTextExtractionPrompt(rawText, fileName, hint),
    });
    if (!match) return null;

    const { model, parsed } = match;
    if (parsed.fields.length === 0 && parsed.documentType === DocumentType.UNKNOWN) {
      return null;
    }

    return {
      documentType: parsed.documentType,
      confidence: parsed.confidence,
      extractedSnippet: parsed.extractedSnippet,
      modelUsed: model.displayName,
      fields: parsed.fields.map((field) => this.toExtractedField(field)),
      source,
      needsOcr: false,
      reason: null,
      rejectedFields: parsed.rejectedFields,
    };
  }

  private async tryVisionModels(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null,
    encryptedPdf = false,
  ): Promise<VisionAttemptOutcome> {
    const images = this.resolveVisionImages(fileBuffer, mimeType);
    const nativePdf: AiInferenceDocument | undefined =
      images.length === 0 && mimeType === 'application/pdf' && !encryptedPdf
        ? { data: fileBuffer, mimeType: 'application/pdf', fileName }
        : undefined;

    if (images.length === 0 && !nativePdf) {
      return { result: null, failures: [], skippedDiagnostics: [] };
    }

    const outcome = await this.invokeRoutedModels({
      capability: 'VISION',
      fileName,
      hint,
      prompt: buildVisionPrompt(fileName, hint),
      images,
      document: nativePdf,
    });
    if (!outcome.match) {
      return {
        result: null,
        failures: outcome.failures,
        skippedDiagnostics: outcome.skippedDiagnostics,
      };
    }

    const { model, parsed } = outcome.match;
    return {
      result: {
        documentType: parsed.documentType,
        confidence: parsed.confidence,
        extractedSnippet: parsed.extractedSnippet,
        modelUsed: model.displayName,
        fields: parsed.fields.map((field) => this.toExtractedField(field)),
        source: 'VISION',
        pageCount: 1,
        needsOcr: parsed.fields.length === 0,
        reason:
          parsed.fields.length === 0
            ? `Model "${model.displayName}" read this document as ${parsed.documentType.replace(/_/g, ' ')} but found no extractable amount. Check the scan or enter the figures manually.`
            : null,
        textCharacters: 0,
        rejectedFields: parsed.rejectedFields,
      },
      failures: outcome.failures,
      skippedDiagnostics: outcome.skippedDiagnostics,
    };
  }

  private async tryOcr(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null,
    preferAiModel = false,
  ): Promise<Omit<ReceiptAiExtractionResult, 'pageCount'> | null> {
    const pageImages = this.pageImagesFor(fileBuffer, mimeType);
    if (pageImages.length === 0) return null;

    const texts: string[] = [];
    let sawFailure = false;
    let emptyReason: string | null = null;

    for (const page of pageImages) {
      const result = await this.ocrEngine.recognize(page.data, page.mimeType);

      if (result.status === 'NOT_CONFIGURED') {
        return this.unreadable(
          `${result.reason ?? 'No OCR engine is configured.'} Alternatively, register a vision model in the admin console.`,
          result.engine,
        );
      }

      if (result.status === 'TEXT') {
        texts.push(result.text);
        continue;
      }

      if (result.status === 'EMPTY') {
        emptyReason = result.reason;
        continue;
      }

      if (result.status === 'FAILED') {
        sawFailure = true;
        this.logger.warn(`Local OCR failed for ${fileName}: ${result.reason}`);
      }
    }

    if (texts.length === 0) {
      return this.unreadable(
        sawFailure
          ? 'The OCR engine could not read this file. The scan may be damaged, or too small or blurry to recognise. Try a sharper photo or enter the figures manually.'
          : emptyReason ?? 'The OCR engine found no readable text in this document.',
        this.ocrEngine.name,
      );
    }

    const text = texts.join('\n');
    const parsed = this.extractLocally(text, fileName, 'OCR');
    if (!this.shouldTrustDeterministicWithoutAi(parsed, hint, preferAiModel)) {
      const textModel = await this.tryTextModels(text, fileName, hint, parsed.documentType, 'OCR');
      if (textModel && (textModel.fields.length > 0 || parsed.fields.length === 0)) {
        return { ...textModel, textCharacters: text.length };
      }
    }
    return { ...parsed, textCharacters: text.length, rejectedFields: [] };
  }

  /**
   * Decides whether the deterministic rule parser result is authoritative enough
   * to skip calling a configured HTTP TEXT model.
   *
   * Only explicit multi-field official form-code / AcroForm matches (e.g.
   * Modèle 160 codes 101/103/105 or TOTREM/COTDED/IMPRET) bypass a configured
   * AI model — preventing heuristic single-number regex grabs from hijacking
   * documents when the user has loaded an AI model. When no HTTP model is
   * configured, `tryTextModels()` returns null in <1ms and the caller falls back
   * to `parsed` cleanly.
   */
  private shouldTrustDeterministicWithoutAi(
    parsed: DeterministicExtractionResult,
    hint: DocumentType | null,
    preferAiModel: boolean,
  ): boolean {
    if (preferAiModel) return false;
    if (parsed.fields.length === 0 || parsed.documentType === DocumentType.UNKNOWN) return false;
    if (hint && hint !== DocumentType.UNKNOWN && hint !== parsed.documentType) return false;
    return parsed.structuredCodeMatch === true;
  }

  private pageImagesFor(fileBuffer: Buffer, mimeType: string): PdfPageImage[] {
    if (mimeType.startsWith('image/')) {
      return [{ pageIndex: 0, mimeType: mimeType as 'image/jpeg' | 'image/png', data: fileBuffer, width: 0, height: 0 }];
    }

    if (mimeType === 'application/pdf') {
      const images = extractPdfPageImages(fileBuffer);
      if (images.length > 0) {
        this.logger.log(`Rendering ${images.length} page image(s) from a scanned PDF for OCR`);
      }
      return images;
    }

    return [];
  }

  private unreadable(reason: string | null, engine: string): Omit<ReceiptAiExtractionResult, 'pageCount'> {
    return {
      documentType: DocumentType.UNKNOWN,
      confidence: 0,
      extractedSnippet: '',
      modelUsed: engine,
      fields: [],
      source: 'NONE',
      needsOcr: true,
      reason,
      textCharacters: 0,
      rejectedFields: [],
    };
  }

  private resolveVisionImages(fileBuffer: Buffer, mimeType: string): AiInferenceImage[] {
    if (mimeType.startsWith('image/')) {
      return [{ data: fileBuffer, mimeType }];
    }
    if (mimeType === 'application/pdf') {
      return extractPdfPageImages(fileBuffer)
        .slice(0, MAX_VISION_PAGES)
        .map((image) => ({ data: image.data, mimeType: image.mimeType }));
    }
    return [];
  }

  private toExtractedField(field: VisionField): ExtractedField {
    const categoryByField: Record<string, FactCategory> = {
      grossSalary: FactCategory.EMPLOYMENT_INCOME,
      socialSecurity: FactCategory.EMPLOYMENT_INCOME,
      withholdingTax: FactCategory.EMPLOYMENT_INCOME,
      fraisObtention: FactCategory.EMPLOYMENT_INCOME,
      grossPension: FactCategory.PENSION_INCOME,
      capitalIncome: FactCategory.CAPITAL_INCOME,
      qualifyingDividend: FactCategory.CAPITAL_INCOME,
      rentalGross: FactCategory.RENTAL_INCOME,
      rentalCharges: FactCategory.RENTAL_INCOME,
      foreignIncome: FactCategory.FOREIGN_INCOME,
      freelanceRevenue: FactCategory.FREELANCE_INCOME,
      businessExpense: FactCategory.BUSINESS_EXPENSE,
      trainingCourseExpense: FactCategory.OTHER_DEDUCTION,
      workRelatedExpense: FactCategory.OTHER_DEDUCTION,
      medicalExpense: FactCategory.OTHER_DEDUCTION,
      invoiceExpense: FactCategory.OTHER_DEDUCTION,
      childcareExpense: FactCategory.CHILDCARE_EXPENSE,
      domesticServiceExpense: FactCategory.HOUSEHOLD_HELP_EXPENSE,
      donationAmount: FactCategory.DONATION_DEDUCTION,
      insurancePremium: FactCategory.INSURANCE_DEDUCTION,
      pensionSavings111bis: FactCategory.PENSION_SAVINGS_111BIS,
      savingsHousing: FactCategory.SAVINGS_HOUSING,
      lrcp: FactCategory.LRCP_CONTRIBUTION,
      mortgageInterest: FactCategory.MORTGAGE_INTEREST,
    };

    return {
      name: field.name,
      value: field.value,
      confidence: field.confidence,
      snippet: field.snippet,
      category: categoryByField[field.name],
    };
  }

  private extractLocally(
    rawText: string,
    fileName: string,
    source: ExtractionSource,
  ): Omit<ReceiptAiExtractionResult, 'pageCount' | 'textCharacters'> {
    return extractDeterministicDocument(rawText, fileName, source);
  }
}
