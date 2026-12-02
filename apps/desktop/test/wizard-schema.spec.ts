import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { wizardSubmissionSchema, wizardUpdateSchema } from '../src/main/wizard-schema';

function makeBaseSubmission() {
  return {
    preset: 'TAXPAYER_SINGLE' as const,
    primaryUser: {
      firstName: 'Jean',
      lastName: 'Dupont',
      email: 'jean.dupont@example.lu',
      password: 'StrongPassword2026!',
      isAdmin: false,
    },
    household: {
      name: 'Dupont Household',
      taxYear: 2025 as const,
      taxClass: 'CLASS_1' as const,
      taxResidence: 'RESIDENT' as const,
    },
    includeDemoData: false,
    enableOcr: true,
    enableLanAccess: true,
    lmStudio: {
      enabled: false,
      profile: 'compact-multimodal' as const,
      customVisionSlug: undefined,
      customTextSlug: undefined,
      port: 1234,
      autoStart: true,
      continueOnError: true,
    },
  };
}

describe('wizardSubmissionSchema', () => {
  test('accepts wizard payload with LM Studio disabled and no endpointUrl (regression)', () => {
    const parsed = wizardSubmissionSchema.safeParse(makeBaseSubmission());
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    if (parsed.success) {
      assert.equal(parsed.data.lmStudio.enabled, false);
      assert.equal(parsed.data.lmStudio.port, 1234);
      assert.equal(parsed.data.enableLanAccess, true);
    }
  });

  test('accepts wizard payload with LM Studio enabled (compact-multimodal & high-accuracy-pair) without endpointUrl', () => {
    for (const profile of ['compact-multimodal', 'high-accuracy-pair'] as const) {
      const base = makeBaseSubmission();
      const parsed = wizardSubmissionSchema.safeParse({
        ...base,
        preset: 'ADMIN_AND_TAXPAYER',
        primaryUser: { ...base.primaryUser, isAdmin: true },
        lmStudio: {
          ...base.lmStudio,
          enabled: true,
          profile,
        },
      });
      assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    }
  });

  test('validates custom LM Studio model slugs only when custom profile is enabled', () => {
    const base = makeBaseSubmission();
    const validCustom = wizardSubmissionSchema.safeParse({
      ...base,
      lmStudio: {
        ...base.lmStudio,
        enabled: true,
        profile: 'custom',
        customVisionSlug: 'qwen/qwen3-vl-4b',
        customTextSlug: 'qwen/qwen3.5-4b',
      },
    });
    assert.equal(validCustom.success, true);

    const invalidCustom = wizardSubmissionSchema.safeParse({
      ...base,
      lmStudio: {
        ...base.lmStudio,
        enabled: true,
        profile: 'custom',
        customVisionSlug: 'qwen/bad; rm -rf /',
      },
    });
    assert.equal(invalidCustom.success, false);
    if (!invalidCustom.success) {
      assert.deepEqual(invalidCustom.error.issues[0]?.path, ['lmStudio', 'customVisionSlug']);
    }

    const disabledCustomWithoutSlug = wizardSubmissionSchema.safeParse({
      ...base,
      lmStudio: {
        ...base.lmStudio,
        enabled: false,
        profile: 'custom',
        customVisionSlug: '',
      },
    });
    assert.equal(disabledCustomWithoutSlug.success, true);
  });

  test('enforces secondaryUser requirement and unique emails for 2-account presets', () => {
    const base = makeBaseSubmission();
    const missingSecondary = wizardSubmissionSchema.safeParse({
      ...base,
      preset: 'TAXPAYER_JOINT',
    });
    assert.equal(missingSecondary.success, false);
    if (!missingSecondary.success) {
      assert.deepEqual(missingSecondary.error.issues[0]?.path, ['secondaryUser']);
    }

    const duplicateEmail = wizardSubmissionSchema.safeParse({
      ...base,
      preset: 'ADMIN_PLUS_SEPARATE_TAXPAYER',
      primaryUser: { ...base.primaryUser, isAdmin: true },
      secondaryUser: {
        firstName: 'Claire',
        lastName: 'Dupont',
        email: 'JEAN.DUPONT@example.lu',
        password: 'AnotherPassword2026!',
        role: 'PRIMARY_FILER',
      },
    });
    assert.equal(duplicateEmail.success, false);
    if (!duplicateEmail.success) {
      assert.deepEqual(duplicateEmail.error.issues[0]?.path, ['secondaryUser', 'email']);
    }

    const validJoint = wizardSubmissionSchema.safeParse({
      ...base,
      preset: 'TAXPAYER_JOINT',
      household: { ...base.household, taxClass: 'CLASS_2' },
      secondaryUser: {
        firstName: 'Claire',
        lastName: 'Dupont',
        email: 'claire.dupont@example.lu',
        password: 'AnotherPassword2026!',
        role: 'CO_FILER',
      },
    });
    assert.equal(validJoint.success, true);
  });

  test('rejects invalid LM Studio ports outside 1024-65535', () => {
    const base = makeBaseSubmission();
    const invalidPort = wizardSubmissionSchema.safeParse({
      ...base,
      lmStudio: { ...base.lmStudio, port: 80 },
    });
    assert.equal(invalidPort.success, false);
  });

  test('wizardUpdateSchema validates in-place upgrade payloads without requiring account or household fields', () => {
    const parsed = wizardUpdateSchema.safeParse({
      enableOcr: true,
      enableLanAccess: false,
      lmStudio: {
        enabled: true,
        profile: 'high-accuracy-pair',
        port: 1234,
        autoStart: true,
        continueOnError: true,
      },
    });
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    if (parsed.success) {
      assert.equal(parsed.data.enableLanAccess, false);
      assert.equal(parsed.data.lmStudio.profile, 'high-accuracy-pair');
    }

    const badCustom = wizardUpdateSchema.safeParse({
      enableOcr: true,
      enableLanAccess: true,
      lmStudio: {
        enabled: true,
        profile: 'custom',
        customVisionSlug: 'bad slug; whoami',
        port: 1234,
        autoStart: true,
        continueOnError: true,
      },
    });
    assert.equal(badCustom.success, false);
  });
});
