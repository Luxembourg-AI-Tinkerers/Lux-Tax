import * as crypto from 'node:crypto';
import * as argon2 from 'argon2';
import type { PrismaClient } from '@prisma/client';
import {
  bootstrapSeedSchema,
  type BootstrapSeedPayload,
  type SetupAccountPreset,
} from '@luxtax/validation';

export { bootstrapSeedSchema, type BootstrapSeedPayload, type SetupAccountPreset };

export interface SeededAccountSummary {
  readonly id: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly isAdmin: boolean;
  readonly householdRole: 'PRIMARY_FILER' | 'CO_FILER';
  readonly householdId: string;
}

export interface BootstrapSeedResult {
  readonly preset: SetupAccountPreset;
  readonly accounts: readonly SeededAccountSummary[];
  readonly households: readonly { readonly id: string; readonly name: string; readonly slug: string }[];
  readonly workspaces: readonly {
    readonly id: string;
    readonly householdId: string;
    readonly taxYear: number;
    readonly taxClass: string;
  }[];
  readonly adminEmails: readonly string[];
  readonly lmStudioConfigured: boolean;
  readonly demoDataSeeded: boolean;
}

const DEFAULT_AI_ROUTES = [
  {
    id: 'route-salary-cert',
    taskName: 'document.extract.salary_certificate',
    primaryModelId: 'mdl-docling-v2',
    fallbackModelIds: ['mdl-qwen35-4b'],
    promptVersion: 'salary-cert-v2.0',
    outputSchemaVersion: 'schema-salary-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-mortgage-interest',
    taskName: 'document.extract.mortgage_certificate',
    primaryModelId: 'mdl-docling-v2',
    fallbackModelIds: ['mdl-qwen35-4b'],
    promptVersion: 'mortgage-cert-v1.4',
    outputSchemaVersion: 'schema-mortgage-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-receipt-ocr',
    taskName: 'document.ocr.receipt_scan',
    primaryModelId: 'mdl-paddle-v3',
    fallbackModelIds: ['mdl-qwen3-vl-4b'],
    promptVersion: 'ocr-v1.0',
    outputSchemaVersion: 'schema-receipt-v1',
    timeoutMs: 15000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-missing-info',
    taskName: 'return.missing_information',
    primaryModelId: 'mdl-qwen35-4b',
    fallbackModelIds: [],
    promptVersion: 'missing-info-v1.2',
    outputSchemaVersion: 'schema-tasks-v1',
    timeoutMs: 5000,
    maxDataClass: 'REDACTED_CUSTOMER',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-assessment-diff',
    taskName: 'assessment.compare_bulletin',
    primaryModelId: 'mdl-docling-v2',
    fallbackModelIds: ['mdl-qwen35-4b'],
    promptVersion: 'assessment-v1.0',
    outputSchemaVersion: 'schema-assessment-v1',
    timeoutMs: 8000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-freelance-invoice',
    taskName: 'document.extract.freelance_invoice',
    primaryModelId: 'mdl-docling-v2',
    fallbackModelIds: ['mdl-qwen3-vl-4b'],
    promptVersion: 'freelance-inv-v1.0',
    outputSchemaVersion: 'schema-freelance-v1',
    timeoutMs: 12000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
  {
    id: 'route-business-expense',
    taskName: 'document.extract.business_expense',
    primaryModelId: 'mdl-paddle-v3',
    fallbackModelIds: ['mdl-qwen3-vl-4b'],
    promptVersion: 'expense-v1.0',
    outputSchemaVersion: 'schema-expense-v1',
    timeoutMs: 12000,
    maxDataClass: 'CUSTOMER_DOCUMENT',
    activeRolloutPercentage: 100,
  },
] as const;

export async function hashSeedPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 2 ** 16,
    timeCost: 3,
  });
}

function toSlug(input: string, fallback: string): string {
  const normalized = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || fallback;
}

async function upsertVerifiedUser(
  prisma: PrismaClient,
  params: {
    readonly email: string;
    readonly password: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly taxResidence: 'RESIDENT' | 'NON_RESIDENT';
  },
) {
  const email = params.email.trim().toLowerCase();
  const passwordHash = await hashSeedPassword(params.password);

  const user = await prisma.user.upsert({
    where: { email },
    update: {
      passwordHash,
      isEmailVerified: true,
      isActive: true,
      emailVerificationTokenHash: null,
      emailVerificationExpiresAt: null,
    },
    create: {
      email,
      passwordHash,
      isEmailVerified: true,
      isActive: true,
      profile: {
        create: {
          firstName: params.firstName.trim(),
          lastName: params.lastName.trim(),
          taxResidence: params.taxResidence,
        },
      },
    },
    include: { profile: true },
  });

  if (!user.profile) {
    await prisma.personProfile.create({
      data: {
        userId: user.id,
        firstName: params.firstName.trim(),
        lastName: params.lastName.trim(),
        taxResidence: params.taxResidence,
      },
    });
  } else {
    await prisma.personProfile.update({
      where: { userId: user.id },
      data: {
        firstName: params.firstName.trim(),
        lastName: params.lastName.trim(),
        taxResidence: params.taxResidence,
      },
    });
  }

  return user;
}

async function ensureHousehold(
  prisma: PrismaClient,
  params: {
    readonly name: string;
    readonly slug: string;
    readonly primaryUserId: string;
    readonly coFilerUserId?: string;
  },
) {
  let household = await prisma.household.findUnique({ where: { slug: params.slug } });
  if (!household) {
    household = await prisma.household.create({
      data: {
        name: params.name,
        slug: params.slug,
        createdById: params.primaryUserId,
        members: {
          create: [
            { userId: params.primaryUserId, role: 'PRIMARY_FILER', status: 'ACTIVE' },
            ...(params.coFilerUserId
              ? [{ userId: params.coFilerUserId, role: 'CO_FILER' as const, status: 'ACTIVE' as const }]
              : []),
          ],
        },
      },
    });
    return household;
  }

  const ensureMember = async (userId: string, role: 'PRIMARY_FILER' | 'CO_FILER') => {
    const existing = await prisma.householdMembership.findFirst({
      where: { householdId: household!.id, userId },
    });
    if (!existing) {
      await prisma.householdMembership.create({
        data: { householdId: household!.id, userId, role, status: 'ACTIVE' },
      });
    }
  };

  await ensureMember(params.primaryUserId, 'PRIMARY_FILER');
  if (params.coFilerUserId) {
    await ensureMember(params.coFilerUserId, 'CO_FILER');
  }
  return household;
}

async function ensureWorkspace(
  prisma: PrismaClient,
  params: {
    readonly householdId: string;
    readonly taxYear: 2025 | 2026;
    readonly taxClass: 'CLASS_1' | 'CLASS_1A' | 'CLASS_2';
    readonly taxResidence: 'RESIDENT' | 'NON_RESIDENT';
  },
) {
  let workspace = await prisma.taxYearWorkspace.findFirst({
    where: { householdId: params.householdId, taxYear: params.taxYear },
  });

  if (!workspace) {
    workspace = await prisma.taxYearWorkspace.create({
      data: {
        householdId: params.householdId,
        taxYear: params.taxYear,
        taxClass: params.taxClass,
        residenceStatus: params.taxResidence,
        status: 'COLLECTING',
        completionScore: 10,
        activeReturnVersion: 1,
      },
    });
  }

  await prisma.taxProfile.upsert({
    where: { workspaceId: workspace.id },
    update: {},
    create: {
      workspaceId: workspace.id,
      maritalStatus: params.taxClass === 'CLASS_2' ? 'MARRIED' : 'SINGLE',
      answersJson: {
        taxResidence: params.taxResidence,
        preferredTaxClass: params.taxClass,
      },
    },
  });

  return workspace;
}

async function seedStarterDemoData(
  prisma: PrismaClient,
  params: { readonly workspaceId: string; readonly ownerId: string; readonly taxYear: number },
): Promise<void> {
  const sampleEntries = [
    {
      fileName: `certificat_remuneration_${params.taxYear}.pdf`,
      docType: 'SALARY_CERTIFICATE' as const,
      category: 'EMPLOYMENT_INCOME' as const,
      fieldKey: 'grossSalary',
      amount: '76800.00',
      description: '101. Remuneration brute annuelle (Sample Starter Certificate)',
    },
    {
      fileName: `certificat_remuneration_${params.taxYear}_ccss.pdf`,
      docType: 'SALARY_CERTIFICATE' as const,
      category: 'EMPLOYMENT_INCOME' as const,
      fieldKey: 'socialSecurity',
      amount: '9375.00',
      description: '103. Cotisations sociales deductibles (Sample Starter Certificate)',
    },
    {
      fileName: `certificat_remuneration_${params.taxYear}_rts.pdf`,
      docType: 'SALARY_CERTIFICATE' as const,
      category: 'EMPLOYMENT_INCOME' as const,
      fieldKey: 'withholdingTax',
      amount: '13950.00',
      description: "105. Retenue d'impot sur traitements et salaires (Sample Starter Certificate)",
    },
  ];

  for (const entry of sampleEntries) {
    const sha256Hash = crypto
      .createHash('sha256')
      .update(`luxtax-starter-demo:${params.workspaceId}:${entry.fieldKey}:${entry.amount}`)
      .digest('hex');

    const existing = await prisma.document.findFirst({
      where: { workspaceId: params.workspaceId, sha256Hash },
    });
    if (existing) continue;

    const doc = await prisma.document.create({
      data: {
        workspaceId: params.workspaceId,
        uploaderId: params.ownerId,
        ownerId: params.ownerId,
        fileName: `${sha256Hash.slice(0, 10)}_${entry.fileName}`,
        originalName: entry.fileName,
        mimeType: 'application/pdf',
        fileSize: 24576,
        sha256Hash,
        storagePath: `demo://${entry.fileName}`,
        documentType: entry.docType,
        status: 'CONFIRMED',
        visibility: 'INCLUDED_IN_RETURN',
        extractionSource: 'TEXT_LAYER',
        ocrRequired: false,
        pageCount: 1,
      },
    });

    const extracted = await prisma.extractedFact.create({
      data: {
        documentId: doc.id,
        workspaceId: params.workspaceId,
        ownerId: params.ownerId,
        fieldName: entry.fieldKey,
        fieldValue: entry.amount,
        currency: 'EUR',
        confidence: 0.98,
        sourcePage: 1,
        sourceSnippet: `${entry.description} - ${entry.amount} EUR`,
        isConfirmed: true,
        confirmedAt: new Date(),
        confirmedById: params.ownerId,
      },
    });

    await prisma.confirmedFact.create({
      data: {
        workspaceId: params.workspaceId,
        ownerId: params.ownerId,
        category: entry.category,
        fieldKey: entry.fieldKey,
        amount: entry.amount,
        currency: 'EUR',
        taxYear: params.taxYear,
        sourceDocumentId: doc.id,
        extractedFactId: extracted.id,
        isSharedWithHousehold: true,
        isIncludedInReturn: true,
        description: entry.description,
      },
    });
  }
}

async function seedAiGovernance(
  prisma: PrismaClient,
  lmStudio?: BootstrapSeedPayload['lmStudio'],
): Promise<boolean> {
  for (const route of DEFAULT_AI_ROUTES) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO custom_ai_routes (
        id, task_name, primary_model_id, fallback_model_ids, prompt_version,
        output_schema_version, timeout_ms, max_data_class, active_rollout_percentage
      ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)
      ON CONFLICT (task_name) DO NOTHING;`,
      route.id,
      route.taskName,
      route.primaryModelId,
      JSON.stringify(route.fallbackModelIds),
      route.promptVersion,
      route.outputSchemaVersion,
      route.timeoutMs,
      route.maxDataClass,
      route.activeRolloutPercentage,
    );
  }

  if (!lmStudio?.enabled) return false;

  const visionCapabilities = lmStudio.textModelId ? ['VISION'] : ['TEXT', 'VISION'];
  await prisma.$executeRawUnsafe(
    `INSERT INTO custom_ai_models (
      id, display_name, provider_type, model_identifier, endpoint_url, api_key,
      capabilities, permitted_data_class, hosting_region, status, healthy, is_custom, latency_ms, last_tested_at
    ) VALUES ($1, $2, 'LOCAL', $3, $4, NULL, $5::jsonb, 'CUSTOMER_DOCUMENT', 'EU_LOCAL', 'ACTIVE', true, true, 0, NOW())
    ON CONFLICT (id) DO UPDATE SET
      display_name = EXCLUDED.display_name,
      model_identifier = EXCLUDED.model_identifier,
      endpoint_url = EXCLUDED.endpoint_url,
      capabilities = EXCLUDED.capabilities,
      status = 'ACTIVE',
      healthy = true,
      last_tested_at = NOW(),
      updated_at = NOW();`,
    'mdl-lmstudio-vision',
    lmStudio.visionDisplayName,
    lmStudio.visionModelId,
    lmStudio.endpointUrl,
    JSON.stringify(visionCapabilities),
  );

  let textRouteModelId = 'mdl-lmstudio-vision';
  if (lmStudio.textModelId && lmStudio.textDisplayName) {
    textRouteModelId = 'mdl-lmstudio-text';
    await prisma.$executeRawUnsafe(
      `INSERT INTO custom_ai_models (
        id, display_name, provider_type, model_identifier, endpoint_url, api_key,
        capabilities, permitted_data_class, hosting_region, status, healthy, is_custom, latency_ms, last_tested_at
      ) VALUES ($1, $2, 'LOCAL', $3, $4, NULL, '["TEXT"]'::jsonb, 'CUSTOMER_DOCUMENT', 'EU_LOCAL', 'ACTIVE', true, true, 0, NOW())
      ON CONFLICT (id) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        model_identifier = EXCLUDED.model_identifier,
        endpoint_url = EXCLUDED.endpoint_url,
        status = 'ACTIVE',
        healthy = true,
        last_tested_at = NOW(),
        updated_at = NOW();`,
      'mdl-lmstudio-text',
      lmStudio.textDisplayName,
      lmStudio.textModelId,
      lmStudio.endpointUrl,
    );
  }

  const visionTasks = [
    'document.ocr.receipt_scan',
    'document.extract.freelance_invoice',
    'document.extract.business_expense',
  ];
  for (const taskName of visionTasks) {
    await prisma.$executeRawUnsafe(
      `UPDATE custom_ai_routes
       SET primary_model_id = $1,
           fallback_model_ids = $2::jsonb,
           timeout_ms = $3,
           updated_at = NOW()
       WHERE task_name = $4;`,
      'mdl-lmstudio-vision',
      JSON.stringify(['mdl-paddle-v3']),
      lmStudio.timeoutMs,
      taskName,
    );
  }

  const textTasks = [
    'document.extract.salary_certificate',
    'document.extract.mortgage_certificate',
    'return.missing_information',
    'assessment.compare_bulletin',
  ];
  for (const taskName of textTasks) {
    await prisma.$executeRawUnsafe(
      `UPDATE custom_ai_routes
       SET primary_model_id = $1,
           fallback_model_ids = $2::jsonb,
           timeout_ms = $3,
           updated_at = NOW()
       WHERE task_name = $4;`,
      textRouteModelId,
      JSON.stringify(['mdl-docling-v2']),
      lmStudio.timeoutMs,
      taskName,
    );
  }

  return true;
}

export async function syncAiGovernanceRoutes(
  prisma: PrismaClient,
  lmStudio?: BootstrapSeedPayload['lmStudio'],
): Promise<boolean> {
  return seedAiGovernance(prisma, lmStudio);
}

export async function executeBootstrapSeed(
  prisma: PrismaClient,
  rawPayload: BootstrapSeedPayload,
): Promise<BootstrapSeedResult> {
  const payload = bootstrapSeedSchema.parse(rawPayload);
  const primaryIsAdmin =
    payload.preset === 'ADMIN_AND_TAXPAYER' ||
    payload.preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER' ||
    payload.primaryUser.isAdmin;

  const primaryUser = await upsertVerifiedUser(prisma, {
    ...payload.primaryUser,
    taxResidence: payload.household.taxResidence,
  });

  const accounts: SeededAccountSummary[] = [];
  const households: Array<{ id: string; name: string; slug: string }> = [];
  const workspaces: Array<{ id: string; householdId: string; taxYear: number; taxClass: string }> = [];
  const adminEmails: string[] = primaryIsAdmin ? [primaryUser.email] : [];

  if (payload.preset === 'TAXPAYER_JOINT' && payload.secondaryUser) {
    const spouse = await upsertVerifiedUser(prisma, {
      ...payload.secondaryUser,
      taxResidence: payload.household.taxResidence,
    });

    const slug = toSlug(payload.household.name, 'joint-household');
    const hh = await ensureHousehold(prisma, {
      name: payload.household.name,
      slug,
      primaryUserId: primaryUser.id,
      coFilerUserId: spouse.id,
    });
    households.push({ id: hh.id, name: hh.name, slug: hh.slug });

    const ws = await ensureWorkspace(prisma, {
      householdId: hh.id,
      taxYear: payload.household.taxYear,
      taxClass: payload.household.taxClass,
      taxResidence: payload.household.taxResidence,
    });
    workspaces.push({ id: ws.id, householdId: hh.id, taxYear: ws.taxYear, taxClass: String(ws.taxClass) });

    if (payload.includeDemoData) {
      await seedStarterDemoData(prisma, {
        workspaceId: ws.id,
        ownerId: primaryUser.id,
        taxYear: payload.household.taxYear,
      });
    }

    accounts.push(
      {
        id: primaryUser.id,
        email: primaryUser.email,
        firstName: payload.primaryUser.firstName,
        lastName: payload.primaryUser.lastName,
        isAdmin: primaryIsAdmin,
        householdRole: 'PRIMARY_FILER',
        householdId: hh.id,
      },
      {
        id: spouse.id,
        email: spouse.email,
        firstName: payload.secondaryUser.firstName,
        lastName: payload.secondaryUser.lastName,
        isAdmin: false,
        householdRole: 'CO_FILER',
        householdId: hh.id,
      },
    );
  } else if (payload.preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER' && payload.secondaryUser) {
    const adminHousehold = await ensureHousehold(prisma, {
      name: `${payload.primaryUser.lastName} Admin Household`,
      slug: toSlug(`${payload.primaryUser.lastName}-admin-household`, 'admin-household'),
      primaryUserId: primaryUser.id,
    });
    const adminWorkspace = await ensureWorkspace(prisma, {
      householdId: adminHousehold.id,
      taxYear: payload.household.taxYear,
      taxClass: payload.household.taxClass,
      taxResidence: payload.household.taxResidence,
    });
    households.push({ id: adminHousehold.id, name: adminHousehold.name, slug: adminHousehold.slug });
    workspaces.push({
      id: adminWorkspace.id,
      householdId: adminHousehold.id,
      taxYear: adminWorkspace.taxYear,
      taxClass: String(adminWorkspace.taxClass),
    });

    const taxpayer = await upsertVerifiedUser(prisma, {
      ...payload.secondaryUser,
      taxResidence: payload.household.taxResidence,
    });
    const taxpayerHousehold = await ensureHousehold(prisma, {
      name: payload.household.name,
      slug: toSlug(payload.household.name, 'taxpayer-household'),
      primaryUserId: taxpayer.id,
    });
    const taxpayerWorkspace = await ensureWorkspace(prisma, {
      householdId: taxpayerHousehold.id,
      taxYear: payload.household.taxYear,
      taxClass: payload.household.taxClass,
      taxResidence: payload.household.taxResidence,
    });
    households.push({
      id: taxpayerHousehold.id,
      name: taxpayerHousehold.name,
      slug: taxpayerHousehold.slug,
    });
    workspaces.push({
      id: taxpayerWorkspace.id,
      householdId: taxpayerHousehold.id,
      taxYear: taxpayerWorkspace.taxYear,
      taxClass: String(taxpayerWorkspace.taxClass),
    });

    if (payload.includeDemoData) {
      await seedStarterDemoData(prisma, {
        workspaceId: taxpayerWorkspace.id,
        ownerId: taxpayer.id,
        taxYear: payload.household.taxYear,
      });
    }

    accounts.push(
      {
        id: primaryUser.id,
        email: primaryUser.email,
        firstName: payload.primaryUser.firstName,
        lastName: payload.primaryUser.lastName,
        isAdmin: true,
        householdRole: 'PRIMARY_FILER',
        householdId: adminHousehold.id,
      },
      {
        id: taxpayer.id,
        email: taxpayer.email,
        firstName: payload.secondaryUser.firstName,
        lastName: payload.secondaryUser.lastName,
        isAdmin: false,
        householdRole: 'PRIMARY_FILER',
        householdId: taxpayerHousehold.id,
      },
    );
  } else {
    const slug = toSlug(payload.household.name, 'primary-household');
    const hh = await ensureHousehold(prisma, {
      name: payload.household.name,
      slug,
      primaryUserId: primaryUser.id,
    });
    households.push({ id: hh.id, name: hh.name, slug: hh.slug });

    const ws = await ensureWorkspace(prisma, {
      householdId: hh.id,
      taxYear: payload.household.taxYear,
      taxClass: payload.household.taxClass,
      taxResidence: payload.household.taxResidence,
    });
    workspaces.push({ id: ws.id, householdId: hh.id, taxYear: ws.taxYear, taxClass: String(ws.taxClass) });

    if (payload.includeDemoData) {
      await seedStarterDemoData(prisma, {
        workspaceId: ws.id,
        ownerId: primaryUser.id,
        taxYear: payload.household.taxYear,
      });
    }

    accounts.push({
      id: primaryUser.id,
      email: primaryUser.email,
      firstName: payload.primaryUser.firstName,
      lastName: payload.primaryUser.lastName,
      isAdmin: primaryIsAdmin,
      householdRole: 'PRIMARY_FILER',
      householdId: hh.id,
    });
  }

  const lmStudioConfigured = await seedAiGovernance(prisma, payload.lmStudio);

  return {
    preset: payload.preset,
    accounts,
    households,
    workspaces,
    adminEmails,
    lmStudioConfigured,
    demoDataSeeded: payload.includeDemoData,
  };
}
