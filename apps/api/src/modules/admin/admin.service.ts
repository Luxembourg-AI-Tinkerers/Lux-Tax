import { Injectable, OnModuleInit, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AdminOverviewDto,
  TaxRulePackageDto,
  FormMappingDto,
  ModelDefinitionDto,
  ModelRouteDto,
  EvaluationRunDto,
  AuditEventDto,
  AuditEventType,
  TaxDeadlineDto,
  CreateModelDto,
  UpdateModelDto,
  TestModelConnectionDto,
  TestModelConnectionResultDto,
  DiscoverModelsDto,
  DiscoveredModelEntry,
  DiscoverModelsResultDto,
  AssignModelRoutesResultDto,
  UpdateModelRouteDto,
} from '@luxtax/contracts';
import * as crypto from 'crypto';
import { getRulePackage, SUPPORTED_TAX_YEARS } from '@luxtax/tax-engine';
import {
  MODEL_KEY_ENCRYPTION_ENV,
  ModelKeyStorageUnavailableError,
  decryptModelApiKey,
  encryptModelApiKey,
  isEncryptedModelKey,
} from './model-key-cipher';
import { resolveAllowedProbeTargets } from './outbound-url-policy';
import {
  routeAssignmentViolations,
  routeDataClassViolation,
  type RouteModelRef,
  type RouteModelRole,
} from './data-class-policy';
import {
  BUILTIN_RULE_PARSER_ID,
  BUILTIN_TESSERACT_OCR_ID,
  DEFAULT_BUILT_IN_ROUTES,
  getBuiltInEngines,
  migrateLegacyAiRoutes,
} from './builtin-engines';
import {
  FORM100_CASES,
  type Form100CaseKey,
  type Form100CaseRef,
} from '../filing/form100-case-map';

const FORM100_CASE_LABELS: Record<Form100CaseKey, string> = {
  salaryGross: 'Gross Salary - Primary Taxpayer',
  salaryGrossSpouse: 'Gross Salary - Spouse / Partner',
  socialSecurity: 'Mandatory Social Security Contributions - Primary Taxpayer',
  socialSecuritySpouse: 'Mandatory Social Security Contributions - Spouse / Partner',
  withholdingSalary: 'Salary Withholding Tax Paid - Primary Taxpayer',
  withholdingSalarySpouse: 'Salary Withholding Tax Paid - Spouse / Partner',
  pension: 'Pension & Annuity Income - Primary Taxpayer',
  pensionSpouse: 'Pension & Annuity Income - Spouse / Partner',
  pensionWithholding: 'Pension Withholding Tax Paid - Primary Taxpayer',
  pensionWithholdingSpouse: 'Pension Withholding Tax Paid - Spouse / Partner',
  capital: 'Movable Capital Income - Primary Taxpayer',
  capitalSpouse: 'Movable Capital Income - Spouse / Partner',
  rental: 'Rental Income (Gross Rent) - Primary Taxpayer',
  rentalSpouse: 'Rental Income (Gross Rent) - Spouse / Partner',
  freelance: 'Commercial & Independent Profit - Primary Taxpayer',
  freelanceSpouse: 'Commercial & Independent Profit - Spouse / Partner',
  mortgageInterest: 'Deductible Primary-Residence Mortgage Interest',
  art111: 'Art. 111 Insurance & Civil Liability Premiums',
  art111bis: 'Art. 111bis Private Pension Savings',
  savingsHousing: 'Home Savings Contributions (Épargne-logement)',
  lrcp: 'LRCP Voluntary Continued Pension Insurance',
  donations: 'Art. 112 Recognized Charitable Donations',
  childcare: 'Art. 127 Childcare & Domestic Help Expenses',
  ffo: "Salary Frais d'Obtention Deduction",
  travel: 'Art. 105bis Commuting Travel Expenses',
  specialExpensesForfait: 'Art. 109 Special Expenses Covered Total (Cases 1301–1552)',
  aep: 'Art. 129b Extra-Professional Allowance (AEP)',
  cim: 'Art. 154ter Single-Parent Tax Credit (CIM)',
};

const VISION_HINT_PATTERN =
  /(?:^|[-_/:])(vl|vision|gpt-4o|gpt-4\.1|gpt-5|o3|o4|claude|gemini|pixtral|llava|minicpm-v|qwen[\d.]*-vl|gemma[-_]?3|mistral-small-3|ministral|mistral-ocr|internvl|molmo|llama[-_]?4|phi[-_]?4[-_]?multimodal)/i;

const VISION_REQUIRED_TASKS: ReadonlySet<string> = new Set([
  'document.ocr.receipt_scan',
  'document.extract.business_expense',
]);

function buildProbeHeaders(apiKey: string | undefined, isAnthropic: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (apiKey) {
    if (isAnthropic) {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
  }
  return headers;
}

function extractDiscoveredModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as {
    data?: Array<{ id?: unknown }>;
    models?: Array<{ id?: unknown; name?: unknown }>;
  };

  const seen = new Set<string>();
  const ids: string[] = [];
  const pushId = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };

  if (Array.isArray(obj.data)) {
    for (const entry of obj.data) {
      pushId(entry?.id);
    }
  }
  if (Array.isArray(obj.models)) {
    for (const entry of obj.models) {
      pushId(typeof entry?.id === 'string' ? entry.id : entry?.name);
    }
  }
  return ids;
}

/** Shown for an encrypted key: the plaintext never leaves the call path. */
const MASKED_API_KEY = '••••••••';

function maskApiKey(key?: string | null): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return MASKED_API_KEY;
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

/** Masks whatever is stored: `v1:` ciphertext is never partially revealed. */
function maskStoredApiKey(stored?: string | null): string | undefined {
  if (!stored) return undefined;
  if (isEncryptedModelKey(stored)) return MASKED_API_KEY;
  return maskApiKey(stored);
}

/**
 * Tax years with a filing-ready rule package.
 *
 * 2025 is still open, so it stays listed alongside 2026. A year is excluded
 * only when its package is a modelling preview (the 2028 "classe U" package);
 * retiring a year is a deliberate metadata change, not a clock-driven one.
 */
function filingReadyTaxYears(): readonly number[] {
  return SUPPORTED_TAX_YEARS.filter((year) => !getRulePackage(year).singleClass);
}

/** Admin-facing summary derived from the immutable engine package. */
function describeRulePackage(taxYear: number): TaxRulePackageDto {
  const pkg = getRulePackage(taxYear);
  const packageChecksum = crypto.createHash('sha256').update(JSON.stringify(pkg)).digest('hex');

  return {
    id: `pkg-lux-${pkg.taxYear}-v${pkg.singleClass ? '0-preview' : '1'}`,
    taxYear: pkg.taxYear,
    version: pkg.version,
    effectiveDate: `${pkg.taxYear}-01-01`,
    progressiveScaleBrackets: pkg.scale.length,
    splittingMethodEnabled: !pkg.singleClass,
    standardDeductionFrais: pkg.fraisObtention.salaryForfait.toFixed(2),
    primaryResidenceMortgageCap: pkg.mortgage.band4000.toFixed(2),
    specialExpensesForfait: pkg.specialExpenses.forfaitSingle.toFixed(2),
    legalSourceUrls: [
      'https://impotsdirects.public.lu/fr/baremes.html',
      'https://legilux.public.lu/eli/etat/leg/loi/1967/12/04/n1/jo',
    ],
    packageChecksum,
    status: pkg.singleClass ? 'DRAFT' : 'ACTIVE',
  };
}

/** AES-256-GCM envelope for a submitted key; fail closed when the key is missing. */
function encryptForStorage(plaintext: string): string {
  try {
    return encryptModelApiKey(plaintext);
  } catch (err) {
    if (err instanceof ModelKeyStorageUnavailableError) {
      throw new BadRequestException(
        `${err.message}. Configure ${MODEL_KEY_ENCRYPTION_ENV} before registering a model with an API key.`,
      );
    }
    throw err;
  }
}

const DEFAULT_ROUTES: readonly ModelRouteDto[] = DEFAULT_BUILT_IN_ROUTES;

/** Server-only model representation including the decrypted runtime credential. */
export interface CallableModel extends ModelDefinitionDto {
  readonly decryptedApiKey?: string;
}

function mapCustomModelRow(row: any): ModelDefinitionDto {
  return {
    id: row.id,
    displayName: row.display_name,
    providerType: row.provider_type,
    modelIdentifier: row.model_identifier,
    capabilities: typeof row.capabilities === 'string' ? JSON.parse(row.capabilities) : row.capabilities,
    permittedDataClass: row.permitted_data_class,
    hostingRegion: row.hosting_region,
    status: row.status,
    healthy: Boolean(row.healthy),
    endpointUrl: row.endpoint_url || undefined,
    apiKeyMasked: maskStoredApiKey(row.api_key),
    isCustom: true,
    runtimeKind: 'HTTP_ENDPOINT',
    latencyMs: row.latency_ms || undefined,
    lastTestedAt: row.last_tested_at ? new Date(row.last_tested_at).toISOString() : undefined,
  };
}

@Injectable()
export class AdminService implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.initDatabase();
  }

  async initDatabase(): Promise<void> {
    try {
      // Skip DDL when migrations have already created the governance tables so
      // least-privilege runtime database roles (e.g. desktop `luxtax_app`) never
      // require CREATE permission on schema `public`.
      const tableCheck = await this.prisma.$queryRawUnsafe<
        Array<{ models: string | null; routes: string | null; evaluations: string | null }>
      >(
        `SELECT to_regclass('public.custom_ai_models')::text AS models, to_regclass('public.custom_ai_routes')::text AS routes, to_regclass('public.ai_evaluation_runs')::text AS evaluations;`,
      );
      const hasModelsTable = Boolean(tableCheck?.[0]?.models);
      const hasRoutesTable = Boolean(tableCheck?.[0]?.routes);
      const hasEvaluationsTable = Boolean(tableCheck?.[0]?.evaluations);

      if (!hasModelsTable) {
        await this.prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS custom_ai_models (
          id VARCHAR(64) PRIMARY KEY,
          display_name VARCHAR(255) NOT NULL,
          provider_type VARCHAR(64) NOT NULL,
          model_identifier VARCHAR(255) NOT NULL,
          endpoint_url TEXT,
          api_key TEXT,
          capabilities JSONB NOT NULL DEFAULT '[]',
          permitted_data_class VARCHAR(64) NOT NULL,
          hosting_region VARCHAR(64) NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
          healthy BOOLEAN NOT NULL DEFAULT true,
          is_custom BOOLEAN NOT NULL DEFAULT true,
          latency_ms INT DEFAULT 0,
          last_tested_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      }

      if (!hasRoutesTable) {
        await this.prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS custom_ai_routes (
          id VARCHAR(64) PRIMARY KEY,
          task_name VARCHAR(128) NOT NULL UNIQUE,
          primary_model_id VARCHAR(64) NOT NULL,
          fallback_model_ids JSONB NOT NULL DEFAULT '[]',
          prompt_version VARCHAR(64) NOT NULL,
          output_schema_version VARCHAR(64) NOT NULL,
          timeout_ms INT NOT NULL DEFAULT 8000,
          max_data_class VARCHAR(64) NOT NULL DEFAULT 'CUSTOMER_DOCUMENT',
          active_rollout_percentage INT NOT NULL DEFAULT 100,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      }

      if (!hasEvaluationsTable) {
        await this.prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS ai_evaluation_runs (
          id VARCHAR(64) PRIMARY KEY,
          model_id VARCHAR(64) NOT NULL,
          dataset_name VARCHAR(128) NOT NULL,
          total_examples INTEGER NOT NULL,
          exact_match_rate DOUBLE PRECISION NOT NULL,
          schema_valid_rate DOUBLE PRECISION NOT NULL,
          hallucination_rate DOUBLE PRECISION NOT NULL,
          avg_latency_ms INTEGER NOT NULL,
          passed_threshold BOOLEAN NOT NULL,
          details_json JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
        await this.prisma.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS ai_evaluation_runs_created_at_idx ON ai_evaluation_runs (created_at);`,
        );
        await this.prisma.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS ai_evaluation_runs_model_id_idx ON ai_evaluation_runs (model_id);`,
        );
      }

      // Seed default routes if empty
      const existingRoutes = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT COUNT(*) as count FROM custom_ai_routes;'
      );
      const count = Number(existingRoutes[0]?.count || 0);
      if (count === 0) {
        for (const r of DEFAULT_ROUTES) {
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO custom_ai_routes (id, task_name, primary_model_id, fallback_model_ids, prompt_version, output_schema_version, timeout_ms, max_data_class, active_rollout_percentage)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (task_name) DO NOTHING;`,
            r.id,
            r.taskName,
            r.primaryModelId,
            JSON.stringify(r.fallbackModelIds),
            r.promptVersion,
            r.outputSchemaVersion,
            r.timeoutMs,
            r.maxDataClass,
            r.activeRolloutPercentage,
          );
        }
      }

      await migrateLegacyAiRoutes(this.prisma);
    } catch (err) {
      console.error('Failed to initialize AI governance tables in PostgreSQL:', err);
    }
  }

  async getOverview(): Promise<AdminOverviewDto> {
    const [workspacesCount, auditCount, customModelsCount, routesCount] = await Promise.all([
      this.prisma.taxYearWorkspace.count(),
      this.prisma.auditEvent.count(),
      this.prisma
        .$queryRawUnsafe<any[]>('SELECT COUNT(*) as count FROM custom_ai_models;')
        .then((r) => Number(r[0]?.count || 0))
        .catch(() => 0),
      this.prisma
        .$queryRawUnsafe<any[]>('SELECT COUNT(*) as count FROM custom_ai_routes;')
        .then((r) => Number(r[0]?.count || 0))
        .catch(() => DEFAULT_ROUTES.length),
    ]);

    return {
      serviceHealth: 'HEALTHY',
      activeTaxYears: filingReadyTaxYears(),
      registeredModelsCount: getBuiltInEngines().length + customModelsCount,
      activeRoutesCount: routesCount > 0 ? routesCount : DEFAULT_ROUTES.length,
      totalWorkspaces: workspacesCount,
      totalAuditEvents: auditCount,
    };
  }

  /**
   * Describes every rule package the engine ships. ACTIVE packages have begun
   * their tax year and may produce filing output; DRAFT marks the 2028 preview,
   * which is modelling-only.
   */
  getTaxRules(): readonly TaxRulePackageDto[] {
    return SUPPORTED_TAX_YEARS.map((taxYear) => describeRulePackage(taxYear));
  }

  getForms(): readonly FormMappingDto[] {
    const boxMappings = (
      Object.entries(FORM100_CASES) as Array<[Form100CaseKey, Form100CaseRef]>
    ).map(([fieldName, ref]) => ({
      boxNumber: ref.caseNumber,
      fieldName,
      description: `${FORM100_CASE_LABELS[fieldName]} (Sheet ${ref.sheet}, p. ${ref.page})`,
    }));

    return filingReadyTaxYears().map((taxYear) => ({
      id: `form-100-${taxYear}`,
      formCode: 'FORM_100',
      taxYear,
      version: `${taxYear}-100F`,
      boxMappings,
    }));
  }

  getDeadlines(): readonly TaxDeadlineDto[] {
    return filingReadyTaxYears().flatMap((taxYear): readonly TaxDeadlineDto[] => [
      {
        id: `ddl-${taxYear}-open`,
        taxYear,
        code: 'FILING_WINDOW_OPEN',
        name: 'Official Filing Window Opens',
        deadlineDate: `${taxYear + 1}-02-01`,
        description: `Administration des contributions directes (ACD) opens electronic and paper submission for ${taxYear} returns.`,
        officialSourceUrl:
          'https://guichet.public.lu/en/citoyens/fiscalite/declaration-impot-decompte/activite-professionnelle/declaration-revenus/declaration-impot.html',
      },
      {
        id: `ddl-${taxYear}-close`,
        taxYear,
        code: 'FILING_DEADLINE_LEGAL',
        name: 'Legal Filing Deadline (Form 100)',
        deadlineDate: `${taxYear + 1}-12-31`,
        description: `Final statutory deadline for taxpayers resident in Luxembourg to submit personal income tax declaration Form 100 for tax year ${taxYear}.`,
        officialSourceUrl: 'https://impotsdirects.public.lu/fr/formulaires/pers_physiques.html',
      },
      {
        id: `ddl-${taxYear}-myguichet`,
        taxYear,
        code: 'MYGUICHET_ELECTRONIC_DEADLINE',
        name: 'MyGuichet.lu Electronic Filing Portal Window',
        deadlineDate: `${taxYear + 1}-12-31`,
        description: `Electronic submission window with LuxTrust authentication on MyGuichet.lu for tax year ${taxYear}.`,
        officialSourceUrl:
          'https://guichet.public.lu/en/citoyens/fiscalite/declaration-impot-decompte/activite-professionnelle/declaration-revenus/declaration-impot-electronique.html',
      },
      {
        id: `ddl-${taxYear}-assessment`,
        taxYear,
        code: 'ASSESSMENT_FOLLOWUP',
        name: 'ACD Assessment Notice Follow-Up Window',
        deadlineDate: `${taxYear + 2}-03-31`,
        description: `Period for receiving official Bulletin d'imposition and filing any formal reclamation within 3 months of notification for tax year ${taxYear}.`,
        officialSourceUrl: 'https://impotsdirects.public.lu/fr/legislation/recours.html',
      },
    ]);
  }

  async getModels(): Promise<readonly ModelDefinitionDto[]> {
    try {
      const customRows = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT * FROM custom_ai_models ORDER BY created_at DESC;'
      );

      const customModels: ModelDefinitionDto[] = (customRows || []).map(mapCustomModelRow);

      return [...getBuiltInEngines(), ...customModels];
    } catch (err) {
      console.warn('Error reading custom_ai_models, returning built-in models:', err);
      return getBuiltInEngines();
    }
  }

  /**
   * Server-only internal registry view attaching decrypted API keys for runtime
   * model invocation. Never expose this method on `AdminController`.
   */
  async getCallableModels(): Promise<readonly CallableModel[]> {
    try {
      const customRows = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT * FROM custom_ai_models ORDER BY created_at DESC;'
      );

      const callableCustomModels: CallableModel[] = (customRows || []).map((row) => {
        const base = mapCustomModelRow(row);
        if (!row.api_key) {
          return base;
        }
        const decrypted = decryptModelApiKey(row.api_key);
        if (decrypted === null) {
          console.warn(
            `Cannot decrypt stored API key for model ${row.id}; disabling model for runtime inference.`,
          );
          return {
            ...base,
            status: 'DISABLED',
            decryptedApiKey: undefined,
          };
        }
        return {
          ...base,
          decryptedApiKey: decrypted,
        };
      });

      return [...getBuiltInEngines(), ...callableCustomModels];
    } catch (err) {
      console.warn('Error reading custom_ai_models, returning built-in models:', err);
      return getBuiltInEngines();
    }
  }

  async createModel(
    dto: CreateModelDto,
    actorId: string,
    actorEmail?: string
  ): Promise<ModelDefinitionDto> {
    const slug = dto.displayName.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').slice(0, 20);
    const id = `mdl-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const endpointUrl = dto.endpointUrl?.trim() || undefined;
    const trimmedApiKey = dto.apiKey?.trim();
    // Fail closed: without MODEL_KEY_ENCRYPTION_KEY the key is refused, not stored raw.
    const storedApiKey = trimmedApiKey ? encryptForStorage(trimmedApiKey) : null;
    const status = dto.status || 'ACTIVE';

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO custom_ai_models (
        id, display_name, provider_type, model_identifier, endpoint_url, api_key, capabilities, permitted_data_class, hosting_region, status, healthy, is_custom, latency_ms
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13);`,
      id,
      dto.displayName,
      dto.providerType,
      dto.modelIdentifier,
      endpointUrl || null,
      storedApiKey,
      JSON.stringify(dto.capabilities),
      dto.permittedDataClass,
      dto.hostingRegion,
      status,
      true,
      true,
      0,
    );

    try {
      await this.prisma.auditEvent.create({
        data: {
          actorId,
          actorEmail,
          eventType: AuditEventType.FACT_CREATED,
          entityType: 'AI_MODEL',
          entityId: id,
          description: `Registered custom AI model: ${dto.displayName} (${dto.modelIdentifier} via ${dto.providerType})`,
          newValue: {
            id,
            displayName: dto.displayName,
            providerType: dto.providerType,
            modelIdentifier: dto.modelIdentifier,
            permittedDataClass: dto.permittedDataClass,
            hostingRegion: dto.hostingRegion,
          },
        },
      });
    } catch (e) {
      console.warn('Could not record audit event for model creation:', e);
    }

    if (dto.autoAssignRoutes && status === 'ACTIVE' && endpointUrl) {
      try {
        await this.assignModelToCompatibleRoutes(id, actorId, actorEmail);
      } catch (e) {
        console.warn('Could not auto-assign routes for created model:', e);
      }
    }

    return {
      id,
      displayName: dto.displayName,
      providerType: dto.providerType,
      modelIdentifier: dto.modelIdentifier,
      capabilities: dto.capabilities,
      permittedDataClass: dto.permittedDataClass,
      hostingRegion: dto.hostingRegion,
      status,
      healthy: true,
      endpointUrl,
      apiKeyMasked: maskStoredApiKey(storedApiKey),
      isCustom: true,
      runtimeKind: 'HTTP_ENDPOINT',
    };
  }

  async updateModel(
    id: string,
    dto: UpdateModelDto,
    actorId: string,
    actorEmail?: string
  ): Promise<ModelDefinitionDto> {
    const existing = await this.prisma.$queryRawUnsafe<any[]>(
      'SELECT * FROM custom_ai_models WHERE id = $1',
      id
    );

    if (!existing || existing.length === 0) {
      throw new NotFoundException(`Model with ID ${id} not found in custom registry`);
    }

    const current = existing[0];
    const displayName = dto.displayName ?? current.display_name;
    const providerType = dto.providerType ?? current.provider_type;
    const modelIdentifier = dto.modelIdentifier ?? current.model_identifier;
    const endpointUrl =
      dto.endpointUrl !== undefined ? dto.endpointUrl.trim() || null : current.endpoint_url;
    // M2: blank/undefined preserves the existing encrypted key; only non-empty input re-encrypts.
    const trimmedApiKey = dto.apiKey?.trim();
    const apiKey = !trimmedApiKey ? current.api_key : encryptForStorage(trimmedApiKey);
    const capabilities = dto.capabilities ? JSON.stringify(dto.capabilities) : JSON.stringify(current.capabilities);
    const permittedDataClass = dto.permittedDataClass ?? current.permitted_data_class;
    const hostingRegion = dto.hostingRegion ?? current.hosting_region;
    const status = dto.status ?? current.status;
    const healthy = dto.healthy !== undefined ? dto.healthy : current.healthy;

    // M3: lowering the declared data class must not leave the model wired into a
    // route that it may no longer serve.
    if (permittedDataClass !== current.permitted_data_class) {
      const conflict = await this.findRouteDataClassConflict(id, permittedDataClass);
      if (conflict) {
        throw new BadRequestException(
          `${conflict} Reassign those routes before changing the model's permitted data class.`,
        );
      }
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE custom_ai_models SET
        display_name = $1,
        provider_type = $2,
        model_identifier = $3,
        endpoint_url = $4,
        api_key = $5,
        capabilities = $6,
        permitted_data_class = $7,
        hosting_region = $8,
        status = $9,
        healthy = $10,
        updated_at = NOW()
       WHERE id = $11;`,
      displayName,
      providerType,
      modelIdentifier,
      endpointUrl,
      apiKey,
      capabilities,
      permittedDataClass,
      hostingRegion,
      status,
      healthy,
      id,
    );

    try {
      await this.prisma.auditEvent.create({
        data: {
          actorId,
          actorEmail,
          eventType: AuditEventType.FACT_UPDATED,
          entityType: 'AI_MODEL',
          entityId: id,
          description: `Updated AI model: ${displayName} (Status: ${status})`,
          newValue: { status, healthy, permittedDataClass },
        },
      });
    } catch (e) {
      console.warn('Could not record audit event for model update:', e);
    }

    return {
      id,
      displayName,
      providerType,
      modelIdentifier,
      capabilities: typeof capabilities === 'string' ? JSON.parse(capabilities) : capabilities,
      permittedDataClass,
      hostingRegion,
      status,
      healthy,
      endpointUrl: endpointUrl || undefined,
      apiKeyMasked: maskStoredApiKey(apiKey),
      isCustom: true,
      runtimeKind: 'HTTP_ENDPOINT',
    };
  }

  async deleteModel(
    id: string,
    actorId: string,
    actorEmail?: string
  ): Promise<{ success: boolean; message: string }> {
    const isBuiltIn = getBuiltInEngines().some((m) => m.id === id);
    if (isBuiltIn) {
      throw new BadRequestException('Built-in local engines cannot be deleted.');
    }

    const assignedRoutes = await this.prisma.$queryRawUnsafe<any[]>(
      'SELECT task_name FROM custom_ai_routes WHERE primary_model_id = $1;',
      id
    );
    if (assignedRoutes && assignedRoutes.length > 0) {
      const tasks = assignedRoutes.map((r) => r.task_name).join(', ');
      throw new BadRequestException(`Cannot delete model: it is assigned as primary model for: ${tasks}. Reassign those routes first.`);
    }

    // Clean up from fallbacks
    const allRoutes = await this.prisma.$queryRawUnsafe<any[]>(
      'SELECT id, fallback_model_ids FROM custom_ai_routes;'
    );
    for (const r of allRoutes || []) {
      const fallbacks: string[] = typeof r.fallback_model_ids === 'string'
        ? JSON.parse(r.fallback_model_ids)
        : (r.fallback_model_ids || []);
      if (fallbacks.includes(id)) {
        const updated = fallbacks.filter((f) => f !== id);
        await this.prisma.$executeRawUnsafe(
          'UPDATE custom_ai_routes SET fallback_model_ids = $1 WHERE id = $2;',
          JSON.stringify(updated),
          r.id
        );
      }
    }

    await this.prisma.$executeRawUnsafe(
      'DELETE FROM custom_ai_models WHERE id = $1;',
      id
    );

    try {
      await this.prisma.auditEvent.create({
        data: {
          actorId,
          actorEmail,
          eventType: AuditEventType.DOCUMENT_DELETED,
          entityType: 'AI_MODEL',
          entityId: id,
          description: `Deleted custom AI model: ${id}`,
        },
      });
    } catch (e) {
      console.warn('Could not record audit event for model deletion:', e);
    }

    return {
      success: true,
      message: `Model ${id} successfully removed from registry`,
    };
  }

  async testModelConnection(dto: TestModelConnectionDto): Promise<TestModelConnectionResultDto> {
    const resolved = await this.resolveStoredProbeAuth({
      modelId: dto.modelId,
      endpointUrl: dto.endpointUrl,
      apiKey: dto.apiKey,
      mode: 'probe',
    });
    const storedModel = resolved.storedModel;
    const modelIdentifier = dto.modelIdentifier?.trim() || storedModel?.model_identifier;

    if (!resolved.ok) {
      return this.probeFailure(400, resolved.message, modelIdentifier);
    }

    const endpointUrl = resolved.endpointUrl;
    const apiKey = resolved.apiKey;

    if (!endpointUrl) {
      return {
        success: false,
        latencyMs: 0,
        statusCode: 400,
        message: 'No endpoint URL configured for this model.',
        timestamp: new Date().toISOString(),
      };
    }

    // A model that may not serve the data of a route it is wired into must not be
    // certified healthy: a successful probe is what makes it selectable again.
    if (storedModel) {
      const conflict = await this.findRouteDataClassConflict(
        storedModel.id,
        storedModel.permitted_data_class,
      );
      if (conflict) return this.probeFailure(400, conflict, modelIdentifier);
    }

    const startTime = Date.now();

    // SSRF gate: validate DNS/IP policy and reconstruct canonical probe URLs
    // exclusively from allowlisted origins and known model-probe paths.
    const probeTarget = await resolveAllowedProbeTargets(endpointUrl);
    if (!probeTarget.allowed) {
      return this.probeFailure(
        400,
        `Endpoint blocked by the outbound URL policy: ${probeTarget.reason}.`,
        modelIdentifier,
      );
    }
    const { probeUrl, chatUrl, isAnthropic } = probeTarget;

    try {
      const headers = buildProbeHeaders(apiKey, isAnthropic);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);

      const response = await fetch(probeUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        // Redirects are a policy escape hatch (a 302 can point at 169.254.169.254).
        redirect: 'manual',
      }).finally(() => clearTimeout(timeoutId));

      const latencyMs = Date.now() - startTime;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location') ?? 'an unstated location';
        return this.probeFailure(
          response.status,
          `Endpoint answered with a redirect (HTTP ${response.status} to ${location}); the probe does not follow redirects. Point the model at its final URL.`,
          modelIdentifier,
        );
      }
      const isOk = response.ok;
      let message = '';
      let sampleResponse = '';

      if (isOk) {
        message = `Connection verified successfully (${response.status} ${response.statusText})`;
        try {
          const json = (await response.json()) as { data?: Array<{ id?: string }> };
          sampleResponse = JSON.stringify(json).substring(0, 200);
          if (Array.isArray(json?.data)) {
            const loadedIds = json.data
              .map((entry) => (typeof entry?.id === 'string' ? entry.id : null))
              .filter((id): id is string => Boolean(id));
            if (loadedIds.length === 0) {
              message = `Server is online (${response.status}), but no model is loaded yet — load a model in LM Studio or run Setup Wizard.`;
            } else if (modelIdentifier && !loadedIds.includes(modelIdentifier)) {
              message = `Server online (${response.status}) — loaded models: ${loadedIds.slice(0, 5).join(', ')} (configured ID "${modelIdentifier}" is not loaded yet).`;
            } else {
              message = `Connection verified (${response.status}) — loaded models: ${loadedIds.slice(0, 5).join(', ')}.`;
            }
          }
        } catch {
          sampleResponse = 'OK';
        }
      } else if (response.status === 401 || response.status === 403) {
        message = `Endpoint reached, but authorization failed (${response.status} ${response.statusText}). Check API key.`;
      } else if (response.status === 404 && chatUrl) {
        try {
          const pingResponse = await fetch(chatUrl, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: modelIdentifier || 'gpt-3.5-turbo',
              messages: [{ role: 'user', content: 'ping' }],
              max_tokens: 1,
            }),
            signal: AbortSignal.timeout(5000),
            redirect: 'manual',
          });
          const pingLatency = Date.now() - startTime;
          const pingRedirected = pingResponse.status >= 300 && pingResponse.status < 400;
          if (!pingRedirected && (pingResponse.ok || pingResponse.status === 400 || pingResponse.status === 401)) {
            return {
              success: pingResponse.ok,
              latencyMs: pingLatency,
              statusCode: pingResponse.status,
              message: pingResponse.ok
                ? `Connection verified successfully via chat completions (${pingResponse.status})`
                : `Endpoint reachable (${pingResponse.status} ${pingResponse.statusText})`,
              resolvedModel: modelIdentifier,
              timestamp: new Date().toISOString(),
            };
          }
        } catch {
          // ignore chat probe error and fall through
        }
        message = `Endpoint reached but returned HTTP 404. Verify base path URL.`;
      } else {
        message = `Server returned HTTP ${response.status} (${response.statusText})`;
      }

      if (dto.modelId) {
        await this.prisma.$executeRawUnsafe(
          `UPDATE custom_ai_models SET healthy = $1, latency_ms = $2, last_tested_at = NOW(), updated_at = NOW() WHERE id = $3;`,
          isOk,
          latencyMs,
          dto.modelId
        ).catch(() => {});
      }

      return {
        success: isOk,
        latencyMs,
        statusCode: response.status,
        message,
        sampleResponse,
        resolvedModel: modelIdentifier,
        timestamp: new Date().toISOString(),
      };
    } catch (err: any) {
      const latencyMs = Date.now() - startTime;
      let errMsg = err.message || 'Connection failed';
      if (err.name === 'AbortError') {
        errMsg = 'Connection timed out after 6000ms';
      } else if (err.cause?.code === 'ECONNREFUSED') {
        errMsg = 'Connection refused. Host is unreachable or offline.';
      } else if (err.cause?.code === 'ENOTFOUND') {
        errMsg = 'Host not found. Check endpoint domain name.';
      }

      if (dto.modelId) {
        await this.prisma.$executeRawUnsafe(
          `UPDATE custom_ai_models SET healthy = false, latency_ms = $1, last_tested_at = NOW(), updated_at = NOW() WHERE id = $2;`,
          latencyMs,
          dto.modelId
        ).catch(() => {});
      }

      return {
        success: false,
        latencyMs,
        statusCode: 504,
        message: errMsg,
        resolvedModel: modelIdentifier,
        timestamp: new Date().toISOString(),
      };
    }
  }

  private async resolveStoredProbeAuth(params: {
    readonly modelId?: string;
    readonly endpointUrl?: string;
    readonly apiKey?: string;
    readonly mode: 'probe' | 'discover';
  }): Promise<
    | {
        readonly ok: true;
        readonly endpointUrl?: string;
        readonly apiKey?: string;
        readonly storedModel?: any;
      }
    | { readonly ok: false; readonly message: string; readonly storedModel?: any }
  > {
    let endpointUrl = params.endpointUrl?.trim();
    let apiKey = params.apiKey?.trim();
    let storedModel: any | undefined;

    if (params.modelId) {
      const rows = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT * FROM custom_ai_models WHERE id = $1;',
        params.modelId,
      );
      if (rows && rows.length > 0) {
        storedModel = rows[0];
        if (endpointUrl && storedModel.endpoint_url) {
          let requestedOrigin: string | null = null;
          let storedOrigin: string | null = null;
          try {
            requestedOrigin = new URL(endpointUrl).origin.toLowerCase();
            storedOrigin = new URL(storedModel.endpoint_url).origin.toLowerCase();
          } catch {
            // Fall through to URL policy validation below.
          }
          if (
            requestedOrigin &&
            storedOrigin &&
            requestedOrigin !== storedOrigin &&
            !apiKey &&
            storedModel.api_key
          ) {
            return {
              ok: false,
              storedModel,
              message:
                params.mode === 'discover'
                  ? 'Cannot override endpoint URL to a different origin when discovering models with a stored credential.'
                  : 'Cannot override endpoint URL to a different origin when probing a stored model credential.',
            };
          }
        }
        endpointUrl = endpointUrl || storedModel.endpoint_url;
        // The stored key is a v1: envelope; decrypt it only here, where it is
        // about to be sent, and never fall back to "no credential".
        if (!apiKey && storedModel.api_key) {
          const decrypted = decryptModelApiKey(storedModel.api_key);
          if (decrypted === null) {
            const action = params.mode === 'discover' ? 'discover models' : 'probe';
            return {
              ok: false,
              storedModel,
              message: `The stored API key for model ${storedModel.id} cannot be decrypted: ${MODEL_KEY_ENCRYPTION_ENV} is missing or does not match. Re-save the key, then ${action} again.`,
            };
          }
          apiKey = decrypted;
        }
      }
    }

    return { ok: true, endpointUrl, apiKey, storedModel };
  }

  async discoverEndpointModels(dto: DiscoverModelsDto): Promise<DiscoverModelsResultDto> {
    const resolved = await this.resolveStoredProbeAuth({
      modelId: dto.modelId,
      endpointUrl: dto.endpointUrl,
      apiKey: dto.apiKey,
      mode: 'discover',
    });
    if (!resolved.ok) {
      return {
        success: false,
        latencyMs: 0,
        models: [],
        message: resolved.message,
      };
    }

    const endpointUrl = resolved.endpointUrl ?? '';
    if (!endpointUrl) {
      return {
        success: false,
        latencyMs: 0,
        models: [],
        message: 'No endpoint URL configured for this model.',
      };
    }

    const probeTarget = await resolveAllowedProbeTargets(endpointUrl);
    if (!probeTarget.allowed) {
      return {
        success: false,
        latencyMs: 0,
        models: [],
        message: `Endpoint blocked by the outbound URL policy: ${probeTarget.reason}.`,
      };
    }

    const startTime = Date.now();
    const headers = buildProbeHeaders(resolved.apiKey, probeTarget.isAnthropic);

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);

      const response = await fetch(probeTarget.probeUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      }).finally(() => clearTimeout(timeoutId));

      const latencyMs = Date.now() - startTime;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location') ?? 'an unstated location';
        return {
          success: false,
          latencyMs,
          models: [],
          message: `Endpoint answered with a redirect (HTTP ${response.status} to ${location}); discovery does not follow redirects.`,
        };
      }

      if (!response.ok) {
        const message =
          response.status === 401 || response.status === 403
            ? `Endpoint reached, but authorization failed (HTTP ${response.status}). Check API key.`
            : `Server returned HTTP ${response.status} (${response.statusText})`;
        return {
          success: false,
          latencyMs,
          models: [],
          message,
        };
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return {
          success: false,
          latencyMs,
          models: [],
          message: 'Endpoint responded with invalid JSON.',
        };
      }

      const discovered: DiscoveredModelEntry[] = extractDiscoveredModelIds(payload).map((id) => ({
        id,
        supportsVisionHint: VISION_HINT_PATTERN.test(id),
      }));

      const message =
        discovered.length === 0
          ? 'Server is online, but no models are currently loaded. Load a model in LM Studio or check provider permissions.'
          : `Discovered ${discovered.length} ${discovered.length === 1 ? 'model' : 'models'} in ${latencyMs}ms.`;

      return {
        success: true,
        latencyMs,
        models: discovered,
        message,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - startTime;
      let errMsg = err?.message || 'Model discovery failed';
      if (err?.name === 'AbortError') {
        errMsg = 'Connection timed out after 6000ms';
      } else if (err?.cause?.code === 'ECONNREFUSED') {
        errMsg = 'Connection refused. Host is unreachable or offline.';
      } else if (err?.cause?.code === 'ENOTFOUND') {
        errMsg = 'Host not found. Check endpoint domain name.';
      }
      return {
        success: false,
        latencyMs,
        models: [],
        message: errMsg,
      };
    }
  }

  async assignModelToCompatibleRoutes(
    modelId: string,
    actorId: string,
    actorEmail?: string,
  ): Promise<AssignModelRoutesResultDto> {
    const models = await this.getModels();
    const model = models.find((m) => m.id === modelId);
    if (!model) {
      throw new NotFoundException(`Model ${modelId} not found`);
    }
    if (model.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Model ${modelId} must be ACTIVE before assigning to task routes (current status: ${model.status}).`,
      );
    }
    if (!model.endpointUrl) {
      throw new BadRequestException(`Model ${modelId} has no configured endpoint URL.`);
    }

    const routes = await this.getModelRoutes();
    const updatedTasks: string[] = [];
    const skippedTasks: Array<{ taskName: string; reason: string }> = [];
    const hasText = model.capabilities.includes('TEXT');
    const hasVision = model.capabilities.includes('VISION');

    for (const route of routes) {
      const isVisionTask = VISION_REQUIRED_TASKS.has(route.taskName);
      if (isVisionTask) {
        if (!hasVision) {
          skippedTasks.push({ taskName: route.taskName, reason: 'Requires VISION capability' });
          continue;
        }
      } else if (route.taskName === 'return.missing_information') {
        if (!hasText) {
          skippedTasks.push({ taskName: route.taskName, reason: 'Requires TEXT capability' });
          continue;
        }
      } else if (!hasText && !hasVision) {
        skippedTasks.push({ taskName: route.taskName, reason: 'Requires TEXT or VISION capability' });
        continue;
      }

      const violation = routeDataClassViolation(
        { taskName: route.taskName, maxDataClass: route.maxDataClass },
        { modelId: model.id, permittedDataClass: model.permittedDataClass, role: 'primary' },
      );
      if (violation) {
        skippedTasks.push({ taskName: route.taskName, reason: violation });
        continue;
      }

      const fallbackModelIds = isVisionTask ? [BUILTIN_TESSERACT_OCR_ID] : [BUILTIN_RULE_PARSER_ID];
      const timeoutMs = model.providerType === 'LOCAL' ? Math.max(route.timeoutMs, 90_000) : route.timeoutMs;

      await this.prisma.$executeRawUnsafe(
        `UPDATE custom_ai_routes SET primary_model_id = $1, fallback_model_ids = $2::jsonb, timeout_ms = $3, updated_at = NOW() WHERE id = $4;`,
        model.id,
        JSON.stringify(fallbackModelIds),
        timeoutMs,
        route.id,
      );

      try {
        await this.prisma.auditEvent.create({
          data: {
            actorId,
            actorEmail,
            eventType: AuditEventType.FACT_UPDATED,
            entityType: 'AI_ROUTE',
            entityId: route.id,
            description: `Auto-assigned AI route ${route.taskName}: Primary -> ${model.id}, Fallbacks -> ${fallbackModelIds.join(', ')}`,
            newValue: {
              taskName: route.taskName,
              primaryModelId: model.id,
              fallbackModelIds,
              timeoutMs,
            },
          },
        });
      } catch (e) {
        console.warn('Could not record audit event for route auto-assignment:', e);
      }

      updatedTasks.push(route.taskName);
    }

    return {
      modelId: model.id,
      updatedTasks,
      skippedTasks,
    };
  }

  private probeFailure(
    statusCode: number,
    message: string,
    modelIdentifier?: string,
  ): TestModelConnectionResultDto {
    return {
      success: false,
      latencyMs: 0,
      statusCode,
      message,
      resolvedModel: modelIdentifier,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * M3: a model may only be probed — and thereby certified healthy, i.e. made
   * selectable — while every route it is wired into accepts its declared data
   * class.
   */
  private async findRouteDataClassConflict(
    modelId: string,
    permittedDataClass: string,
  ): Promise<string | null> {
    for (const route of await this.getModelRoutes()) {
      const role: RouteModelRole | null = route.primaryModelId === modelId
        ? 'primary'
        : route.fallbackModelIds.includes(modelId) ? 'fallback' : null;
      if (!role) continue;
      const violation = routeDataClassViolation(
        { taskName: route.taskName, maxDataClass: route.maxDataClass },
        { modelId, permittedDataClass, role },
      );
      if (violation) return violation;
    }
    return null;
  }

  async getModelRoutes(): Promise<readonly ModelRouteDto[]> {
    try {
      const routeRows = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT * FROM custom_ai_routes ORDER BY task_name ASC;'
      );

      if (!routeRows || routeRows.length === 0) {
        return DEFAULT_ROUTES;
      }

      return routeRows.map((r) => ({
        id: r.id,
        taskName: r.task_name,
        primaryModelId: r.primary_model_id,
        fallbackModelIds: typeof r.fallback_model_ids === 'string' ? JSON.parse(r.fallback_model_ids) : (r.fallback_model_ids || []),
        promptVersion: r.prompt_version,
        outputSchemaVersion: r.output_schema_version,
        timeoutMs: Number(r.timeout_ms),
        maxDataClass: r.max_data_class,
        activeRolloutPercentage: Number(r.active_rollout_percentage),
      }));
    } catch (err) {
      console.warn('Error reading custom_ai_routes, returning default routes:', err);
      return DEFAULT_ROUTES;
    }
  }

  async updateModelRoute(
    routeIdOrTask: string,
    dto: UpdateModelRouteDto,
    actorId: string,
    actorEmail?: string
  ): Promise<ModelRouteDto> {
    const routes = await this.prisma.$queryRawUnsafe<any[]>(
      'SELECT * FROM custom_ai_routes WHERE id = $1 OR task_name = $1;',
      routeIdOrTask
    );

    if (!routes || routes.length === 0) {
      throw new NotFoundException(`Model route ${routeIdOrTask} not found`);
    }

    const existing = routes[0];
    const primaryModelId = dto.primaryModelId;
    const fallbackIds = dto.fallbackModelIds || [];
    const fallbackModelIds = JSON.stringify(fallbackIds);
    const promptVersion = dto.promptVersion ?? existing.prompt_version;
    const outputSchemaVersion = dto.outputSchemaVersion ?? existing.output_schema_version;
    const timeoutMs = dto.timeoutMs ?? existing.timeout_ms;
    const maxDataClass = dto.maxDataClass ?? existing.max_data_class;
    const activeRolloutPercentage = dto.activeRolloutPercentage ?? existing.active_rollout_percentage;

    // M3: the declared data classes are enforced here, where a route is written.
    // A route that requires CUSTOMER_DOCUMENT may only be served by a model that
    // permits it, and no PUBLIC/SYNTHETIC model may ever be wired into a route
    // that carries customer data.
    const models = await this.getModels();
    const modelsById = new Map(models.map((model) => [model.id, model] as const));
    const primaryModel = modelsById.get(primaryModelId);
    if (!primaryModel) {
      throw new BadRequestException(
        `Unknown model ${primaryModelId}: register the model before assigning it to a route.`,
      );
    }
    const fallbackRefs: RouteModelRef[] = [];
    for (const fallbackId of fallbackIds) {
      const fallback = modelsById.get(fallbackId);
      if (!fallback) {
        throw new BadRequestException(
          `Unknown fallback model ${fallbackId}: register the model before assigning it to a route.`,
        );
      }
      fallbackRefs.push({
        modelId: fallbackId,
        permittedDataClass: fallback.permittedDataClass,
        role: 'fallback',
      });
    }
    const violations = routeAssignmentViolations(
      { taskName: existing.task_name, maxDataClass },
      { modelId: primaryModelId, permittedDataClass: primaryModel.permittedDataClass, role: 'primary' },
      fallbackRefs,
    );
    if (violations.length > 0) {
      throw new BadRequestException(violations.join(' '));
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE custom_ai_routes SET
        primary_model_id = $1,
        fallback_model_ids = $2,
        prompt_version = $3,
        output_schema_version = $4,
        timeout_ms = $5,
        max_data_class = $6,
        active_rollout_percentage = $7,
        updated_at = NOW()
       WHERE id = $8;`,
      primaryModelId,
      fallbackModelIds,
      promptVersion,
      outputSchemaVersion,
      timeoutMs,
      maxDataClass,
      activeRolloutPercentage,
      existing.id
    );

    try {
      await this.prisma.auditEvent.create({
        data: {
          actorId,
          actorEmail,
          eventType: AuditEventType.FACT_UPDATED,
          entityType: 'AI_ROUTE',
          entityId: existing.id,
          description: `Updated AI route ${existing.task_name}: Primary -> ${primaryModelId}, Fallbacks -> ${fallbackIds.join(', ') || 'None'} (${activeRolloutPercentage}% rollout)`,
          newValue: {
            taskName: existing.task_name,
            primaryModelId,
            fallbackModelIds: fallbackIds,
            activeRolloutPercentage,
          },
        },
      });
    } catch (e) {
      console.warn('Could not record audit event for route update:', e);
    }

    return {
      id: existing.id,
      taskName: existing.task_name,
      primaryModelId,
      fallbackModelIds: fallbackIds,
      promptVersion,
      outputSchemaVersion,
      timeoutMs,
      maxDataClass,
      activeRolloutPercentage,
    };
  }

  async getEvaluations(): Promise<readonly EvaluationRunDto[]> {
    try {
      const rows = await this.prisma.$queryRawUnsafe<any[]>(
        'SELECT * FROM ai_evaluation_runs ORDER BY created_at DESC LIMIT 50;',
      );
      if (!Array.isArray(rows) || rows.length === 0) {
        return [];
      }

      return rows.map((row) => {
        const parsedDate =
          row.created_at instanceof Date
            ? row.created_at
            : new Date(row.created_at ?? Date.now());
        const createdAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

        let details: Record<string, unknown> | undefined;
        if (row.details_json) {
          if (typeof row.details_json === 'string') {
            try {
              details = JSON.parse(row.details_json) as Record<string, unknown>;
            } catch {
              details = undefined;
            }
          } else if (typeof row.details_json === 'object') {
            details = row.details_json as Record<string, unknown>;
          }
        }
        const modelDisplayName =
          typeof details?.modelDisplayName === 'string' ? details.modelDisplayName : undefined;

        return {
          id: String(row.id),
          modelId: String(row.model_id),
          ...(modelDisplayName ? { modelDisplayName } : {}),
          datasetName: String(row.dataset_name),
          totalExamples: Number(row.total_examples),
          exactMatchRate: Number(row.exact_match_rate),
          schemaValidRate: Number(row.schema_valid_rate),
          hallucinationRate: Number(row.hallucination_rate),
          avgLatencyMs: Number(row.avg_latency_ms),
          evaluationDate: createdAt.toISOString().slice(0, 10),
          passedThreshold: Boolean(row.passed_threshold),
        };
      });
    } catch (err) {
      console.warn('Error reading ai_evaluation_runs, returning empty evaluation list:', err);
      return [];
    }
  }

  async getAdminAudit(limit = 50, offset = 0): Promise<readonly AuditEventDto[]> {
    const events = await this.prisma.auditEvent.findMany({
      take: limit,
      skip: offset,
      orderBy: { createdAt: 'desc' },
    });

    return events.map((e) => ({
      id: e.id,
      householdId: e.householdId || undefined,
      workspaceId: e.workspaceId || undefined,
      actorId: e.actorId || undefined,
      actorEmail: e.actorEmail || undefined,
      eventType: e.eventType as unknown as AuditEventType,
      entityType: e.entityType,
      entityId: e.entityId,
      description: e.description,
      ipAddress: e.ipAddress || undefined,
      createdAt: e.createdAt.toISOString(),
    }));
  }
}
