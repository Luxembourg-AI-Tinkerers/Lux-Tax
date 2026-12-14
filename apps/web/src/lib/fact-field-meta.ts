import { DocumentType, FactCategory, factCategoryForFieldName } from '@luxtax/contracts';

export interface ExtractedFieldMeta {
  readonly key: string;
  readonly label: string;
  readonly meaning: string;
  readonly category: FactCategory;
}

export const EXTRACTED_FIELD_OPTIONS: readonly ExtractedFieldMeta[] = [
  {
    key: 'grossSalary',
    label: 'Gross Annual Salary',
    meaning: 'Rémunération brute · Box 101–102 (Employment Income)',
    category: FactCategory.EMPLOYMENT_INCOME,
  },
  {
    key: 'socialSecurity',
    label: 'Deductible Social Security',
    meaning: 'Cotisations sociales déductibles · Box 103',
    category: FactCategory.EMPLOYMENT_INCOME,
  },
  {
    key: 'withholdingTax',
    label: 'Income Tax Withheld',
    meaning: 'Retenue d’impôt à la source · Box 105',
    category: FactCategory.EMPLOYMENT_INCOME,
  },
  {
    key: 'fraisObtention',
    label: 'Actual Professional Expenses',
    meaning: 'Frais d’obtention effectifs · Art. 105 (if above €540 forfait)',
    category: FactCategory.EMPLOYMENT_INCOME,
  },
  {
    key: 'grossPension',
    label: 'Gross Pension Income',
    meaning: 'Pension ou rente brute · Modèle 170 (Box 200–201)',
    category: FactCategory.PENSION_INCOME,
  },
  {
    key: 'mortgageInterest',
    label: 'Mortgage Interest Paid',
    meaning: 'Intérêts débiteurs habitation · Art. 105',
    category: FactCategory.MORTGAGE_INTEREST,
  },
  {
    key: 'childcareExpense',
    label: 'Childcare / Crèche (Parent Share)',
    meaning: 'Frais de garde / Participation parentale CSA · Art. 127bis',
    category: FactCategory.CHILDCARE_EXPENSE,
  },
  {
    key: 'domesticServiceExpense',
    label: 'Domestic / Household Help',
    meaning: 'Frais de domesticité / CCSS ménage · Art. 127bis',
    category: FactCategory.HOUSEHOLD_HELP_EXPENSE,
  },
  {
    key: 'insurancePremium',
    label: 'Private Insurance Premiums',
    meaning: 'Assurance vie / RC privée / ASRD / DKV / CMCM · Art. 111',
    category: FactCategory.INSURANCE_DEDUCTION,
  },
  {
    key: 'pensionSavings111bis',
    label: '3rd-Pillar Pension Savings',
    meaning: 'Prévoyance-vieillesse · Art. 111bis',
    category: FactCategory.PENSION_SAVINGS_111BIS,
  },
  {
    key: 'savingsHousing',
    label: 'Home Savings (Bauspar)',
    meaning: 'Épargne-logement · Art. 111',
    category: FactCategory.SAVINGS_HOUSING,
  },
  {
    key: 'lrcp',
    label: 'Supplementary Pension Contribution (LRCP)',
    meaning: 'Régime complémentaire de pension · Art. 110 n° 3 (€1,200 cap)',
    category: FactCategory.LRCP_CONTRIBUTION,
  },
  {
    key: 'donationAmount',
    label: 'Charitable Donation',
    meaning: 'Don / Libéralité · Art. 112',
    category: FactCategory.DONATION_DEDUCTION,
  },
  {
    key: 'medicalExpense',
    label: 'Medical / Dental Expense',
    meaning: 'Frais médicaux (Part personnelle) · Art. 127',
    category: FactCategory.OTHER_DEDUCTION,
  },
  {
    key: 'trainingCourseExpense',
    label: 'Professional Training / Course',
    meaning: 'Formation continue · Frais d’obtention',
    category: FactCategory.OTHER_DEDUCTION,
  },
  {
    key: 'workRelatedExpense',
    label: 'Work Equipment / Union Dues',
    meaning: 'Frais professionnels / Cotisation syndicale',
    category: FactCategory.OTHER_DEDUCTION,
  },
  {
    key: 'capitalIncome',
    label: 'Bank Interest / Capital Income',
    meaning: 'Intérêts créditeurs / Revenus mobiliers · RELIBI',
    category: FactCategory.CAPITAL_INCOME,
  },
  {
    key: 'qualifyingDividend',
    label: 'Qualifying Dividends',
    meaning: 'Dividendes bruts (50% exemption)',
    category: FactCategory.CAPITAL_INCOME,
  },
  {
    key: 'rentalGross',
    label: 'Gross Rental Income',
    meaning: 'Loyers perçus / Revenus locatifs bruts',
    category: FactCategory.RENTAL_INCOME,
  },
  {
    key: 'rentalCharges',
    label: 'Deductible Rental Charges',
    meaning: 'Charges locatives & frais d’entretien',
    category: FactCategory.RENTAL_INCOME,
  },
  {
    key: 'foreignIncome',
    label: 'Foreign-Source Income',
    meaning: 'Revenus de source étrangère',
    category: FactCategory.FOREIGN_INCOME,
  },
  {
    key: 'freelanceRevenue',
    label: 'Freelance / Self-Employed Revenue',
    meaning: 'Honoraires / Factures émises · Art. 14 / 91',
    category: FactCategory.FREELANCE_INCOME,
  },
  {
    key: 'businessExpense',
    label: 'Business Operating Expense',
    meaning: 'Frais d’exploitation · Art. 14 / 91',
    category: FactCategory.BUSINESS_EXPENSE,
  },
  {
    key: 'invoiceExpense',
    label: 'General Receipt / Other Expense',
    meaning: 'Facture / Reçu (Other Deduction)',
    category: FactCategory.OTHER_DEDUCTION,
  },
];

const FIELD_META_BY_KEY = new Map<string, ExtractedFieldMeta>(
  EXTRACTED_FIELD_OPTIONS.map((item) => [item.key, item]),
);

export function getExtractedFieldMeta(
  fieldName: string,
  documentType?: DocumentType | string | null,
): ExtractedFieldMeta {
  const known = FIELD_META_BY_KEY.get(fieldName);
  if (known) return known;

  const fallbackLabel = fieldName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  const titled = fallbackLabel
    ? fallbackLabel.charAt(0).toUpperCase() + fallbackLabel.slice(1)
    : fieldName;

  return {
    key: fieldName,
    label: titled,
    meaning: factCategoryForFieldName(fieldName, documentType).replace(/_/g, ' '),
    category: factCategoryForFieldName(fieldName, documentType),
  };
}

export const DOCUMENT_TYPE_OPTIONS: ReadonlyArray<{ value: DocumentType; label: string }> = [
  { value: DocumentType.SALARY_CERTIFICATE, label: 'Salary Certificate (Modèle 160)' },
  { value: DocumentType.PENSION_CERTIFICATE, label: 'Pension Certificate (Modèle 170)' },
  { value: DocumentType.MORTGAGE_CERTIFICATE, label: 'Mortgage Interest Statement' },
  { value: DocumentType.INSURANCE_CERTIFICATE, label: 'Insurance / Bauspar / 111bis' },
  { value: DocumentType.CHILDCARE_INVOICE, label: 'Childcare / Crèche (CSA)' },
  { value: DocumentType.DONATION_CERTIFICATE, label: 'Charitable Donation (Art. 112)' },
  { value: DocumentType.MEDICAL_INVOICE, label: 'Medical / Dental Invoice' },
  { value: DocumentType.TRAINING_INVOICE, label: 'Training / Course Invoice' },
  { value: DocumentType.FREELANCE_INVOICE, label: 'Freelance Client Invoice' },
  { value: DocumentType.BUSINESS_EXPENSE, label: 'Business Operating Expense' },
  { value: DocumentType.RECEIPT, label: 'General Receipt / Domestic Help / Bank' },
  { value: DocumentType.TAX_ASSESSMENT, label: 'Tax Assessment (Bulletin ACD)' },
];

export function formatDocumentTypeLabel(docType: DocumentType | string): string {
  const found = DOCUMENT_TYPE_OPTIONS.find((opt) => opt.value === docType);
  return found ? found.label : String(docType).replace(/_/g, ' ');
}

export function formatExtractionEngineLabel(
  modelUsed?: string | null,
  source?: string | null,
): string | null {
  const sourceLabels: Record<string, string> = {
    VISION: 'AI Vision',
    TEXT_LAYER: 'PDF Text',
    OCR: 'Tesseract OCR',
    EMBEDDED_TEXT: 'Embedded Text',
    PLAIN_TEXT: 'Plain Text',
    NONE: 'Unreadable',
  };
  const sourceText = source ? sourceLabels[source] ?? source : null;
  if (modelUsed && modelUsed !== 'none') {
    return sourceText ? `${modelUsed} · ${sourceText}` : modelUsed;
  }
  return sourceText;
}
