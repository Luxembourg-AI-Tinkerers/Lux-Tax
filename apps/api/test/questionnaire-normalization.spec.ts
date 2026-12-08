import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { formatZodValidationError, questionnaireSchema } from '@luxtax/validation';
import { QuestionnaireService } from '../src/modules/questionnaire/questionnaire.service';

function walkControllers(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkControllers(full, out);
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

describe('QuestionnaireService & API controller validation errors', () => {
  test('getProfileAndTasks normalizes legacy bootstrap answersJson ({ taxResidence, preferredTaxClass }) into a savable profile', async () => {
    const prismaStub = {
      taxYearWorkspace: {
        findUnique: async () => ({
          id: 'ws-legacy-1',
          taxYear: 2025,
          taxClass: 'CLASS_2',
          residenceStatus: 'RESIDENT',
          taxProfile: {
            maritalStatus: 'MARRIED',
            answersJson: {
              taxResidence: 'RESIDENT',
              preferredTaxClass: 'CLASS_2',
            },
          },
          household: { members: [{ userId: 'u-1' }, { userId: 'u-2' }] },
          confirmedFacts: [],
          extractedFacts: [],
        }),
        update: async () => ({}),
      },
      missingInformationItem: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: Record<string, unknown> }) => data,
      },
    };

    const service = new QuestionnaireService(
      prismaStub as never,
      { invalidateForChange: async () => {} } as never,
    );

    const { answers } = await service.getProfileAndTasks('ws-legacy-1');
    const check = questionnaireSchema.safeParse(answers);
    assert.equal(check.success, true, 'normalized answers must validate cleanly on re-save');
    assert.equal(answers.maritalStatus, 'MARRIED');
    assert.equal(answers.hasEmploymentIncome, true);
    assert.equal(answers.hasPensionIncome, false);
    assert.equal(answers.hasPrimaryResidenceMortgage, false);
    assert.equal(answers.hasLifeInsuranceOrPensionPlan, false);
    assert.equal(answers.hasDonations, false);
    assert.equal(answers.hasFreelanceIncome, false);
    assert.equal(answers.childrenCount, 0);
  });

  test('every API controller uses formatZodValidationError instead of raw issues[0]?.message', () => {
    const modulesDir = join(__dirname, '..', 'src', 'modules');
    const controllers = walkControllers(modulesDir);
    assert.ok(controllers.length >= 10, `expected >= 10 controllers, found ${controllers.length}`);

    for (const file of controllers) {
      const source = readFileSync(file, 'utf8');
      assert.equal(
        /error\.issues\[0\]/.test(source),
        false,
        `${file} must use formatZodValidationError instead of raw error.issues[0]?.message`,
      );
      if (source.includes('.safeParse(')) {
        assert.match(
          source,
          /formatZodValidationError\(/,
          `${file} calls safeParse without formatZodValidationError`,
        );
      }
    }
  });

  test('formatZodValidationError explains missing questionnaire booleans with field names', () => {
    const result = questionnaireSchema.safeParse({
      maritalStatus: 'SINGLE',
      hasEmploymentIncome: true,
    });
    assert.equal(result.success, false);
    if (result.success) return;

    const message = formatZodValidationError(result.error, 'Validation failed');
    assert.match(message, /Pension income \(hasPensionIncome\): is required/);
    assert.ok(!message.startsWith('Invalid input:'), `must not leak raw Zod jargon: ${message}`);
  });
});
