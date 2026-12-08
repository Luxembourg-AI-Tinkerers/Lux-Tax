import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatZodValidationError,
  normalizeQuestionnaireAnswers,
  questionnaireSchema,
  registerSchema,
  updateNotificationPreferencesSchema,
  createModelSchema,
  importAssessmentSchema,
} from '../dist/index.js';
import { NotificationType } from '@luxtax/contracts';

describe('formatZodValidationError', () => {
  it('names missing required fields instead of returning bare "Invalid input: expected boolean, received undefined"', () => {
    const parsed = questionnaireSchema.safeParse({
      maritalStatus: 'SINGLE',
      hasEmploymentIncome: true,
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;

    const message = formatZodValidationError(parsed.error);
    assert.match(message, /Pension income \(hasPensionIncome\): is required/);
    assert.match(message, /Primary residence mortgage \(hasPrimaryResidenceMortgage\): is required/);
    assert.match(message, /\(\+1 more validation issue\)/);
    assert.ok(!message.startsWith('Invalid input:'), `must not start with raw Zod text: ${message}`);
  });

  it('preserves custom domain messages verbatim', () => {
    const reg = registerSchema.safeParse({ email: 'not-an-email', password: 'Password123!' });
    assert.equal(reg.success, false);
    if (!reg.success) {
      assert.equal(formatZodValidationError(reg.error), 'Invalid email address');
    }

    const notif = updateNotificationPreferencesSchema.safeParse({
      mutedTypes: [NotificationType.SECURITY_ALERT],
    });
    assert.equal(notif.success, false);
    if (!notif.success) {
      assert.equal(formatZodValidationError(notif.error), 'Security alerts cannot be muted.');
    }

    const assess = importAssessmentSchema.safeParse({
      taxYear: 2025,
      bulletinDate: '2026-09-01',
      assessedTaxableIncome: 'abc',
      assessedTaxDue: '100',
    });
    assert.equal(assess.success, false);
    if (!assess.success) {
      assert.match(formatZodValidationError(assess.error), /Assessed taxable income must be a valid number/);
    }
  });

  it('names the offending field for generic string/URL/array issues', () => {
    const parsed = createModelSchema.safeParse({
      displayName: 'A',
      providerType: 'LOCAL',
      modelIdentifier: 'm1',
      capabilities: [],
      permittedDataClass: 'PUBLIC',
      hostingRegion: 'EU_LOCAL',
      endpointUrl: 'not-a-url',
    });
    assert.equal(parsed.success, false);
    if (parsed.success) return;

    const message = formatZodValidationError(parsed.error);
    assert.match(message, /Display name \(displayName\): must be at least 2 characters/);
    assert.match(message, /Capabilities \(capabilities\): must contain at least 1 item/);
    assert.match(message, /Endpoint URL \(endpointUrl\):/);
  });
});

describe('normalizeQuestionnaireAnswers', () => {
  it('heals legacy bootstrap-seeded answersJson ({ taxResidence, preferredTaxClass }) into a valid questionnaire', () => {
    const legacy = Object.freeze({
      taxResidence: 'RESIDENT',
      preferredTaxClass: 'CLASS_2',
    });

    const normalized = normalizeQuestionnaireAnswers(legacy, { maritalStatus: 'MARRIED' });
    const parsed = questionnaireSchema.safeParse(normalized);
    assert.equal(parsed.success, true, parsed.success ? '' : formatZodValidationError(parsed.error));
    assert.equal(normalized.maritalStatus, 'MARRIED');
    assert.equal(normalized.hasEmploymentIncome, true);
    assert.equal(normalized.hasPensionIncome, false);
    assert.equal(normalized.hasPrimaryResidenceMortgage, false);
    assert.equal(normalized.hasLifeInsuranceOrPensionPlan, false);
    assert.equal(normalized.hasDonations, false);
    assert.equal(normalized.hasFreelanceIncome, false);
    assert.equal(normalized.childrenCount, 0);
    assert.equal('taxResidence' in (normalized as Record<string, unknown>), false);
    assert.equal('preferredTaxClass' in (normalized as Record<string, unknown>), false);
  });

  it('heals empty {} answersJson and strips empty-string foreignCountry without mutating input', () => {
    const input = Object.freeze({
      maritalStatus: 'SINGLE',
      foreignCountry: '',
      primaryAge: 38,
    });
    const normalized = normalizeQuestionnaireAnswers(input);
    const parsed = questionnaireSchema.safeParse(normalized);
    assert.equal(parsed.success, true);
    assert.equal(normalized.primaryAge, 38);
    assert.equal('foreignCountry' in normalized, false);
  });
});
