import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRouteDto } from '@luxtax/contracts';
import type { CallableModel } from '../src/modules/admin/admin.service';
import type { AiInferenceRequest } from '../src/modules/documents/extraction/ai-model-client';
import type { OcrEngine } from '../src/modules/documents/ocr/ocr-engine';
import {
  BulletinExtractorService,
  parseBulletinAiResponse,
  parseBulletinTextDeterministically,
} from '../src/modules/filing/bulletin-extractor.service';
import { FilingService } from '../src/modules/filing/filing.service';
import { buildPdf } from './support/pdf-fixture';

function makeCallableModel(overrides: Partial<CallableModel> & Pick<CallableModel, 'id'>): CallableModel {
  return {
    displayName: `Model ${overrides.id}`,
    providerType: 'HOSTED',
    modelIdentifier: overrides.id,
    capabilities: ['TEXT'],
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
  primaryModelId: string,
  overrides: Partial<ModelRouteDto> = {},
): ModelRouteDto {
  return {
    id: 'route-assessment-diff',
    taskName: 'assessment.compare_bulletin',
    primaryModelId,
    fallbackModelIds: [],
    promptVersion: 'assessment-v1.0',
    outputSchemaVersion: 'schema-assessment-v1',
    timeoutMs: 18_000,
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

const unconfiguredOcr: OcrEngine = {
  name: 'unconfigured',
  recognize: async () => ({
    status: 'NOT_CONFIGURED',
    text: '',
    engine: 'unconfigured',
    reason: 'No OCR engine configured.',
  }),
};

const VALID_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('IHDR-fake-scan-payload'),
]);

describe('parseBulletinTextDeterministically & parseBulletinAiResponse', () => {
  test('extracts standard French/German/English ACD bulletin fields deterministically', () => {
    const french = parseBulletinTextDeterministically([
      "Administration des contributions directes",
      "Bulletin d'imposition pour l'année 2025",
      'Date du bulletin: 15/09/2026',
      'Revenu imposable: 64 300,00 EUR',
      'Impôt sur le revenu dû: 12 450,00 EUR',
    ].join('\n'));

    assert.equal(french.bulletinDate, '2026-09-15');
    assert.equal(french.assessedTaxableIncome, '64300.00');
    assert.equal(french.assessedTaxDue, '12450.00');
    assert.ok(french.lineNotes.length >= 3);

    const german = parseBulletinTextDeterministically([
      'Steuerbescheid 2025',
      'Datum: 2026-10-03',
      'Zu versteuerndes Einkommen: 71.250,50 EUR',
      'Festgesetzte Einkommensteuer: 14.100,25 EUR',
    ].join('\n'));

    assert.equal(german.bulletinDate, '2026-10-03');
    assert.equal(german.assessedTaxableIncome, '71250.50');
    assert.equal(german.assessedTaxDue, '14100.25');

    const englishDots = parseBulletinTextDeterministically([
      "Date d'émission: 08.11.2026",
      'Taxable income: 55,000.00 EUR',
      'Tax due: 9,800.00 EUR',
    ].join('\n'));

    assert.equal(englishDots.bulletinDate, '2026-11-08');
    assert.equal(englishDots.assessedTaxableIncome, '55000.00');
    assert.equal(englishDots.assessedTaxDue, '9800.00');

    const integerGrouped = parseBulletinTextDeterministically([
      'Date du bulletin: 15/09/2026',
      'Revenu imposable: 64 300 EUR',
      'Impôt dû: 12.450 EUR',
    ].join('\n'));

    assert.equal(integerGrouped.bulletinDate, '2026-09-15');
    assert.equal(integerGrouped.assessedTaxableIncome, '64300.00');
    assert.equal(integerGrouped.assessedTaxDue, '12450.00');
  });

  test('extracts NBSP (\\u00a0) and NNBSP (\\u202f) grouped amounts without thousands truncation', () => {
    const nbspBulletin = parseBulletinTextDeterministically([
      'Date du bulletin: 15/09/2026',
      'Revenu imposable: 64\u00a0300,00 EUR',
      'Impôt sur le revenu dû: 12\u00a0450,00 EUR',
    ].join('\n'));

    assert.equal(nbspBulletin.bulletinDate, '2026-09-15');
    assert.equal(nbspBulletin.assessedTaxableIncome, '64300.00');
    assert.equal(nbspBulletin.assessedTaxDue, '12450.00');

    const nnbspBulletin = parseBulletinTextDeterministically([
      'Date du bulletin: 15/09/2026',
      'Revenu imposable: 1\u202f264\u202f300,50 EUR',
      'Impôt dû: 12\u202f450 EUR',
    ].join('\n'));

    assert.equal(nnbspBulletin.bulletinDate, '2026-09-15');
    assert.equal(nnbspBulletin.assessedTaxableIncome, '1264300.50');
    assert.equal(nnbspBulletin.assessedTaxDue, '12450.00');

    const aiParsed = parseBulletinAiResponse(
      JSON.stringify({
        bulletinDate: '2026-09-15',
        assessedTaxableIncome: '64\u00a0300,00 EUR',
        assessedTaxDue: '12\u202f450,00 EUR',
        lineNotes: ['Revenu imposable: 64\u00a0300,00 EUR'],
        confidence: 0.95,
      }),
    );
    assert.ok(aiParsed);
    assert.equal(aiParsed.assessedTaxableIncome, '64300.00');
    assert.equal(aiParsed.assessedTaxDue, '12450.00');
  });

  test('parseBulletinAiResponse validates date, normalizes amounts, clamps confidence, and caps lineNotes', () => {
    const longNote = 'x'.repeat(250);
    const notes = Array.from({ length: 12 }, (_, idx) => `Note ${idx}: ${longNote}`);
    const wrapped = [
      '```json',
      JSON.stringify({
        bulletinDate: '2026-09-15',
        assessedTaxableIncome: '64.300,00 EUR',
        assessedTaxDue: '12 450,00 EUR',
        lineNotes: notes,
        confidence: 1.8,
      }),
      '```',
    ].join('\n');

    const parsed = parseBulletinAiResponse(wrapped);
    assert.ok(parsed);
    assert.equal(parsed.bulletinDate, '2026-09-15');
    assert.equal(parsed.assessedTaxableIncome, '64300.00');
    assert.equal(parsed.assessedTaxDue, '12450.00');
    assert.equal(parsed.confidence, 1);
    assert.equal(parsed.lineNotes.length, 8);
    assert.equal(parsed.lineNotes[0].length, 200);

    const badDate = parseBulletinAiResponse(JSON.stringify({
      bulletinDate: '2026-02-30',
      assessedTaxableIncome: '50000',
      assessedTaxDue: 0,
      lineNotes: [],
      confidence: -0.5,
    }));
    assert.ok(badDate);
    assert.equal(badDate.bulletinDate, null);
    assert.equal(badDate.assessedTaxableIncome, '50000.00');
    assert.equal(badDate.assessedTaxDue, '0.00');
    assert.equal(badDate.confidence, 0);

    assert.equal(parseBulletinAiResponse('No JSON here at all'), null);
    assert.equal(
      parseBulletinAiResponse(JSON.stringify({
        bulletinDate: null,
        assessedTaxableIncome: null,
        assessedTaxDue: null,
        lineNotes: [],
        confidence: 0.2,
      })),
      null,
    );
  });
});

describe('BulletinExtractorService — assessment.compare_bulletin route', () => {
  test('extracts Luxembourg ACD Bulletin PDF text layer deterministically with zero AI calls', async () => {
    const textModel = makeCallableModel({
      id: 'mdl-bulletin-text',
      capabilities: ['TEXT'],
      decryptedApiKey: 'sk-unused',
    });

    let modelCalls = 0;
    const service = new BulletinExtractorService(
      makeAdminStub([makeRoute(textModel.id)], [textModel]),
      unconfiguredOcr,
      async () => {
        modelCalls += 1;
        return null;
      },
    );

    const pdf = buildPdf(
      [
        "BULLETIN D'IMPOSITION 2025",
        'Date du bulletin: 15/09/2026',
        'Revenu imposable: 64 300,00 EUR',
        'Impôt sur le revenu dû: 12 450,00 EUR',
      ],
      { compress: true },
    );

    const result = await service.extractBulletin({
      fileName: 'bulletin-2025.pdf',
      mimeType: 'application/pdf',
      fileContentBase64: pdf.toString('base64'),
    });

    assert.equal(modelCalls, 0);
    assert.equal(result.bulletinDate, '2026-09-15');
    assert.equal(result.assessedTaxableIncome, '64300.00');
    assert.equal(result.assessedTaxDue, '12450.00');
    assert.equal(result.source, 'TEXT_LAYER');
    assert.equal(result.modelUsed, 'local bulletin parser (no model)');
    assert.equal(result.reason, null);
    assert.ok(result.lineNotes.length >= 3);
  });

  test('falls back to routed TEXT model when PDF text layer is incomplete and passes timeoutMs + decryptedApiKey', async () => {
    const textModel = makeCallableModel({
      id: 'mdl-acd-text',
      displayName: 'ACD Bulletin LLM',
      capabilities: ['TEXT'],
      decryptedApiKey: 'sk-acd-text-secret',
    });

    const calls: AiInferenceRequest[] = [];
    const service = new BulletinExtractorService(
      makeAdminStub([makeRoute(textModel.id, { timeoutMs: 31_000 })], [textModel]),
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          bulletinDate: null,
          assessedTaxableIncome: '72400.00',
          assessedTaxDue: '15120.50',
          lineNotes: ['Assiette fiscale nette: 72 400,00 EUR'],
          confidence: 0.92,
        });
      },
    );

    const nonStandardPdf = buildPdf([
      'NOTIFICATION FISCALE ANNUELLE 2025',
      'Date du bulletin: 22/09/2026',
      'Assiette fiscale nette retenue par le bureau RTS: 72 400,00 euros',
      'Contribution globale liquidee pour exercice: 15 120,50 euros',
    ]);

    const result = await service.extractBulletin({
      fileName: 'acd-nonstandard.pdf',
      mimeType: 'application/pdf',
      fileContentBase64: nonStandardPdf.toString('base64'),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, textModel.id);
    assert.equal(calls[0].model.decryptedApiKey, 'sk-acd-text-secret');
    assert.equal(calls[0].timeoutMs, 31_000);
    assert.equal(calls[0].images, undefined);
    assert.match(calls[0].prompt, /72 400,00/);

    assert.equal(result.bulletinDate, '2026-09-22'); // preserved deterministic date fallback
    assert.equal(result.assessedTaxableIncome, '72400.00');
    assert.equal(result.assessedTaxDue, '15120.50');
    assert.equal(result.source, 'TEXT_LAYER');
    assert.equal(result.modelUsed, 'ACD Bulletin LLM');
    assert.equal(result.reason, null);
  });

  test('routes scanned PNG bulletin to VISION model with route timeoutMs and decrypted API key', async () => {
    const visionModel = makeCallableModel({
      id: 'mdl-acd-vision',
      displayName: 'ACD Vision Pro',
      capabilities: ['VISION'],
      decryptedApiKey: 'sk-acd-vision-secret',
    });

    const calls: AiInferenceRequest[] = [];
    const service = new BulletinExtractorService(
      makeAdminStub([makeRoute(visionModel.id, { timeoutMs: 42_000 })], [visionModel]),
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          bulletinDate: '2026-10-12',
          assessedTaxableIncome: '58900.00',
          assessedTaxDue: '10340.00',
          lineNotes: ['Revenu imposable 58 900,00 EUR', 'Cote d impôt 10 340,00 EUR'],
          confidence: 0.94,
        });
      },
    );

    const result = await service.extractBulletin({
      fileName: 'bulletin-scan.png',
      mimeType: 'image/png',
      fileContentBase64: VALID_PNG.toString('base64'),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, visionModel.id);
    assert.equal(calls[0].model.decryptedApiKey, 'sk-acd-vision-secret');
    assert.equal(calls[0].timeoutMs, 42_000);
    assert.equal(calls[0].images?.length, 1);
    assert.equal(calls[0].images?.[0].mimeType, 'image/png');

    assert.equal(result.bulletinDate, '2026-10-12');
    assert.equal(result.assessedTaxableIncome, '58900.00');
    assert.equal(result.assessedTaxDue, '10340.00');
    assert.equal(result.source, 'VISION');
    assert.equal(result.modelUsed, 'ACD Vision Pro');
    assert.equal(result.reason, null);
  });

  test('activeRolloutPercentage: 0 skips AI model and returns OCR / deterministic fallback honestly', async () => {
    const visionAndTextModel = makeCallableModel({
      id: 'mdl-disabled-rollout',
      capabilities: ['VISION', 'TEXT'],
      decryptedApiKey: 'sk-must-not-be-called',
    });

    let modelCalls = 0;
    const stubOcr: OcrEngine = {
      name: 'stub-ocr',
      recognize: async () => ({
        status: 'TEXT',
        text: [
          'Date du bulletin: 18/09/2026',
          'Revenu imposable: 49 500,00 EUR',
          'Impôt sur le revenu dû: 7 210,00 EUR',
        ].join('\n'),
        engine: 'stub-ocr',
        reason: null,
      }),
    };

    const service = new BulletinExtractorService(
      makeAdminStub(
        [makeRoute(visionAndTextModel.id, { activeRolloutPercentage: 0 })],
        [visionAndTextModel],
      ),
      stubOcr,
      async () => {
        modelCalls += 1;
        return null;
      },
    );

    const ocrResult = await service.extractBulletin({
      fileName: 'bulletin-rollout-zero.png',
      mimeType: 'image/png',
      fileContentBase64: VALID_PNG.toString('base64'),
    });

    assert.equal(modelCalls, 0);
    assert.equal(ocrResult.source, 'OCR');
    assert.equal(ocrResult.bulletinDate, '2026-09-18');
    assert.equal(ocrResult.assessedTaxableIncome, '49500.00');
    assert.equal(ocrResult.assessedTaxDue, '7210.00');
    assert.equal(ocrResult.reason, null);

    // When OCR is also unavailable, returns source: 'NONE' with an honest reason.
    const unreadableService = new BulletinExtractorService(
      makeAdminStub(
        [makeRoute(visionAndTextModel.id, { activeRolloutPercentage: 0 })],
        [visionAndTextModel],
      ),
      unconfiguredOcr,
      async () => {
        modelCalls += 1;
        return null;
      },
    );

    const noneResult = await unreadableService.extractBulletin({
      fileName: 'bulletin-unreadable.png',
      mimeType: 'image/png',
      fileContentBase64: VALID_PNG.toString('base64'),
    });

    assert.equal(modelCalls, 0);
    assert.equal(noneResult.source, 'NONE');
    assert.equal(noneResult.assessedTaxableIncome, null);
    assert.equal(noneResult.assessedTaxDue, null);
    assert.ok(noneResult.reason && noneResult.reason.length > 0);
  });

  test('falls back from failed VISION to OCR and optional TEXT chain, and caps scanned PDFs at 4 pages', async () => {
    const dualModel = makeCallableModel({
      id: 'mdl-dual-acd',
      displayName: 'Dual ACD Model',
      capabilities: ['VISION', 'TEXT'],
      decryptedApiKey: 'sk-dual-key',
    });

    const calls: AiInferenceRequest[] = [];
    const incompleteOcr: OcrEngine = {
      name: 'stub-ocr',
      recognize: async () => ({
        status: 'TEXT',
        text: 'Date du bulletin: 19/09/2026\nBase imposable retenue: 61 000 EUR\nSolde cote: 11 200 EUR',
        engine: 'stub-ocr',
        reason: null,
      }),
    };

    const fallbackService = new BulletinExtractorService(
      makeAdminStub([makeRoute(dualModel.id, { timeoutMs: 22_000 })], [dualModel]),
      incompleteOcr,
      async (req) => {
        calls.push(req);
        if (req.images && req.images.length > 0) {
          return 'not valid json';
        }
        return JSON.stringify({
          bulletinDate: null,
          assessedTaxableIncome: '61000.00',
          assessedTaxDue: '11200.00',
          lineNotes: ['Base imposable retenue: 61 000 EUR'],
          confidence: 0.91,
        });
      },
    );

    const fallbackResult = await fallbackService.extractBulletin({
      fileName: 'scan-vision-fail.png',
      mimeType: 'image/png',
      fileContentBase64: VALID_PNG.toString('base64'),
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].images?.length, 1);
    assert.equal(calls[1].images, undefined);
    assert.equal(fallbackResult.source, 'OCR');
    assert.equal(fallbackResult.modelUsed, 'Dual ACD Model');
    assert.equal(fallbackResult.bulletinDate, '2026-09-19');
    assert.equal(fallbackResult.assessedTaxableIncome, '61000.00');
    assert.equal(fallbackResult.assessedTaxDue, '11200.00');

    // Build a 5-page scanned PDF and verify vision receives at most 4 images.
    const pageImages = ['P1', 'P2', 'P3', 'P4', 'P5'].map((tag) =>
      Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.from(`JPEG_${tag}_`, 'ascii'),
        Buffer.alloc(128, 0xaa),
      ]),
    );
    const pdfChunks: Buffer[] = [
      Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n', 'latin1'),
      Buffer.from(
        `2 0 obj << /Type /Pages /Kids [${pageImages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count 5 >> endobj\n`,
        'latin1',
      ),
    ];
    pageImages.forEach((imgBytes, idx) => {
      const pageNum = 3 + idx * 3;
      const contentNum = pageNum + 1;
      const imageNum = pageNum + 2;
      const content = 'q 200 0 0 200 0 0 cm /Im0 Do Q';
      pdfChunks.push(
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
    pdfChunks.push(Buffer.from('trailer << /Root 1 0 R >>\n%%EOF', 'latin1'));
    const fivePagePdf = Buffer.concat(pdfChunks);

    const visionCalls: AiInferenceRequest[] = [];
    const multiPageService = new BulletinExtractorService(
      makeAdminStub([makeRoute(dualModel.id)], [dualModel]),
      unconfiguredOcr,
      async (req) => {
        visionCalls.push(req);
        return JSON.stringify({
          bulletinDate: '2026-09-25',
          assessedTaxableIncome: '75000.00',
          assessedTaxDue: '16000.00',
          lineNotes: ['Page 1 summary'],
          confidence: 0.93,
        });
      },
    );

    const multiPageResult = await multiPageService.extractBulletin({
      fileName: 'five-page-bulletin.pdf',
      mimeType: 'application/pdf',
      fileContentBase64: fivePagePdf.toString('base64'),
    });

    assert.equal(visionCalls.length, 1);
    assert.equal(visionCalls[0].images?.length, 4);
    assert.equal(multiPageResult.source, 'VISION');
    assert.equal(multiPageResult.assessedTaxableIncome, '75000.00');
  });

  test('FilingService.extractAssessmentBulletin validates workspace, enforces upload guard, and never creates an Assessment row', async () => {
    let assessmentCreated = 0;
    const prismaStub = {
      taxYearWorkspace: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === 'ws-1' ? { id: 'ws-1' } : null,
      },
      assessment: {
        create: async () => {
          assessmentCreated += 1;
          return {};
        },
      },
    };
    const extractor = new BulletinExtractorService(makeAdminStub([], []), unconfiguredOcr);
    const filingService = new FilingService(
      prismaStub as never,
      {} as never,
      {} as never,
      extractor,
    );

    const pdf = buildPdf([
      'Date du bulletin: 15/09/2026',
      'Revenu imposable: 64 300,00 EUR',
      'Impôt sur le revenu dû: 12 450,00 EUR',
    ]);

    const candidate = await filingService.extractAssessmentBulletin('ws-1', {
      fileName: 'bulletin.pdf',
      mimeType: 'application/pdf',
      fileContentBase64: pdf.toString('base64'),
    });

    assert.equal(assessmentCreated, 0);
    assert.equal(candidate.assessedTaxableIncome, '64300.00');
    assert.equal(candidate.assessedTaxDue, '12450.00');

    await assert.rejects(
      () =>
        filingService.extractAssessmentBulletin('ws-1', {
          fileName: 'spoofed.png',
          mimeType: 'image/png',
          fileContentBase64: pdf.toString('base64'),
        }),
      /does not match/,
    );
  });
});
