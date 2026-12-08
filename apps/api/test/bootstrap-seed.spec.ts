import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { questionnaireSchema } from '@luxtax/validation';
import {
  bootstrapSeedSchema,
  executeBootstrapSeed,
  type BootstrapSeedPayload,
} from '../src/prisma/bootstrap-seed';

function createMockPrisma(existingRoutes: readonly any[] = []) {
  const users = new Map<string, any>();
  const profiles = new Map<string, any>();
  const households = new Map<string, any>();
  const memberships: any[] = [];
  const workspaces: any[] = [];
  const taxProfiles = new Map<string, any>();
  const rawCalls: Array<{ sql: string; params: unknown[] }> = [];
  let idCounter = 1;
  const nextId = (prefix: string) => `${prefix}-${idCounter++}`;

  const prisma: any = {
    user: {
      upsert: async ({ where, create, update }: any) => {
        const existing = users.get(where.email);
        if (existing) {
          const updated = { ...existing, ...update };
          users.set(where.email, updated);
          return { ...updated, profile: profiles.get(updated.id) ?? null };
        }
        const id = nextId('usr');
        const created = { id, email: create.email, ...create, profile: undefined };
        users.set(where.email, created);
        if (create.profile?.create) {
          const prof = { id: nextId('prof'), userId: id, ...create.profile.create };
          profiles.set(id, prof);
          return { ...created, profile: prof };
        }
        return { ...created, profile: null };
      },
    },
    personProfile: {
      create: async ({ data }: any) => {
        const prof = { id: nextId('prof'), ...data };
        profiles.set(data.userId, prof);
        return prof;
      },
      update: async ({ where, data }: any) => {
        const existing = profiles.get(where.userId) ?? { id: nextId('prof'), userId: where.userId };
        const updated = { ...existing, ...data };
        profiles.set(where.userId, updated);
        return updated;
      },
    },
    household: {
      findUnique: async ({ where }: any) => households.get(where.slug) ?? null,
      create: async ({ data }: any) => {
        const id = nextId('hh');
        const hh = { id, name: data.name, slug: data.slug, createdById: data.createdById };
        households.set(data.slug, hh);
        if (data.members?.create) {
          const toCreate = Array.isArray(data.members.create)
            ? data.members.create
            : [data.members.create];
          for (const m of toCreate) {
            memberships.push({ id: nextId('mem'), householdId: id, ...m });
          }
        }
        return hh;
      },
    },
    householdMembership: {
      findFirst: async ({ where }: any) =>
        memberships.find((m) => m.householdId === where.householdId && m.userId === where.userId) ?? null,
      create: async ({ data }: any) => {
        const m = { id: nextId('mem'), ...data };
        memberships.push(m);
        return m;
      },
    },
    taxYearWorkspace: {
      findFirst: async ({ where }: any) =>
        workspaces.find((w) => w.householdId === where.householdId && w.taxYear === where.taxYear) ?? null,
      create: async ({ data }: any) => {
        const w = { id: nextId('ws'), ...data };
        workspaces.push(w);
        return w;
      },
    },
    taxProfile: {
      upsert: async ({ where, create, update }: any) => {
        const existing = taxProfiles.get(where.workspaceId);
        const val = existing ? { ...existing, ...update } : { id: nextId('tp'), ...create };
        taxProfiles.set(where.workspaceId, val);
        return val;
      },
    },
    document: {
      findFirst: async () => null,
      create: async ({ data }: any) => ({ id: nextId('doc'), ...data }),
    },
    extractedFact: {
      create: async ({ data }: any) => ({ id: nextId('ef'), ...data }),
    },
    confirmedFact: {
      create: async ({ data }: any) => ({ id: nextId('cf'), ...data }),
    },
    freelanceBusinessProfile: {
      upsert: async ({ create }: any) => ({ id: nextId('fbp'), ...create }),
    },
    $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
      rawCalls.push({ sql, params });
      return 1;
    },
    $queryRawUnsafe: async (sql: string) => {
      if (sql.includes('FROM custom_ai_routes')) {
        return [...existingRoutes];
      }
      return [{ count: '0' }];
    },
  };

  return { prisma, users, profiles, households, memberships, workspaces, taxProfiles, rawCalls };
}

describe('bootstrap-seed validation & execution', () => {
  test('rejects weak passwords using shared @luxtax/validation policy', () => {
    const parsed = bootstrapSeedSchema.safeParse({
      preset: 'TAXPAYER_SINGLE',
      primaryUser: {
        firstName: 'Jean',
        lastName: 'Dupont',
        email: 'jean@example.lu',
        password: 'password123',
        isAdmin: false,
      },
      household: {
        name: 'Dupont Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
    });
    assert.equal(parsed.success, false);
  });

  test('seeds TAXPAYER_SINGLE with verified email, empty adminEmails, and argon2id hash', async () => {
    const mock = createMockPrisma();
    const payload: BootstrapSeedPayload = {
      preset: 'TAXPAYER_SINGLE',
      primaryUser: {
        firstName: 'Jean',
        lastName: 'Dupont',
        email: 'Jean.Dupont@Example.LU',
        password: 'StrongTaxPassword2026!',
        isAdmin: false,
      },
      household: {
        name: 'Dupont Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
    };

    const result = await executeBootstrapSeed(mock.prisma, payload);
    assert.equal(result.accounts.length, 1);
    assert.equal(result.accounts[0].email, 'jean.dupont@example.lu');
    assert.equal(result.accounts[0].isAdmin, false);
    assert.deepEqual(result.adminEmails, []);
    assert.equal(mock.workspaces.length, 1);
    assert.equal(mock.workspaces[0].taxYear, 2025);
    assert.equal(mock.workspaces[0].taxClass, 'CLASS_1');

    const storedUser = mock.users.get('jean.dupont@example.lu');
    assert.equal(storedUser.isEmailVerified, true);
    assert.match(storedUser.passwordHash, /^\$argon2id\$/);
    assert.equal('password' in result.accounts[0], false);

    const seededProfile = mock.taxProfiles.get(mock.workspaces[0].id);
    assert.ok(seededProfile, 'expected seeded tax profile');
    const profileCheck = questionnaireSchema.safeParse(seededProfile.answersJson);
    assert.equal(profileCheck.success, true, 'seeded taxProfile answersJson must satisfy questionnaireSchema');
    assert.equal(seededProfile.answersJson.maritalStatus, 'SINGLE');
  });

  test('seeds TAXPAYER_JOINT with two spouses linked in one CLASS_2 household', async () => {
    const mock = createMockPrisma();
    const result = await executeBootstrapSeed(mock.prisma, {
      preset: 'TAXPAYER_JOINT',
      primaryUser: {
        firstName: 'Camille',
        lastName: 'Muller',
        email: 'camille@example.lu',
        password: 'StrongTaxPassword2026!',
        isAdmin: false,
      },
      secondaryUser: {
        firstName: 'Marc',
        lastName: 'Muller',
        email: 'marc@example.lu',
        password: 'SecondTaxPassword2026!',
        role: 'CO_FILER',
      },
      household: {
        name: 'Muller Household',
        taxYear: 2026,
        taxClass: 'CLASS_2',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: true,
    });

    assert.equal(result.accounts.length, 2);
    assert.equal(result.households.length, 1);
    assert.equal(mock.memberships.length, 2);
    assert.equal(mock.memberships[0].householdId, mock.memberships[1].householdId);
    assert.equal(mock.memberships[0].role, 'PRIMARY_FILER');
    assert.equal(mock.memberships[1].role, 'CO_FILER');
    assert.equal(result.demoDataSeeded, true);

    const seededProfile = mock.taxProfiles.get(mock.workspaces[0].id);
    assert.ok(seededProfile, 'expected seeded tax profile for joint household');
    const profileCheck = questionnaireSchema.safeParse(seededProfile.answersJson);
    assert.equal(profileCheck.success, true, 'joint seeded taxProfile answersJson must satisfy questionnaireSchema');
    assert.equal(seededProfile.answersJson.maritalStatus, 'MARRIED');
  });

  test('seeds ADMIN_AND_TAXPAYER with adminEmails and LM Studio model + routes', async () => {
    const mock = createMockPrisma();
    const result = await executeBootstrapSeed(mock.prisma, {
      preset: 'ADMIN_AND_TAXPAYER',
      primaryUser: {
        firstName: 'Eva',
        lastName: 'Admin',
        email: 'admin@luxtax.local',
        password: 'AdminTaxPassword2026!',
        isAdmin: true,
      },
      household: {
        name: 'Admin Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
      lmStudio: {
        enabled: true,
        endpointUrl: 'http://127.0.0.1:1234/v1',
        visionModelId: 'luxtax-vision',
        visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-4B)',
        timeoutMs: 90000,
      },
    });

    assert.deepEqual(result.adminEmails, ['admin@luxtax.local']);
    assert.equal(result.lmStudioConfigured, true);
    assert.ok(
      mock.rawCalls.some((c) => c.sql.includes('INSERT INTO custom_ai_models') && c.params.includes('mdl-lmstudio-vision')),
    );
    assert.ok(
      mock.rawCalls.some(
        (c) =>
          c.sql.includes('UPDATE custom_ai_routes') &&
          c.params.includes('document.ocr.receipt_scan') &&
          c.params.includes(JSON.stringify(['builtin-tesseract-ocr'])),
      ),
    );
    assert.ok(
      mock.rawCalls.some(
        (c) =>
          c.sql.includes('UPDATE custom_ai_routes') &&
          c.params.includes('document.extract.salary_certificate') &&
          c.params.includes(JSON.stringify(['builtin-rule-parser'])),
      ),
    );
    assert.ok(
      mock.rawCalls
        .filter((c) => c.sql.includes('INSERT INTO custom_ai_routes'))
        .every((c) => !['mdl-docling-v2', 'mdl-paddle-v3', 'mdl-qwen35-4b', 'mdl-qwen3-vl-4b'].includes(String(c.params[2]))),
    );
  });

  test('migrates existing legacy custom_ai_routes idempotently during seed', async () => {
    const mock = createMockPrisma([
      {
        id: 'route-salary-cert',
        task_name: 'document.extract.salary_certificate',
        primary_model_id: 'mdl-docling-v2',
        fallback_model_ids: '["mdl-qwen35-4b"]',
      },
      {
        id: 'route-receipt-ocr',
        task_name: 'document.ocr.receipt_scan',
        primary_model_id: 'mdl-lmstudio-vision',
        fallback_model_ids: '["builtin-tesseract-ocr"]',
      },
    ]);

    await executeBootstrapSeed(mock.prisma, {
      preset: 'TAXPAYER_SINGLE',
      primaryUser: {
        firstName: 'Jean',
        lastName: 'Dupont',
        email: 'jean@example.lu',
        password: 'StrongTaxPassword2026!',
        isAdmin: false,
      },
      household: {
        name: 'Dupont Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
    });

    const routeUpdates = mock.rawCalls.filter((c) => c.sql.includes('UPDATE custom_ai_routes'));
    assert.equal(routeUpdates.length, 1);
    assert.deepEqual(routeUpdates[0].params, [
      'builtin-rule-parser',
      JSON.stringify([]),
      'route-salary-cert',
    ]);
  });

  test('seeds ADMIN_PLUS_SEPARATE_TAXPAYER with two distinct households and only admin allowlisted', async () => {
    const mock = createMockPrisma();
    const result = await executeBootstrapSeed(mock.prisma, {
      preset: 'ADMIN_PLUS_SEPARATE_TAXPAYER',
      primaryUser: {
        firstName: 'Platform',
        lastName: 'Admin',
        email: 'operator@luxtax.local',
        password: 'AdminTaxPassword2026!',
        isAdmin: true,
      },
      secondaryUser: {
        firstName: 'Jean',
        lastName: 'Dupont',
        email: 'jean@luxtax.local',
        password: 'TaxpayerPassword2026!',
        role: 'PRIMARY_FILER',
      },
      household: {
        name: 'Dupont Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
    });

    assert.equal(result.accounts.length, 2);
    assert.equal(result.households.length, 2);
    assert.deepEqual(result.adminEmails, ['operator@luxtax.local']);
  });
});
