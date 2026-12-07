import { Injectable, Logger } from '@nestjs/common';
import { AdminService, type CallableModel } from '../admin/admin.service';
import { DocumentType, FactCategory, type ModelRouteDto } from '@luxtax/contracts';
import { readDocumentText } from './text/document-text';
import { extractPdfPageImages, type PdfPageImage } from './text/pdf-images';
import { TesseractCliOcrEngine, type OcrEngine } from './ocr/ocr-engine';
import { invokeAiModel, type AiInferenceImage } from './extraction/ai-model-client';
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
  parseVisionExtraction,
  resolveExecutionChain,
  selectDocumentRouteTasks,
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
    // Supplied by the module's factory (and by tests) as any implementation of
    // the port. The default keeps a plain `new ReceiptAiVisionService(admin)`
    // working, with OCR simply unconfigured.
    private readonly ocrEngine: OcrEngine = new TesseractCliOcrEngine(),
    private readonly modelInvoker: typeof invokeAiModel = invokeAiModel,
  ) {}

  /**
   * Turns an uploaded document into candidate tax facts.
   *
   * Three outcomes, and the third is the one that used to lie:
   *  1. the file has a text layer (PDF) or is text → the deterministic parser
   *     reads it, and when it cannot extract figures/type, a routed TEXT model
   *     reads the extracted text;
   *  2. it has no text layer (photo, scan) and a vision model is registered →
   *     the model reads it, through a validated JSON contract;
   *  3. neither → local OCR runs (with TEXT-model fallback if layout is
   *     unrecognized), or the document is marked as needing OCR.
   */
  async processReceiptOrDocument(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null = null,
  ): Promise<ReceiptAiExtractionResult> {
    const documentText = readDocumentText(fileBuffer, mimeType);

    if (!documentText.needsOcr) {
      const parsed = this.extractLocally(documentText.text, fileName, documentText.source);
      if (parsed.fields.length > 0 && parsed.documentType !== DocumentType.UNKNOWN) {
        return { ...parsed, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
      }

      const textModel = await this.tryTextModels(
        documentText.text,
        fileName,
        hint,
        parsed.documentType,
        documentText.source,
      );
      if (textModel) {
        return { ...textModel, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
      }

      return { ...parsed, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
    }

    const vision = await this.tryVisionModels(fileBuffer, fileName, mimeType, hint);
    if (vision) {
      return { ...vision, pageCount: documentText.pageCount, textCharacters: documentText.detail.characters };
    }

    // A model endpoint is optional; a local OCR run is not. This is the path a
    // photographed receipt takes on a machine with no model registered.
    const ocr = await this.tryOcr(fileBuffer, fileName, mimeType, hint);
    if (ocr) {
      return { ...ocr, pageCount: documentText.pageCount, textCharacters: ocr.textCharacters };
    }

    return {
      documentType: DocumentType.UNKNOWN,
      confidence: 0,
      extractedSnippet: '',
      modelUsed: 'none',
      fields: [],
      source: 'NONE',
      pageCount: documentText.pageCount,
      needsOcr: true,
      reason:
        documentText.reason ??
        'This document could not be read. Configure an OCR engine or a vision model, or enter the figures manually.',
      textCharacters: documentText.detail.characters,
      rejectedFields: [],
    };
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
   */
  private async invokeRoutedModels(params: {
    capability: 'VISION' | 'TEXT';
    fileName: string;
    hint: DocumentType | null;
    preliminaryType?: DocumentType;
    prompt: string;
    images?: readonly AiInferenceImage[];
  }): Promise<{ model: CallableModel; parsed: VisionExtraction } | null> {
    let routes: readonly ModelRouteDto[];
    let models: readonly CallableModel[];
    try {
      [routes, models] = await Promise.all([
        this.adminService.getModelRoutes(),
        this.loadCallableModels(),
      ]);
    } catch (error) {
      this.logger.warn(`Could not resolve the ${params.capability} model chain: ${error}`);
      return null;
    }

    const tasks = selectDocumentRouteTasks(params.hint, params.preliminaryType);
    const routesByTask = new Map(routes.map((candidate) => [candidate.taskName, candidate]));
    const triedModelIds = new Set<string>();
    const failures: string[] = [];

    for (const taskName of tasks) {
      const route = routesByTask.get(taskName) ?? null;
      const chain = resolveExecutionChain(route, models, params.capability, `${taskName}:${params.fileName}`);
      if (chain.length === 0) continue;

      const timeoutMs = resolveRouteTimeoutMs(route?.timeoutMs);
      for (const model of chain) {
        if (triedModelIds.has(model.id)) continue;
        triedModelIds.add(model.id);

        try {
          const content = await this.modelInvoker({
            model,
            prompt: params.prompt,
            ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
            timeoutMs,
            jsonSchema: VISION_EXTRACTION_JSON_SCHEMA,
          });
          if (!content) {
            failures.push(`${model.displayName}: no answer`);
            continue;
          }

          const parsed = parseVisionExtraction(content);
          if (!parsed) {
            failures.push(`${model.displayName}: unreadable answer`);
            continue;
          }

          return { model, parsed };
        } catch (error) {
          failures.push(`${model.displayName}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (failures.length > 0) {
      this.logger.warn(
        `Every ${params.capability} model failed for ${params.fileName}: ${failures.join('; ')}`,
      );
    }
    return null;
  }

  private async tryTextModels(
    rawText: string,
    fileName: string,
    hint: DocumentType | null,
    preliminaryType: DocumentType,
    source: ExtractionSource,
  ): Promise<Omit<ReceiptAiExtractionResult, 'pageCount' | 'textCharacters'> | null> {
    if (!rawText.trim()) return null;

    const match = await this.invokeRoutedModels({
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

  /**
   * Calls the registered vision models in route order until one returns a
   * usable answer. A model that answers with prose, or with a field the engine
   * does not know, is a failed attempt — not a stored fact.
   */
  private async tryVisionModels(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null,
  ): Promise<ReceiptAiExtractionResult | null> {
    // Vision endpoints accept image MIME types, not raw PDFs.
    // For scanned PDFs, extract up to MAX_VISION_PAGES rendered page images.
    const images = this.resolveVisionImages(fileBuffer, mimeType);
    if (images.length === 0) return null;

    const match = await this.invokeRoutedModels({
      capability: 'VISION',
      fileName,
      hint,
      prompt: buildVisionPrompt(fileName, hint),
      images,
    });
    if (!match) return null;

    const { model, parsed } = match;
    return {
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
          ? 'The OCR model read this document but found no amount to extract. Check the scan or enter the figures manually.'
          : null,
      textCharacters: 0,
      rejectedFields: parsed.rejectedFields,
    };
  }

  /**
   * Reads pixels with the configured local OCR engine.
   *
   * Returns `null` when this is not an image, or when the engine is absent or
   * broken — the caller then reports the document as unreadable with the reason
   * the engine gave. A successful read goes through the same deterministic
   * parser as a PDF text layer, falling back to a routed TEXT model when the
   * layout yields no fields or remains UNKNOWN.
   */
  private async tryOcr(
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string,
    hint: DocumentType | null,
  ): Promise<Omit<ReceiptAiExtractionResult, 'pageCount'> | null> {
    const pageImages = this.pageImagesFor(fileBuffer, mimeType);
    if (pageImages.length === 0) return null;

    const texts: string[] = [];
    let sawFailure = false;
    let emptyReason: string | null = null;

    for (const page of pageImages) {
      const result = await this.ocrEngine.recognize(page.data, page.mimeType);

      if (result.status === 'NOT_CONFIGURED') {
        // The operator has to fix this, and the message has to say what to set.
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
        // The engine's own message is Leptonica's ("Corrupt JPEG data…"), which
        // is for the log, not for the person holding the receipt.
        sawFailure = true;
        this.logger.warn(`Local OCR failed for ${fileName}: ${result.reason}`);
      }
    }

    if (texts.length === 0) {
      // A blank page and a broken file need different advice.
      return this.unreadable(
        sawFailure
          ? 'The OCR engine could not read this file. The scan may be damaged, or too small or blurry to recognise. Try a sharper photo or enter the figures manually.'
          : emptyReason ?? 'The OCR engine found no readable text in this document.',
        this.ocrEngine.name,
      );
    }

    // Pages are joined with a newline: the parser reads line by line, and a
    // figure that continues the previous page would otherwise merge into it.
    const text = texts.join('\n');
    const parsed = this.extractLocally(text, fileName, 'OCR');
    if (parsed.fields.length === 0 || parsed.documentType === DocumentType.UNKNOWN) {
      const textModel = await this.tryTextModels(text, fileName, hint, parsed.documentType, 'OCR');
      if (textModel) {
        return { ...textModel, textCharacters: text.length };
      }
    }
    return { ...parsed, textCharacters: text.length, rejectedFields: [] };
  }

  /**
   * The images OCR should look at, for either kind of upload.
   *
   * An image is one page. A PDF has no pixels of its own unless it is a scan, in
   * which case each page carries one image XObject — that is what this pulls
   * out. A vector PDF with a text layer never reaches here, and a vector PDF
   * without one yields nothing, which the caller reports honestly.
   */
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

  /** A stored-but-unread document, with the reason the reader gave. */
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

  /** Attaches the fact category the engine expects to a model-provided field. */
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

  /**
   * Deterministic engine for Luxembourg receipts, crèche invoices, and tax
   * certificates. Runs over the text layer of a PDF or the body of a text file.
   */
  private extractLocally(
    rawText: string,
    fileName: string,
    source: ExtractionSource,
  ): Omit<ReceiptAiExtractionResult, 'pageCount' | 'textCharacters'> {
    return extractDeterministicDocument(rawText, fileName, source);
  }
}
