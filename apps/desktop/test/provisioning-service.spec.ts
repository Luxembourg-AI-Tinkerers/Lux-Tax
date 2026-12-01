import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  runInitialProvisioning,
  type ProvisioningDeps,
  type ProvisioningProgressEvent,
  type SetupWizardSubmission,
} from '../src/main/provisioning-service';
import { resolveDesktopPaths } from '../src/main/paths';

describe('provisioning-service', () => {
  test('orchestrates Postgres, migrations, LM Studio, seeding, and desktop.env generation end-to-end', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-prov-'));
    const paths = resolveDesktopPaths({
      isPackaged: false,
      resourcesDir: path.join(tempRoot, 'resources'),
      userDataRoot: path.join(tempRoot, 'data'),
    });
    fs.mkdirSync(path.join(paths.postgresDir, 'bin'), { recursive: true });
    fs.mkdirSync(paths.tesseractDir, { recursive: true });
    fs.writeFileSync(path.join(paths.tesseractDir, 'tesseract.exe'), '');
    fs.mkdirSync(path.join(paths.tesseractDir, 'tessdata'), { recursive: true });

    const calls: string[] = [];
    const progress: ProvisioningProgressEvent[] = [];

    const deps: ProvisioningDeps = {
      restrictAcl: async () => {
        calls.push('restrictAcl');
      },
      allocatePorts: async () => ({ pgPort: 55432, apiPort: 13001, webPort: 13000, webInternalPort: 13002 }),
      stopPostgres: async () => {
        calls.push('stopPostgres');
      },
      initPostgres: async () => {
        calls.push('initPostgres');
        assert.equal(
          fs.existsSync(paths.desktopEnvPath),
          true,
          'desktop.env credentials must be persisted BEFORE initdb so retries keep the same DB password',
        );
      },
      startPostgres: async () => {
        calls.push('startPostgres');
      },
      ensureDatabase: async () => {
        calls.push('ensureDatabase');
      },
      runMigrations: async () => {
        calls.push('runMigrations');
        return { applied: ['20261108000000_init'], skipped: [], total: 23 };
      },
      setupLmStudio: async () => {
        calls.push('setupLmStudio');
        return {
          ready: true,
          endpointUrl: 'http://127.0.0.1:1234/v1',
          port: 1234,
          visionModelKey: 'qwen/qwen3-vl-4b',
          visionIdentifier: 'luxtax-vision',
          visionDisplayName: 'LM Studio Local Vision (qwen/qwen3-vl-4b)',
        };
      },
      runSeed: async (input) => {
        calls.push('runSeed');
        assert.equal(input.lmStudio?.enabled, true);
        return {
          preset: 'ADMIN_AND_TAXPAYER',
          accounts: [
            {
              id: 'u-1',
              email: 'admin@example.lu',
              firstName: 'Eva',
              lastName: 'Admin',
              isAdmin: true,
              householdRole: 'PRIMARY_FILER',
              householdId: 'hh-1',
            },
          ],
          households: [{ id: 'hh-1', name: 'Admin Household', slug: 'admin-household' }],
          workspaces: [{ id: 'ws-1', householdId: 'hh-1', taxYear: 2025, taxClass: 'CLASS_1' }],
          adminEmails: ['admin@example.lu'],
          lmStudioConfigured: true,
          demoDataSeeded: false,
        };
      },
      startServices: async () => {
        calls.push('startServices');
        return {
          apiBaseUrl: 'http://localhost:13000',
          webBaseUrl: 'http://localhost:13000',
          lanAccessEnabled: true,
          lanUrls: ['http://192.168.1.50:13000'],
        };
      },
    };

    const submission: SetupWizardSubmission = {
      preset: 'ADMIN_AND_TAXPAYER',
      primaryUser: {
        firstName: 'Eva',
        lastName: 'Admin',
        email: 'admin@example.lu',
        password: 'StrongPassword2026!',
        isAdmin: true,
      },
      household: {
        name: 'Admin Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
      enableOcr: true,
      lmStudio: {
        enabled: true,
        profile: 'compact-multimodal',
        port: 1234,
        autoStart: true,
      },
    };

    try {
      const outcome = await runInitialProvisioning(
        paths,
        submission,
        '0.1.0',
        (evt) => progress.push(evt),
        deps,
      );

      assert.deepEqual(calls, [
        'restrictAcl',
        'initPostgres',
        'restrictAcl',
        'startPostgres',
        'ensureDatabase',
        'runMigrations',
        'setupLmStudio',
        'runSeed',
        'startServices',
      ]);
      assert.equal(outcome.seedResult.adminEmails[0], 'admin@example.lu');
      assert.equal(outcome.lmStudioWarning, null);
      assert.equal(fs.existsSync(paths.desktopEnvPath), true);
      assert.equal(fs.existsSync(paths.setupStatePath), true);

      const envContent = fs.readFileSync(paths.desktopEnvPath, 'utf8');
      assert.match(envContent, /ADMIN_EMAILS="admin@example\.lu"/);
      assert.match(
        envContent,
        /LOCAL_MODEL_ALLOWED_ORIGINS="http:\/\/127\.0\.0\.1:1234,http:\/\/localhost:1234,http:\/\/127\.0\.0\.1:11434,http:\/\/localhost:11434"/,
      );
      assert.doesNotMatch(envContent, /StrongPassword2026!/);
      assert.ok(progress.some((p) => p.stepId === 'launch' && p.status === 'done'));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('continues gracefully if LM Studio provisioning fails when allowContinueOnLmStudioError is true', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-prov-fallback-'));
    const paths = resolveDesktopPaths({
      isPackaged: false,
      resourcesDir: path.join(tempRoot, 'resources'),
      userDataRoot: path.join(tempRoot, 'data'),
    });

    const deps: ProvisioningDeps = {
      restrictAcl: async () => {},
      allocatePorts: async () => ({ pgPort: 55432, apiPort: 13001, webPort: 13000, webInternalPort: 13002 }),
      stopPostgres: async () => {},
      initPostgres: async () => {},
      startPostgres: async () => {},
      ensureDatabase: async () => {},
      runMigrations: async () => ({ applied: [], skipped: [], total: 23 }),
      setupLmStudio: async () => {
        throw new Error('Network offline while downloading GGUF');
      },
      runSeed: async (input) => {
        assert.equal(input.lmStudio, undefined);
        return {
          preset: 'TAXPAYER_SINGLE',
          accounts: [
            {
              id: 'u-1',
              email: 'user@example.lu',
              firstName: 'Jean',
              lastName: 'Dupont',
              isAdmin: false,
              householdRole: 'PRIMARY_FILER',
              householdId: 'hh-1',
            },
          ],
          households: [{ id: 'hh-1', name: 'Dupont Household', slug: 'dupont-household' }],
          workspaces: [{ id: 'ws-1', householdId: 'hh-1', taxYear: 2025, taxClass: 'CLASS_1' }],
          adminEmails: [],
          lmStudioConfigured: false,
          demoDataSeeded: false,
        };
      },
      startServices: async () => ({
        apiBaseUrl: 'http://localhost:13000',
        webBaseUrl: 'http://localhost:13000',
        lanAccessEnabled: true,
        lanUrls: [],
      }),
    };

    try {
      const outcome = await runInitialProvisioning(
        paths,
        {
          preset: 'TAXPAYER_SINGLE',
          primaryUser: {
            firstName: 'Jean',
            lastName: 'Dupont',
            email: 'user@example.lu',
            password: 'StrongPassword2026!',
            isAdmin: false,
          },
          household: {
            name: 'Dupont Household',
            taxYear: 2025,
            taxClass: 'CLASS_1',
            taxResidence: 'RESIDENT',
          },
          includeDemoData: false,
          enableOcr: false,
          lmStudio: {
            enabled: true,
            profile: 'compact-multimodal',
            port: 1234,
            autoStart: true,
            continueOnError: true,
          },
        },
        '0.1.0',
        () => {},
        deps,
      );

      assert.match(outcome.lmStudioWarning ?? '', /Network offline/);
      assert.equal(outcome.seedResult.lmStudioConfigured, false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('recovers from orphaned pgdata (no desktop.env and no setup-state) and reuses live Postgres port on retry', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-prov-retry-'));
    const paths = resolveDesktopPaths({
      isPackaged: false,
      resourcesDir: path.join(tempRoot, 'resources'),
      userDataRoot: path.join(tempRoot, 'data'),
    });

    // Simulate broken previous attempt (e.g. v0.2.3): PG_VERSION exists, no desktop.env, no setup-state.json
    fs.mkdirSync(paths.pgDataDir, { recursive: true });
    fs.writeFileSync(path.join(paths.pgDataDir, 'PG_VERSION'), '18\n', 'utf8');

    let stoppedOrphan = false;
    let initCalledWithCleanDir = false;
    let firstAdminPassword = '';
    let retryAdminPassword = '';
    let observedReusePort: number | undefined;
    let migrationAttempt = 0;

    const deps: ProvisioningDeps = {
      restrictAcl: async () => {},
      allocatePorts: async (preferred) => {
        observedReusePort = preferred?.reusePgPort;
        return {
          pgPort: preferred?.reusePgPort ?? 55432,
          apiPort: 13001,
          webPort: 13000,
          webInternalPort: 13002,
        };
      },
      stopPostgres: async () => {
        stoppedOrphan = true;
      },
      initPostgres: async (params) => {
        if (!firstAdminPassword) {
          initCalledWithCleanDir = !fs.existsSync(path.join(params.pgDataDir, 'PG_VERSION'));
          firstAdminPassword = params.password;
          fs.mkdirSync(params.pgDataDir, { recursive: true });
          fs.writeFileSync(path.join(params.pgDataDir, 'PG_VERSION'), '18\n', 'utf8');
        } else {
          retryAdminPassword = params.password;
        }
      },
      startPostgres: async (params) => {
        // Simulate live running Postgres writing postmaster.pid on params.port
        fs.writeFileSync(
          path.join(params.pgDataDir, 'postmaster.pid'),
          `${process.pid}\n${params.pgDataDir}\n1700000000\n${params.port}\n127.0.0.1\n`,
          'utf8',
        );
      },
      ensureDatabase: async () => {},
      runMigrations: async () => {
        migrationAttempt += 1;
        if (migrationAttempt === 1) {
          throw new Error('Simulated transient migration failure on attempt 1');
        }
        return { applied: ['20261108000000_init'], skipped: [], total: 23 };
      },
      setupLmStudio: async () => {
        throw new Error('should not run');
      },
      runSeed: async () => ({
        preset: 'TAXPAYER_SINGLE',
        accounts: [
          {
            id: 'u-1',
            email: 'user@example.lu',
            firstName: 'Jean',
            lastName: 'Dupont',
            isAdmin: false,
            householdRole: 'PRIMARY_FILER',
            householdId: 'hh-1',
          },
        ],
        households: [{ id: 'hh-1', name: 'Dupont Household', slug: 'dupont-household' }],
        workspaces: [{ id: 'ws-1', householdId: 'hh-1', taxYear: 2025, taxClass: 'CLASS_1' }],
        adminEmails: [],
        lmStudioConfigured: false,
        demoDataSeeded: false,
      }),
      startServices: async () => ({
        apiBaseUrl: 'http://localhost:13000',
        webBaseUrl: 'http://localhost:13000',
        lanAccessEnabled: true,
        lanUrls: [],
      }),
    };

    const submission: SetupWizardSubmission = {
      preset: 'TAXPAYER_SINGLE',
      primaryUser: {
        firstName: 'Jean',
        lastName: 'Dupont',
        email: 'user@example.lu',
        password: 'StrongPassword2026!',
        isAdmin: false,
      },
      household: {
        name: 'Dupont Household',
        taxYear: 2025,
        taxClass: 'CLASS_1',
        taxResidence: 'RESIDENT',
      },
      includeDemoData: false,
      enableOcr: false,
      lmStudio: {
        enabled: false,
        profile: 'compact-multimodal',
        port: 1234,
        autoStart: false,
      },
    };

    try {
      // Attempt 1: resets orphaned pgdata, persists desktop.env, fails at migrations while Postgres stays running on 55432
      await assert.rejects(
        () => runInitialProvisioning(paths, submission, '0.2.4', () => {}, deps),
        /Simulated transient migration failure/,
      );
      assert.equal(stoppedOrphan, true, 'must stop orphaned cluster before resetting');
      assert.equal(initCalledWithCleanDir, true, 'must reset orphaned pgdata with no saved credentials');
      assert.equal(fs.existsSync(paths.desktopEnvPath), true, 'desktop.env must exist after attempt 1 failed');

      // Attempt 2 (Retry Setup): must NOT wipe pgdata, must reuse live port 55432 and same DB password!
      stoppedOrphan = false;
      const outcome = await runInitialProvisioning(paths, submission, '0.2.4', () => {}, deps);
      assert.equal(stoppedOrphan, false, 'must NOT reset pgdata once desktop.env holds valid credentials');
      assert.equal(observedReusePort, 55432, 'must reuse live running Postgres port 55432 on retry');
      assert.equal(retryAdminPassword, firstAdminPassword, 'retry must reuse exact same adminDbPassword');
      assert.equal(outcome.setupState.ports.pg, 55432);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
