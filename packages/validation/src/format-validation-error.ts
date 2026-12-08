import type { z } from 'zod';

const FIELD_LABELS: Readonly<Record<string, string>> = {
  maritalStatus: 'Marital status',
  hasEmploymentIncome: 'Employment income',
  hasPensionIncome: 'Pension income',
  hasPrimaryResidenceMortgage: 'Primary residence mortgage',
  mortgageOccupancyYear: 'Valeur locative fixation year',
  mortgageBeforeDisposition: 'Home under construction',
  hasLifeInsuranceOrPensionPlan: 'Private insurance / consumer-loan interest',
  hasPensionSavingsContract: 'Prévoyance-vieillesse contract',
  hasSavingsHousingContract: 'Épargne-logement contract',
  hasDonations: 'Charitable donations',
  hasFreelanceIncome: 'Freelance & business income',
  childrenCount: 'Number of dependent children',
  childrenWithModeration: 'Children with modération d’impôt',
  primaryAge: 'Your age on 1 January',
  spouseAge: 'Spouse age on 1 January',
  spouseDeathYear: 'Year of spouse’s death',
  divorceOrSeparationYear: 'Year of divorce or separation',
  class2BeforeEvent: 'Class 2 before divorce/separation',
  spouseHasProfessionalIncome: 'Spouse professional income',
  spouseIsConjointAidant: 'Spouse conjoint-aidant status',
  spouseRetiredUnder3Years: 'Spouse retired under 3 years',
  bothParentsSameHome: 'Both parents in same home',
  isSingleParent: 'Single parent status',
  childAllocations: 'Child allocations',
  childBenefitReceived: 'Child family allowance received',
  moderatedChildrenWithoutBenefit: 'Moderated children without allowance',
  childrenWithBonification: 'Children with bonification',
  childReliefHistory: 'Child relief history',
  assessmentMode: 'Assessment mode',
  reallocationPercentPrimary: 'Primary income share (%)',
  travelUnitsPrimary: 'Travel units (you)',
  travelUnitsSpouse: 'Travel units (spouse)',
  art111bisContributors: 'Art. 111bis contributors',
  savingsHousingSubscriberAge: 'Épargne-logement subscriber age',
  priorYearLosses: 'Prior-year losses carried forward',
  spouseResidence: 'Spouse residence',
  mixedCoupleCollectiveRequested: 'Collective assessment request',
  lossCarryForward: 'Loss carry-forward',
  amvpEligible: 'AMVP eligibility',
  invalidityRatePrimary: 'Your invalidity rate',
  invalidityRateSpouse: 'Spouse invalidity rate',
  spouseEmployedByBusiness: 'Spouse employed by business',
  rentalForfaitEligible: 'Rental 35% forfait eligibility',
  rentalSocial: 'Social rental agency status',
  asrdPrimeUnique: 'ASRD single premium',
  asrdSubscriberAge: 'ASRD subscriber age',
  asrdChildren: 'ASRD children count',
  startupInvestment: 'Start-up investment',
  movableGainProceeds: 'Movable capital gain proceeds',
  movableGainCost: 'Movable capital gain cost',
  movableGainHoldingMonths: 'Movable gain holding months',
  movableGainParticipationPercent: 'Movable gain participation (%)',
  realEstateGainProceeds: 'Real estate gain proceeds',
  realEstateGainCost: 'Real estate gain cost',
  realEstateGainHoldingYears: 'Real estate holding years',
  realEstateGainPrincipalResidence: 'Principal residence status',
  youngEmployeePrime: 'Prime jeune salarié amount',
  youngEmployeePrimeEligible: 'Prime jeune salarié eligibility',
  securitiesGrossIncome: 'Securities income',
  securitiesQualifying: 'Qualifying dividend status',
  securitiesForeignTax: 'Securities foreign tax',
  securitiesRelibiWithheld: 'RELIBI 20% withheld',
  relibiFinalElective: 'Treat RELIBI as final',
  rentalGrossRent: 'Rent received',
  rentalCharges: 'Rental charges',
  rentalPurchasePrice: 'Rental purchase price',
  rentalCompletionYear: 'Rental completion year',
  rentalEnergyRenovationAmount: 'Rental energy renovation',
  rentalInterest: 'Rental loan interest',
  foreignCountry: 'Foreign country code',
  foreignAmount: 'Foreign income amount',
  foreignTax: 'Foreign tax paid',
  nonResidentAssimilation: 'Non-resident assimilation',
  worldwideIncome: 'Worldwide income',
  luxembourgProfessionalIncome: 'Luxembourg professional income',
  householdProfessionalIncome: 'Household professional income',
  foreignNetIncome: 'Foreign net income',
  displayName: 'Display name',
  providerType: 'Provider type',
  modelIdentifier: 'Model identifier',
  endpointUrl: 'Endpoint URL',
  hostingRegion: 'Hosting region',
  permittedDataClass: 'Permitted data classification',
  capabilities: 'Capabilities',
  primaryModelId: 'Primary model',
  fallbackModelIds: 'Fallback models',
  timeoutMs: 'Timeout (ms)',
  activeRolloutPercentage: 'Rollout percentage',
  assessedTaxableIncome: 'Assessed taxable income',
  assessedTaxDue: 'Assessed tax due',
  bulletinDate: 'Bulletin notice date',
  filedAt: 'Filing date',
  confirmationReference: 'Confirmation reference',
  objectionDeadline: 'Objection deadline',
  followUpAt: 'Follow-up date',
  businessName: 'Business name',
  activityType: 'Activity type',
  taxIdOrVat: 'Tax ID / VAT number',
  accountingType: 'Accounting method',
  fieldKey: 'Field / box',
  fileName: 'File name',
  fileContentBase64: 'File content',
  mimeType: 'File type',
  extractedFactIds: 'Extracted figures',
};

const GENERIC_ZOD_PREFIX =
  /^(Invalid input|Too small|Too big|Invalid string|Invalid option|Invalid UUID|Invalid URL|Invalid format|Unrecognized key|Expected |Required)/;

function humanizeSegment(segment: string): string {
  const known = FIELD_LABELS[segment];
  if (known) return known;
  const spaced = segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) return segment;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function formatIssuePath(path: ReadonlyArray<PropertyKey>): { label: string; rawPath: string } | null {
  if (path.length === 0) return null;

  const rawParts: string[] = [];
  const readableParts: string[] = [];

  for (const segment of path) {
    if (typeof segment === 'number') {
      const idx = `#${segment + 1}`;
      if (rawParts.length > 0) {
        rawParts[rawParts.length - 1] = `${rawParts[rawParts.length - 1]}[${segment}]`;
      } else {
        rawParts.push(`[${segment}]`);
      }
      readableParts.push(idx);
    } else {
      const key = String(segment);
      rawParts.push(key);
      readableParts.push(humanizeSegment(key));
    }
  }

  return {
    label: readableParts.join(' '),
    rawPath: rawParts.join('.'),
  };
}

function simplifyZodReason(message: string): string {
  const trimmed = message.trim();

  const missingMatch = /^Invalid input:\s*expected\s+([a-zA-Z]+),\s*received\s+undefined$/i.exec(trimmed);
  if (missingMatch) {
    const expected = missingMatch[1].toLowerCase();
    return expected === 'boolean'
      ? 'is required (must be checked or unchecked, missing value)'
      : `is required (expected ${expected})`;
  }

  const wrongTypeMatch = /^Invalid input:\s*expected\s+([a-zA-Z]+),\s*received\s+([a-zA-Z]+)$/i.exec(trimmed);
  if (wrongTypeMatch) {
    return `must be a ${wrongTypeMatch[1].toLowerCase()} (received ${wrongTypeMatch[2].toLowerCase()})`;
  }

  const tooSmallString = /^Too small:\s*expected string to have >=(\d+) characters?$/i.exec(trimmed);
  if (tooSmallString) {
    const n = Number(tooSmallString[1]);
    return n === 1 ? 'cannot be empty' : `must be at least ${n} characters`;
  }

  const tooBigString = /^Too big:\s*expected string to have <=(\d+) characters?$/i.exec(trimmed);
  if (tooBigString) {
    return `must be at most ${tooBigString[1]} characters`;
  }

  const tooSmallNumber = /^Too small:\s*expected number to be >=([\d.-]+)$/i.exec(trimmed);
  if (tooSmallNumber) {
    return `must be at least ${tooSmallNumber[1]}`;
  }

  const tooBigNumber = /^Too big:\s*expected number to be <=([\d.-]+)$/i.exec(trimmed);
  if (tooBigNumber) {
    return `must be at most ${tooBigNumber[1]}`;
  }

  const tooSmallArray = /^Too small:\s*expected array to have >=(\d+) items?$/i.exec(trimmed);
  if (tooSmallArray) {
    const n = Number(tooSmallArray[1]);
    return `must contain at least ${n} ${n === 1 ? 'item' : 'items'}`;
  }

  const tooBigArray = /^Too big:\s*expected array to have <=(\d+) items?$/i.exec(trimmed);
  if (tooBigArray) {
    return `must contain at most ${tooBigArray[1]} items`;
  }

  if (/^Invalid URL$/i.test(trimmed)) {
    return 'must be a valid URL (e.g. https://...)';
  }

  if (/^Invalid UUID$/i.test(trimmed)) {
    return 'must be a valid identifier';
  }

  const optionMatch = /^Invalid option:\s*expected one of\s+(.+)$/i.exec(trimmed);
  if (optionMatch) {
    return `must be one of ${optionMatch[1]}`;
  }

  return trimmed;
}

/**
 * Formats a ZodError into an actionable, user-readable message that always
 * names the offending field(s) when Zod emits a generic error like
 * "Invalid input: expected boolean, received undefined".
 */
export function formatZodValidationError(
  error: z.ZodError,
  fallback = 'Validation failed',
): string {
  if (!error.issues || error.issues.length === 0) {
    return fallback;
  }

  const formattedIssues: string[] = [];
  const seen = new Set<string>();

  for (const issue of error.issues) {
    const rawMessage = issue.message?.trim() || fallback;
    const isGeneric = issue.code !== 'custom' && GENERIC_ZOD_PREFIX.test(rawMessage);
    const pathInfo = formatIssuePath(issue.path);

    let line: string;
    if (isGeneric) {
      const reason = simplifyZodReason(rawMessage);
      line = pathInfo
        ? `${pathInfo.label} (${pathInfo.rawPath}): ${reason}`
        : reason;
    } else {
      line = rawMessage;
    }

    if (!seen.has(line)) {
      seen.add(line);
      formattedIssues.push(line);
    }
  }

  if (formattedIssues.length === 0) {
    return fallback;
  }

  const MAX_ISSUES = 3;
  const shown = formattedIssues.slice(0, MAX_ISSUES);
  const remaining = formattedIssues.length - shown.length;
  return remaining > 0
    ? `${shown.join('; ')} (+${remaining} more validation ${remaining === 1 ? 'issue' : 'issues'})`
    : shown.join('; ');
}
