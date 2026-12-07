import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AdminService } from '../src/modules/admin/admin.service';
import { FORM100_CASES } from '../src/modules/filing/form100-case-map';
import {
  NotificationsService,
  resolveDeliveryChannels,
} from '../src/modules/notifications/notifications.service';

const ENV_KEYS = [
  'NOTIFICATION_OUTBOX_ENABLED',
  'SMTP_HOST',
  'NOTIFICATION_EMAIL_SINK',
  'EXPO_ACCESS_TOKEN',
  'EXPO_PUSH_ENDPOINT',
  'NOTIFICATION_PUSH_ENABLED',
] as const;

const savedEnv: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const original = savedEnv[key];
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
}

function clearDeliveryEnv(): void {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

afterEach(() => {
  restoreEnv();
});

describe('AdminService official metadata (Form 100F & 2025/2026 deadlines)', () => {
  const adminService = new AdminService({} as any);

  it('getForms() returns Form 100 mappings for both 2025 and 2026 derived from FORM100_CASES', () => {
    const forms = adminService.getForms();
    assert.deepEqual(
      forms.map((form) => form.taxYear),
      [2025, 2026],
    );

    const expectedEntries = Object.entries(FORM100_CASES);
    const requiredCases = ['701', '702', '1601', '1901', '1033', '1471', '1503', '1611', '1715'];

    for (const year of [2025, 2026] as const) {
      const form = forms.find((entry) => entry.taxYear === year);
      assert.ok(form, `expected Form 100 mapping for ${year}`);
      assert.equal(form.id, `form-100-${year}`);
      assert.equal(form.formCode, 'FORM_100');
      assert.equal(form.version, `${year}-100F`);

      const boxes = form.boxMappings.map((b) => b.boxNumber);
      assert.equal(
        new Set(boxes).size,
        boxes.length,
        `box numbers for ${year} must be unique`,
      );
      assert.equal(
        form.boxMappings.length,
        expectedEntries.length,
        `expected all ${expectedEntries.length} FORM100_CASES entries`,
      );

      for (const boxNumber of requiredCases) {
        assert.ok(
          boxes.includes(boxNumber),
          `expected official Form 100F case ${boxNumber} for ${year}`,
        );
      }
      for (const [fieldKey, ref] of expectedEntries) {
        const mapped = form.boxMappings.find((b) => b.fieldName === fieldKey);
        assert.ok(mapped, `expected field ${fieldKey} in Form 100 mappings`);
        assert.equal(mapped.boxNumber, ref.caseNumber);
        assert.ok(
          mapped.description.includes(`Sheet ${ref.sheet}`) &&
            mapped.description.includes(`p. ${ref.page}`),
          `description for ${fieldKey} must reference Sheet ${ref.sheet}, p. ${ref.page}`,
        );
      }

      assert.ok(!boxes.includes('101'), 'must not emit legacy certificate code 101');
      assert.ok(!boxes.includes('301'), 'must not emit invented box code 301');
    }
  });

  it('getDeadlines() returns statutory filing windows for both 2025 and 2026 with https URLs', () => {
    const deadlines = adminService.getDeadlines();

    for (const year of [2025, 2026] as const) {
      const forYear = deadlines.filter((d) => d.taxYear === year);
      assert.equal(forYear.length, 4, `expected 4 statutory deadlines for ${year}`);

      const byCode = new Map(forYear.map((d) => [d.code, d] as const));
      assert.equal(byCode.get('FILING_WINDOW_OPEN')?.id, `ddl-${year}-open`);
      assert.equal(byCode.get('FILING_WINDOW_OPEN')?.deadlineDate, `${year + 1}-02-01`);
      assert.equal(byCode.get('FILING_DEADLINE_LEGAL')?.id, `ddl-${year}-close`);
      assert.equal(byCode.get('FILING_DEADLINE_LEGAL')?.deadlineDate, `${year + 1}-12-31`);
      assert.equal(byCode.get('MYGUICHET_ELECTRONIC_DEADLINE')?.id, `ddl-${year}-myguichet`);
      assert.equal(
        byCode.get('MYGUICHET_ELECTRONIC_DEADLINE')?.deadlineDate,
        `${year + 1}-12-31`,
      );
      assert.equal(byCode.get('ASSESSMENT_FOLLOWUP')?.id, `ddl-${year}-assessment`);
      assert.equal(byCode.get('ASSESSMENT_FOLLOWUP')?.deadlineDate, `${year + 2}-03-31`);

      for (const entry of forYear) {
        assert.ok(
          entry.officialSourceUrl.startsWith('https://guichet.public.lu/') ||
            entry.officialSourceUrl.startsWith('https://impotsdirects.public.lu/'),
          `unexpected officialSourceUrl: ${entry.officialSourceUrl}`,
        );
      }
    }
  });
});

describe('resolveDeliveryChannels() and NotificationsService live channel flags', () => {
  it('derives accurate boolean flags without exposing secrets, hostnames, or paths', () => {
    const disabled = resolveDeliveryChannels({});
    assert.deepEqual(disabled, {
      outboxEnabled: false,
      emailConfigured: false,
      pushConfigured: false,
    });
    assert.deepEqual(Object.keys(disabled).sort(), [
      'emailConfigured',
      'outboxEnabled',
      'pushConfigured',
    ]);

    const blankValues = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'false',
      SMTP_HOST: '   ',
      NOTIFICATION_EMAIL_SINK: '',
      EXPO_ACCESS_TOKEN: '   ',
      EXPO_PUSH_ENDPOINT: '',
      NOTIFICATION_PUSH_ENABLED: 'false',
    });
    assert.deepEqual(blankValues, {
      outboxEnabled: false,
      emailConfigured: false,
      pushConfigured: false,
    });

    const smtpOnly = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'true',
      SMTP_HOST: 'smtp.internal.example',
      SMTP_PASS: 'super-secret-smtp-password',
    });
    assert.deepEqual(smtpOnly, {
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: false,
    });
    assert.ok(!JSON.stringify(smtpOnly).includes('smtp.internal.example'));
    assert.ok(!JSON.stringify(smtpOnly).includes('super-secret-smtp-password'));

    const sinkEmail = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'true',
      NOTIFICATION_EMAIL_SINK: '/var/spool/luxtax/email.jsonl',
    });
    assert.deepEqual(sinkEmail, {
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: false,
    });
    assert.ok(!JSON.stringify(sinkEmail).includes('/var/spool/luxtax'));

    const pushToken = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'true',
      EXPO_ACCESS_TOKEN: 'expo-secret-token-xyz',
    });
    assert.deepEqual(pushToken, {
      outboxEnabled: true,
      emailConfigured: false,
      pushConfigured: true,
    });
    assert.ok(!JSON.stringify(pushToken).includes('expo-secret-token-xyz'));

    const pushEndpointAndFlag = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'true',
      EXPO_PUSH_ENDPOINT: 'https://push.proxy.example/send',
    });
    assert.deepEqual(pushEndpointAndFlag, {
      outboxEnabled: true,
      emailConfigured: false,
      pushConfigured: true,
    });
    assert.ok(!JSON.stringify(pushEndpointAndFlag).includes('push.proxy.example'));

    const pushFlagOnly = resolveDeliveryChannels({
      NOTIFICATION_OUTBOX_ENABLED: 'true',
      NOTIFICATION_PUSH_ENABLED: 'true',
    });
    assert.deepEqual(pushFlagOnly, {
      outboxEnabled: true,
      emailConfigured: false,
      pushConfigured: true,
    });
  });

  it('NotificationsService.getPreferences() and updatePreferences() attach live deliveryChannels', async () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    let storedPref: any = null;
    const fakePrisma = {
      notificationPreference: {
        findUnique: async () => storedPref,
        upsert: async ({ create, update }: any) => {
          storedPref = {
            id: 'pref-1',
            userId: create.userId,
            householdId: create.householdId,
            emailEnabled: update.emailEnabled ?? create.emailEnabled,
            pushEnabled: update.pushEnabled ?? create.pushEnabled,
            mutedTypes: update.mutedTypes ?? create.mutedTypes,
            createdAt: now,
            updatedAt: now,
          };
          return storedPref;
        },
      },
    };
    const service = new NotificationsService(
      fakePrisma as any,
      { enqueue: async () => 0 } as any,
    );

    clearDeliveryEnv();
    const defaultPref = await service.getPreferences('hh-1', 'usr-1');
    assert.deepEqual(defaultPref.deliveryChannels, {
      outboxEnabled: false,
      emailConfigured: false,
      pushConfigured: false,
    });

    process.env.NOTIFICATION_OUTBOX_ENABLED = 'true';
    process.env.SMTP_HOST = 'smtp.lux.example';
    process.env.EXPO_ACCESS_TOKEN = 'expo-token-secret';

    const updated = await service.updatePreferences('hh-1', 'usr-1', {
      emailEnabled: true,
      pushEnabled: false,
    });
    assert.equal(updated.emailEnabled, true);
    assert.equal(updated.pushEnabled, false);
    assert.deepEqual(updated.deliveryChannels, {
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: true,
    });
    assert.ok(!JSON.stringify(updated).includes('smtp.lux.example'));
    assert.ok(!JSON.stringify(updated).includes('expo-token-secret'));

    const loaded = await service.getPreferences('hh-1', 'usr-1');
    assert.deepEqual(loaded.deliveryChannels, {
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: true,
    });
  });
});
