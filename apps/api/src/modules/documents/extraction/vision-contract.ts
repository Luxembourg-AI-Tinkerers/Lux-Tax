import { createHash } from 'node:crypto';
import { DocumentType } from '@luxtax/contracts';
import type { ModelDefinitionDto, ModelRouteDto } from '@luxtax/contracts';

/**
 * The contract between this application and whatever vision/text model an
 * administrator registers.
 */

/** Fields an extracted fact may carry. Anything else is dropped and reported. */
export const EXTRACTION_FIELD_NAMES: readonly string[] = [
  'grossSalary',
  'socialSecurity',
  'withholdingTax',
  'fraisObtention',
  'grossPension',
  'capitalIncome',
  'qualifyingDividend',
  'rentalGross',
  'rentalCharges',
  'foreignIncome',
  'freelanceRevenue',
  'businessExpense',
  'trainingCourseExpense',
  'workRelatedExpense',
  'medicalExpense',
  'childcareExpense',
  'domesticServiceExpense',
  'donationAmount',
  'insurancePremium',
  'pensionSavings111bis',
  'savingsHousing',
  'lrcp',
  'mortgageInterest',
  'invoiceExpense',
];

const FIELD_NAMES = new Set(EXTRACTION_FIELD_NAMES);

/** Normalized snake_case / lowercase / French / German aliases accepted into canonical engine keys. */
const FIELD_NAME_ALIASES: Readonly<Record<string, string>> = {
  grosssalary: 'grossSalary',
  gross_salary: 'grossSalary',
  annual_gross_salary: 'grossSalary',
  remuneration_brute: 'grossSalary',
  remunerations_brutes: 'grossSalary',
  revenu_brut: 'grossSalary',
  salaire_brut: 'grossSalary',
  bruttoarbeitslohn: 'grossSalary',
  bruttolohn: 'grossSalary',
  socialsecurity: 'socialSecurity',
  social_security: 'socialSecurity',
  social_security_contributions: 'socialSecurity',
  cotisations_sociales: 'socialSecurity',
  cotisations_sociales_deductibles: 'socialSecurity',
  sozialversicherungsbeitrage: 'socialSecurity',
  withholdingtax: 'withholdingTax',
  withholding_tax: 'withholdingTax',
  tax_withheld: 'withholdingTax',
  income_tax_withheld: 'withholdingTax',
  impot_retenu: 'withholdingTax',
  retenue_impot: 'withholdingTax',
  retenue_d_impot: 'withholdingTax',
  lohnsteuer: 'withholdingTax',
  fraisobtention: 'fraisObtention',
  frais_obtention: 'fraisObtention',
  frais_d_obtention: 'fraisObtention',
  frais_de_deplacement: 'fraisObtention',
  commuting_allowance: 'fraisObtention',
  grosspension: 'grossPension',
  gross_pension: 'grossPension',
  pension_brute: 'grossPension',
  rente_brute: 'grossPension',
  capitalincome: 'capitalIncome',
  capital_income: 'capitalIncome',
  bank_interest: 'capitalIncome',
  interets_crediteurs: 'capitalIncome',
  qualifyingdividend: 'qualifyingDividend',
  qualifying_dividend: 'qualifyingDividend',
  dividends: 'qualifyingDividend',
  dividendes: 'qualifyingDividend',
  rentalgross: 'rentalGross',
  rental_gross: 'rentalGross',
  rental_income: 'rentalGross',
  revenus_locatifs: 'rentalGross',
  loyer_annuel: 'rentalGross',
  rentalcharges: 'rentalCharges',
  rental_charges: 'rentalCharges',
  rental_expenses: 'rentalCharges',
  charges_locatives: 'rentalCharges',
  foreignincome: 'foreignIncome',
  foreign_income: 'foreignIncome',
  revenus_etrangers: 'foreignIncome',
  freelancerevenue: 'freelanceRevenue',
  freelance_revenue: 'freelanceRevenue',
  professional_revenue: 'freelanceRevenue',
  honoraires: 'freelanceRevenue',
  businessexpense: 'businessExpense',
  business_expense: 'businessExpense',
  frais_exploitation: 'businessExpense',
  frais_d_exploitation: 'businessExpense',
  trainingcourseexpense: 'trainingCourseExpense',
  training_course_expense: 'trainingCourseExpense',
  training_expense: 'trainingCourseExpense',
  formation_continue: 'trainingCourseExpense',
  workrelatedexpense: 'workRelatedExpense',
  work_related_expense: 'workRelatedExpense',
  frais_professionnels: 'workRelatedExpense',
  medicalexpense: 'medicalExpense',
  medical_expense: 'medicalExpense',
  medical_bill: 'medicalExpense',
  frais_medicaux: 'medicalExpense',
  childcareexpense: 'childcareExpense',
  childcare_expense: 'childcareExpense',
  childcare_cost: 'childcareExpense',
  child_care: 'childcareExpense',
  creche_expense: 'childcareExpense',
  frais_de_garde: 'childcareExpense',
  participation_parentale: 'childcareExpense',
  domesticserviceexpense: 'domesticServiceExpense',
  domestic_service_expense: 'domesticServiceExpense',
  domestic_help: 'domesticServiceExpense',
  household_help: 'domesticServiceExpense',
  frais_de_domesticite: 'domesticServiceExpense',
  aide_menagere: 'domesticServiceExpense',
  donationamount: 'donationAmount',
  donation_amount: 'donationAmount',
  charitable_donation: 'donationAmount',
  donation: 'donationAmount',
  don: 'donationAmount',
  dons: 'donationAmount',
  insurancepremium: 'insurancePremium',
  insurance_premium: 'insurancePremium',
  life_insurance: 'insurancePremium',
  health_insurance: 'insurancePremium',
  liability_insurance: 'insurancePremium',
  civil_liability: 'insurancePremium',
  responsabilite_civile: 'insurancePremium',
  rc_privee: 'insurancePremium',
  privathaftpflicht: 'insurancePremium',
  prime_assurance: 'insurancePremium',
  primes_assurance: 'insurancePremium',
  pensionsavings111bis: 'pensionSavings111bis',
  pension_savings_111bis: 'pensionSavings111bis',
  pension_savings: 'pensionSavings111bis',
  prevoyance_vieillesse: 'pensionSavings111bis',
  third_pillar_pension: 'pensionSavings111bis',
  savingshousing: 'savingsHousing',
  savings_housing: 'savingsHousing',
  home_savings: 'savingsHousing',
  epargne_logement: 'savingsHousing',
  bauspar: 'savingsHousing',
  bausparvertrag: 'savingsHousing',
  lrcp: 'lrcp',
  supplementary_pension: 'lrcp',
  regime_complementaire_pension: 'lrcp',
  zusatzrentenregime: 'lrcp',
  mortgageinterest: 'mortgageInterest',
  mortgage_interest: 'mortgageInterest',
  loan_interest: 'mortgageInterest',
  debit_interest: 'mortgageInterest',
  home_loan_interest: 'mortgageInterest',
  interets_debiteurs: 'mortgageInterest',
  schuldzinsen: 'mortgageInterest',
  invoiceexpense: 'invoiceExpense',
  invoice_expense: 'invoiceExpense',
  total_amount: 'invoiceExpense',
  total_expense: 'invoiceExpense',
};

/** Common synonyms models emit for DocumentType when structured enums are unsupported. */
const DOCUMENT_TYPE_ALIASES: Readonly<Record<string, DocumentType>> = {
  PAYSLIP: DocumentType.SALARY_CERTIFICATE,
  SALARY_SLIP: DocumentType.SALARY_CERTIFICATE,
  MODELE_160: DocumentType.SALARY_CERTIFICATE,
  CERTIFICAT_DE_REMUNERATION: DocumentType.SALARY_CERTIFICATE,
  CERTIFICAT_DE_REVENUS: DocumentType.SALARY_CERTIFICATE,
  CERTIFICAT_DE_SALAIRE: DocumentType.SALARY_CERTIFICATE,
  MODELE_170: DocumentType.PENSION_CERTIFICATE,
  PENSION_STATEMENT: DocumentType.PENSION_CERTIFICATE,
  INTEREST_CERTIFICATE: DocumentType.MORTGAGE_CERTIFICATE,
  LOAN_INTEREST_CERTIFICATE: DocumentType.MORTGAGE_CERTIFICATE,
  HOME_LOAN_STATEMENT: DocumentType.MORTGAGE_CERTIFICATE,
  BAUSPAR_CERTIFICATE: DocumentType.INSURANCE_CERTIFICATE,
  EPARGNE_LOGEMENT: DocumentType.INSURANCE_CERTIFICATE,
  PENSION_SAVINGS_CERTIFICATE: DocumentType.INSURANCE_CERTIFICATE,
  CRECHE_INVOICE: DocumentType.CHILDCARE_INVOICE,
  CRECHE_STATEMENT: DocumentType.CHILDCARE_INVOICE,
  CSA_STATEMENT: DocumentType.CHILDCARE_INVOICE,
  DONATION_RECEIPT: DocumentType.DONATION_CERTIFICATE,
  CHARITY_RECEIPT: DocumentType.DONATION_CERTIFICATE,
  MEDICAL_RECEIPT: DocumentType.MEDICAL_INVOICE,
  DOCTOR_INVOICE: DocumentType.MEDICAL_INVOICE,
  PHARMACY_RECEIPT: DocumentType.MEDICAL_INVOICE,
  TRAINING_RECEIPT: DocumentType.TRAINING_INVOICE,
  COURSE_INVOICE: DocumentType.TRAINING_INVOICE,
  CLIENT_INVOICE: DocumentType.FREELANCE_INVOICE,
  INVOICE: DocumentType.RECEIPT,
  EXPENSE_RECEIPT: DocumentType.RECEIPT,
  BULLETIN_IMPOSITION: DocumentType.TAX_ASSESSMENT,
};

const FIELD_GLOSSARY_LINES: readonly string[] = [
  'grossSalary=Rémunération brute/Box 101-102 (not net); socialSecurity=deductible social security/Box 103 (not dépendance); withholdingTax=Retenue impôt/Box 105 (not CIS); fraisObtention=actual work expenses>540 (not FD);',
  'grossPension=Modèle 170 pension; capitalIncome=bank interest/RELIBI; qualifyingDividend=dividends; rentalGross=rent; rentalCharges=rental costs; foreignIncome=foreign;',
  'freelanceRevenue=Honoraires; businessExpense=business cost; trainingCourseExpense=Formation continue; workRelatedExpense=work gear/union;',
  'medicalExpense=patient medical share (not CNS); childcareExpense=parent crèche/CSA (not state subsidy); domesticServiceExpense=domesticité;',
  'donationAmount=Don Art.112; insurancePremium=Art.111 vie/RC/ASRD/DKV/CMCM (not capital/dépendance); pensionSavings111bis=Prévoyance 111bis; savingsHousing=Épargne-logement/Bauspar; lrcp=LRCP pension Art.110;',
  'mortgageInterest=Intérêts débiteurs (not loan balance); invoiceExpense=general receipt total (fallback).',
];

/** The document types a model may answer with; anything else becomes UNKNOWN. */
const DOCUMENT_TYPES = new Set(Object.values(DocumentType).map((value) => String(value)));

export interface VisionField {
  name: string;
  value: string;
  confidence: number;
  snippet: string;
}

export interface VisionExtraction {
  documentType: DocumentType;
  confidence: number;
  extractedSnippet: string;
  fields: VisionField[];
  /** Field names the model returned that this application cannot store. */
  rejectedFields: string[];
}

const MAX_TEXT_PROMPT_CHARS = 16_000;

function canonicalizeFieldName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (FIELD_NAMES.has(trimmed)) return trimmed;
  const normalizedKey = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return FIELD_NAME_ALIASES[normalizedKey] ?? null;
}

function canonicalizeDocumentType(rawType: string): DocumentType {
  const normalized = rawType
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (DOCUMENT_TYPES.has(normalized)) return normalized as DocumentType;
  return DOCUMENT_TYPE_ALIASES[normalized] ?? DocumentType.UNKNOWN;
}

function buildExtractionPromptLines(subjectLine: string, hint: DocumentType | null): string[] {
  const hintLine =
    hint && hint !== DocumentType.UNKNOWN
      ? `Hint: ${hint} (verify/correct).`
      : 'Classify from content.';

  return [
    `Extract Luxembourg Form 100 figures. ${subjectLine} ${hintLine}`,
    'Rules: Extract ALL printed tax figures; exact digits; omit missing; Never guess. Ignore dates, years, %, phones, IBANs, caps(672), insured capital, state subsidies, loan balances. Use final total paid. EUR "." decimal. Certificat de revenus/salaire/160=SALARY_CERTIFICATE; Crèche/CSA=CHILDCARE_INVOICE.',
    `documentType: ${[...DOCUMENT_TYPES].join(', ')}.`,
    'Fields:',
    ...FIELD_GLOSSARY_LINES,
    'JSON only: {"documentType":"<type>","confidence":0.95,"snippet":"<line>","fields":[{"name":"<field>","value":"<decimal>","confidence":0.95,"snippet":"<line>"}]}',
  ];
}

export function buildVisionPrompt(fileName: string, hint: DocumentType | null): string {
  return buildExtractionPromptLines(`Analyse the attached document "${fileName}".`, hint).join('\n');
}

export function buildTextExtractionPrompt(
  rawText: string,
  fileName: string,
  hint: DocumentType | null,
): string {
  const truncated = rawText.slice(0, MAX_TEXT_PROMPT_CHARS);
  return [
    ...buildExtractionPromptLines(`Analyse the extracted text of document "${fileName}".`, hint),
    '',
    'Document text:',
    truncated,
  ].join('\n');
}

/**
 * Normalises a printed amount to `1234.56`.
 *
 * Safely extracts the monetary token even when a model wraps the number with
 * currency text, box prefixes (`"101: 76800.00"`), or parenthetical notes
 * (`"1 234,56 EUR (2025)"`), so stray digits never glue onto the euro value.
 */
export function normalizeAmount(raw: unknown): string | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.abs(raw).toFixed(2) : null;
  }
  if (typeof raw !== 'string') return null;

  const cleaned = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*%/g, ' ')
    .replace(/^\s*(?:box|case|code)?\s*\d{2,4}\s*[:.)]\s+(?=[+-]?(?:eur|€|\d))/i, '')
    .trim();

  const tokenMatches = cleaned.match(
    /[+-]?\d{1,3}(?:[ \u00a0\u202f.,'’]\d{3})+(?:[.,]\d{1,2})?(?!\d)|[+-]?\d+[.,]\d{1,2}(?!\d)|[+-]?\d+/g,
  );
  if (!tokenMatches || tokenMatches.length === 0) return null;

  const decimalTokens = tokenMatches.filter((token) => /[.,]\d{1,2}$/.test(token));
  const selected =
    decimalTokens.length > 0
      ? decimalTokens[decimalTokens.length - 1]
      : tokenMatches[tokenMatches.length - 1];

  const trimmed = selected.replace(/[^\d.,\-+]/g, '').trim();
  if (trimmed === '' || trimmed === '-' || trimmed === '+') return null;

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

  const value = Number(normalised);
  if (!Number.isFinite(value)) return null;
  return Math.abs(value).toFixed(2);
}

function confidenceOf(raw: unknown, fallback: number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value)) return fallback;
  if (value > 1 && value <= 100) return Math.min(1, value / 100);
  return Math.min(1, Math.max(0, value));
}

function snippetOf(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  return raw.trim().slice(0, 200);
}

/**
 * Validates and normalises one model answer.
 */
export function parseVisionExtraction(content: string): VisionExtraction | null {
  const json = extractJsonObject(content);
  if (!json) return null;

  const rawType = typeof json.documentType === 'string' ? json.documentType : '';
  const documentType = rawType ? canonicalizeDocumentType(rawType) : DocumentType.UNKNOWN;

  const rawFields = Array.isArray(json.fields) ? json.fields : [];
  const rejectedFields: string[] = [];
  const byName = new Map<string, VisionField>();

  for (const entry of rawFields) {
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as Record<string, unknown>;
    const rawName = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    const name = canonicalizeFieldName(rawName);
    if (!name) {
      if (rawName) rejectedFields.push(rawName);
      continue;
    }

    const value = normalizeAmount(candidate.value);
    if (value === null) {
      rejectedFields.push(name);
      continue;
    }
    if (value === '0.00') continue;

    const field: VisionField = {
      name,
      value,
      confidence: confidenceOf(candidate.confidence, 0.85),
      snippet: snippetOf(candidate.snippet, ''),
    };

    const existing = byName.get(name);
    if (!existing || existing.confidence < field.confidence) byName.set(name, field);
  }

  const fields = [...byName.values()].slice(0, 25);
  if (fields.length === 0 && documentType === DocumentType.UNKNOWN) return null;

  return {
    documentType,
    confidence: confidenceOf(json.confidence, documentType === DocumentType.UNKNOWN ? 0.4 : 0.85),
    extractedSnippet: snippetOf(json.snippet, content.slice(0, 300)),
    fields,
    rejectedFields,
  };
}

function tryParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Extracts balanced JSON object substrings from text while respecting quoted strings.
 */
function findBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] !== '{') {
      i += 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    if (end > i) {
      const candidate = tryParseObject(text.slice(i, end + 1));
      if (candidate) {
        found.push(candidate);
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }

  return found;
}

/**
 * Finds the extraction JSON object in a reply, stripping `<think>...</think>`
 * blocks and tolerating code fences or prose containing braces.
 */
function extractJsonObject(content: string): Record<string, unknown> | null {
  const stripped = content
    .replace(/<(?:think|reasoning)>[\s\S]*?<\/(?:think|reasoning)>/gi, '')
    .replace(/<(?:think|reasoning)>[\s\S]*$/gi, '')
    .trim();
  if (!stripped) return null;

  const direct = tryParseObject(stripped);
  if (direct) return direct;

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fencePattern.exec(stripped)) !== null) {
    const inside = tryParseObject(fenceMatch[1].trim());
    if (inside) return inside;
  }

  const objects = findBalancedJsonObjects(stripped);
  for (let idx = objects.length - 1; idx >= 0; idx -= 1) {
    const obj = objects[idx];
    if ('documentType' in obj || 'fields' in obj) return obj;
  }
  return objects[objects.length - 1] ?? null;
}

/** Sensitivity ordering of the data classes a route may carry. */
const DATA_CLASS_RANK: Record<string, number> = {
  PUBLIC: 0,
  SYNTHETIC: 1,
  REDACTED_CUSTOMER: 2,
  CUSTOMER_DOCUMENT: 3,
};

export function modelMaySeeDataClass(model: ModelDefinitionDto, routeMaxDataClass: string): boolean {
  const required = DATA_CLASS_RANK[routeMaxDataClass];
  const permitted = DATA_CLASS_RANK[model.permittedDataClass];
  if (required === undefined || permitted === undefined) return false;
  return permitted >= required;
}

export type DocumentRouteTask =
  | 'document.extract.salary_certificate'
  | 'document.extract.mortgage_certificate'
  | 'document.extract.freelance_invoice'
  | 'document.extract.business_expense'
  | 'document.ocr.receipt_scan';

export const ALL_DOCUMENT_ROUTE_TASKS: readonly DocumentRouteTask[] = [
  'document.ocr.receipt_scan',
  'document.extract.salary_certificate',
  'document.extract.mortgage_certificate',
  'document.extract.freelance_invoice',
  'document.extract.business_expense',
];

const DOCUMENT_ROUTE_BY_TYPE: Partial<Record<DocumentType, DocumentRouteTask>> = {
  [DocumentType.SALARY_CERTIFICATE]: 'document.extract.salary_certificate',
  [DocumentType.MORTGAGE_CERTIFICATE]: 'document.extract.mortgage_certificate',
  [DocumentType.FREELANCE_INVOICE]: 'document.extract.freelance_invoice',
  [DocumentType.BUSINESS_EXPENSE]: 'document.extract.business_expense',
};

/**
 * Selects the ordered primary route task names to try for a document.
 */
export function selectDocumentRouteTasks(
  hint: DocumentType | null,
  preliminaryType?: DocumentType,
): readonly DocumentRouteTask[] {
  const effective = hint && hint !== DocumentType.UNKNOWN ? hint : preliminaryType;
  const dedicated = effective ? DOCUMENT_ROUTE_BY_TYPE[effective] : undefined;
  return dedicated ? [dedicated, 'document.ocr.receipt_scan'] : ['document.ocr.receipt_scan'];
}

/**
 * Returns remaining document extraction routes not already listed in `primaryTasks`,
 * used when the primary route(s) have no eligible HTTP model for the required capability
 * (for example, dual-model setups where `document.ocr.receipt_scan` is VISION-only and
 * `document.extract.salary_certificate` holds the active TEXT model).
 */
export function selectFallbackDocumentTasks(
  primaryTasks: readonly DocumentRouteTask[],
): readonly DocumentRouteTask[] {
  const seen = new Set(primaryTasks);
  return ALL_DOCUMENT_ROUTE_TASKS.filter((task) => !seen.has(task));
}

export function shouldRouteByRollout(rolloutPercentage: number, seed: string): boolean {
  if (!Number.isFinite(rolloutPercentage) || rolloutPercentage <= 0) return false;
  if (rolloutPercentage >= 100) return true;
  const digest = createHash('sha256').update(seed).digest();
  const bucket = ((digest[0] << 8) | digest[1]) % 100;
  return bucket < rolloutPercentage;
}

export function resolveExecutionChain<T extends ModelDefinitionDto>(
  route: ModelRouteDto | null,
  models: readonly T[],
  capability: 'VISION' | 'TEXT',
  rolloutSeed?: string,
): T[] {
  if (!route) return [];
  if (!shouldRouteByRollout(route.activeRolloutPercentage, rolloutSeed ?? route.taskName)) {
    return [];
  }

  const eligible = new Map(models.map((model) => [model.id, model]));
  const ordered: T[] = [];
  const seen = new Set<string>();

  const consider = (id: string | null | undefined): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const model = eligible.get(id);
    if (!model) return;
    if (model.status !== 'ACTIVE') return;
    if (!model.capabilities.includes(capability)) return;
    if (!model.endpointUrl?.trim()) return;
    if (!modelMaySeeDataClass(model, route.maxDataClass)) return;
    ordered.push(model);
  };

  consider(route.primaryModelId);
  for (const fallback of route.fallbackModelIds ?? []) consider(fallback);

  return ordered;
}

/**
 * Explains why configured HTTP model(s) on a route were skipped for a capability,
 * so the user sees actionable diagnostics instead of "no OCR model configured".
 */
export function diagnoseSkippedRouteModels(
  route: ModelRouteDto | null,
  models: readonly ModelDefinitionDto[],
  capability: 'VISION' | 'TEXT',
  rolloutSeed?: string,
): string[] {
  if (!route) return [];
  if (!shouldRouteByRollout(route.activeRolloutPercentage, rolloutSeed ?? route.taskName)) {
    return [
      `Route "${route.taskName}" rollout is ${route.activeRolloutPercentage}% (skipped by rollout policy).`,
    ];
  }

  const byId = new Map(models.map((m) => [m.id, m]));
  const ids = [route.primaryModelId, ...(route.fallbackModelIds ?? [])];
  const reasons: string[] = [];
  const seen = new Set<string>();

  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model = byId.get(id);
    if (!model || !model.endpointUrl?.trim()) continue;

    if (model.status !== 'ACTIVE') {
      reasons.push(
        `Model "${model.displayName}" on "${route.taskName}" has status ${model.status} (must be ACTIVE).`,
      );
      continue;
    }
    if (!model.capabilities.includes(capability)) {
      reasons.push(
        `Model "${model.displayName}" is assigned to "${route.taskName}" but lacks the ${capability} capability — enable ${capability} on the model or assign a ${capability}-capable model in Admin Console.`,
      );
      continue;
    }
    if (!modelMaySeeDataClass(model, route.maxDataClass)) {
      reasons.push(
        `Model "${model.displayName}" (${model.permittedDataClass}) is not permitted to process ${route.maxDataClass} data on "${route.taskName}".`,
      );
    }
  }

  return reasons;
}

export function resolveVisionChain(
  route: ModelRouteDto | null,
  models: readonly ModelDefinitionDto[],
): ModelDefinitionDto[] {
  return resolveExecutionChain(route, models, 'VISION');
}

export function resolveChatCompletionsUrl(endpointUrl: string): string {
  const trimmed = endpointUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.pathname === '' || parsed.pathname === '/') && !parsed.search && !parsed.hash) {
      return `${trimmed}/v1/chat/completions`;
    }
  } catch {
    // Non-URL inputs fall through unchanged.
  }
  return trimmed;
}

export const VISION_EXTRACTION_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'luxtax_document_extraction',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['documentType', 'confidence', 'snippet', 'fields'],
      properties: {
        documentType: {
          type: 'string',
          enum: [...DOCUMENT_TYPES],
        },
        confidence: { type: 'number' },
        snippet: { type: 'string' },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'value', 'confidence', 'snippet'],
            properties: {
              name: {
                type: 'string',
                enum: [...EXTRACTION_FIELD_NAMES],
              },
              value: { type: 'string' },
              confidence: { type: 'number' },
              snippet: { type: 'string' },
            },
          },
        },
      },
    },
  },
};
