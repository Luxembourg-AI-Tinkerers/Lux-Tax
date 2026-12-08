import { DocumentType, FactCategory } from '@luxtax/contracts';

export interface ExtractedField {
  name: string;
  value: string;
  confidence: number;
  snippet: string;
  category?: FactCategory;
}

/** Where the figures came from. Persisted so the UI can explain a document. */
export type ExtractionSource =
  | 'TEXT_LAYER'
  | 'EMBEDDED_TEXT'
  | 'PLAIN_TEXT'
  | 'VISION'
  | 'OCR'
  | 'NONE';

export interface DeterministicExtractionResult {
  documentType: DocumentType;
  confidence: number;
  extractedSnippet: string;
  modelUsed: string;
  fields: ExtractedField[];
  source: ExtractionSource;
  needsOcr: boolean;
  reason: string | null;
  rejectedFields: string[];
}

/**
 * Matches European and international monetary figures including thousands
 * separators (space, NBSP, narrow NBSP, dot, comma, apostrophe).
 */
const AMOUNT_SOURCE =
  '(?:\\d{1,3}(?:[ \\u00a0\\u202f.,\'’]\\d{3})+(?:[.,]\\d{2})?|\\d+[.,]\\d{2})';
const AMOUNT_GLOBAL_RE = new RegExp(AMOUNT_SOURCE, 'g');
const AMOUNT_EUR_SUFFIX_RE = new RegExp(`(${AMOUNT_SOURCE})\\s*(?:eur|€)`, 'i');
const AMOUNT_EUR_PREFIX_RE = new RegExp(`(?:eur|€)\\s*(${AMOUNT_SOURCE})`, 'i');
const AMOUNT_LABELED_DEC_RE = new RegExp(
  `(?:total|net\\s*a\\s*payer|montant|somme|don)[^\\d\\n]{0,40}(${AMOUNT_SOURCE})`,
  'i',
);
const AMOUNT_LABELED_INT_RE = /(?:total|net\s*a\s*payer|montant|somme|don)[^\d\n]{0,40}(\d{1,3}(?:[ \u00a0\u202f.,'’]\d{3})+|\d+)/i;
const AMOUNT_BARE_RE = new RegExp(`(${AMOUNT_SOURCE})`);

/**
 * Lower-case text with diacritics stripped (é → e, ü → u …).
 */
export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalizes European (`76.800,00`, `4 850,00`, `13\u00a0950,00`) and
 * international (`76,800.00`, `450.00`) printed figures to `1234.56`.
 */
function normalizeAmount(raw: string): string {
  const trimmed = raw.replace(/[^\d.,]/g, '');
  if (!trimmed) return '0.00';

  const lastComma = trimmed.lastIndexOf(',');
  const lastDot = trimmed.lastIndexOf('.');
  const decimalAt = Math.max(lastComma, lastDot);
  const decimals = decimalAt >= 0 ? trimmed.length - decimalAt - 1 : 0;

  let normalised: string;
  if (decimalAt >= 0 && decimals > 0 && decimals <= 2) {
    const whole = trimmed.slice(0, decimalAt).replace(/[.,]/g, '');
    const fraction = trimmed.slice(decimalAt + 1).replace(/[.,]/g, '');
    normalised = `${whole}.${fraction}`;
  } else {
    normalised = trimmed.replace(/[.,]/g, '');
  }

  const num = Number(normalised);
  return Number.isFinite(num) ? Math.abs(num).toFixed(2) : '0.00';
}

function isCalendarYearToken(raw: string, normalized: string): boolean {
  const num = Number(normalized);
  return num >= 2020 && num <= 2030 && !/[.,]\d{2}$/.test(raw.trim());
}

/**
 * Reads the amount printed on a numbered line of a certificate, e.g.
 * "105. Retenue d'impôt sur traitements et salaires: 13 950,00 EUR".
 */
function codeAmount(
  text: string,
  codes: readonly string[],
): { value: string; snippet: string } | null {
  for (const code of codes) {
    const linePattern = new RegExp(`^\\s*(?:code\\s*)?${code}\\b[^\\n]*$`, 'im');
    const line = linePattern.exec(text);
    if (!line) continue;

    const after = text.slice(line.index + line[0].length).split('\n').slice(1, 4);
    const candidates = [
      line[0],
      ...after.filter((next) => /^[\s\u00a0\u202f\d.,'’€%-]+$/.test(next)),
    ];

    for (const candidate of candidates) {
      const amounts = candidate.match(AMOUNT_GLOBAL_RE);
      if (!amounts || amounts.length === 0) continue;

      const rawValue = amounts[amounts.length - 1];
      const normalized = normalizeAmount(rawValue);
      if (Number(normalized) > 0 && !isCalendarYearToken(rawValue, normalized)) {
        return {
          value: normalized,
          snippet: candidate.trim().slice(0, 160),
        };
      }
    }
  }
  return null;
}

/**
 * Reads a filled AcroForm field line emitted by `pdf-text.ts`, e.g.
 * `TOTREM: 72.400,00`.
 */
function acroFormAmount(
  text: string,
  fieldNames: readonly string[],
): { value: string; snippet: string } | null {
  for (const fieldName of fieldNames) {
    const rx = new RegExp(`^\\s*${fieldName}\\s*:\\s*([^\\n]+)$`, 'im');
    const match = rx.exec(text);
    if (!match) continue;
    const amounts = match[1].match(AMOUNT_GLOBAL_RE) ?? match[1].match(/\d+/g);
    if (!amounts || amounts.length === 0) continue;
    const rawValue = amounts[amounts.length - 1];
    const normalized = normalizeAmount(rawValue);
    if (Number(normalized) > 0 && !isCalendarYearToken(rawValue, normalized)) {
      return { value: normalized, snippet: match[0].trim().slice(0, 160) };
    }
  }
  return null;
}

/**
 * Matches an uncoded certificate or statement line by accent-stripped label
 * (either on the same line or on up to two following figure-only column lines).
 */
function labelAmount(
  rawText: string,
  patterns: readonly RegExp[],
): { value: string; snippet: string } | null {
  const lines = rawText.split(/\r?\n/);

  for (const pattern of patterns) {
    for (let i = 0; i < lines.length; i += 1) {
      const originalLine = lines[i];
      const plainLine = stripAccents(originalLine).toLowerCase();
      const hit = pattern.exec(plainLine);
      if (!hit) continue;

      const afterLabel = originalLine.slice(hit.index + hit[0].length);
      const candidates: string[] = [afterLabel];
      for (let offset = 1; offset <= 2 && i + offset < lines.length; offset += 1) {
        const next = lines[i + offset];
        if (/^[\s\u00a0\u202f\d.,'’€%-]+(?:eur)?[\s]*$/i.test(next)) {
          candidates.push(next);
        } else {
          break;
        }
      }

      for (const candidate of candidates) {
        const amounts = candidate.match(AMOUNT_GLOBAL_RE);
        if (!amounts || amounts.length === 0) continue;
        for (let idx = amounts.length - 1; idx >= 0; idx -= 1) {
          const rawValue = amounts[idx];
          const normalized = normalizeAmount(rawValue);
          if (Number(normalized) > 0 && !isCalendarYearToken(rawValue, normalized)) {
            return {
              value: normalized,
              snippet: originalLine.trim().slice(0, 160),
            };
          }
        }
      }
    }
  }
  return null;
}

function extractAmount(
  raw: string,
  preferredLabels?: readonly RegExp[],
): { value: string; snippet: string } | null {
  if (preferredLabels && preferredLabels.length > 0) {
    const labeled = labelAmount(raw, preferredLabels);
    if (labeled) return labeled;
  }

  const plain = stripAccents(raw);
  const regexes = [
    AMOUNT_EUR_SUFFIX_RE,
    AMOUNT_EUR_PREFIX_RE,
    AMOUNT_LABELED_DEC_RE,
    AMOUNT_LABELED_INT_RE,
    AMOUNT_BARE_RE,
  ];

  for (const rx of regexes) {
    const match = plain.match(rx);
    if (match) {
      const val = normalizeAmount(match[1]);
      const num = Number(val);
      if (num > 0 && !isCalendarYearToken(match[1], val)) {
        return { value: val, snippet: match[0].trim().slice(0, 160) };
      }
    }
  }
  return null;
}

function extractAmountExcludingPatterns(
  raw: string,
  excludeList: RegExp[],
  preferredLabels?: readonly RegExp[],
): { value: string; snippet: string } | null {
  let sanitized = raw;
  for (const ex of excludeList) {
    sanitized = sanitized.replace(ex, ' ');
  }
  return extractAmount(sanitized, preferredLabels);
}

const CHILDCARE_AMOUNT_LABELS: readonly RegExp[] = [
  /participation\s+parentale(?:\s+annuelle)?/i,
  /(?:montant\s+)?a\s+charge\s+des\s+parents/i,
  /(?:montant|total)\s+paye(?:\s+par\s+les\s+parents)?/i,
  /(?:total\s+)?frais\s+de\s+garde/i,
  /net\s*a\s*payer/i,
  /montant\s+total/i,
  /total\s+(?:facture|annuel|ttc|eur)/i,
  /\btotal\b/i,
];

function looksLikeSalaryCertificate(textPlain: string): boolean {
  if (
    textPlain.includes('certificat de remuneration') ||
    textPlain.includes('certificat de salaire') ||
    textPlain.includes('certificat de revenu') ||
    textPlain.includes('certificat annuel de revenu') ||
    textPlain.includes('certificat annuel de salaire') ||
    textPlain.includes('certificat de traitement') ||
    textPlain.includes('modele 160') ||
    textPlain.includes('lohnsteuerbescheinigung') ||
    textPlain.includes('verdienstbescheinigung') ||
    textPlain.includes('salary certificate') ||
    textPlain.includes('salary') ||
    textPlain.includes('remuneration') ||
    textPlain.includes('code 101') ||
    textPlain.includes('code 102') ||
    textPlain.includes('indemnites pecuniaires')
  ) {
    return true;
  }

  const hasGrossTerm =
    textPlain.includes('revenu brut') ||
    textPlain.includes('revenus bruts') ||
    textPlain.includes('salaire brut') ||
    textPlain.includes('salaires bruts');
  const hasTaxOrSocialTerm =
    textPlain.includes('impot retenu') ||
    textPlain.includes("retenue d'impot") ||
    textPlain.includes('retenue d impot') ||
    textPlain.includes('cotisations sociales');
  return hasGrossTerm && hasTaxOrSocialTerm;
}

function looksLikeChildcareDocument(textPlain: string): boolean {
  if (
    textPlain.includes('creche') ||
    textPlain.includes('frais de garde') ||
    textPlain.includes('garde d') ||
    textPlain.includes('garde enfant') ||
    textPlain.includes('garderie') ||
    textPlain.includes('maison relais') ||
    textPlain.includes('foyer de jour') ||
    textPlain.includes('foyer scolaire') ||
    textPlain.includes('cheque-service') ||
    textPlain.includes('cheque service') ||
    textPlain.includes("service d'education et d'accueil") ||
    textPlain.includes('service d education et d accueil') ||
    textPlain.includes("structure d'accueil") ||
    textPlain.includes('structure d accueil') ||
    textPlain.includes("accueil d'enfants") ||
    textPlain.includes('accueil d enfants') ||
    textPlain.includes('accueil de jour') ||
    textPlain.includes('placement de jour') ||
    textPlain.includes('assistant parental') ||
    textPlain.includes('assistante parentale') ||
    textPlain.includes('kinderbetreuung') ||
    textPlain.includes('kindertagesstatte') ||
    textPlain.includes('kindertagesstaette') ||
    textPlain.includes('tagesmutter') ||
    textPlain.includes('kannerbetreiung') ||
    textPlain.includes('kannerstuff') ||
    textPlain.includes('childcare') ||
    textPlain.includes('daycare') ||
    textPlain.includes('day care') ||
    textPlain.includes('nursery') ||
    textPlain.includes('babysitt') ||
    /\bkita\b/.test(textPlain)
  ) {
    return true;
  }

  return (
    /\bcsa\b/.test(textPlain) &&
    /(accueil|garde|enfant|parental|creche|foyer|attestation|facture|participation)/.test(textPlain)
  );
}

/**
 * Deterministic engine for Luxembourg receipts, crèche/CSA statements, and tax
 * certificates (including Certificat de revenus / Modèle 160). Runs over the
 * text layer of a PDF, OCR output, or plain text.
 */
export function extractDeterministicDocument(
  rawText: string,
  fileName: string,
  source: ExtractionSource,
): DeterministicExtractionResult {
  const textLower = `${rawText} ${fileName}`.toLowerCase();
  const textPlain = stripAccents(textLower);
  const fields: ExtractedField[] = [];
  const modelUsed = 'local rule parser (no model)';

  const wrap = (
    documentType: DocumentType,
    confidence: number,
    snippet: string,
  ): DeterministicExtractionResult => ({
    documentType,
    confidence,
    extractedSnippet: snippet,
    modelUsed,
    fields,
    source,
    needsOcr: false,
    reason: null,
    rejectedFields: [],
  });

  // --- A. CHILDCARE & CRÈCHE / CSA STATEMENTS (Frais de garde d'enfants) ---
  if (looksLikeChildcareDocument(textPlain)) {
    const amount = extractAmount(rawText, CHILDCARE_AMOUNT_LABELS);
    if (amount) {
      fields.push({
        name: 'childcareExpense',
        value: amount.value,
        confidence: 0.95,
        snippet: amount.snippet,
        category: FactCategory.CHILDCARE_EXPENSE,
      });
    }

    return wrap(
      DocumentType.CHILDCARE_INVOICE,
      0.95,
      rawText.substring(0, 300) || `Scanned receipt: ${fileName}`,
    );
  }

  const isSalaryCert = looksLikeSalaryCertificate(textPlain);

  // --- B. CHARITABLE DONATIONS (Art. 112 L.I.R.) ---
  if (
    !isSalaryCert &&
    (/\bdons?\b/.test(textPlain) ||
      textPlain.includes('donation') ||
      textPlain.includes('liberalite') ||
      textPlain.includes('croix-rouge') ||
      textPlain.includes('caritas') ||
      textPlain.includes('unicef') ||
      textPlain.includes('spendenbescheinigung'))
  ) {
    const amount = extractAmountExcludingPatterns(rawText, [/art(?:icle)?\s*112/i, /code\s*112/i]);
    if (amount) {
      fields.push({
        name: 'donationAmount',
        value: amount.value,
        confidence: 0.94,
        snippet: amount.snippet,
        category: FactCategory.DONATION_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.DONATION_CERTIFICATE,
      0.94,
      rawText.substring(0, 300) || `Scanned donation receipt: ${fileName}`,
    );
  }

  // --- C. SALARY / INCOME CERTIFICATE (Certificat de Rémunération / Revenus / Modèle 160) ---
  if (isSalaryCert) {
    const grossMatch =
      codeAmount(rawText, ['101', '102']) ??
      acroFormAmount(rawText, ['TOTREM', 'REM1']) ??
      labelAmount(rawText, [
        /(?:remunerations?\s+brutes?|salaires?\s+bruts?|revenus?\s+(?:annuels?\s+)?bruts?|traitements?\s+bruts?|indemnites?\s+pecuniaires?\s+brutes?|montant\s+brut(?:\s+imposable)?|total\s+(?:des\s+)?remunerations?\s+brutes?|total\s+brut|bruttoarbeitslohn|bruttolohn|gross\s+salary)/i,
      ]);
    if (grossMatch) {
      fields.push({
        name: 'grossSalary',
        value: grossMatch.value,
        confidence: 0.95,
        snippet: grossMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const socialMatch =
      codeAmount(rawText, ['103']) ??
      acroFormAmount(rawText, ['COTDED', 'CASS']) ??
      labelAmount(rawText, [
        /cotisations?\s+(?:de\s+securite\s+)?sociales?\s+deductibles?/i,
        /cotisations?\s+de\s+securite\s+sociale/i,
        /cotisations?\s+sociales?(?!\s+non\s+deductibles?)/i,
        /abzugsfahige\s+sozialversicherungsbeitrage/i,
        /sozialversicherungsbeitrage/i,
      ]);
    if (socialMatch) {
      fields.push({
        name: 'socialSecurity',
        value: socialMatch.value,
        confidence: 0.95,
        snippet: socialMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const taxMatch =
      codeAmount(rawText, ['105']) ??
      acroFormAmount(rawText, ['IMPRET']) ??
      labelAmount(rawText, [
        /retenue\s+d['’ ]?impot/i,
        /impot\s+(?:sur\s+le\s+revenu\s+)?retenu/i,
        /einbehaltene\s+lohnsteuer/i,
        /\blohnsteuer\b/i,
        /withholding\s+tax/i,
      ]);
    if (taxMatch) {
      fields.push({
        name: 'withholdingTax',
        value: taxMatch.value,
        confidence: 0.95,
        snippet: taxMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const mortgageMatch = codeAmount(rawText, ['141']);
    if (mortgageMatch) {
      fields.push({
        name: 'mortgageInterest',
        value: mortgageMatch.value,
        confidence: 0.9,
        snippet: mortgageMatch.snippet,
        category: FactCategory.MORTGAGE_INTEREST,
      });
    }

    return wrap(DocumentType.SALARY_CERTIFICATE, 0.95, rawText.substring(0, 300));
  }

  // --- C2. PENSION CERTIFICATE (modèle 170) ---
  const looksLikeThirdPillar =
    textPlain.includes('prevoyance') ||
    textPlain.includes('111bis') ||
    textPlain.includes('epargne retraite');

  if (
    !looksLikeThirdPillar &&
    (textPlain.includes('certificat de pension') ||
      textPlain.includes('modele 170') ||
      textPlain.includes('caisse de pension') ||
      textPlain.includes('pension ou rente') ||
      textPlain.includes('rentes et pensions'))
  ) {
    const grossMatch =
      labelAmount(rawText, [/(?:code\s*20[01]|pension\s*brute|rente\s*brute|montant\s*brut)/i]) ??
      extractAmount(rawText);
    if (grossMatch) {
      fields.push({
        name: 'grossPension',
        value: grossMatch.value,
        confidence: 0.94,
        snippet: grossMatch.snippet,
        category: FactCategory.PENSION_INCOME,
      });
    }

    const taxMatch = labelAmount(rawText, [/(?:code\s*20[35]|retenue\s*d['’ ]?impot|impot\s*retenu|withholding)/i]);
    if (taxMatch) {
      fields.push({
        name: 'withholdingTax',
        value: taxMatch.value,
        confidence: 0.93,
        snippet: taxMatch.snippet,
        category: FactCategory.PENSION_INCOME,
      });
    }

    return wrap(DocumentType.PENSION_CERTIFICATE, 0.94, rawText.substring(0, 300));
  }

  // --- D. MORTGAGE INTEREST (Attestation d'intérêts débiteurs) ---
  if (
    textPlain.includes('interets debiteurs') ||
    textPlain.includes('pret immobilier') ||
    textPlain.includes('mortgage') ||
    textPlain.includes('emprunt')
  ) {
    const match = labelAmount(rawText, [
      /interets\s+debiteurs/i,
      /interets/i,
      /montant\s+total/i,
      /montant/i,
      /\btotal\b/i,
    ]);
    if (match) {
      fields.push({
        name: 'mortgageInterest',
        value: match.value,
        confidence: 0.9,
        snippet: match.snippet,
        category: FactCategory.MORTGAGE_DEDUCTION,
      });
    }

    return wrap(DocumentType.MORTGAGE_CERTIFICATE, 0.9, rawText.substring(0, 300));
  }

  // --- E1. THIRD-PILLAR PENSION (Art. 111bis / 111ter) ---
  if (
    textPlain.includes('prevoyance') ||
    textPlain.includes('111bis') ||
    textPlain.includes('111 ter') ||
    textPlain.includes('epargne retraite') ||
    textPlain.includes('pepp')
  ) {
    const amount = extractAmountExcludingPatterns(rawText, [/art(?:icle)?\s*111bis/i]);
    if (amount) {
      fields.push({
        name: 'pensionSavings111bis',
        value: amount.value,
        confidence: 0.93,
        snippet: amount.snippet,
        category: FactCategory.PENSION_SAVINGS_111BIS,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.93, rawText.substring(0, 300));
  }

  // --- E2. PRIVATE INSURANCE (Art. 111, EUR 672 envelope) ---
  if (textPlain.includes('assurance') || textPlain.includes('art 111')) {
    const amount = extractAmountExcludingPatterns(rawText, [/art(?:icle)?\s*111(?:bis)?/i]);
    if (amount) {
      fields.push({
        name: 'insurancePremium',
        value: amount.value,
        confidence: 0.9,
        snippet: amount.snippet,
        category: FactCategory.INSURANCE_DEDUCTION,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.9, rawText.substring(0, 300));
  }

  // --- F. COURSES & PROFESSIONAL TRAINING (Formation Continue) ---
  if (
    textPlain.includes('formation') ||
    textPlain.includes('training') ||
    textPlain.includes('course') ||
    textPlain.includes('cours') ||
    textPlain.includes('seminaire') ||
    textPlain.includes('seminar') ||
    textPlain.includes('certificat de formation') ||
    textPlain.includes('webinar') ||
    textPlain.includes('tuition') ||
    textPlain.includes('atelier') ||
    textPlain.includes('workshop')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'trainingCourseExpense',
        value: amount.value,
        confidence: 0.94,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.TRAINING_INVOICE,
      0.94,
      rawText.substring(0, 300) || `Training Course Invoice: ${fileName}`,
    );
  }

  // --- G. WORK EXPENSES & PROFESSIONAL EQUIPMENT (Frais d'obtention) ---
  if (
    textPlain.includes('travail') ||
    textPlain.includes('teletravail') ||
    textPlain.includes('work') ||
    textPlain.includes('ordinateur') ||
    textPlain.includes('laptop') ||
    textPlain.includes('screen') ||
    textPlain.includes('bureau') ||
    textPlain.includes('office') ||
    textPlain.includes('equipement professionnel') ||
    textPlain.includes('outillage') ||
    textPlain.includes('deplacement professionnel') ||
    textPlain.includes('cotisation professionnelle') ||
    textPlain.includes('syndicat') ||
    textPlain.includes("frais d'obtention")
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'workRelatedExpense',
        value: amount.value,
        confidence: 0.93,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.RECEIPT,
      0.93,
      rawText.substring(0, 300) || `Work Expense Receipt: ${fileName}`,
    );
  }

  // --- H. MEDICAL & HEALTHCARE INVOICES (Dépenses extraordinaires Art. 127) ---
  if (
    textPlain.includes('medical') ||
    textPlain.includes('docteur') ||
    textPlain.includes('doctor') ||
    textPlain.includes('medecin') ||
    textPlain.includes('dentiste') ||
    textPlain.includes('dentist') ||
    textPlain.includes('pharmacie') ||
    textPlain.includes('pharmacy') ||
    textPlain.includes('cns') ||
    textPlain.includes('clinique') ||
    textPlain.includes('hopital') ||
    textPlain.includes('hospital') ||
    textPlain.includes('optique') ||
    textPlain.includes('lunettes') ||
    textPlain.includes('ordonnance')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'medicalExpense',
        value: amount.value,
        confidence: 0.92,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.MEDICAL_INVOICE,
      0.92,
      rawText.substring(0, 300) || `Medical Invoice: ${fileName}`,
    );
  }

  // --- I. FREELANCE CLIENT INVOICE & REVENUE (Articles 14 & 91 L.I.R.) ---
  if (
    textPlain.includes('freelance') ||
    textPlain.includes('honoraires') ||
    textPlain.includes('prestation de service') ||
    textPlain.includes('facture client') ||
    textPlain.includes('client invoice') ||
    textPlain.includes('bill to') ||
    textPlain.includes('consulting fee') ||
    textPlain.includes('daily rate') ||
    textPlain.includes('taux journalier') ||
    textPlain.includes('tjm') ||
    fileName.toLowerCase().includes('freelance') ||
    fileName.toLowerCase().includes('invoice_issued') ||
    fileName.toLowerCase().includes('facture_emise')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'freelanceRevenue',
        value: amount.value,
        confidence: 0.96,
        snippet: amount.snippet,
        category: FactCategory.FREELANCE_INCOME,
      });
    }

    return wrap(
      DocumentType.FREELANCE_INVOICE,
      0.96,
      rawText.substring(0, 300) || `Freelance Client Invoice: ${fileName}`,
    );
  }

  // --- J. BUSINESS & OPERATING EXPENSES (Frais d'exploitation Art 14/91) ---
  if (
    textPlain.includes("frais d'exploitation") ||
    textPlain.includes('depense professionnelle') ||
    textPlain.includes('business expense') ||
    textPlain.includes('saas') ||
    textPlain.includes('aws') ||
    textPlain.includes('cloud') ||
    textPlain.includes('github') ||
    textPlain.includes('jetbrains') ||
    textPlain.includes('figma') ||
    textPlain.includes('notion') ||
    textPlain.includes('coworking') ||
    textPlain.includes('fiduciaire') ||
    textPlain.includes('comptable') ||
    textPlain.includes('hardware') ||
    textPlain.includes('laptop') ||
    fileName.toLowerCase().includes('business_expense') ||
    fileName.toLowerCase().includes('freelance_expense')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'businessExpense',
        value: amount.value,
        confidence: 0.94,
        snippet: amount.snippet,
        category: FactCategory.BUSINESS_EXPENSE,
      });
    }

    return wrap(
      DocumentType.BUSINESS_EXPENSE,
      0.94,
      rawText.substring(0, 300) || `Business Operating Expense: ${fileName}`,
    );
  }

  // --- K. VAT RETURNS & TAX ASSESSMENTS (Déclaration TVA / Acomptes) ---
  if (
    textPlain.includes('tva') ||
    textPlain.includes('vat return') ||
    textPlain.includes('declaration periodique') ||
    textPlain.includes('enregistrement et domaines')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'vatAmount',
        value: amount.value,
        confidence: 0.93,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(DocumentType.VAT_RETURN, 0.93, rawText.substring(0, 300) || `VAT Declaration: ${fileName}`);
  }

  // --- L. PROFIT & LOSS STATEMENT (Compte de résultat / Bilan) ---
  if (
    textPlain.includes('compte de resultat') ||
    textPlain.includes('bilan') ||
    textPlain.includes('profit and loss') ||
    textPlain.includes('p&l') ||
    textPlain.includes('recettes et depenses')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'freelanceRevenue',
        value: amount.value,
        confidence: 0.95,
        snippet: amount.snippet,
        category: FactCategory.FREELANCE_INCOME,
      });
    }

    return wrap(
      DocumentType.PROFIT_AND_LOSS_STATEMENT,
      0.95,
      rawText.substring(0, 300) || `P&L Statement: ${fileName}`,
    );
  }

  // --- M. GENERAL RECEIPT / ARTISAN / SERVICE INVOICE ---
  if (
    textPlain.includes('facture') ||
    textPlain.includes('invoice') ||
    textPlain.includes('recu') ||
    textPlain.includes('receipt') ||
    textPlain.includes('ticket') ||
    textPlain.includes('artisan') ||
    textPlain.includes('renovation') ||
    textPlain.includes('travaux') ||
    textPlain.includes('net a payer') ||
    textPlain.includes('total eur')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'invoiceExpense',
        value: amount.value,
        confidence: 0.88,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.RECEIPT,
      0.88,
      rawText.substring(0, 300) || `Invoice/Receipt: ${fileName}`,
    );
  }

  return wrap(DocumentType.UNKNOWN, 0.5, rawText.substring(0, 300) || `Document: ${fileName}`);
}
