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
  /**
   * True when official structured form codes (e.g. Modèle 160 codes 101/103/105
   * or AcroForm fields) produced a multi-field match, so an HTTP AI model does
   * not need to be invoked unnecessarily.
   */
  structuredCodeMatch?: boolean;
}

/**
 * Matches European (`76.800,00`, `4 850,00`, `13\u00a0950,00`) and international
 * (`76,800.00`, `450.00`) monetary figures while rejecting dates (`31.12.2025`),
 * percentages (`17,00%`), and partial substrings of longer numbers.
 */
const AMOUNT_SOURCE =
  '(?<![\\d.,/])(?:\\d{1,3}(?:[ \\u00a0\\u202f.,\'’]\\d{3})+(?:[.,]\\d{2})?|\\d+[.,]\\d{2})(?![\\d.,/%])(?!\\s*%)';
const AMOUNT_GLOBAL_RE = new RegExp(AMOUNT_SOURCE, 'g');
const AMOUNT_EUR_SUFFIX_GLOBAL_RE = new RegExp(`(${AMOUNT_SOURCE})\\s*(?:eur\\b|€)`, 'gi');
const AMOUNT_EUR_PREFIX_GLOBAL_RE = new RegExp(`(?:\\beur|€)\\s*(${AMOUNT_SOURCE})`, 'gi');
const AMOUNT_INT_EUR_RE = /(?<![\d.,/])(\d{1,3}(?:[ \u00a0\u202f.,'’]\d{3})+|\d+)(?![\d.,/%])\s*(?:eur\b|€)/gi;

const MAX_PLAUSIBLE_AMOUNT = 50_000_000;

/** Lines that print reference caps, loan principal, subsidies, or rates rather than the paid tax figure. */
const DEFAULT_EXCLUDED_LINE_PATTERNS: readonly RegExp[] = [
  /\b(?:plafond|maximum\s+deductible|limite\s+annuelle|seuil\s+de\s+deduction)\b/i,
  /\b(?:capital\s+assure|capital\s+garanti|capital\s+deces|valeur\s+de\s+rachat|somme\s+assuree)\b/i,
  /\b(?:capital\s+restant|solde\s+restant|solde\s+du\s+pret|montant\s+du\s+pret|montant\s+emprunte|capital\s+amorti|bausparsumme)\b/i,
  /\b(?:solde\s+precedent|report\s+a\s+nouveau|ancien\s+solde)\b/i,
  /\b(?:tarif\s+horaire|prix\s+unitaire|taux\s+d['’ ]?interet|taux\s+annuel|taux\s+de\s+tva)\b/i,
  /\b(?:frais\s+de\s+dossier)\b/i,
  /\b(?:sous[- ]?total|sub[- ]?total)\b/i,
];

const GENERAL_TOTAL_LABELS: readonly RegExp[] = [
  /\btotal\s+(?:general\s+)?ttc\b/i,
  /\bnet\s+a\s+payer\b/i,
  /\bmontant\s+(?:net\s+)?a\s+payer\b/i,
  /\btotal\s+a\s+payer\b/i,
  /\bmontant\s+total(?:\s+ttc)?\b/i,
  /\btotal\s+(?:facture|annuel|paye|regle|general|eur)\b/i,
  /\bmontant\s+paye\b/i,
  /\bamount\s+due\b/i,
  /\bgrand\s+total\b/i,
  /\btotal\s+due\b/i,
  /\btotal\b/i,
  /\bmontant\b/i,
  /\bsomme\b/i,
];

/**
 * Strips diacritics (é → e, ü → u …).
 */
export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Removes non-monetary numeric noise (dates, percentages, IBANs, phone/fax
 * numbers, Luxembourg matricules, invoice/VAT/RCS identifiers) from a single
 * line or text block before scanning for euro figures.
 */
function stripNonMonetaryTokens(text: string): string {
  return text
    // Full dates: 31.12.2025, 31/12/2025, 2025-12-31
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}\b/g, ' ')
    // Percentages / interest or VAT rates: 17%, 17,00 %, 3.45%
    .replace(/\b\d+(?:[.,]\d+)?\s*%/g, ' ')
    // IBANs (e.g. LU28 0019 4006 4475 0000)
    .replace(/\b[A-Z]{2}\d{2}(?:[ \u00a0]?\w{4}){2,7}\b/gi, ' ')
    // Luxembourg matricules (11-13 digits, optionally spaced as 1985 0101 999 99)
    .replace(/\b(?:19|20)\d{2}\s?\d{2}\s?\d{2}\s?\d{3}\s?\d{2}\b/g, ' ')
    .replace(/\b\d{11,16}\b/g, ' ')
    // Phone, fax, GSM numbers
    .replace(/(?:t[eé]l(?:[eé]phone)?|fax|gsm|mobile|phone)\s*[:.]?\s*[+\d\s().-]{6,}/gi, ' ')
    .replace(/\+352(?:[\s.-]?\d){6,12}\b/g, ' ')
    // VAT / RCS / reference identifiers
    .replace(/\b(?:TVA\s*:?\s*)?LU\s*\d{8}\b/gi, ' ')
    .replace(/\bRCS\s*(?:Luxembourg\s*)?[A-Z]\s*\d{3,8}\b/gi, ' ')
    .replace(/\b(?:facture|invoice|contrat|police|dossier|client|compte|reference|ref)\s*(?:n[°o.]?|#)?\s*[:.]?\s*[A-Z0-9./-]*\d[A-Z0-9./-]{2,}\b/gi, ' ')
    .replace(/\b(?:art(?:icle)?|code)\s*\d{1,4}(?:bis|ter)?\b/gi, ' ');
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
  return num >= 1990 && num <= 2035 && !/[.,]\d{2}$/.test(raw.trim());
}

function isPlausibleAmount(raw: string, normalized: string): boolean {
  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_PLAUSIBLE_AMOUNT) return false;
  if (isCalendarYearToken(raw, normalized)) return false;
  return true;
}

function lineMatchesAny(plainLine: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(plainLine));
}

function extractLastAmountFromSegment(segment: string): string | null {
  const cleaned = stripNonMonetaryTokens(segment);
  const amounts = cleaned.match(AMOUNT_GLOBAL_RE);
  if (amounts && amounts.length > 0) {
    for (let idx = amounts.length - 1; idx >= 0; idx -= 1) {
      const rawValue = amounts[idx];
      const normalized = normalizeAmount(rawValue);
      if (isPlausibleAmount(rawValue, normalized)) {
        return normalized;
      }
    }
  }

  const intEur = [...cleaned.matchAll(AMOUNT_INT_EUR_RE)];
  if (intEur.length > 0) {
    for (let idx = intEur.length - 1; idx >= 0; idx -= 1) {
      const rawValue = intEur[idx][1];
      const normalized = normalizeAmount(rawValue);
      if (isPlausibleAmount(rawValue, normalized)) {
        return normalized;
      }
    }
  }

  return null;
}

/**
 * Reads the amount printed on a numbered line of a Luxembourg certificate, e.g.
 * "105. Retenue d'impôt sur traitements et salaires: 13 950,00 EUR",
 * while refusing street addresses like "101, route d'Esch" or amounts like "101.50 EUR".
 */
function codeAmount(
  text: string,
  codes: readonly string[],
): { value: string; snippet: string } | null {
  const lines = text.split(/\r?\n/);

  for (const code of codes) {
    const linePattern = new RegExp(
      `^\\s*(?:code\\s*)?${code}(?:\\s*[.:)\\-]\\s*(?!\\d)|\\s+(?![\\d,]))`,
      'i',
    );
    const streetPattern = /^\s*\d+\s*[,]?\s*(?:rue|route|avenue|boulevard|place|allee|chemin|strasse|weg)\b/i;

    for (let i = 0; i < lines.length; i += 1) {
      const originalLine = lines[i];
      const plainLine = stripAccents(originalLine);
      if (!linePattern.test(plainLine) || streetPattern.test(plainLine)) continue;

      const afterCode = plainLine.replace(linePattern, '');
      const candidates: string[] = [afterCode];
      for (let offset = 1; offset <= 3 && i + offset < lines.length; offset += 1) {
        const next = lines[i + offset].trim();
        if (!next) continue;
        if (/^[\s\u00a0\u202f\d.,'’€+-]+(?:eur)?$/i.test(next) || /^(?:eur|€)$/i.test(next)) {
          candidates.push(next);
        } else {
          break;
        }
      }

      for (const candidate of candidates) {
        const value = extractLastAmountFromSegment(candidate);
        if (value) {
          return { value, snippet: originalLine.trim().slice(0, 160) };
        }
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
    if (isPlausibleAmount(rawValue, normalized)) {
      return { value: normalized, snippet: match[0].trim().slice(0, 160) };
    }
  }
  return null;
}

/**
 * Matches an uncoded certificate or statement line by accent-stripped label
 * (either on the same line or on up to three following figure-only column lines).
 * Slices the accent-stripped string so NFD combining marks never corrupt offsets.
 */
function labelAmount(
  rawText: string,
  patterns: readonly RegExp[],
  options: {
    readonly excludeLines?: readonly RegExp[];
    readonly preferLast?: boolean;
  } = {},
): { value: string; snippet: string } | null {
  const lines = rawText.split(/\r?\n/);
  const excludeLines = options.excludeLines ?? [];

  for (const pattern of patterns) {
    let matched: { value: string; snippet: string } | null = null;

    for (let i = 0; i < lines.length; i += 1) {
      const originalLine = lines[i];
      const plainLine = stripAccents(originalLine).toLowerCase();
      if (excludeLines.length > 0 && lineMatchesAny(plainLine, excludeLines)) continue;

      const hit = pattern.exec(plainLine);
      if (!hit) continue;

      const afterLabel = plainLine.slice(hit.index + hit[0].length);
      const candidates: string[] = [afterLabel];
      for (let offset = 1; offset <= 3 && i + offset < lines.length; offset += 1) {
        const next = lines[i + offset].trim();
        if (!next) continue;
        if (/^(?:eur|€)$/i.test(next)) continue;
        if (/^[\s\u00a0\u202f\d.,'’€+-]+(?:eur)?$/i.test(next)) {
          candidates.push(next);
        } else {
          break;
        }
      }

      for (const candidate of candidates) {
        const value = extractLastAmountFromSegment(candidate);
        if (value) {
          matched = { value, snippet: originalLine.trim().slice(0, 160) };
          break;
        }
      }

      if (matched && !options.preferLast) {
        return matched;
      }
    }

    if (matched) return matched;
  }
  return null;
}

/**
 * Extracts the primary payable/deductible amount from a document:
 *  1. Domain-specific labels (e.g. "Participation parentale", "Intérêts débiteurs");
 *  2. Grand-total / paid / payable labels (preferring the last total on the page);
 *  3. Explicit EUR/€ figures on non-excluded lines (preferring the last one);
 *  4. Sanitized bare decimal fallback (never dates, rates, phone numbers, or IDs).
 */
function extractAmount(
  raw: string,
  preferredLabels?: readonly RegExp[],
  extraExcludedLines: readonly RegExp[] = [],
): { value: string; snippet: string } | null {
  const excludedLines = [...DEFAULT_EXCLUDED_LINE_PATTERNS, ...extraExcludedLines];

  if (preferredLabels && preferredLabels.length > 0) {
    const labeled = labelAmount(raw, preferredLabels, {
      excludeLines: excludedLines,
      preferLast: true,
    });
    if (labeled) return labeled;
  }

  const totalLabeled = labelAmount(raw, GENERAL_TOTAL_LABELS, {
    excludeLines: excludedLines,
    preferLast: true,
  });
  if (totalLabeled) return totalLabeled;

  const lines = raw.split(/\r?\n/);
  const eurHits: Array<{ value: string; snippet: string }> = [];

  for (const originalLine of lines) {
    const plainLine = stripAccents(originalLine).toLowerCase();
    if (lineMatchesAny(plainLine, excludedLines)) continue;

    const cleaned = stripNonMonetaryTokens(originalLine);
    for (const rx of [AMOUNT_EUR_SUFFIX_GLOBAL_RE, AMOUNT_EUR_PREFIX_GLOBAL_RE, AMOUNT_INT_EUR_RE]) {
      for (const match of cleaned.matchAll(rx)) {
        const rawValue = match[1];
        const normalized = normalizeAmount(rawValue);
        if (isPlausibleAmount(rawValue, normalized)) {
          eurHits.push({ value: normalized, snippet: originalLine.trim().slice(0, 160) });
        }
      }
    }
  }

  if (eurHits.length > 0) {
    return eurHits[eurHits.length - 1];
  }

  const bareHits: Array<{ value: string; snippet: string }> = [];
  for (const originalLine of lines) {
    const plainLine = stripAccents(originalLine).toLowerCase();
    if (lineMatchesAny(plainLine, excludedLines)) continue;
    const cleaned = stripNonMonetaryTokens(originalLine);
    const amounts = cleaned.match(AMOUNT_GLOBAL_RE);
    if (!amounts) continue;
    for (const rawValue of amounts) {
      const normalized = normalizeAmount(rawValue);
      if (isPlausibleAmount(rawValue, normalized)) {
        bareHits.push({ value: normalized, snippet: originalLine.trim().slice(0, 160) });
      }
    }
  }

  return bareHits.length > 0 ? bareHits[bareHits.length - 1] : null;
}

function extractAmountExcludingPatterns(
  raw: string,
  excludeList: readonly RegExp[],
  preferredLabels?: readonly RegExp[],
  extraExcludedLines: readonly RegExp[] = [],
): { value: string; snippet: string } | null {
  let sanitized = raw;
  for (const ex of excludeList) {
    sanitized = sanitized.replace(ex, ' ');
  }
  return extractAmount(sanitized, preferredLabels, extraExcludedLines);
}

const CHILDCARE_EXCLUDED_LINES: readonly RegExp[] = [
  /\b(?:participation\s+etatique|part\s+(?:de\s+l['’ ]?)?etat|subvention|aide\s+etatique|cheque[- ]?service\s+etat|etat\s+du\s+grand[- ]?duche)\b/i,
];

const CHILDCARE_AMOUNT_LABELS: readonly RegExp[] = [
  /participation\s+parentale(?:\s+annuelle)?/i,
  /(?:montant\s+)?a\s+charge\s+des\s+parents/i,
  /(?:montant|total)\s+paye(?:\s+par\s+les\s+parents)?/i,
  /part\s+parentale/i,
  /(?:total\s+)?frais\s+de\s+garde/i,
  /net\s+a\s+payer/i,
  /montant\s+total/i,
  /total\s+(?:facture|annuel|ttc|eur)/i,
  /\btotal\b/i,
];

const SALARY_EXCLUDED_GROSS_LINES: readonly RegExp[] = [
  /\b(?:net\s+a\s+payer|salaire\s+net|revenu\s+imposable|total\s+imposable|base\s+imposable|credit\s+d['’ ]?impot)\b/i,
];

const SALARY_EXCLUDED_SOCIAL_LINES: readonly RegExp[] = [
  /\b(?:non\s+deductibles?|assurance\s+dependance|contribution\s+dependance|part\s+patronale|part\s+employeur|cotisations?\s+patronales?)\b/i,
];

const SALARY_EXCLUDED_TAX_LINES: readonly RegExp[] = [
  /\b(?:credit\s+d['’ ]?impot|\bcis\b|\bcip\b|\bcim\b|taux\s+d['’ ]?impot|classe\s+d['’ ]?impot)\b/i,
];

const MORTGAGE_EXCLUDED_LINES: readonly RegExp[] = [
  /\b(?:capital\s+restant|solde\s+restant|solde\s+du\s+pret|montant\s+du\s+pret|capital\s+initial|capital\s+emprunte|capital\s+amorti|amortissement|remboursement\s+en\s+capital|assurance\s+solde\s+restant|asrd)\b/i,
];

const MEDICAL_EXCLUDED_LINES: readonly RegExp[] = [
  /\b(?:part\s+cns|remboursement\s+cns|prise\s+en\s+charge\s+cns|couvert\s+par\s+la\s+cns|montant\s+rembourse)\b/i,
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
    textPlain.includes('fiche de salaire') ||
    textPlain.includes('bulletin de salaire') ||
    textPlain.includes('code 101') ||
    textPlain.includes('code 102') ||
    textPlain.includes('indemnites pecuniaires') ||
    /\btotrem\s*:/i.test(textPlain)
  ) {
    return true;
  }

  const hasGrossTerm =
    textPlain.includes('remuneration brute') ||
    textPlain.includes('remunerations brutes') ||
    textPlain.includes('revenu brut') ||
    textPlain.includes('revenus bruts') ||
    textPlain.includes('salaire brut') ||
    textPlain.includes('salaires bruts') ||
    textPlain.includes('gross salary');
  const hasTaxOrSocialTerm =
    textPlain.includes('impot retenu') ||
    textPlain.includes("retenue d'impot") ||
    textPlain.includes('retenue d impot') ||
    textPlain.includes('cotisations sociales') ||
    textPlain.includes('withholding tax');
  return hasGrossTerm && hasTaxOrSocialTerm;
}

function looksLikeChildcareDocument(textPlain: string): boolean {
  if (
    textPlain.includes('creche') ||
    textPlain.includes('frais de garde') ||
    /\bgarde\s+d['’ ]?enfant/.test(textPlain) ||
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

function looksLikeHomeSavingsDocument(textPlain: string): boolean {
  return (
    textPlain.includes('epargne-logement') ||
    textPlain.includes('epargne logement') ||
    textPlain.includes('bauspar') ||
    textPlain.includes('wustenrot') ||
    textPlain.includes('wuestenrot') ||
    /\bbhw\b/.test(textPlain) ||
    textPlain.includes('schwabisch hall') ||
    textPlain.includes('schwaebisch hall')
  );
}

function looksLikeThirdPillarDocument(textPlain: string): boolean {
  return (
    textPlain.includes('prevoyance-vieillesse') ||
    textPlain.includes('prevoyance vieillesse') ||
    textPlain.includes('prevoyance') ||
    /\b111\s*bis\b/.test(textPlain) ||
    /\b111\s*ter\b/.test(textPlain) ||
    textPlain.includes('epargne retraite') ||
    textPlain.includes('altersvorsorge') ||
    /\bpepp\b/.test(textPlain)
  );
}

function looksLikeLrcpDocument(textPlain: string): boolean {
  return (
    /\blrcp\b/.test(textPlain) ||
    textPlain.includes('regime complementaire de pension') ||
    textPlain.includes('pension complementaire') ||
    textPlain.includes('zusatzrentenregime') ||
    /\bart(?:icle)?\.?\s*110\s*n/.test(textPlain)
  );
}

function looksLikePrivateInsuranceDocument(textPlain: string): boolean {
  return (
    textPlain.includes('assurance vie') ||
    textPlain.includes('assurance-vie') ||
    textPlain.includes('assurance deces') ||
    textPlain.includes('assurance solde restant') ||
    textPlain.includes('solde restant du') ||
    /\basrd\b/.test(textPlain) ||
    textPlain.includes('assurance complementaire') ||
    textPlain.includes('assurance maladie complementaire') ||
    textPlain.includes('assurance accident') ||
    textPlain.includes('responsabilite civile') ||
    textPlain.includes('rc privee') ||
    textPlain.includes('rc vie privee') ||
    textPlain.includes('privathaftpflicht') ||
    textPlain.includes("prime d'assurance") ||
    textPlain.includes('prime d assurance') ||
    textPlain.includes("primes d'assurance") ||
    textPlain.includes('primes d assurance') ||
    /\bart(?:icle)?\.?\s*111\b/.test(textPlain) ||
    /\b(?:dkv|cmcm|lalux|foyer|baloise|cardif|sogelife)\b/.test(textPlain)
  );
}

function looksLikeDomesticHelpDocument(textPlain: string): boolean {
  return (
    textPlain.includes('frais de domesticite') ||
    textPlain.includes('aide menagere') ||
    textPlain.includes('personnel de maison') ||
    textPlain.includes('femme de menage') ||
    textPlain.includes('employe de maison') ||
    textPlain.includes('menage prive') ||
    textPlain.includes('domestic service') ||
    textPlain.includes('household help') ||
    textPlain.includes('haushaltshilfe') ||
    (textPlain.includes('centre commun') && textPlain.includes('menage')) ||
    (/\bccss\b/.test(textPlain) && textPlain.includes('menage'))
  );
}

function looksLikeCapitalIncomeDocument(textPlain: string): boolean {
  return (
    textPlain.includes('revenus de capitaux mobiliers') ||
    textPlain.includes('certificat bancaire') ||
    textPlain.includes('interets crediteurs') ||
    textPlain.includes('retenue liberatoire') ||
    /\brelibi\b/.test(textPlain) ||
    (textPlain.includes('dividende') && /(certificat|attestation|releve|fiscal|impot|banque)/.test(textPlain))
  );
}

function looksLikeRentalDocument(textPlain: string): boolean {
  return (
    textPlain.includes('revenus locatifs') ||
    textPlain.includes('decompte de loyer') ||
    textPlain.includes('loyers percus') ||
    textPlain.includes('quittance de loyer') ||
    textPlain.includes('attestation de loyer') ||
    textPlain.includes('rental income statement')
  );
}

/**
 * Deterministic engine for Luxembourg receipts, crèche/CSA statements, bank/
 * insurance/Bauspar certificates, and Modèle 160/170 certificates.
 * Runs over the text layer of a PDF, OCR output, or plain text.
 */
export function extractDeterministicDocument(
  rawText: string,
  fileName: string,
  source: ExtractionSource,
): DeterministicExtractionResult {
  const textLower = `${rawText} ${fileName}`.toLowerCase();
  const textPlain = stripAccents(textLower);
  const filePlain = stripAccents(fileName.toLowerCase());
  const fields: ExtractedField[] = [];
  const modelUsed = 'local rule parser (no model)';

  const wrap = (
    documentType: DocumentType,
    confidence: number,
    snippet: string,
    structuredCodeMatch = false,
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
    structuredCodeMatch,
  });

  // --- A. CHILDCARE & CRÈCHE / CSA STATEMENTS (Frais de garde d'enfants) ---
  if (looksLikeChildcareDocument(textPlain)) {
    const amount = extractAmount(rawText, CHILDCARE_AMOUNT_LABELS, CHILDCARE_EXCLUDED_LINES);
    if (amount) {
      fields.push({
        name: 'childcareExpense',
        value: amount.value,
        confidence: 0.94,
        snippet: amount.snippet,
        category: FactCategory.CHILDCARE_EXPENSE,
      });
    }

    return wrap(
      DocumentType.CHILDCARE_INVOICE,
      0.94,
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
    const amount = extractAmountExcludingPatterns(
      rawText,
      [/art(?:icle)?\.?\s*112/gi, /code\s*112/gi],
      [
        /montant\s+du\s+don/i,
        /total\s+des\s+dons/i,
        /recu\s+la\s+somme\s+de/i,
        /don\s+(?:de|annuel|total)/i,
        /versement\s+de/i,
        /montant\s+verse/i,
        /montant/i,
        /\btotal\b/i,
      ],
    );
    if (amount) {
      fields.push({
        name: 'donationAmount',
        value: amount.value,
        confidence: 0.93,
        snippet: amount.snippet,
        category: FactCategory.DONATION_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.DONATION_CERTIFICATE,
      0.93,
      rawText.substring(0, 300) || `Scanned donation receipt: ${fileName}`,
    );
  }

  // --- C. SALARY / INCOME CERTIFICATE (Certificat de Rémunération / Revenus / Modèle 160) ---
  if (isSalaryCert) {
    let codedHits = 0;

    const grossByCode = codeAmount(rawText, ['101', '102']) ?? acroFormAmount(rawText, ['TOTREM', 'REM1']);
    if (grossByCode) codedHits += 1;
    const grossMatch =
      grossByCode ??
      labelAmount(
        rawText,
        [
          /total\s+(?:des\s+)?remunerations?\s+brutes?/i,
          /total\s+(?:des\s+)?revenus?\s+bruts?/i,
          /total\s+brut/i,
          /(?:remunerations?\s+brutes?|salaires?\s+bruts?|revenus?\s+(?:annuels?\s+)?bruts?|traitements?\s+bruts?|indemnites?\s+pecuniaires?\s+brutes?|montant\s+brut(?:\s+imposable)?|bruttoarbeitslohn|bruttolohn|gross\s+salary)/i,
        ],
        { excludeLines: SALARY_EXCLUDED_GROSS_LINES },
      );
    if (grossMatch) {
      fields.push({
        name: 'grossSalary',
        value: grossMatch.value,
        confidence: grossByCode ? 0.96 : 0.92,
        snippet: grossMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const socialByCode = codeAmount(rawText, ['103']) ?? acroFormAmount(rawText, ['COTDED', 'CASS']);
    if (socialByCode) codedHits += 1;
    const socialMatch =
      socialByCode ??
      labelAmount(
        rawText,
        [
          /cotisations?\s+(?:de\s+securite\s+)?sociales?\s+deductibles?/i,
          /cotisations?\s+de\s+securite\s+sociale/i,
          /cotisations?\s+sociales?(?!\s+non\s+deductibles?)/i,
          /abzugsfahige\s+sozialversicherungsbeitrage/i,
          /sozialversicherungsbeitrage/i,
        ],
        { excludeLines: SALARY_EXCLUDED_SOCIAL_LINES },
      );
    if (socialMatch) {
      fields.push({
        name: 'socialSecurity',
        value: socialMatch.value,
        confidence: socialByCode ? 0.96 : 0.92,
        snippet: socialMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const taxByCode = codeAmount(rawText, ['105']) ?? acroFormAmount(rawText, ['IMPRET']);
    if (taxByCode) codedHits += 1;
    const taxMatch =
      taxByCode ??
      labelAmount(
        rawText,
        [
          /retenue\s+d['’ ]?impot(?:\s+sur\s+traitements)?/i,
          /impot\s+(?:sur\s+le\s+revenu\s+)?retenu/i,
          /einbehaltene\s+lohnsteuer/i,
          /\blohnsteuer\b/i,
          /withholding\s+tax/i,
        ],
        { excludeLines: SALARY_EXCLUDED_TAX_LINES },
      );
    if (taxMatch) {
      fields.push({
        name: 'withholdingTax',
        value: taxMatch.value,
        confidence: taxByCode ? 0.96 : 0.92,
        snippet: taxMatch.snippet,
        category: FactCategory.EMPLOYMENT_INCOME,
      });
    }

    const lrcpOnCert = labelAmount(rawText, [
      /\blrcp\b/i,
      /regime\s+complementaire\s+de\s+pension/i,
      /zusatzrentenregime/i,
    ]);
    if (lrcpOnCert) {
      fields.push({
        name: 'lrcp',
        value: lrcpOnCert.value,
        confidence: 0.92,
        snippet: lrcpOnCert.snippet,
        category: FactCategory.LRCP_CONTRIBUTION,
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

    return wrap(
      DocumentType.SALARY_CERTIFICATE,
      codedHits >= 2 ? 0.96 : 0.9,
      rawText.substring(0, 300),
      codedHits >= 2,
    );
  }

  // --- C2. PENSION CERTIFICATE (Modèle 170) ---
  const looksLikeThirdPillar = looksLikeThirdPillarDocument(textPlain);
  if (
    !looksLikeThirdPillar &&
    (textPlain.includes('certificat de pension') ||
      textPlain.includes('modele 170') ||
      textPlain.includes('caisse de pension') ||
      textPlain.includes('pension ou rente') ||
      textPlain.includes('rentes et pensions') ||
      textPlain.includes('cnap'))
  ) {
    const grossByCode = codeAmount(rawText, ['200', '201']);
    const grossMatch =
      grossByCode ??
      labelAmount(
        rawText,
        [/(?:pension\s*brute|rente\s*brute|montant\s*brut(?:\s+annuel)?|total\s+brut)/i],
        { excludeLines: SALARY_EXCLUDED_GROSS_LINES },
      );
    if (grossMatch) {
      fields.push({
        name: 'grossPension',
        value: grossMatch.value,
        confidence: grossByCode ? 0.95 : 0.9,
        snippet: grossMatch.snippet,
        category: FactCategory.PENSION_INCOME,
      });
    }

    const taxByCode = codeAmount(rawText, ['203', '205']);
    const taxMatch =
      taxByCode ??
      labelAmount(
        rawText,
        [/(?:retenue\s*d['’ ]?impot|impot\s*retenu|withholding)/i],
        { excludeLines: SALARY_EXCLUDED_TAX_LINES },
      );
    if (taxMatch) {
      fields.push({
        name: 'withholdingTax',
        value: taxMatch.value,
        confidence: taxByCode ? 0.95 : 0.9,
        snippet: taxMatch.snippet,
        category: FactCategory.PENSION_INCOME,
      });
    }

    return wrap(
      DocumentType.PENSION_CERTIFICATE,
      grossByCode && taxByCode ? 0.95 : 0.9,
      rawText.substring(0, 300),
      Boolean(grossByCode && taxByCode),
    );
  }

  // --- D. MORTGAGE INTEREST (Attestation d'intérêts débiteurs) ---
  if (
    textPlain.includes('interets debiteurs') ||
    textPlain.includes('pret immobilier') ||
    textPlain.includes('credit immobilier') ||
    textPlain.includes('mortgage') ||
    textPlain.includes('schuldzinsen') ||
    textPlain.includes('sollzinsen') ||
    (textPlain.includes('emprunt') && textPlain.includes('interet'))
  ) {
    const match = labelAmount(
      rawText,
      [
        /total\s+(?:des\s+)?interets\s+debiteurs/i,
        /interets\s+debiteurs(?:\s+payes|\s+annuels|\s+deductibles)?/i,
        /interets\s+(?:payes|deductibles|annuels|d['’ ]?emprunt)/i,
        /(?:schuldzinsen|sollzinsen|mortgage\s+interest|debit\s+interest)/i,
        /\binterets\b/i,
        /montant\s+total/i,
        /\btotal\b/i,
      ],
      { excludeLines: MORTGAGE_EXCLUDED_LINES, preferLast: true },
    );
    if (match) {
      fields.push({
        name: 'mortgageInterest',
        value: match.value,
        confidence: 0.9,
        snippet: match.snippet,
        category: FactCategory.MORTGAGE_INTEREST,
      });
    }

    return wrap(DocumentType.MORTGAGE_CERTIFICATE, 0.9, rawText.substring(0, 300));
  }

  // --- E0. HOME SAVINGS / BAUSPAR (Épargne-logement Art. 111) ---
  if (looksLikeHomeSavingsDocument(textPlain)) {
    const amount = extractAmountExcludingPatterns(
      rawText,
      [/art(?:icle)?\.?\s*111/gi],
      [
        /cotisations?\s+versees?/i,
        /versements?\s+(?:annuels?|effectues?|deductibles?)/i,
        /total\s+(?:des\s+)?versements?/i,
        /(?:einzahlungen|sparbeitrage|bausparbeitrage)/i,
        /montant\s+(?:verse|deductible|paye)/i,
        /\btotal\b/i,
      ],
    );
    if (amount) {
      fields.push({
        name: 'savingsHousing',
        value: amount.value,
        confidence: 0.92,
        snippet: amount.snippet,
        category: FactCategory.SAVINGS_HOUSING,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.92, rawText.substring(0, 300));
  }

  // --- E1. THIRD-PILLAR PENSION (Art. 111bis / 111ter) ---
  if (looksLikeThirdPillar) {
    const amount = extractAmountExcludingPatterns(
      rawText,
      [/art(?:icle)?\.?\s*111\s*(?:bis|ter)/gi],
      [
        /cotisations?\s+(?:versees?|payees?|deductibles?)/i,
        /primes?\s+(?:versees?|payees?|deductibles?)/i,
        /versements?\s+(?:annuels?|effectues?)/i,
        /montant\s+(?:verse|paye|deductible)/i,
        /total\s+(?:des\s+)?(?:primes?|cotisations?|versements?)/i,
        /\btotal\b/i,
      ],
    );
    if (amount) {
      fields.push({
        name: 'pensionSavings111bis',
        value: amount.value,
        confidence: 0.92,
        snippet: amount.snippet,
        category: FactCategory.PENSION_SAVINGS_111BIS,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.92, rawText.substring(0, 300));
  }

  // --- E2. SUPPLEMENTARY PENSION PLAN CONTRIBUTION (LRCP — Art. 110 n° 3) ---
  if (looksLikeLrcpDocument(textPlain)) {
    const amount = extractAmountExcludingPatterns(
      rawText,
      [/art(?:icle)?\.?\s*110/gi],
      [
        /cotisations?\s+personnelles?/i,
        /contribution\s+personnelle/i,
        /\blrcp\b/i,
        /regime\s+complementaire\s+de\s+pension/i,
        /montant\s+(?:deductible|paye|verse|total)/i,
        /\btotal\b/i,
      ],
    );
    if (amount) {
      fields.push({
        name: 'lrcp',
        value: amount.value,
        confidence: 0.92,
        snippet: amount.snippet,
        category: FactCategory.LRCP_CONTRIBUTION,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.92, rawText.substring(0, 300));
  }

  // --- E3. PRIVATE INSURANCE (Art. 111, EUR 672 envelope) ---
  if (looksLikePrivateInsuranceDocument(textPlain)) {
    const amount = extractAmountExcludingPatterns(
      rawText,
      [/art(?:icle)?\.?\s*111(?:bis)?/gi],
      [
        /total\s+(?:des\s+)?primes?\s+(?:payees?|versees?|deductibles?)/i,
        /primes?\s+(?:payees?|versees?|deductibles?|annuelles?)/i,
        /cotisations?\s+(?:payees?|versees?|deductibles?|annuelles?)/i,
        /part\s+deductible/i,
        /montant\s+(?:deductible|paye|total)/i,
        /\btotal\b/i,
      ],
      [SALARY_EXCLUDED_SOCIAL_LINES[0]],
    );
    if (amount) {
      fields.push({
        name: 'insurancePremium',
        value: amount.value,
        confidence: 0.89,
        snippet: amount.snippet,
        category: FactCategory.INSURANCE_DEDUCTION,
      });
    }

    return wrap(DocumentType.INSURANCE_CERTIFICATE, 0.89, rawText.substring(0, 300));
  }

  // --- E4. DOMESTIC / HOUSEHOLD HELP (Frais de domesticité / CCSS ménage) ---
  if (looksLikeDomesticHelpDocument(textPlain)) {
    const amount = extractAmount(rawText, [
      /(?:total\s+)?frais\s+de\s+domesticite/i,
      /total\s+(?:des\s+)?(?:salaires?|cout|frais|montant)/i,
      /montant\s+(?:total|paye|deductible)/i,
      /net\s+a\s+payer/i,
      /\btotal\b/i,
    ]);
    if (amount) {
      fields.push({
        name: 'domesticServiceExpense',
        value: amount.value,
        confidence: 0.9,
        snippet: amount.snippet,
        category: FactCategory.HOUSEHOLD_HELP_EXPENSE,
      });
    }

    return wrap(DocumentType.RECEIPT, 0.9, rawText.substring(0, 300) || `Domestic Help Receipt: ${fileName}`);
  }

  // --- E5. BANK CAPITAL INCOME & DIVIDENDS (Revenus de capitaux mobiliers) ---
  if (looksLikeCapitalIncomeDocument(textPlain)) {
    const dividendMatch = labelAmount(rawText, [
      /total\s+(?:des\s+)?dividendes?(?:\s+bruts?)?/i,
      /dividendes?\s+(?:bruts?|qualifiants?|percus?)/i,
      /\bdividendes?\b/i,
    ]);
    if (dividendMatch) {
      fields.push({
        name: 'qualifyingDividend',
        value: dividendMatch.value,
        confidence: 0.88,
        snippet: dividendMatch.snippet,
        category: FactCategory.CAPITAL_INCOME,
      });
    }

    const interestMatch = labelAmount(rawText, [
      /total\s+(?:des\s+)?interets\s+crediteurs/i,
      /interets\s+crediteurs(?:\s+bruts?)?/i,
      /revenus\s+de\s+capitaux\s+mobiliers/i,
    ]);
    if (interestMatch) {
      fields.push({
        name: 'capitalIncome',
        value: interestMatch.value,
        confidence: 0.88,
        snippet: interestMatch.snippet,
        category: FactCategory.CAPITAL_INCOME,
      });
    }

    return wrap(DocumentType.RECEIPT, 0.88, rawText.substring(0, 300));
  }

  // --- E6. RENTAL INCOME & CHARGES (Revenus locatifs) ---
  if (looksLikeRentalDocument(textPlain)) {
    const rentMatch = labelAmount(rawText, [
      /total\s+(?:des\s+)?loyers(?:\s+percus|\s+bruts)?/i,
      /loyers?\s+(?:percus?|annuels?|bruts?)/i,
      /revenus?\s+locatifs?\s+bruts?/i,
    ]);
    if (rentMatch) {
      fields.push({
        name: 'rentalGross',
        value: rentMatch.value,
        confidence: 0.88,
        snippet: rentMatch.snippet,
        category: FactCategory.RENTAL_INCOME,
      });
    }

    const chargesMatch = labelAmount(rawText, [
      /total\s+(?:des\s+)?charges(?:\s+deductibles|\s+locatives)?/i,
      /charges\s+deductibles/i,
      /frais\s+d['’ ]?entretien/i,
    ]);
    if (chargesMatch) {
      fields.push({
        name: 'rentalCharges',
        value: chargesMatch.value,
        confidence: 0.88,
        snippet: chargesMatch.snippet,
        category: FactCategory.RENTAL_INCOME,
      });
    }

    return wrap(DocumentType.RECEIPT, 0.88, rawText.substring(0, 300));
  }

  // --- F. COURSES & PROFESSIONAL TRAINING (Formation Continue) ---
  // Note: deliberately excludes bare "cours" ("au cours de l'année")!
  if (
    textPlain.includes('formation continue') ||
    textPlain.includes('certificat de formation') ||
    textPlain.includes('frais de formation') ||
    textPlain.includes('attestation de formation') ||
    /\bcours\s+de\s+(?:langue|formation|soir|perfectionnement|gestion|comptabilite|informatique)\b/.test(textPlain) ||
    textPlain.includes('training course') ||
    textPlain.includes('professional training') ||
    textPlain.includes('seminaire') ||
    textPlain.includes('seminar') ||
    textPlain.includes('webinar') ||
    textPlain.includes('tuition') ||
    textPlain.includes('workshop') ||
    filePlain.includes('formation') ||
    filePlain.includes('training')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'trainingCourseExpense',
        value: amount.value,
        confidence: 0.88,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.TRAINING_INVOICE,
      0.88,
      rawText.substring(0, 300) || `Training Course Invoice: ${fileName}`,
    );
  }

  // --- G. WORK EXPENSES & PROFESSIONAL EQUIPMENT (Frais d'obtention) ---
  // Note: deliberately excludes bare "bureau", "travail", "work", "office"!
  if (
    textPlain.includes("frais d'obtention") ||
    textPlain.includes('frais d obtention') ||
    textPlain.includes('frais professionnels') ||
    textPlain.includes('equipement professionnel') ||
    textPlain.includes('materiel professionnel') ||
    textPlain.includes('materiel informatique') ||
    textPlain.includes('teletravail') ||
    textPlain.includes('cotisation professionnelle') ||
    textPlain.includes('cotisation syndicale') ||
    textPlain.includes('deplacement professionnel') ||
    /\b(?:syndicat|ogbl|lcgb|aleba)\b/.test(textPlain) ||
    textPlain.includes('outillage professionnel')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'workRelatedExpense',
        value: amount.value,
        confidence: 0.86,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.RECEIPT,
      0.86,
      rawText.substring(0, 300) || `Work Expense Receipt: ${fileName}`,
    );
  }

  // --- H. MEDICAL & HEALTHCARE INVOICES (Dépenses extraordinaires Art. 127) ---
  if (
    textPlain.includes('frais medicaux') ||
    textPlain.includes('soins dentaires') ||
    textPlain.includes('cabinet dentaire') ||
    textPlain.includes('memoire d\'honoraires') ||
    textPlain.includes('memoire d honoraires') ||
    textPlain.includes('medical') ||
    textPlain.includes('docteur') ||
    textPlain.includes('doctor') ||
    textPlain.includes('medecin') ||
    textPlain.includes('dentiste') ||
    textPlain.includes('dentist') ||
    textPlain.includes('pharmacie') ||
    textPlain.includes('pharmacy') ||
    textPlain.includes('clinique') ||
    textPlain.includes('hopital') ||
    textPlain.includes('hospital') ||
    textPlain.includes('optique') ||
    textPlain.includes('lunettes') ||
    textPlain.includes('ordonnance') ||
    textPlain.includes('kinesitherap') ||
    textPlain.includes('ophtalmolog')
  ) {
    const amount = extractAmount(
      rawText,
      [
        /(?:reste\s+)?a\s+charge\s+du\s+patient/i,
        /part\s+personnelle/i,
        /participation\s+personnelle/i,
        /reste\s+a\s+charge/i,
        /net\s+a\s+payer/i,
        /total\s+ttc/i,
        /montant\s+total/i,
        /\btotal\b/i,
      ],
      MEDICAL_EXCLUDED_LINES,
    );
    if (amount) {
      fields.push({
        name: 'medicalExpense',
        value: amount.value,
        confidence: 0.89,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.MEDICAL_INVOICE,
      0.89,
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
    /\btjm\b/.test(textPlain) ||
    filePlain.includes('freelance') ||
    filePlain.includes('invoice_issued') ||
    filePlain.includes('facture_emise')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'freelanceRevenue',
        value: amount.value,
        confidence: 0.89,
        snippet: amount.snippet,
        category: FactCategory.FREELANCE_INCOME,
      });
    }

    return wrap(
      DocumentType.FREELANCE_INVOICE,
      0.89,
      rawText.substring(0, 300) || `Freelance Client Invoice: ${fileName}`,
    );
  }

  // --- J. BUSINESS & OPERATING EXPENSES (Frais d'exploitation Art 14/91) ---
  if (
    textPlain.includes("frais d'exploitation") ||
    textPlain.includes('frais d exploitation') ||
    textPlain.includes('depense professionnelle') ||
    textPlain.includes('business expense') ||
    /\b(?:saas|aws|github|jetbrains|figma|notion|coworking|fiduciaire|comptable)\b/.test(textPlain) ||
    filePlain.includes('business_expense') ||
    filePlain.includes('freelance_expense')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'businessExpense',
        value: amount.value,
        confidence: 0.88,
        snippet: amount.snippet,
        category: FactCategory.BUSINESS_EXPENSE,
      });
    }

    return wrap(
      DocumentType.BUSINESS_EXPENSE,
      0.88,
      rawText.substring(0, 300) || `Business Operating Expense: ${fileName}`,
    );
  }

  // --- K. VAT RETURNS (Déclaration TVA — NEVER bare "TVA 17%" on ordinary receipts!) ---
  if (
    textPlain.includes('declaration de tva') ||
    textPlain.includes('declaration tva') ||
    textPlain.includes('declaration periodique') ||
    textPlain.includes('vat return') ||
    textPlain.includes('enregistrement et domaines')
  ) {
    return wrap(DocumentType.VAT_RETURN, 0.85, rawText.substring(0, 300) || `VAT Declaration: ${fileName}`);
  }

  // --- L. PROFIT & LOSS STATEMENT (Compte de résultat / Bilan) ---
  if (
    textPlain.includes('compte de resultat') ||
    textPlain.includes('profit and loss') ||
    textPlain.includes('p&l') ||
    textPlain.includes('recettes et depenses')
  ) {
    const amount = extractAmount(rawText);
    if (amount) {
      fields.push({
        name: 'freelanceRevenue',
        value: amount.value,
        confidence: 0.85,
        snippet: amount.snippet,
        category: FactCategory.FREELANCE_INCOME,
      });
    }

    return wrap(
      DocumentType.PROFIT_AND_LOSS_STATEMENT,
      0.85,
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
        confidence: 0.78,
        snippet: amount.snippet,
        category: FactCategory.OTHER_DEDUCTION,
      });
    }

    return wrap(
      DocumentType.RECEIPT,
      0.78,
      rawText.substring(0, 300) || `Invoice/Receipt: ${fileName}`,
    );
  }

  return wrap(DocumentType.UNKNOWN, 0.5, rawText.substring(0, 300) || `Document: ${fileName}`);
}
