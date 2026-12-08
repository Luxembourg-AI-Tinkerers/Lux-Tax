import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { DocumentType, type ModelRouteDto } from '@luxtax/contracts';
import type { CallableModel } from '../src/modules/admin/admin.service';
import type { AiInferenceRequest } from '../src/modules/documents/extraction/ai-model-client';
import { invokeAiModel } from '../src/modules/documents/extraction/ai-model-client';
import { extractDeterministicDocument } from '../src/modules/documents/extraction/deterministic-parser';
import { parseVisionExtraction } from '../src/modules/documents/extraction/vision-contract';
import type { OcrEngine } from '../src/modules/documents/ocr/ocr-engine';
import { ReceiptAiVisionService } from '../src/modules/documents/receipt-ai-vision.service';
import { extractPdfPageImages } from '../src/modules/documents/text/pdf-images';
import { assessTextQuality, extractPdfText } from '../src/modules/documents/text/pdf-text';
import { buildPdf } from './support/pdf-fixture';

function makeCallableModel(
  overrides: Partial<CallableModel> & Pick<CallableModel, 'id'>,
): CallableModel {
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

function makeAdminStub(
  routes: readonly ModelRouteDto[],
  callableModels: readonly CallableModel[],
) {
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
    reason: 'No OCR engine configured. Set OCR_TESSERACT_PATH.',
  }),
};

function makeFakeJpeg(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`JPEG_${tag}_`, 'ascii'),
    Buffer.alloc(128, 0xaa),
  ]);
}

describe('PDF text extraction — Form XObjects, AcroForm, single-char fonts, punctuation', () => {
  test('extracts text drawn inside a Form XObject (/Subtype /Form invoked via Do)', () => {
    const pageContent = 'q 1 0 0 1 0 0 cm /Fm0 Do Q';
    const formStream = [
      'BT /F 11 Tf 72 720 Td (CERTIFICAT DE REVENUS 2025) Tj',
      '0 -16 Td (Revenu brut annuel: 68.500,00 EUR) Tj',
      '0 -16 Td (Cotisations sociales deductibles: 8.200,00 EUR) Tj',
      '0 -16 Td (Impot retenu: 11.450,00 EUR) Tj ET',
    ].join('\n');

    const pdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        `5 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /Font << /F 6 0 R >> >> /Length ${formStream.length} >> stream\n${formStream}\nendstream endobj`,
        '6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj',
        'trailer << /Root 1 0 R >>',
        '%%EOF',
      ].join('\n'),
      'latin1',
    );

    const extracted = extractPdfText(pdf);
    assert.match(extracted.text, /CERTIFICAT DE REVENUS 2025/);
    assert.match(extracted.text, /68\.500,00 EUR/);
    assert.equal(assessTextQuality(extracted.text).looksLikeScan, false);
  });

  test('extracts filled AcroForm widget field values (e.g. official Modele 160 PDF)', () => {
    const pageContent = 'BT /F1 11 Tf 72 720 Td (Certificat de salaire modele 160 annee 2025) Tj ET';
    const pdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R 7 0 R 8 0 R] >> >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R /Annots [6 0 R 7 0 R 8 0 R] >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj',
        '6 0 obj << /Type /Annot /Subtype /Widget /FT /Tx /T (TOTREM) /V (72.400,00) >> endobj',
        '7 0 obj << /Type /Annot /Subtype /Widget /FT /Tx /T (COTDED) /V (8.650,00) >> endobj',
        '8 0 obj << /Type /Annot /Subtype /Widget /FT /Tx /T (IMPRET) /V (12.100,00) >> endobj',
        'trailer << /Root 1 0 R >>',
        '%%EOF',
      ].join('\n'),
      'latin1',
    );

    const extracted = extractPdfText(pdf);
    assert.match(extracted.text, /TOTREM:\s*72\.400,00/);
    assert.match(extracted.text, /COTDED:\s*8\.650,00/);
    assert.match(extracted.text, /IMPRET:\s*12\.100,00/);

    const parsed = extractDeterministicDocument(extracted.text, 'modele160-2025.pdf', 'TEXT_LAYER');
    assert.equal(parsed.documentType, DocumentType.SALARY_CERTIFICATE);
    const byName = new Map(parsed.fields.map((f) => [f.name, f.value]));
    assert.equal(byName.get('grossSalary'), '72400.00');
    assert.equal(byName.get('socialSecurity'), '8650.00');
    assert.equal(byName.get('withholdingTax'), '12100.00');
  });

  test('assessTextQuality counts French typography (curly quotes, guillemets, dashes, degree) as printable', () => {
    const sample = 'N° 123 – « Attestation d’impôt » — Crèche • Frais : 1 250,00 €';
    const quality = assessTextQuality(sample);
    assert.equal(quality.looksLikeScan, false);
    assert.ok(quality.printableRatio > 0.95, `expected > 0.95, got ${quality.printableRatio}`);
  });
});

describe('PDF image extraction — Form XObjects, ICCBased, CMYK, 1-bit, PNG predictor', () => {
  test('extracts a scanned JPEG nested inside a Form XObject', () => {
    const jpeg = makeFakeJpeg('nested-form');
    const pageContent = 'q 595 0 0 842 0 0 cm /Fm0 Do Q';
    const formContent = 'q 595 0 0 842 0 0 cm /Im0 Do Q';

    const head = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        `5 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /XObject << /Im0 6 0 R >> >> /Length ${formContent.length} >> stream\n${formContent}\nendstream endobj`,
        `6 0 obj << /Type /XObject /Subtype /Image /Width 800 /Height 1000 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >> stream\n`,
      ].join('\n'),
      'latin1',
    );
    const tail = Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1');
    const pdf = Buffer.concat([head, jpeg, tail]);

    const images = extractPdfPageImages(pdf);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/jpeg');
    assert.equal(images[0].width, 800);
    assert.ok(images[0].data.includes(Buffer.from('JPEG_nested-form_', 'ascii')));
  });

  test('extracts a FlateDecode image using /ColorSpace [/ICCBased N 0 R]', () => {
    const width = 200;
    const height = 200;
    const pixels = deflateSync(Buffer.alloc(width * height * 3, 0x80));
    const pageContent = 'q 200 0 0 200 0 0 cm /Im0 Do Q';

    const head = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        '6 0 obj << /N 3 /Alternate /DeviceRGB /Length 4 >> stream\nICCP\nendstream endobj',
        `5 0 obj << /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace [/ICCBased 6 0 R] /BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >> stream\n`,
      ].join('\n'),
      'latin1',
    );
    const tail = Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1');
    const pdf = Buffer.concat([head, pixels, tail]);

    const images = extractPdfPageImages(pdf);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(images[0].data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  });

  test('extracts a 1-bit monochrome FlateDecode scan image into a valid PNG', () => {
    const width = 200;
    const height = 200;
    const rowBytes = Math.ceil(width / 8);
    const pixels = deflateSync(Buffer.alloc(rowBytes * height, 0xff));
    const pageContent = 'q 200 0 0 200 0 0 cm /Im0 Do Q';

    const head = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        `5 0 obj << /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${pixels.length} >> stream\n`,
      ].join('\n'),
      'latin1',
    );
    const tail = Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1');
    const pdf = Buffer.concat([head, pixels, tail]);

    const images = extractPdfPageImages(pdf);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(images[0].data.readUInt32BE(16), width);
    assert.equal(images[0].data.readUInt32BE(20), height);
  });

  test('decodes a valid PNG Predictor 12 FlateDecode image accurately', () => {
    const width = 200;
    const height = 200;
    const stride = width * 3;
    const predicted = Buffer.alloc((stride + 1) * height);
    // Row 0: filter type 2 (Up) with all bytes 0x20 -> decoded row 0 is all 0x20;
    // Row 1+: filter type 2 (Up) with all bytes 0x00 -> decoded stays 0x20.
    for (let y = 0; y < height; y += 1) {
      predicted[y * (stride + 1)] = 2; // PNG Up filter
      if (y === 0) {
        predicted.fill(0x20, 1, 1 + stride);
      }
    }
    const compressed = deflateSync(predicted);
    const pageContent = 'q 200 0 0 200 0 0 cm /Im0 Do Q';

    const head = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        `5 0 obj << /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 12 /Colors 3 /BitsPerComponent 8 /Columns ${width} >> /Length ${compressed.length} >> stream\n`,
      ].join('\n'),
      'latin1',
    );
    const tail = Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1');
    const pdf = Buffer.concat([head, compressed, tail]);

    const images = extractPdfPageImages(pdf);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(images[0].data.readUInt32BE(16), width);
  });
});

describe('Deterministic parser — Certificat de revenus & Crèche tax statements', () => {
  test('reads a Luxembourg Certificat de revenus with European thousands separators and uncoded labels', () => {
    const text = [
      'CERTIFICAT DE REVENUS - ANNEE 2025',
      'Employeur: LuxTech S.à r.l.',
      'Revenu brut annuel : 76.800,00 EUR',
      'Cotisations sociales déductibles : 9.120,50 EUR',
      "Impôt retenu à la source : 13\u00a0950,00 EUR",
    ].join('\n');

    const result = extractDeterministicDocument(text, 'certificat_de_revenus_2025.pdf', 'TEXT_LAYER');
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    const byName = new Map(result.fields.map((f) => [f.name, f.value]));
    assert.equal(byName.get('grossSalary'), '76800.00');
    assert.equal(byName.get('socialSecurity'), '9120.50');
    assert.equal(byName.get('withholdingTax'), '13950.00');
  });

  test('classifies a CNS Certificat de revenus as SALARY_CERTIFICATE, not MEDICAL_INVOICE', () => {
    const text = [
      'Caisse Nationale de Santé (CNS)',
      'CERTIFICAT DE REVENUS 2025',
      'Indemnités pécuniaires brutes : 12.450,00 EUR',
      'Cotisations sociales déductibles : 1.380,00 EUR',
      "Retenue d'impôt : 1.620,00 EUR",
    ].join('\n');

    const result = extractDeterministicDocument(text, 'cns-certificat-revenus.pdf', 'TEXT_LAYER');
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    const byName = new Map(result.fields.map((f) => [f.name, f.value]));
    assert.equal(byName.get('grossSalary'), '12450.00');
    assert.equal(byName.get('socialSecurity'), '1380.00');
    assert.equal(byName.get('withholdingTax'), '1620.00');
  });

  test('reads a Luxembourg Chèque-Service Accueil (CSA) annual crèche return statement with thousands separator', () => {
    const text = [
      'ATTESTATION FISCALE - DECLARATION D IMPOT 2025',
      'Chèque-Service Accueil (CSA) - Service d éducation et d accueil',
      'Participation étatique : 3.200,00 €',
      'Participation parentale annuelle : 4.850,00 €',
    ].join('\n');

    const result = extractDeterministicDocument(text, 'attestation-fiscale-2025.pdf', 'TEXT_LAYER');
    assert.equal(result.documentType, DocumentType.CHILDCARE_INVOICE);
    assert.equal(result.fields.length, 1);
    assert.equal(result.fields[0].name, 'childcareExpense');
    assert.equal(result.fields[0].value, '4850.00');
  });

  test('recognizes NFD-decomposed crèche and frais de garde statements', () => {
    const text = [
      'Releve annuel - Cre\u0300che Les Petits Princes',
      'Frais de garde 2025',
      'Total payé par les parents : 5 400,00 EUR',
    ].join('\n');

    const result = extractDeterministicDocument(text, 'releve-2025.pdf', 'TEXT_LAYER');
    assert.equal(result.documentType, DocumentType.CHILDCARE_INVOICE);
    assert.equal(result.fields[0]?.value, '5400.00');
  });
});

describe('Vision contract, routing fallback, native PDF fallback, and honest error surfacing', () => {
  test('parseVisionExtraction handles <think> blocks with braces and snake_case field aliases', () => {
    const raw = [
      '<think>Let me format this as {"draft": true} before deciding.</think>',
      '```json',
      JSON.stringify({
        documentType: 'CHILDCARE_INVOICE',
        confidence: 0.94,
        snippet: 'Participation parentale 4850.00 EUR',
        fields: [
          { name: 'childcare_expense', value: '4.850,00', confidence: 0.94, snippet: '4.850,00 EUR' },
          { name: 'magicBonus', value: '100.00', confidence: 0.5, snippet: 'ignored' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseVisionExtraction(raw);
    assert.ok(parsed);
    assert.equal(parsed.documentType, DocumentType.CHILDCARE_INVOICE);
    assert.equal(parsed.fields.length, 1);
    assert.equal(parsed.fields[0].name, 'childcareExpense');
    assert.equal(parsed.fields[0].value, '4850.00');
    assert.deepEqual(parsed.rejectedFields, ['magicBonus']);
  });

  test('dual-model setup (VISION-only on receipt_scan, TEXT on salary_certificate) still invokes TEXT model for UNKNOWN text PDFs', async () => {
    const visionOnly = makeCallableModel({
      id: 'mdl-lmstudio-vision',
      displayName: 'LM Studio Vision',
      capabilities: ['VISION'],
    });
    const textOnly = makeCallableModel({
      id: 'mdl-lmstudio-text',
      displayName: 'LM Studio Text',
      capabilities: ['TEXT'],
    });

    const calls: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.ocr.receipt_scan', visionOnly.id),
          makeRoute('document.extract.salary_certificate', textOnly.id),
        ],
        [visionOnly, textOnly],
      ),
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          documentType: 'CHILDCARE_INVOICE',
          confidence: 0.92,
          snippet: 'Annual parent contribution 3100.00 EUR',
          fields: [
            { name: 'childcareExpense', value: '3100.00', confidence: 0.92, snippet: '3100.00 EUR' },
          ],
        });
      },
    );

    const pdf = buildPdf([
      'MUNICIPAL ANNUAL STATEMENT 2025 - YOUTH CENTER LUXEMBOURG',
      'Parent annual fee settled during calendar year 2025: 3100.00 EUR',
      'Certificate issued for tax declaration purposes',
    ]);

    const result = await service.processReceiptOrDocument(pdf, 'annual-statement.pdf', 'application/pdf');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, textOnly.id);
    assert.equal(result.documentType, DocumentType.CHILDCARE_INVOICE);
    assert.equal(result.fields[0]?.value, '3100.00');
  });

  test('scanned PDF still calls a VISION model assigned to document.extract.* when receipt_scan has only built-in OCR', async () => {
    const builtinOcr = makeCallableModel({
      id: 'builtin-tesseract-ocr',
      endpointUrl: undefined,
      isCustom: false,
      runtimeKind: 'IN_PROCESS',
    });
    const salaryVision = makeCallableModel({
      id: 'mdl-vision-custom',
      displayName: 'Custom Vision Model',
      capabilities: ['VISION', 'TEXT'],
    });

    const jpeg = makeFakeJpeg('cross-route');
    const calls: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub(
        [
          makeRoute('document.ocr.receipt_scan', builtinOcr.id),
          makeRoute('document.extract.salary_certificate', salaryVision.id),
        ],
        [builtinOcr, salaryVision],
      ),
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          documentType: 'SALARY_CERTIFICATE',
          confidence: 0.95,
          snippet: 'Certificat de revenus 60000.00',
          fields: [
            { name: 'grossSalary', value: '60000.00', confidence: 0.95, snippet: '60000.00' },
          ],
        });
      },
    );

    const result = await service.processReceiptOrDocument(jpeg, 'scan.jpg', 'image/jpeg');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, salaryVision.id);
    assert.equal(result.needsOcr, false);
    assert.equal(result.fields[0]?.value, '60000.00');
  });

  test('surfaces real model failure reason instead of claiming no OCR model is configured', async () => {
    const brokenVision = makeCallableModel({
      id: 'mdl-broken',
      displayName: 'LM Studio Qwen-VL',
      capabilities: ['VISION'],
      providerType: 'LOCAL',
      endpointUrl: 'http://127.0.0.1:1234/v1',
    });

    const service = new ReceiptAiVisionService(
      makeAdminStub([makeRoute('document.ocr.receipt_scan', brokenVision.id)], [brokenVision]),
      unconfiguredOcr,
      async () => {
        throw new Error('HTTP 404: Model not loaded');
      },
    );

    const result = await service.processReceiptOrDocument(
      makeFakeJpeg('fail-reason'),
      'scan.jpg',
      'image/jpeg',
    );
    assert.equal(result.needsOcr, true);
    assert.match(result.reason ?? '', /LM Studio Qwen-VL/i);
    assert.match(result.reason ?? '', /404|Model not loaded/i);
  });

  test('warns specifically when a TEXT-only model is assigned to document.ocr.receipt_scan for a scan', async () => {
    const textOnly = makeCallableModel({
      id: 'mdl-text-only',
      displayName: 'Mistral Text Only',
      capabilities: ['TEXT'],
    });

    const service = new ReceiptAiVisionService(
      makeAdminStub([makeRoute('document.ocr.receipt_scan', textOnly.id)], [textOnly]),
      unconfiguredOcr,
    );

    const result = await service.processReceiptOrDocument(
      makeFakeJpeg('text-only-route'),
      'scan.jpg',
      'image/jpeg',
    );
    assert.equal(result.needsOcr, true);
    assert.match(result.reason ?? '', /VISION/i);
    assert.match(result.reason ?? '', /Mistral Text Only/i);
  });

  test('cloud vision model receives native PDF document when PDF has unsupported scan codec (JPXDecode)', async () => {
    const cloudVision = makeCallableModel({
      id: 'mdl-anthropic-vision',
      displayName: 'Claude Vision',
      providerType: 'CUSTOM_PUBLIC',
      capabilities: ['VISION', 'TEXT'],
      endpointUrl: 'https://api.anthropic.com/v1',
      decryptedApiKey: 'sk-ant',
    });

    const jpxPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >> endobj',
        '4 0 obj << /Length 26 >> stream\nq 200 0 0 200 0 0 cm /Im0 Do Q\nendstream endobj',
        '5 0 obj << /Type /XObject /Subtype /Image /Width 1000 /Height 1400 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /JPXDecode /Length 16 >> stream\n0123456789abcdef\nendstream endobj',
        'trailer << /Root 1 0 R >>',
        '%%EOF',
      ].join('\n'),
      'latin1',
    );

    const calls: AiInferenceRequest[] = [];
    const service = new ReceiptAiVisionService(
      makeAdminStub([makeRoute('document.ocr.receipt_scan', cloudVision.id)], [cloudVision]),
      unconfiguredOcr,
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          documentType: 'SALARY_CERTIFICATE',
          confidence: 0.96,
          snippet: 'Certificat de revenus 65000.00 EUR',
          fields: [{ name: 'grossSalary', value: '65000.00', confidence: 0.96, snippet: '65000.00' }],
        });
      },
    );

    const result = await service.processReceiptOrDocument(jpxPdf, 'certificat-jpx.pdf', 'application/pdf');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].document?.mimeType, 'application/pdf');
    assert.equal(result.needsOcr, false);
    assert.equal(result.documentType, DocumentType.SALARY_CERTIFICATE);
    assert.equal(result.fields[0]?.value, '65000.00');
  });

  test('hybrid PDF (header text >40 chars + scanned body image) falls back to vision/OCR when text layer yields 0 figures', async () => {
    const jpeg = makeFakeJpeg('hybrid-scan');
    const pageContent =
      'BT /F1 10 Tf 50 800 Td (Portail Cheque-Service Accueil - Document genere automatiquement page 1 sur 1) Tj ET\nq 500 0 0 700 0 0 cm /Im0 Do Q';
    const head = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pageContent.length} >> stream\n${pageContent}\nendstream endobj`,
        '6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj',
        `5 0 obj << /Type /XObject /Subtype /Image /Width 800 /Height 1000 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >> stream\n`,
      ].join('\n'),
      'latin1',
    );
    const tail = Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1');
    const hybridPdf = Buffer.concat([head, jpeg, tail]);

    const visionModel = makeCallableModel({
      id: 'mdl-hybrid-vision',
      displayName: 'Hybrid Vision',
      capabilities: ['VISION'],
    });

    const service = new ReceiptAiVisionService(
      makeAdminStub([makeRoute('document.ocr.receipt_scan', visionModel.id)], [visionModel]),
      unconfiguredOcr,
      async () =>
        JSON.stringify({
          documentType: 'CHILDCARE_INVOICE',
          confidence: 0.95,
          snippet: 'Participation parentale 2950.00 EUR',
          fields: [{ name: 'childcareExpense', value: '2950.00', confidence: 0.95, snippet: '2950.00 EUR' }],
        }),
    );

    const result = await service.processReceiptOrDocument(hybridPdf, 'csa-hybrid.pdf', 'application/pdf');
    assert.equal(result.documentType, DocumentType.CHILDCARE_INVOICE);
    assert.equal(result.fields[0]?.value, '2950.00');
  });

  test('invokeAiModel retries without response_format on HTTP 422 and sends Anthropic PDF document block', async () => {
    const calls: Array<{ url: string; body: Record<string, any> }> = [];
    let attempt = 0;
    const retry422Fetch: typeof fetch = async (url, init) => {
      attempt += 1;
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'response_format unsupported' } }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"documentType":"RECEIPT","fields":[]}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res422 = await invokeAiModel(
      {
        model: makeCallableModel({
          id: 'mdl-422',
          endpointUrl: 'https://api.openai.com/v1',
          decryptedApiKey: 'sk-test',
        }),
        prompt: 'Extract',
        timeoutMs: 5000,
      },
      {
        fetchImpl: retry422Fetch,
        policyOptions: { production: true, resolveHost: async () => ['104.18.1.1'] },
      },
    );
    assert.equal(res422, '{"documentType":"RECEIPT","fields":[]}');
    assert.equal(calls.length, 2);
    assert.equal('response_format' in calls[1].body, false);

    // Anthropic native PDF document attachment
    const antCalls: Array<Record<string, any>> = [];
    const antFetch: typeof fetch = async (_url, init) => {
      antCalls.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '{"documentType":"SALARY_CERTIFICATE","fields":[]}' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const antRes = await invokeAiModel(
      {
        model: makeCallableModel({
          id: 'mdl-ant',
          endpointUrl: 'https://api.anthropic.com/v1',
          modelIdentifier: 'claude-sonnet-4-20250514',
          decryptedApiKey: 'sk-ant',
        }),
        prompt: 'Read PDF',
        document: {
          data: Buffer.from('%PDF-1.4\n%%EOF', 'latin1'),
          mimeType: 'application/pdf',
          fileName: 'certificat.pdf',
        },
        timeoutMs: 10000,
      },
      {
        fetchImpl: antFetch,
        policyOptions: { production: true, resolveHost: async () => ['104.18.2.2'] },
      },
    );
    assert.equal(antRes, '{"documentType":"SALARY_CERTIFICATE","fields":[]}');
    assert.equal(antCalls[0].messages[0].content[0].type, 'document');
    assert.equal(antCalls[0].messages[0].content[0].source.media_type, 'application/pdf');
  });
});
