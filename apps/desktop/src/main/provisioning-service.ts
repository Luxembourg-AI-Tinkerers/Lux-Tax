import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  bootstrapSeedSchema,
  type BootstrapSeedPayload,
  type SetupAccountPreset,
} from '@luxtax/validation';
import {
  buildDesktopEnv,
  buildPostgresUrl,
  generateSecretHex,
  readDesktopEnvFile,
  readInstallChoices,
  readSetupState,
  writeDesktopEnvFile,
  writeSetupState,
  type DesktopSetupState,
  type StoredAccountSummary,
} from './config-store';
import {
  ensureDesktopDirectories,
  isTesseractBundled,
  restrictDirectoryAcl,
  type DesktopPaths,
} from './paths';
import {
  allocateDesktopPorts,
  type AllocateDesktopPortsOptions,
  type AllocatedDesktopPorts,
} from './port-allocator';
import {
  ensureDatabase,
  initializeCluster,
  isClusterInitialized,
  readRunningClusterPort,
  startCluster,
  stopCluster,
} from './postgres-manager';
import {
  setupLmStudioIntegration,
  type LmStudioProfileId,
  type LmStudioSetupOutcome,
  type LmStudioSetupRequest,
} from './lmstudio-manager';
import {
  DesktopServiceSupervisor,
  runNodeScriptWithStdinJson,
  type RunningServiceUrls,
} from './service-supervisor';

export type ProvisioningStepId =
  | 'directories'
  | 'secrets'
  | 'postgres'
  | 'migrations'
  | 'lmstudio'
  | 'seed'
  | 'config'
  | 'launch';

export interface ProvisioningProgressEvent {
  readonly stepId: ProvisioningStepId;
  readonly status: 'running' | 'done' | 'skipped' | 'warning' | 'error';
  readonly message: string;
  readonly percent?: number;
}

export interface SetupWizardSubmission {
  readonly preset: SetupAccountPreset;
  readonly primaryUser: BootstrapSeedPayload['primaryUser'];
  readonly secondaryUser?: BootstrapSeedPayload['secondaryUser'];
  readonly household: BootstrapSeedPayload['household'];
  readonly includeDemoData: boolean;
  readonly enableOcr: boolean;
  readonly enableLanAccess?: boolean;
  readonly lmStudio: LmStudioSetupRequest;
}

export interface SeedResultSummary {
  readonly preset: SetupAccountPreset;
  readonly accounts: readonly {
    readonly id: string;
    readonly email: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly isAdmin: boolean;
    readonly householdRole: 'PRIMARY_FILER' | 'CO_FILER';
    readonly householdId: string;
  }[];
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

export interface ProvisioningOutcome {
  readonly seedResult: SeedResultSummary;
  readonly urls: RunningServiceUrls;
  readonly setupState: DesktopSetupState;
  readonly lmStudioWarning: string | null;
}

export interface ExistingInstallationInfo {
  readonly detected: true;
  readonly previousVersion: string;
  readonly completedAt: string;
  readonly updatedAt: string | null;
  readonly preset: SetupAccountPreset;
  readonly ocrEnabled: boolean;
  readonly lanAccessEnabled: boolean;
  readonly lmStudioEnabled: boolean;
  readonly lmStudioPort: number;
  readonly lmStudioAutoStart: boolean;
  readonly lmStudioVisionModelKey: string | null;
  readonly lmStudioTextModelKey: string | null;
  readonly adminEmails: readonly string[];
  readonly accountsSummary: readonly StoredAccountSummary[];
}

export interface UpgradeSubmission {
  readonly enableOcr: boolean;
  readonly enableLanAccess?: boolean;
  readonly lmStudio: LmStudioSetupRequest;
}

export interface UpgradeOutcome {
  readonly previousVersion: string;
  readonly newVersion: string;
  readonly migrationsApplied: number;
  readonly migrationsTotal: number;
  readonly preservedAdminEmails: readonly string[];
  readonly accountsSummary: readonly StoredAccountSummary[];
  readonly urls: RunningServiceUrls;
  readonly setupState: DesktopSetupState;
  readonly lmStudioWarning: string | null;
}

export interface ProvisioningDeps {
  readonly restrictAcl: (dirPath: string) => Promise<void>;
  readonly allocatePorts: (preferred?: AllocateDesktopPortsOptions) => Promise<AllocatedDesktopPorts>;
  readonly stopPostgres: (params: {
    readonly pgBinDir: string;
    readonly pgDataDir: string;
  }) => Promise<void>;
  readonly initPostgres: (params: {
    readonly pgBinDir: string;
    readonly pgDataDir: string;
    readonly superuser: string;
    readonly password: string;
    readonly port: number;
  }) => Promise<void>;
  readonly startPostgres: (params: {
    readonly pgBinDir: string;
    readonly pgDataDir: string;
    readonly port: number;
    readonly logFile: string;
  }) => Promise<void>;
  readonly ensureDatabase: (params: {
    readonly pgBinDir: string;
    readonly port: number;
    readonly superuser: string;
    readonly password: string;
    readonly dbName: string;
  }) => Promise<void>;
  readonly runMigrations: (params: {
    readonly apiDir: string;
    readonly migrationsDir: string;
    readonly migrationDatabaseUrl: string;
    readonly appDbUser: string;
    readonly appDbPassword: string;
    readonly dbName: string;
  }) => Promise<{ readonly applied: readonly string[]; readonly skipped: readonly string[]; readonly total: number }>;
  readonly setupLmStudio: (
    request: LmStudioSetupRequest,
    onProgress: (message: string, percent?: number) => void,
  ) => Promise<LmStudioSetupOutcome>;
  readonly runSeed: (
    payload: BootstrapSeedPayload,
    params: { readonly apiDir: string; readonly databaseUrl: string },
  ) => Promise<SeedResultSummary>;
  readonly syncAiRoutes?: (params: {
    readonly apiDir: string;
    readonly databaseUrl: string;
    readonly lmStudio?: BootstrapSeedPayload['lmStudio'];
  }) => Promise<{ readonly lmStudioConfigured: boolean }>;
  readonly startServices: (
    paths: DesktopPaths,
    envVars: Readonly<Record<string, string>>,
  ) => Promise<RunningServiceUrls>;
}

const DB_NAME = 'luxtax';
const ADMIN_DB_USER = 'luxtax_admin';
const APP_DB_USER = 'luxtax_app';

export function createDefaultProvisioningDeps(
  supervisor: DesktopServiceSupervisor,
): ProvisioningDeps {
  return {
    restrictAcl: restrictDirectoryAcl,
    allocatePorts: (preferred) => allocateDesktopPorts(preferred),
    stopPostgres: (params) => stopCluster(params),
    initPostgres: (params) => initializeCluster(params),
    startPostgres: (params) => startCluster(params),
    ensureDatabase: (params) => ensureDatabase(params),
    runMigrations: async (params) =>
      runNodeScriptWithStdinJson({
        scriptPath: path.join(params.apiDir, 'dist', 'src', 'prisma', 'migrate-cli.js'),
        cwd: params.apiDir,
        env: {},
        stdinPayload: {
          databaseUrl: params.migrationDatabaseUrl,
          migrationsDir: params.migrationsDir,
          appRole: {
            roleName: params.appDbUser,
            password: params.appDbPassword,
            databaseName: params.dbName,
          },
        },
        timeoutMs: 120_000,
      }),
    setupLmStudio: (request, onProgress) => setupLmStudioIntegration(request, onProgress),
    runSeed: async (payload, params) =>
      runNodeScriptWithStdinJson({
        scriptPath: path.join(params.apiDir, 'dist', 'src', 'prisma', 'seed-cli.js'),
        cwd: params.apiDir,
        env: {},
        stdinPayload: {
          databaseUrl: params.databaseUrl,
          seed: payload,
        },
        timeoutMs: 120_000,
      }),
    syncAiRoutes: async (params) =>
      runNodeScriptWithStdinJson({
        scriptPath: path.join(params.apiDir, 'dist', 'src', 'prisma', 'seed-cli.js'),
        cwd: params.apiDir,
        env: {},
        stdinPayload: {
          mode: 'ai-routes-only',
          databaseUrl: params.databaseUrl,
          lmStudio: params.lmStudio,
        },
        timeoutMs: 120_000,
      }),
    startServices: (paths, envVars) => supervisor.restart(paths, envVars),
  };
}

export function detectExistingInstallation(paths: DesktopPaths): ExistingInstallationInfo | null {
  const setupState = readSetupState(paths.setupStatePath);
  const storedEnv = readDesktopEnvFile(paths.desktopEnvPath);
  if (!setupState || !storedEnv || !isClusterInitialized(paths.pgDataDir)) {
    return null;
  }

  const adminEmails = (storedEnv.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  return {
    detected: true,
    previousVersion: setupState.appVersion,
    completedAt: setupState.completedAt,
    updatedAt: setupState.updatedAt ?? null,
    preset: setupState.preset,
    ocrEnabled: setupState.ocrEnabled,
    lanAccessEnabled:
      typeof setupState.lanAccessEnabled === 'boolean'
        ? setupState.lanAccessEnabled
        : storedEnv.LUXTAX_LAN_ACCESS === 'true',
    lmStudioEnabled: setupState.lmStudioEnabled,
    lmStudioPort: setupState.lmStudioPort,
    lmStudioAutoStart: setupState.lmStudioAutoStart,
    lmStudioVisionModelKey: setupState.lmStudioVisionModelKey ?? null,
    lmStudioTextModelKey: setupState.lmStudioTextModelKey ?? null,
    adminEmails,
    accountsSummary: setupState.accountsSummary ?? [],
  };
}

function mergeAccountsSummary(
  existing: readonly StoredAccountSummary[] | undefined,
  added: readonly SeedResultSummary['accounts'][number][],
): readonly StoredAccountSummary[] {
  const byEmail = new Map<string, StoredAccountSummary>();
  for (const acc of existing ?? []) {
    byEmail.set(acc.email.toLowerCase(), acc);
  }
  for (const acc of added) {
    byEmail.set(acc.email.toLowerCase(), {
      email: acc.email,
      firstName: acc.firstName,
      lastName: acc.lastName,
      isAdmin: acc.isAdmin,
    });
  }
  return [...byEmail.values()];
}

function extractPasswordFromUrl(urlString: string | undefined): string | null {
  if (!urlString) return null;
  try {
    const parsed = new URL(urlString);
    return parsed.password ? decodeURIComponent(parsed.password) : null;
  } catch {
    return null;
  }
}

export async function runInitialProvisioning(
  paths: DesktopPaths,
  submission: SetupWizardSubmission,
  appVersion: string,
  emit: (event: ProvisioningProgressEvent) => void,
  deps: ProvisioningDeps,
): Promise<ProvisioningOutcome> {
  // Validate account payload upfront before touching disk or PostgreSQL.
  bootstrapSeedSchema.parse({
    preset: submission.preset,
    primaryUser: submission.primaryUser,
    secondaryUser: submission.secondaryUser,
    household: submission.household,
    includeDemoData: submission.includeDemoData,
  });

  emit({ stepId: 'directories', status: 'running', message: 'Creating protected local data directories...' });
  ensureDesktopDirectories(paths);
  await deps.restrictAcl(paths.configDir);
  emit({ stepId: 'directories', status: 'done', message: 'Local data folders ready.' });

  emit({ stepId: 'secrets', status: 'running', message: 'Generating per-install cryptographic keys...' });
  const existingEnv = readDesktopEnvFile(paths.desktopEnvPath);
  const existingSetup = readSetupState(paths.setupStatePath);

  // If a prior first-run setup failed after `initdb` before saving credentials
  // (e.g. upgrading from an interrupted pre-v0.2.4 setup), pgdata holds an
  // unrecoverable random superuser password and zero user data. Reset it safely
  // ONLY when neither `desktop.env` nor `setup-state.json` exists.
  if (!existingEnv && !existingSetup && isClusterInitialized(paths.pgDataDir)) {
    await deps.stopPostgres({ pgBinDir: paths.postgresBinDir, pgDataDir: paths.pgDataDir }).catch(() => {});
    fs.rmSync(paths.pgDataDir, { recursive: true, force: true });
  }

  const adminDbPassword =
    extractPasswordFromUrl(existingEnv?.MIGRATION_DATABASE_URL) ?? generateSecretHex(24);
  const appDbPassword =
    extractPasswordFromUrl(existingEnv?.DATABASE_URL) ?? generateSecretHex(24);
  const jwtAccessSecret = existingEnv?.JWT_ACCESS_SECRET || generateSecretHex(32);
  const modelKeyEncryptionKey = existingEnv?.MODEL_KEY_ENCRYPTION_KEY || generateSecretHex(32);

  const runningPgPort = readRunningClusterPort(paths.pgDataDir);
  const ports = await deps.allocatePorts({
    pgPort: runningPgPort ?? undefined,
    reusePgPort: runningPgPort ?? undefined,
    lanAccessEnabled: submission.enableLanAccess ?? true,
  });

  // Persist DB credentials and cryptographic secrets BEFORE `initdb` so any retry
  // after a mid-setup failure reuses the exact same cluster passwords.
  const ocrBundled = isTesseractBundled(paths);
  const ocrEnabled = submission.enableOcr && ocrBundled;
  const bootstrapEnvMap = buildDesktopEnv({
    apiPort: ports.apiPort,
    webPort: ports.webPort,
    webInternalPort: ports.webInternalPort,
    pgPort: ports.pgPort,
    lanAccessEnabled: submission.enableLanAccess ?? true,
    dbName: DB_NAME,
    adminDbUser: ADMIN_DB_USER,
    adminDbPassword,
    appDbUser: APP_DB_USER,
    appDbPassword,
    jwtAccessSecret,
    modelKeyEncryptionKey,
    adminEmails: existingEnv?.ADMIN_EMAILS
      ? existingEnv.ADMIN_EMAILS.split(',').map((e) => e.trim()).filter(Boolean)
      : [],
    uploadDir: paths.uploadsDir,
    tmpDir: paths.tmpDir,
    tesseractPath: ocrEnabled ? paths.tesseractExePath : null,
    tessdataDir: ocrEnabled ? paths.tessdataDir : null,
    lmStudio: { enabled: false, port: submission.lmStudio.port, autoStart: false },
  });
  writeDesktopEnvFile(paths.desktopEnvPath, bootstrapEnvMap);

  emit({
    stepId: 'secrets',
    status: 'done',
    message: `Allocated private loopback ports (DB ${ports.pgPort}, API ${ports.apiPort}, Web ${ports.webPort}).`,
  });

  emit({ stepId: 'postgres', status: 'running', message: 'Initializing embedded PostgreSQL database...' });
  await deps.initPostgres({
    pgBinDir: paths.postgresBinDir,
    pgDataDir: paths.pgDataDir,
    superuser: ADMIN_DB_USER,
    password: adminDbPassword,
    port: ports.pgPort,
  });
  await deps.restrictAcl(paths.pgDataDir);
  await deps.startPostgres({
    pgBinDir: paths.postgresBinDir,
    pgDataDir: paths.pgDataDir,
    port: ports.pgPort,
    logFile: path.join(paths.logsDir, 'postgres.log'),
  });
  await deps.ensureDatabase({
    pgBinDir: paths.postgresBinDir,
    port: ports.pgPort,
    superuser: ADMIN_DB_USER,
    password: adminDbPassword,
    dbName: DB_NAME,
  });
  emit({ stepId: 'postgres', status: 'done', message: `Embedded PostgreSQL running on 127.0.0.1:${ports.pgPort}.` });

  const migrationDatabaseUrl = buildPostgresUrl({
    user: ADMIN_DB_USER,
    password: adminDbPassword,
    port: ports.pgPort,
    dbName: DB_NAME,
  });
  const appDatabaseUrl = buildPostgresUrl({
    user: APP_DB_USER,
    password: appDbPassword,
    port: ports.pgPort,
    dbName: DB_NAME,
  });

  emit({ stepId: 'migrations', status: 'running', message: 'Applying Lux-Tax database schema migrations...' });
  const migrationResult = await deps.runMigrations({
    apiDir: paths.apiDir,
    migrationsDir: paths.migrationsDir,
    migrationDatabaseUrl,
    appDbUser: APP_DB_USER,
    appDbPassword,
    dbName: DB_NAME,
  });
  emit({
    stepId: 'migrations',
    status: 'done',
    message: `Database schema ready (${migrationResult.applied.length} applied, ${migrationResult.skipped.length} already current).`,
  });

  let lmStudioOutcome: LmStudioSetupOutcome | null = null;
  let lmStudioWarning: string | null = null;

  if (submission.lmStudio.enabled) {
    emit({ stepId: 'lmstudio', status: 'running', message: 'Setting up LM Studio & downloading required model(s)...', percent: 0 });
    try {
      lmStudioOutcome = await deps.setupLmStudio(submission.lmStudio, (message, percent) => {
        emit({ stepId: 'lmstudio', status: 'running', message, percent });
      });
      if (lmStudioOutcome.warning) {
        lmStudioWarning = lmStudioOutcome.warning;
        emit({
          stepId: 'lmstudio',
          status: 'warning',
          message: `LM Studio configured at ${lmStudioOutcome.endpointUrl} (${lmStudioOutcome.visionModelKey}) — on-demand loading active.`,
          percent: 100,
        });
      } else {
        emit({
          stepId: 'lmstudio',
          status: 'done',
          message: `LM Studio ready at ${lmStudioOutcome.endpointUrl} (${lmStudioOutcome.visionModelKey}).`,
          percent: 100,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (submission.lmStudio.continueOnError) {
        lmStudioWarning = `LM Studio setup skipped: ${msg}`;
        emit({ stepId: 'lmstudio', status: 'warning', message: lmStudioWarning });
      } else {
        emit({ stepId: 'lmstudio', status: 'error', message: `LM Studio setup failed: ${msg}` });
        throw err;
      }
    }
  } else {
    emit({ stepId: 'lmstudio', status: 'skipped', message: 'LM Studio integration not selected (can be enabled later).' });
  }

  emit({ stepId: 'seed', status: 'running', message: 'Seeding account(s), household, tax workspace, and AI routes...' });
  const seedPayload: BootstrapSeedPayload = {
    preset: submission.preset,
    primaryUser: submission.primaryUser,
    secondaryUser: submission.secondaryUser,
    household: submission.household,
    includeDemoData: submission.includeDemoData,
    ...(lmStudioOutcome?.ready
      ? {
          lmStudio: {
            enabled: true,
            endpointUrl: lmStudioOutcome.endpointUrl,
            visionModelId: lmStudioOutcome.visionIdentifier,
            visionDisplayName: lmStudioOutcome.visionDisplayName,
            textModelId: lmStudioOutcome.textIdentifier,
            textDisplayName: lmStudioOutcome.textDisplayName,
            timeoutMs: 90_000,
          },
        }
      : {}),
  };

  const seedResult = await deps.runSeed(seedPayload, {
    apiDir: paths.apiDir,
    databaseUrl: appDatabaseUrl,
  });
  emit({
    stepId: 'seed',
    status: 'done',
    message: `Created ${seedResult.accounts.length} verified account(s) and ${seedResult.workspaces.length} tax workspace(s).`,
  });

  emit({ stepId: 'config', status: 'running', message: 'Writing protected desktop configuration...' });
  const mergedAdminEmails = [
    ...new Set([
      ...(existingEnv?.ADMIN_EMAILS ? existingEnv.ADMIN_EMAILS.split(',').map((e) => e.trim()).filter(Boolean) : []),
      ...seedResult.adminEmails,
    ]),
  ];

  const envMap = buildDesktopEnv({
    apiPort: ports.apiPort,
    webPort: ports.webPort,
    webInternalPort: ports.webInternalPort,
    pgPort: ports.pgPort,
    lanAccessEnabled: submission.enableLanAccess ?? true,
    dbName: DB_NAME,
    adminDbUser: ADMIN_DB_USER,
    adminDbPassword,
    appDbUser: APP_DB_USER,
    appDbPassword,
    jwtAccessSecret,
    modelKeyEncryptionKey,
    adminEmails: mergedAdminEmails,
    uploadDir: paths.uploadsDir,
    tmpDir: paths.tmpDir,
    tesseractPath: ocrEnabled ? paths.tesseractExePath : null,
    tessdataDir: ocrEnabled ? paths.tessdataDir : null,
    lmStudio: lmStudioOutcome?.ready
      ? {
          enabled: true,
          port: lmStudioOutcome.port,
          autoStart: submission.lmStudio.autoStart,
          visionModelKey: lmStudioOutcome.visionModelKey,
          visionIdentifier: lmStudioOutcome.visionIdentifier,
          textModelKey: lmStudioOutcome.textModelKey,
          textIdentifier: lmStudioOutcome.textIdentifier,
        }
      : { enabled: false, port: submission.lmStudio.port, autoStart: false },
  });

  writeDesktopEnvFile(paths.desktopEnvPath, envMap);

  const installChoices = readInstallChoices(
    paths.installChoicesPath,
    paths.bundledInstallChoicesPath,
  );
  const nowIso = new Date().toISOString();
  const setupState: DesktopSetupState = {
    completed: true,
    completedAt: existingSetup?.completedAt ?? nowIso,
    ...(existingSetup ? { updatedAt: nowIso } : {}),
    appVersion,
    handledInstallerRunId: installChoices.installerRunId ?? appVersion,
    preset: submission.preset,
    ports: {
      pg: ports.pgPort,
      api: ports.apiPort,
      web: ports.webPort,
      webInternal: ports.webInternalPort,
    },
    lanAccessEnabled: submission.enableLanAccess ?? true,
    ocrEnabled,
    lmStudioEnabled: Boolean(lmStudioOutcome?.ready),
    lmStudioPort: lmStudioOutcome?.port ?? submission.lmStudio.port,
    lmStudioAutoStart: Boolean(lmStudioOutcome?.ready && submission.lmStudio.autoStart),
    lmStudioVisionModelKey: lmStudioOutcome?.visionModelKey,
    lmStudioTextModelKey: lmStudioOutcome?.textModelKey,
    accountsSummary: mergeAccountsSummary(existingSetup?.accountsSummary, seedResult.accounts),
  };
  writeSetupState(paths.setupStatePath, setupState);
  emit({ stepId: 'config', status: 'done', message: 'Configuration saved securely.' });

  emit({ stepId: 'launch', status: 'running', message: 'Starting Lux-Tax API and Workspace UI...' });
  const urls = await deps.startServices(paths, envMap);
  emit({ stepId: 'launch', status: 'done', message: 'Lux-Tax is running and ready!' });

  return { seedResult, urls, setupState, lmStudioWarning };
}

/**
 * Updates an existing Lux-Tax installation in place without wiping or modifying
 * existing user accounts, passwords, households, documents, or tax returns.
 */
export async function runUpgradeOrReconfigure(
  paths: DesktopPaths,
  submission: UpgradeSubmission,
  appVersion: string,
  emit: (event: ProvisioningProgressEvent) => void,
  deps: ProvisioningDeps,
): Promise<UpgradeOutcome> {
  emit({ stepId: 'directories', status: 'running', message: 'Verifying existing local data directories...' });
  ensureDesktopDirectories(paths);
  await deps.restrictAcl(paths.configDir);

  const existingEnv = readDesktopEnvFile(paths.desktopEnvPath);
  const existingSetup = readSetupState(paths.setupStatePath);
  if (!existingEnv || !existingSetup || !isClusterInitialized(paths.pgDataDir)) {
    throw new Error(
      'No completed Lux-Tax installation was found to update. Please run initial setup instead.',
    );
  }
  emit({
    stepId: 'directories',
    status: 'done',
    message: `Preserving existing data folder (${paths.userDataRoot}).`,
  });

  emit({
    stepId: 'secrets',
    status: 'running',
    message: 'Reusing existing database credentials, cryptographic keys, and ports...',
  });
  const migUrl = new URL(existingEnv.MIGRATION_DATABASE_URL);
  const appUrl = new URL(existingEnv.DATABASE_URL);
  const dbName = appUrl.pathname.replace(/^\//, '') || DB_NAME;
  const adminDbUser = decodeURIComponent(migUrl.username) || ADMIN_DB_USER;
  const adminDbPassword = decodeURIComponent(migUrl.password);
  const appDbUser = decodeURIComponent(appUrl.username) || APP_DB_USER;
  const appDbPassword = decodeURIComponent(appUrl.password);
  const jwtAccessSecret = existingEnv.JWT_ACCESS_SECRET;
  const modelKeyEncryptionKey = existingEnv.MODEL_KEY_ENCRYPTION_KEY;
  const preservedAdminEmails = (existingEnv.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  if (!adminDbPassword || !appDbPassword || !jwtAccessSecret || !modelKeyEncryptionKey) {
    throw new Error('Existing desktop.env is missing required credentials; cannot update safely.');
  }

  const lanAccessEnabled =
    typeof submission.enableLanAccess === 'boolean'
      ? submission.enableLanAccess
      : (existingSetup.lanAccessEnabled ?? existingEnv.LUXTAX_LAN_ACCESS === 'true');

  const runningPgPort = readRunningClusterPort(paths.pgDataDir);
  const ports = await deps.allocatePorts({
    pgPort: runningPgPort ?? existingSetup.ports.pg,
    reusePgPort: runningPgPort ?? undefined,
    apiPort: existingSetup.ports.api,
    webPort: existingSetup.ports.web,
    webInternalPort: existingSetup.ports.webInternal ?? existingSetup.ports.web + 2,
    lanAccessEnabled,
  });
  emit({
    stepId: 'secrets',
    status: 'done',
    message: `Preserved credentials & loopback ports (DB ${ports.pgPort}, API ${ports.apiPort}, Web ${ports.webPort}).`,
  });

  emit({ stepId: 'postgres', status: 'running', message: 'Starting existing embedded PostgreSQL cluster...' });
  await deps.startPostgres({
    pgBinDir: paths.postgresBinDir,
    pgDataDir: paths.pgDataDir,
    port: ports.pgPort,
    logFile: path.join(paths.logsDir, 'postgres.log'),
  });
  await deps.ensureDatabase({
    pgBinDir: paths.postgresBinDir,
    port: ports.pgPort,
    superuser: adminDbUser,
    password: adminDbPassword,
    dbName,
  });
  emit({
    stepId: 'postgres',
    status: 'done',
    message: `Existing PostgreSQL cluster verified on 127.0.0.1:${ports.pgPort}.`,
  });

  const migrationDatabaseUrl = buildPostgresUrl({
    user: adminDbUser,
    password: adminDbPassword,
    port: ports.pgPort,
    dbName,
  });
  const appDatabaseUrl = buildPostgresUrl({
    user: appDbUser,
    password: appDbPassword,
    port: ports.pgPort,
    dbName,
  });

  emit({ stepId: 'migrations', status: 'running', message: 'Applying any new database schema migrations...' });
  const migrationResult = await deps.runMigrations({
    apiDir: paths.apiDir,
    migrationsDir: paths.migrationsDir,
    migrationDatabaseUrl,
    appDbUser,
    appDbPassword,
    dbName,
  });
  emit({
    stepId: 'migrations',
    status: 'done',
    message: `Database schema up to date (${migrationResult.applied.length} newly applied, ${migrationResult.skipped.length} preserved).`,
  });

  let lmStudioOutcome: LmStudioSetupOutcome | null = null;
  let lmStudioWarning: string | null = null;

  if (submission.lmStudio.enabled) {
    emit({
      stepId: 'lmstudio',
      status: 'running',
      message: 'Checking/installing LM Studio & required local model(s)...',
      percent: 0,
    });
    try {
      lmStudioOutcome = await deps.setupLmStudio(submission.lmStudio, (message, percent) => {
        emit({ stepId: 'lmstudio', status: 'running', message, percent });
      });
      if (lmStudioOutcome.warning) {
        lmStudioWarning = lmStudioOutcome.warning;
        emit({
          stepId: 'lmstudio',
          status: 'warning',
          message: `LM Studio configured at ${lmStudioOutcome.endpointUrl} (${lmStudioOutcome.visionModelKey}) — on-demand loading active.`,
          percent: 100,
        });
      } else {
        emit({
          stepId: 'lmstudio',
          status: 'done',
          message: `LM Studio ready at ${lmStudioOutcome.endpointUrl} (${lmStudioOutcome.visionModelKey}).`,
          percent: 100,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (submission.lmStudio.continueOnError) {
        lmStudioWarning = `LM Studio setup skipped: ${msg}`;
        emit({ stepId: 'lmstudio', status: 'warning', message: lmStudioWarning });
      } else {
        emit({ stepId: 'lmstudio', status: 'error', message: `LM Studio setup failed: ${msg}` });
        throw err;
      }
    }
  } else {
    emit({
      stepId: 'lmstudio',
      status: 'skipped',
      message: 'LM Studio not enabled for this update (existing tax data preserved).',
    });
  }

  emit({
    stepId: 'seed',
    status: 'running',
    message: 'Syncing AI Model Registry & routes (existing accounts untouched)...',
  });
  if (deps.syncAiRoutes) {
    await deps.syncAiRoutes({
      apiDir: paths.apiDir,
      databaseUrl: appDatabaseUrl,
      ...(lmStudioOutcome?.ready
        ? {
            lmStudio: {
              enabled: true,
              endpointUrl: lmStudioOutcome.endpointUrl,
              visionModelId: lmStudioOutcome.visionIdentifier,
              visionDisplayName: lmStudioOutcome.visionDisplayName,
              textModelId: lmStudioOutcome.textIdentifier,
              textDisplayName: lmStudioOutcome.textDisplayName,
              timeoutMs: 90_000,
            },
          }
        : {}),
    });
  }
  emit({
    stepId: 'seed',
    status: 'done',
    message: lmStudioOutcome?.ready
      ? 'AI routes updated; all existing accounts, households, and tax data preserved.'
      : 'All existing accounts, households, and tax data preserved unchanged.',
  });

  emit({ stepId: 'config', status: 'running', message: 'Updating desktop configuration in place...' });
  const ocrBundled = isTesseractBundled(paths);
  const ocrEnabled = submission.enableOcr && ocrBundled;
  const keepPriorLmStudio =
    submission.lmStudio.enabled && !lmStudioOutcome && Boolean(lmStudioWarning) && existingSetup.lmStudioEnabled;
  const effectiveLmEnabled = Boolean(lmStudioOutcome?.ready) || keepPriorLmStudio;
  const resolvedLmPort = lmStudioOutcome?.port ?? (keepPriorLmStudio ? existingSetup.lmStudioPort : submission.lmStudio.port);
  const resolvedVisionKey =
    lmStudioOutcome?.visionModelKey ?? (keepPriorLmStudio ? existingSetup.lmStudioVisionModelKey : undefined);
  const resolvedTextKey =
    lmStudioOutcome?.textModelKey ?? (keepPriorLmStudio ? existingSetup.lmStudioTextModelKey : undefined);
  const resolvedVisionIdentifier =
    lmStudioOutcome?.visionIdentifier ?? existingEnv.LMSTUDIO_VISION_IDENTIFIER ?? 'luxtax-vision';
  const resolvedTextIdentifier =
    lmStudioOutcome?.textIdentifier ?? existingEnv.LMSTUDIO_TEXT_IDENTIFIER;

  const envMap = buildDesktopEnv({
    apiPort: ports.apiPort,
    webPort: ports.webPort,
    webInternalPort: ports.webInternalPort,
    pgPort: ports.pgPort,
    lanAccessEnabled,
    dbName,
    adminDbUser,
    adminDbPassword,
    appDbUser,
    appDbPassword,
    jwtAccessSecret,
    modelKeyEncryptionKey,
    adminEmails: preservedAdminEmails,
    uploadDir: paths.uploadsDir,
    tmpDir: paths.tmpDir,
    tesseractPath: ocrEnabled ? paths.tesseractExePath : null,
    tessdataDir: ocrEnabled ? paths.tessdataDir : null,
    lmStudio: effectiveLmEnabled
      ? {
          enabled: true,
          port: resolvedLmPort,
          autoStart: submission.lmStudio.autoStart,
          visionModelKey: resolvedVisionKey,
          visionIdentifier: resolvedVisionIdentifier,
          textModelKey: resolvedTextKey,
          textIdentifier: resolvedTextIdentifier,
        }
      : { enabled: false, port: resolvedLmPort, autoStart: false },
  });
  writeDesktopEnvFile(paths.desktopEnvPath, envMap);

  const installChoices = readInstallChoices(
    paths.installChoicesPath,
    paths.bundledInstallChoicesPath,
  );
  const previousVersion = existingSetup.appVersion;
  const setupState: DesktopSetupState = {
    ...existingSetup,
    completed: true,
    updatedAt: new Date().toISOString(),
    appVersion,
    handledInstallerRunId: installChoices.installerRunId ?? appVersion,
    ports: {
      pg: ports.pgPort,
      api: ports.apiPort,
      web: ports.webPort,
      webInternal: ports.webInternalPort,
    },
    lanAccessEnabled,
    ocrEnabled,
    lmStudioEnabled: effectiveLmEnabled,
    lmStudioPort: resolvedLmPort,
    lmStudioAutoStart: Boolean(effectiveLmEnabled && submission.lmStudio.autoStart),
    lmStudioVisionModelKey: resolvedVisionKey,
    lmStudioTextModelKey: resolvedTextKey,
  };
  writeSetupState(paths.setupStatePath, setupState);
  emit({
    stepId: 'config',
    status: 'done',
    message: `Updated Lux-Tax configuration (v${previousVersion} -> v${appVersion}).`,
  });

  emit({ stepId: 'launch', status: 'running', message: 'Restarting Lux-Tax API and Workspace UI...' });
  const urls = await deps.startServices(paths, envMap);
  emit({ stepId: 'launch', status: 'done', message: 'Lux-Tax updated and running!' });

  return {
    previousVersion,
    newVersion: appVersion,
    migrationsApplied: migrationResult.applied.length,
    migrationsTotal: migrationResult.total,
    preservedAdminEmails,
    accountsSummary: setupState.accountsSummary ?? [],
    urls,
    setupState,
    lmStudioWarning,
  };
}

export type { LmStudioProfileId };
