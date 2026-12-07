import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DocumentType } from '@luxtax/contracts';
import type { ModelRouteDto } from '@luxtax/contracts';
import type { CallableModel } from '../src/modules/admin/admin.service';
import type { AiInferenceRequest } from '../src/modules/documents/extraction/ai-model-client';
import { VISION_EXTRACTION_JSON_SCHEMA } from '../src/modules/documents/extraction/vision-contract';
import type { OcrEngine } from '../src/modules/documents/ocr/ocr-engine';
import { ReceiptAiVisionService } from '../src/modules/documents/receipt-ai-vision.service';
import { DocumentsService } from '../src/modules/documents/documents.service';
import { buildPdf } from './support/pdf-fixture';

function makeCallableModel(overrides: Partial<CallableModel> & Pick<CallableModel, 'id'>): CallableModel {
  return {
    displayName: `Model ${overrides.id}`,
    providerType: 'HOSTED',
    modelIdentifier: overrides.id,
    capabilities: ['VISION'],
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

function makeRoute(
  taskName: string,
  primaryModelId: string,
  overrides: Partial<ModelRouteDto> = {},
): ModelRouteDto {
  return {
    id: `route-${taskName}`,
    taskName,
    primaryModelId,
    fallbackModelIds: [],
    promptVersion: 'v1',
    outputSchemaVersion: 'schema-v1',
    timeoutMs: 20_000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
    ...overrides,
  };
}

function makeAdminStub(routes: readonly ModelRouteDto[], callableModels: readonly CallableModel[]) {
  return {
    getModelRoutes: async () => routes,
    getCallableModels: async () => callableModels,
    getModels: async () => callableModels,
  } as never;
}

function makeFakeJpeg(tag: string): Buffer {
  // Valid JPEG SOI + ASCII tag + padding bytes (never contains PDF 'endobj'/'endstream').
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`JPEG_${tag}_`, 'ascii'),
    Buffer.alloc(128, 0xaa),
  ]);
}

/**
 * Builds a minimal scanned PDF with N pages, each containing one /DCTDecode image XObject
 * with dimensions >= 200x200 so `extractPdfPageImages` returns all N pages in order.
 */
function buildScannedPdf(pageTags: readonly string[]): { pdf: Buffer; pageImages: Buffer[] } {
  const pageImages = pageTags.map((tag) => makeFakeJpeg(tag));
  const chunks: Buffer[] = [
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n', 'latin1'),
  ];

  const pageRefs = pageTags.map((_, idx) => `${3 + idx * 3} 0 R`).join(' ');
  chunks.push(
    Buffer.from(`2 0 obj << /Type /Pages /Kids [${pageRefs}] /Count ${pageTags.length} >> endobj\n`, 'latin1'),
  );

  pageTags.forEach((_, idx) => {
    const pageNum = 3 + idx * 3;
    const contentNum = pageNum + 1;
    const imageNum = pageNum + 2;
    const content = 'q 200 0 0 200 0 0 cm /Im0 Do Q';
    const imgBytes = pageImages[idx];

    chunks.push(
      Buffer.from(
        `${pageNum} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im0 ${imageNum} 0 R >> >> /Contents ${contentNum} 0 R >> endobj\n`,
        'latin1',
      ),
      Buffer.from(
        `${contentNum} 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj\n`,
        'latin1',
      ),
      Buffer.from(
        `${imageNum} 0 obj << /Type /XObject /Subtype /Image /Width 200 /Height 200 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgBytes.length} >> stream\n`,
        'latin1',
      ),
      imgBytes,
      Buffer.from('\nendstream endobj\n', 'latin1'),
    );
  });

  chunks.push(Buffer.from('trailer << /Root 1 0 R >>\n%%EOF', 'latin1'));
  return { pdf: Buffer.concat(chunks), pageImages };
}

const unconfiguredOcr: OcrEngine = {
  name: 'unconfigured',
  recognize: async () => ({
    status: 'NOT_CONFIGURED',
    text: '',
    engine: 'unconfigured',
    reason: 'No OCR engine configured.',
  }),
};

describe('document routing runtime', () => {
  test('FREELANCE_INVOICE image dispatches document.extract.freelance_invoice first with route timeoutMs & decrypted key, and falls back to document.ocr.receipt_scan', async () => {
    const freelanceVision = makeCallableModel({
      id: 'mdl-freelance-vision',
      displayName: 'Freelance Vision Pro',
      capabilities: ['VISION'],
      decryptedApiKey: 'sk-freelance-secret',
    });
    const receiptVision = makeCallableModel({
      id: 'mdl-receipt-vision',
      displayName: 'Receipt Vision Fallback',
      capabilities: ['VISION'],
      decryptedApiKey: 'sk-receipt-secret',
    });

    const invocations: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.extract.freelance_invoice', freelanceVision.id, { timeoutMs: 45_000 }),
          makeRoute('document.ocr.receipt_scan', receiptVision.id, { timeoutMs: 15_000 }),
        ],
        [freelanceVision, receiptVision],
      ),
      unconfiguredOcr,
      async (req) => {
        invocations.push(req);
        return JSON.stringify({
          documentType: 'FREELANCE_INVOICE',
          confidence: 0.97,
          snippet: 'Consulting fee EUR 2400.00',
          fields: [{ name: 'freelanceRevenue', value: '2400.00', confidence: 0.97, snippet: 'Total 2400.00' }],
        });
      },
    );

    const jpg = makeFakeJpeg('freelance');
    const result = await service.processReceiptOrDocument(
      jpg,
      'client-invoice.jpg',
      'image/jpeg',
      DocumentType.FREELANCE_INVOICE,
    );

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].model.id, freelanceVision.id);
    assert.equal(invocations[0].model.decryptedApiKey, 'sk-freelance-secret');
    assert.equal(invocations[0].timeoutMs, 45_000);
    assert.equal(invocations[0].images?.length, 1);
    assert.equal(invocations[0].jsonSchema, VISION_EXTRACTION_JSON_SCHEMA);

    assert.equal(result.source, 'VISION');
    assert.equal(result.modelUsed, 'Freelance Vision Pro');
    assert.equal(result.documentType, DocumentType.FREELANCE_INVOICE);
    assert.equal(result.fields.length, 1);
    assert.equal(result.fields[0].name, 'freelanceRevenue');
    assert.equal(result.fields[0].value, '2400.00');

    // Fallback when specific route has no active HTTP vision model (e.g. only built-in rule parser).
    const fallbackCalls: AiInferenceRequest[] = [];
    const builtinParser = makeCallableModel({
      id: 'builtin-rule-parser',
      capabilities: ['TEXT'],
      endpointUrl: undefined,
      isCustom: false,
      runtimeKind: 'IN_PROCESS',
    });

    const fallbackService = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.extract.freelance_invoice', builtinParser.id, { timeoutMs: 12_000 }),
          makeRoute('document.ocr.receipt_scan', receiptVision.id, { timeoutMs: 28_000 }),
        ],
        [builtinParser, receiptVision],
      ),
      unconfiguredOcr,
      async (req) => {
        fallbackCalls.push(req);
        return JSON.stringify({
          documentType: 'FREELANCE_INVOICE',
          confidence: 0.91,
          snippet: 'Honoraires 1800.00 EUR',
          fields: [{ name: 'freelanceRevenue', value: '1800.00', confidence: 0.91, snippet: '1800.00' }],
        });
      },
    );

    const fallbackResult = await fallbackService.processReceiptOrDocument(
      jpg,
      'client-invoice-2.jpg',
      'image/jpeg',
      DocumentType.FREELANCE_INVOICE,
    );

    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0].model.id, receiptVision.id);
    assert.equal(fallbackCalls[0].timeoutMs, 28_000);
    assert.equal(fallbackResult.modelUsed, 'Receipt Vision Fallback');
    assert.equal(fallbackResult.fields[0].value, '1800.00');
  });

  test('standard Luxembourg salary certificate PDF resolves deterministically via TEXT_LAYER with zero model invocations', async () => {
    const textModel = makeCallableModel({
      id: 'mdl-salary-text',
      displayName: 'Salary LLM',
      capabilities: ['TEXT'],
      decryptedApiKey: 'sk-text',
    });

    let modelCalls = 0;
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [makeRoute('document.extract.salary_certificate', textModel.id, { timeoutMs: 18_000 })],
        [textModel],
      ),
      unconfiguredOcr,
      async () => {
        modelCalls += 1;
        return null;
      },
    );

    const pdf = buildPdf(
      [
        'CERTIFICAT DE REMUNERATION 2025',
        'Employeur: Societe Generale Luxembourg',
        '101. Remuneration brute: 76 800,00 EUR',
        '103. Cotisations sociales: 9 000,00 EUR',
        '105. Retenue d impot: 13 950,00 EUR',
      ],
      { compress: true },
    );

    const result = await service.processReceiptOrDocument(
      pdf,
      'certificat-2025.pdf',
      'application/pdf',
      DocumentType.SALARY_CERTIFICATE,
    );

    assert.equal(modelCalls, 0);
    assert.equal(result.source, 'TEXT_LAYER');
    assert.equal(result.modelUsed, 'local rule parser (no model)');
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    const byName = new Map(result.fields.map((f) => [f.name, f]));
    assert.equal(byName.get('grossSalary')?.value, '76800.00');
    assert.equal(byName.get('withholdingTax')?.value, '13950.00');
  });

  test('non-standard PDF text layer with 0 deterministic fields calls routed TEXT model without images and returns modelUsed', async () => {
    const salaryTextModel = makeCallableModel({
      id: 'mdl-salary-text',
      displayName: 'Mistral Salary Extractor',
      capabilities: ['TEXT'],
      decryptedApiKey: 'sk-mistral-salary',
    });

    const invocations: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [makeRoute('document.extract.salary_certificate', salaryTextModel.id, { timeoutMs: 32_000 })],
        [salaryTextModel],
      ),
      unconfiguredOcr,
      async (req) => {
        invocations.push(req);
        return JSON.stringify({
          documentType: 'SALARY_CERTIFICATE',
          confidence: 0.93,
          snippet: 'Annual gross paid: 84500.00 EUR',
          fields: [
            { name: 'grossSalary', value: '84500.00', confidence: 0.94, snippet: 'Annual gross paid: 84500.00' },
            { name: 'withholdingTax', value: '16200.00', confidence: 0.92, snippet: 'Tax deducted: 16200.00' },
          ],
        });
      },
    );

    // Non-standard layout: avoids numbered code lines (101/102/103/105/141) so deterministic parser yields 0 fields.
    const nonStandardPdf = buildPdf([
      'CERTIFICAT DE REMUNERATION ANNUEL 2025',
      'Kirchberg Holdings S.A. - Etat recapitulatif pour employe Jean Dupont',
      'Emoluments annuels bruts verses: quatre-vingt-quatre mille cinq cents euros (84500.00 EUR)',
      'Retenue fiscale operee a la source: seize mille deux cents euros (16200.00 EUR)',
    ]);

    const result = await service.processReceiptOrDocument(
      nonStandardPdf,
      'non-standard-salary.pdf',
      'application/pdf',
      null,
    );

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].model.id, salaryTextModel.id);
    assert.equal(invocations[0].model.decryptedApiKey, 'sk-mistral-salary');
    assert.equal(invocations[0].timeoutMs, 32_000);
    assert.equal(invocations[0].images, undefined);
    assert.equal(invocations[0].jsonSchema, VISION_EXTRACTION_JSON_SCHEMA);
    assert.match(invocations[0].prompt, /Document text:/);
    assert.match(invocations[0].prompt, /84500\.00 EUR/);

    assert.equal(result.source, 'TEXT_LAYER');
    assert.equal(result.modelUsed, 'Mistral Salary Extractor');
    assert.equal(result.needsOcr, false);
    assert.equal(result.reason, null);
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    const byName = new Map(result.fields.map((f) => [f.name, f]));
    assert.equal(byName.get('grossSalary')?.value, '84500.00');
    assert.equal(byName.get('withholdingTax')?.value, '16200.00');
  });

  test('OCR text with unrecognized layout (0 deterministic fields) falls back to routed TEXT model and returns source OCR', async () => {
    const textModel = makeCallableModel({
      id: 'mdl-ocr-text-llm',
      displayName: 'Claude Text Structurer',
      capabilities: ['TEXT'],
      decryptedApiKey: 'sk-ant-text',
    });

    const ocrEngine: OcrEngine = {
      name: 'stub-ocr',
      recognize: async () => ({
        status: 'TEXT',
        text: 'Statement of annual residential loan charges - Bank Alpha - Paid sum: 4120.50',
        engine: 'stub-ocr',
        reason: null,
      }),
    };

    const invocations: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.extract.mortgage_certificate', textModel.id, { timeoutMs: 25_000 }),
          makeRoute('document.ocr.receipt_scan', textModel.id, { timeoutMs: 15_000 }),
        ],
        [textModel],
      ),
      ocrEngine,
      async (req) => {
        invocations.push(req);
        return JSON.stringify({
          documentType: 'MORTGAGE_CERTIFICATE',
          confidence: 0.9,
          snippet: 'Paid sum: 4120.50',
          fields: [{ name: 'mortgageInterest', value: '4120.50', confidence: 0.9, snippet: 'Paid sum: 4120.50' }],
        });
      },
    );

    const jpg = makeFakeJpeg('ocr-fallback');
    const result = await service.processReceiptOrDocument(
      jpg,
      'unusual-mortgage.jpg',
      'image/jpeg',
      DocumentType.MORTGAGE_CERTIFICATE,
    );

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].model.id, textModel.id);
    assert.equal(invocations[0].images, undefined);
    assert.equal(invocations[0].timeoutMs, 25_000);
    assert.match(invocations[0].prompt, /Paid sum: 4120\.50/);

    assert.equal(result.source, 'OCR');
    assert.equal(result.modelUsed, 'Claude Text Structurer');
    assert.equal(result.needsOcr, false);
    assert.equal(result.reason, null);
    assert.equal(result.documentType, DocumentType.MORTGAGE_CERTIFICATE);
    assert.equal(result.fields.length, 1);
    assert.equal(result.fields[0].name, 'mortgageInterest');
    assert.equal(result.fields[0].value, '4120.50');
  });

  test('route with activeRolloutPercentage: 0 skips HTTP models completely and falls through to local OCR', async () => {
    const visionModel = makeCallableModel({
      id: 'mdl-vision-off',
      capabilities: ['VISION', 'TEXT'],
      decryptedApiKey: 'sk-unused',
    });

    let invocations = 0;
    const ocrEngine: OcrEngine = {
      name: 'stub-ocr',
      recognize: async () => ({
        status: 'TEXT',
        text: 'CERTIFICAT DE REMUNERATION 2025\n101. Remuneration brute: 55000.00 EUR',
        engine: 'stub-ocr',
        reason: null,
      }),
    };

    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.ocr.receipt_scan', visionModel.id, { activeRolloutPercentage: 0 }),
        ],
        [visionModel],
      ),
      ocrEngine,
      async () => {
        invocations += 1;
        return null;
      },
    );

    const result = await service.processReceiptOrDocument(
      makeFakeJpeg('rollout-zero'),
      'scan-rollout-zero.jpg',
      'image/jpeg',
    );

    assert.equal(invocations, 0);
    assert.equal(result.source, 'OCR');
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    assert.equal(result.fields[0]?.value, '55000.00');
  });

  test('multi-page scanned PDF sends all page images up to MAX_VISION_PAGES = 4 in request.images', async () => {
    const visionModel = makeCallableModel({
      id: 'mdl-multipage-vision',
      displayName: 'MultiPage Vision',
      capabilities: ['VISION'],
    });

    const recordedRequests: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [makeRoute('document.ocr.receipt_scan', visionModel.id, { timeoutMs: 60_000 })],
        [visionModel],
      ),
      unconfiguredOcr,
      async (req) => {
        recordedRequests.push(req);
        return JSON.stringify({
          documentType: 'RECEIPT',
          confidence: 0.92,
          snippet: 'Total page 2: 320.00 EUR',
          fields: [{ name: 'invoiceExpense', value: '320.00', confidence: 0.92, snippet: '320.00 EUR' }],
        });
      },
    );

    const twoPage = buildScannedPdf(['P1', 'P2']);
    const twoPageResult = await service.processReceiptOrDocument(twoPage.pdf, 'two-pages.pdf', 'application/pdf');

    assert.equal(twoPageResult.source, 'VISION');
    assert.equal(twoPageResult.pageCount, 2);
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].images?.length, 2);
    assert.equal(recordedRequests[0].images?.[0].mimeType, 'image/jpeg');
    assert.ok(recordedRequests[0].images?.[0].data.includes(Buffer.from('JPEG_P1_', 'ascii')));
    assert.ok(recordedRequests[0].images?.[1].data.includes(Buffer.from('JPEG_P2_', 'ascii')));

    // 6-page scanned PDF caps at 4 images.
    const sixPage = buildScannedPdf(['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
    const sixPageResult = await service.processReceiptOrDocument(sixPage.pdf, 'six-pages.pdf', 'application/pdf');

    assert.equal(sixPageResult.pageCount, 6);
    assert.equal(recordedRequests.length, 2);
    assert.equal(recordedRequests[1].images?.length, 4);
    assert.ok(recordedRequests[1].images?.[3].data.includes(Buffer.from('JPEG_P4_', 'ascii')));
  });

  test('deduplicates failing model IDs across fallback routes, clamps timeoutMs, and supports stubs lacking getCallableModels', async () => {
    const flakyModel = makeCallableModel({
      id: 'mdl-flaky',
      displayName: 'Flaky Vision',
      capabilities: ['VISION'],
    });
    const backupModel = makeCallableModel({
      id: 'mdl-backup',
      displayName: 'Backup Vision',
      capabilities: ['VISION'],
    });

    const calls: AiInferenceRequest[] = [];
    const legacyStubWithoutGetCallableModels = {
      getModelRoutes: async () => [
        makeRoute('document.extract.business_expense', flakyModel.id, { timeoutMs: 300_000 }),
        makeRoute('document.ocr.receipt_scan', flakyModel.id, {
          fallbackModelIds: [backupModel.id],
          timeoutMs: 500,
        }),
      ],
      getModels: async () => [flakyModel, backupModel],
    } as never;

    const service = new ReceiptAiVisionService(
      legacyStubWithoutGetCallableModels,
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        if (req.model.id === flakyModel.id) {
          return 'not json at all';
        }
        return JSON.stringify({
          documentType: 'BUSINESS_EXPENSE',
          confidence: 0.88,
          snippet: 'AWS Cloud Invoice 99.00 EUR',
          fields: [{ name: 'businessExpense', value: '99.00', confidence: 0.88, snippet: '99.00 EUR' }],
        });
      },
    );

    const result = await service.processReceiptOrDocument(
      makeFakeJpeg('dedup-timeout'),
      'aws-invoice.jpg',
      'image/jpeg',
      DocumentType.BUSINESS_EXPENSE,
    );

    assert.equal(calls.length, 2, 'flakyModel must not be called twice across fallback routes');
    assert.equal(calls[0].model.id, flakyModel.id);
    assert.equal(calls[0].timeoutMs, 180_000);
    assert.equal(calls[1].model.id, backupModel.id);
    assert.equal(calls[1].timeoutMs, 20_000);
    assert.equal(result.modelUsed, 'Backup Vision');
    assert.equal(result.fields[0]?.name, 'businessExpense');
    assert.equal(result.fields[0]?.value, '99.00');
  });

  test('DocumentsService.prototype no longer contains dead extractFromText or normalizeAmount methods', () => {
    assert.equal('extractFromText' in DocumentsService.prototype, false);
    assert.equal('normalizeAmount' in DocumentsService.prototype, false);
  });
});
