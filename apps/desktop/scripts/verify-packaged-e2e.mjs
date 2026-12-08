import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const unpackedSource = path.join(desktopDir, 'release', 'win-unpacked');

function assertExists(targetPath, label) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Packaged E2E preflight failed — missing ${label}: ${targetPath}`);
  }
}

async function main() {
  if (!fs.existsSync(path.join(unpackedSource, 'Lux-Tax.exe'))) {
    throw new Error(`Packaged win-unpacked not found at ${unpackedSource}. Run dist:dir or dist:win first.`);
  }

  // Copy the packaged app COMPLETELY OUTSIDE the monorepo into os.tmpdir()
  // so Node module resolution CANNOT accidentally fall back to workspace node_modules!
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-pkg-e2e-'));
  const isolatedAppDir = path.join(isolatedRoot, 'Lux-Tax');
  const isolatedDataDir = path.join(isolatedRoot, 'userdata');
  const runnerScriptPath = path.join(isolatedRoot, 'run-e2e-inside-electron.cjs');

  console.log(`Copying packaged app outside workspace to: ${isolatedAppDir}`);
  fs.cpSync(unpackedSource, isolatedAppDir, { recursive: true });

  // 1. Verify critical bundled runtime dependencies inside the isolated copy
  const resourcesDir = path.join(isolatedAppDir, 'resources');
  assertExists(path.join(resourcesDir, 'app.asar'), 'app.asar');
  assertExists(path.join(resourcesDir, 'api', 'dist', 'src', 'main.js'), 'API main.js');
  assertExists(path.join(resourcesDir, 'api', 'dist', 'src', 'prisma', 'migrate-cli.js'), 'API migrate-cli.js');
  assertExists(path.join(resourcesDir, 'api', 'dist', 'src', 'prisma', 'seed-cli.js'), 'API seed-cli.js');
  assertExists(path.join(resourcesDir, 'api', 'node_modules', 'pg', 'package.json'), 'API bundled pg');
  assertExists(path.join(resourcesDir, 'api', 'node_modules', '@prisma', 'client', 'package.json'), 'API bundled @prisma/client');
  assertExists(path.join(resourcesDir, 'api', 'node_modules', '.prisma', 'client', 'default.js'), 'API bundled generated .prisma/client');
  assertExists(path.join(resourcesDir, 'api', 'node_modules', 'argon2', 'prebuilds', 'win32-x64', 'argon2.glibc.node'), 'API bundled argon2 win32-x64');
  assertExists(path.join(resourcesDir, 'api', 'fixtures', 'receipt-remuneration-2025.png'), 'API bundled golden vision fixture');
  assertExists(path.join(resourcesDir, 'web', 'apps', 'web', 'server.js'), 'Web server.js');
  assertExists(path.join(resourcesDir, 'web', 'node_modules', 'next', 'package.json'), 'Web bundled next');
  assertExists(path.join(resourcesDir, 'postgres', 'bin', 'postgres.exe'), 'Portable postgres.exe');
  assertExists(path.join(resourcesDir, 'postgres', 'bin', 'vcruntime140.dll'), 'Bundled vcruntime140.dll');
  assertExists(path.join(resourcesDir, 'tesseract', 'tesseract.exe'), 'Portable tesseract.exe');
  console.log('Verified all bundled node_modules (pg, @prisma/client, .prisma/client, argon2, next) & binaries exist inside isolated copy.');

  // 2. Write an isolated CJS harness executed BY THE COPIED Lux-Tax.exe (ELECTRON_RUN_AS_NODE=1)
  // directly loading modules from resources/app.asar!
  const runnerCode = `'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appDir = process.argv[2];
const dataDir = process.argv[3];
const resourcesDir = path.join(appDir, 'resources');
const asarRoot = path.join(resourcesDir, 'app.asar');

const pkg = require(path.join(asarRoot, 'package.json'));
const { resolveDesktopPaths } = require(path.join(asarRoot, 'dist/main/paths.js'));
const { readDesktopEnvFile, readSetupState, writeSetupState } = require(path.join(asarRoot, 'dist/main/config-store.js'));
const { wizardSubmissionSchema, wizardUpdateSchema } = require(path.join(asarRoot, 'dist/main/wizard-schema.js'));
const { LMSTUDIO_MODEL_PROFILES, buildLmsLoadArgs, buildLmsLoadFallbackPlans, stripAnsi } = require(path.join(asarRoot, 'dist/main/lmstudio-manager.js'));
const { stopCluster, readRunningClusterPort } = require(path.join(asarRoot, 'dist/main/postgres-manager.js'));
const { DesktopServiceSupervisor } = require(path.join(asarRoot, 'dist/main/service-supervisor.js'));
const {
  createDefaultProvisioningDeps,
  detectExistingInstallation,
  runInitialProvisioning,
  runUpgradeOrReconfigure,
} = require(path.join(asarRoot, 'dist/main/provisioning-service.js'));

async function main() {
  console.log('Executing inside packaged Lux-Tax.exe:', {
    version: pkg.version,
    electron: process.versions.electron,
    node: process.versions.node,
    cwd: process.cwd(),
  });

  const paths = resolveDesktopPaths({
    isPackaged: true,
    resourcesDir,
    userDataRoot: dataDir,
  });

  // Validate exact Setup Wizard payload (NO lmStudio.endpointUrl!)
  const rawSubmission = {
    preset: 'ADMIN_PLUS_SEPARATE_TAXPAYER',
    primaryUser: {
      firstName: 'Platform',
      lastName: 'Operator',
      email: 'admin.pkg@luxtax.local',
      password: 'AdminPkgPassword2026!',
      isAdmin: true,
    },
    secondaryUser: {
      firstName: 'Jean',
      lastName: 'Dupont',
      email: 'user.pkg@luxtax.local',
      password: 'UserPkgPassword2026!',
      role: 'PRIMARY_FILER',
    },
    household: {
      name: 'Dupont Packaged Household',
      taxYear: 2025,
      taxClass: 'CLASS_1',
      taxResidence: 'RESIDENT',
    },
    includeDemoData: true,
    enableOcr: true,
    enableLanAccess: true,
    lmStudio: {
      enabled: true,
      profile: 'compact-multimodal',
      port: 1234,
      autoStart: false,
      continueOnError: true,
    },
  };

  const parsed = wizardSubmissionSchema.safeParse(rawSubmission);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal(LMSTUDIO_MODEL_PROFILES['high-accuracy-pair'].visionSlug, 'qwen/qwen3-vl-8b');
  assert.equal(buildLmsLoadArgs('qwen/qwen3-vl-8b', 'qwen/qwen3-vl-8b').includes('--auto'), false);
  assert.equal(buildLmsLoadFallbackPlans('qwen/qwen3-vl-8b', 'qwen/qwen3-vl-8b').length, 3);
  assert.equal(stripAnsi('\\x1b[0KError: test\\x1b[?25h'), 'Error: test');
  console.log('PASS: wizardSubmissionSchema and verified LM Studio profiles passed inside app.asar.');

  const supervisor = new DesktopServiceSupervisor();
  const baseDeps = createDefaultProvisioningDeps(supervisor);

  try {
    // --- SCENARIO 1: Orphaned incomplete pgdata (broken pre-v0.2.4 upgrade state) + mid-setup failure ---
    fs.mkdirSync(paths.pgDataDir, { recursive: true });
    fs.writeFileSync(path.join(paths.pgDataDir, 'PG_VERSION'), '18\\n', 'utf8');

    let migrationCalls = 0;
    const failingOnceDeps = {
      ...baseDeps,
      runMigrations: async (params) => {
        migrationCalls += 1;
        if (migrationCalls === 1) {
          throw new Error('Simulated attempt-1 failure after Postgres started');
        }
        return baseDeps.runMigrations(params);
      },
      setupLmStudio: async (req) => ({
        ready: true,
        endpointUrl: \`http://127.0.0.1:\${req.port}/v1\`,
        port: req.port,
        visionModelKey: 'qwen/qwen3-vl-4b',
        visionIdentifier: 'luxtax-vision',
        visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-4B)',
      }),
    };

    console.log('\\n--- Attempt 1: recovering orphaned pgdata, starting real Postgres, simulating failure ---');
    await assert.rejects(
      () => runInitialProvisioning(paths, parsed.data, pkg.version, (e) => console.log(\`  [attempt1/\${e.stepId}] \${e.status}: \${e.message}\`), failingOnceDeps),
      /Simulated attempt-1 failure/,
    );

    const livePortAfterFailure = readRunningClusterPort(paths.pgDataDir);
    assert.ok(livePortAfterFailure && livePortAfterFailure >= 55432, 'Postgres must still be running after attempt-1 failure');
    assert.equal(fs.existsSync(paths.desktopEnvPath), true, 'desktop.env must be persisted before initdb');
    console.log(\`PASS: Attempt 1 left real Postgres running on port \${livePortAfterFailure} with persisted desktop.env.\`);

    // --- SCENARIO 2: Immediate Retry Setup while Postgres is STILL running ---
    console.log('\\n--- Attempt 2 (Retry Setup): reusing live Postgres, running real migrate-cli.js, seed-cli.js, API & Web ---');
    const outcome = await runInitialProvisioning(
      paths,
      parsed.data,
      pkg.version,
      (e) => console.log(\`  [attempt2/\${e.stepId}] \${e.status}: \${e.message}\`),
      failingOnceDeps,
    );

    assert.equal(outcome.setupState.ports.pg, livePortAfterFailure, 'Retry must reuse live Postgres port without Connection refused');
    const { apiBaseUrl, webBaseUrl } = outcome.urls;

    const healthRes = await fetch(\`\${apiBaseUrl}/api/health/ready\`);
    assert.equal(healthRes.status, 200, 'GET /api/health/ready must return 200');
    const health = await healthRes.json();
    assert.equal(health.status, 'ready');
    assert.equal(health.database, 'up');

    const webRes = await fetch(\`\${webBaseUrl}/login\`);
    assert.equal(webRes.status, 200, 'Packaged Next.js standalone /login must return 200');
    const loginHtml = await webRes.text();
    assert.match(loginHtml, /Luxembourg/i);

    const adminLoginRes = await fetch(\`\${apiBaseUrl}/api/auth/login\`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin.pkg@luxtax.local', password: 'AdminPkgPassword2026!' }),
    });
    assert.equal(adminLoginRes.status, 200, 'Packaged API Argon2id Admin login must succeed');
    const adminToken = (await adminLoginRes.json()).tokens.accessToken;

    const modelsRes = await fetch(\`\${apiBaseUrl}/api/admin/models\`, {
      headers: { Authorization: \`Bearer \${adminToken}\` },
    });
    assert.equal(modelsRes.status, 200, 'Admin must access /api/admin/models');
    const models = await modelsRes.json();
    assert.ok(models.some((m) => m.id === 'mdl-lmstudio-vision'), 'Seeded LM Studio vision model must exist');
    assert.ok(models.some((m) => m.id === 'builtin-rule-parser' && m.runtimeKind === 'IN_PROCESS' && m.healthy === true), 'Built-in deterministic rule engine must exist and be healthy');
    assert.ok(models.some((m) => m.id === 'builtin-tesseract-ocr' && m.runtimeKind === 'IN_PROCESS' && m.healthy === true), 'Built-in Tesseract OCR engine must exist and be healthy with bundled Tesseract');
    assert.equal(models.some((m) => m.id === 'mdl-docling-v2' || m.id === 'mdl-paddle-v3' || m.id === 'mdl-qwen35-4b' || m.id === 'mdl-qwen3-vl-4b'), false, 'Legacy unconfigured template placeholders must not appear');

    const evalsRes = await fetch(\`\${apiBaseUrl}/api/admin/evaluations\`, {
      headers: { Authorization: \`Bearer \${adminToken}\` },
    });
    assert.equal(evalsRes.status, 200, 'Admin must access /api/admin/evaluations');
    const evals = await evalsRes.json();
    assert.deepEqual(evals, [], 'Fresh DB must report empty evaluation runs instead of hardcoded fake rows');

    const evalRunRes = await fetch(\`\${apiBaseUrl}/api/admin/evaluations/run\`, {
      method: 'POST',
      headers: {
        Authorization: \`Bearer \${adminToken}\`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        modelId: 'builtin-rule-parser',
        datasetName: 'luxembourg-core-text',
      }),
    });
    assert.equal(evalRunRes.status, 201, 'Running real golden text benchmark against builtin-rule-parser must succeed');
    const evalRun = await evalRunRes.json();
    assert.equal(evalRun.modelId, 'builtin-rule-parser');
    assert.ok(evalRun.totalExamples >= 4, 'Golden text dataset must evaluate multiple examples');
    assert.equal(evalRun.passedThreshold, true, 'Built-in parser must pass golden benchmark threshold');

    const persistedEvalsRes = await fetch(\`\${apiBaseUrl}/api/admin/evaluations\`, {
      headers: { Authorization: \`Bearer \${adminToken}\` },
    });
    assert.equal(persistedEvalsRes.status, 200);
    const persistedEvals = await persistedEvalsRes.json();
    assert.equal(persistedEvals.length, 1, 'Executed evaluation run must persist in PostgreSQL ai_evaluation_runs');

    // Verify local LM Studio loopback probe is allowed by outbound URL policy in production desktop mode
    const lmsProbeRes = await fetch(\`\${apiBaseUrl}/api/admin/models/test\`, {
      method: 'POST',
      headers: {
        Authorization: \`Bearer \${adminToken}\`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        endpointUrl: 'http://127.0.0.1:1234/v1',
        modelIdentifier: 'qwen/qwen3-vl-4b',
      }),
    });
    assert.equal(lmsProbeRes.ok, true, \`POST /api/admin/models/test must succeed (got HTTP \${lmsProbeRes.status})\`);
    const lmsProbe = await lmsProbeRes.json();
    assert.doesNotMatch(
      String(lmsProbe.message || ''),
      /blocked by the outbound URL policy/i,
      'Desktop production API must NOT block http://127.0.0.1:1234/v1 as SSRF',
    );
    console.log('PASS: Production desktop API allows loopback LM Studio probe:', lmsProbe.message);

    const userLoginRes = await fetch(\`\${apiBaseUrl}/api/auth/login\`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user.pkg@luxtax.local', password: 'UserPkgPassword2026!' }),
    });
    assert.equal(userLoginRes.status, 200, 'Packaged API Argon2id Taxpayer login must succeed');
    const userToken = (await userLoginRes.json()).tokens.accessToken;

    const forbiddenAdmin = await fetch(\`\${apiBaseUrl}/api/admin/models\`, {
      headers: { Authorization: \`Bearer \${userToken}\` },
    });
    assert.equal(forbiddenAdmin.status, 403, 'Standard taxpayer must receive 403 on /api/admin/models');

    const hhRes = await fetch(\`\${apiBaseUrl}/api/households\`, {
      headers: { Authorization: \`Bearer \${userToken}\` },
    });
    assert.equal(hhRes.status, 200);
    const households = await hhRes.json();
    assert.equal(households[0]?.name, 'Dupont Packaged Household');

    // Regression: Tax Profile questionnaire must return promptly even when LM Studio is wired to return.missing_information
    const wsRes = await fetch(\`\${apiBaseUrl}/api/households/\${households[0].id}/workspaces\`, {
      headers: { Authorization: \`Bearer \${userToken}\` },
    });
    assert.equal(wsRes.status, 200);
    const workspaces = await wsRes.json();
    assert.ok(workspaces[0]?.id, 'Seeded taxpayer workspace must exist');
    const qStart = Date.now();
    const qRes = await fetch(\`\${apiBaseUrl}/api/workspaces/\${workspaces[0].id}/questionnaire\`, {
      headers: { Authorization: \`Bearer \${userToken}\` },
    });
    const qElapsedMs = Date.now() - qStart;
    assert.equal(qRes.status, 200, 'GET /questionnaire must return 200');
    assert.ok(qElapsedMs < 5000, \`Tax Profile questionnaire must not block on LLM inference (took \${qElapsedMs}ms)\`);
    const qBody = await qRes.json();
    assert.ok(qBody.answers && qBody.readiness, 'Questionnaire response must include answers and readiness');
    assert.equal(typeof qBody.answers.hasEmploymentIncome, 'boolean', 'Seeded profile must include normalized booleans');
    assert.equal(typeof qBody.answers.hasPensionIncome, 'boolean', 'Seeded profile must include normalized booleans');

    // Regression: saving the loaded seeded Tax Profile must succeed with 200 (never "expected boolean, received undefined")
    const qSaveRes = await fetch(\`\${apiBaseUrl}/api/workspaces/\${workspaces[0].id}/questionnaire\`, {
      method: 'PUT',
      headers: {
        Authorization: \`Bearer \${userToken}\`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(qBody.answers),
    });
    assert.equal(qSaveRes.status, 200, \`PUT /questionnaire on seeded profile must succeed (got HTTP \${qSaveRes.status})\`);

    // Regression: malformed questionnaire payload must name offending fields, never bare "Invalid input: expected boolean, received undefined"
    const qBadRes = await fetch(\`\${apiBaseUrl}/api/workspaces/\${workspaces[0].id}/questionnaire\`, {
      method: 'PUT',
      headers: {
        Authorization: \`Bearer \${userToken}\`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ maritalStatus: 'SINGLE' }),
    });
    assert.equal(qBadRes.status, 400, 'Incomplete questionnaire payload must return 400');
    const qBadBody = await qBadRes.json();
    assert.match(String(qBadBody.message || ''), /hasEmploymentIncome/, 'Validation error must identify missing field');
    assert.doesNotMatch(String(qBadBody.message || ''), /^Invalid input:/, 'Validation error must not be bare Zod text');
    console.log(\`PASS: Tax Profile questionnaire loaded non-blocking in \${qElapsedMs}ms, saved cleanly, and returns field-named validation errors.\`);

    // --- SCENARIO 3: In-place Upgrade & Reconfigure (preserves accounts, passwords, secrets, households) ---
    console.log('\\n--- Attempt 3 (In-Place Upgrade): detecting previous install, preserving DB/secrets/accounts, syncing AI routes ---');
    const preUpgradeEnv = readDesktopEnvFile(paths.desktopEnvPath);
    const preUpgradeState = readSetupState(paths.setupStatePath);
    assert.ok(preUpgradeEnv && preUpgradeState);
    writeSetupState(paths.setupStatePath, { ...preUpgradeState, appVersion: '0.2.6' });

    const detectedExisting = detectExistingInstallation(paths);
    assert.ok(detectedExisting && detectedExisting.detected === true, 'must detect previous installation');
    assert.equal(detectedExisting.previousVersion, '0.2.6');
    assert.equal(detectedExisting.accountsSummary.length, 2);

    const parsedUpdate = wizardUpdateSchema.safeParse({
      enableOcr: true,
      enableLanAccess: true,
      lmStudio: {
        enabled: true,
        profile: 'high-accuracy-pair',
        port: 1234,
        autoStart: false,
        continueOnError: true,
      },
    });
    assert.equal(parsedUpdate.success, true);

    const upgradeDeps = {
      ...baseDeps,
      setupLmStudio: async (req) => ({
        ready: true,
        endpointUrl: \`http://127.0.0.1:\${req.port}/v1\`,
        port: req.port,
        visionModelKey: 'qwen/qwen3-vl-8b',
        visionIdentifier: 'luxtax-vision',
        visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-8B)',
        textModelKey: 'qwen/qwen3.5-4b',
        textIdentifier: 'luxtax-text',
        textDisplayName: 'LM Studio Local Text (Qwen3.5-4B)',
      }),
    };

    const upgradeOutcome = await runUpgradeOrReconfigure(
      paths,
      parsedUpdate.data,
      pkg.version,
      (e) => console.log(\`  [upgrade/\${e.stepId}] \${e.status}: \${e.message}\`),
      upgradeDeps,
    );

    assert.equal(upgradeOutcome.previousVersion, '0.2.6');
    assert.equal(upgradeOutcome.newVersion, pkg.version);
    assert.equal(upgradeOutcome.migrationsApplied, 0, 'existing DB must not re-apply already applied migrations');

    const postUpgradeEnv = readDesktopEnvFile(paths.desktopEnvPath);
    assert.equal(postUpgradeEnv.JWT_ACCESS_SECRET, preUpgradeEnv.JWT_ACCESS_SECRET, 'upgrade must preserve JWT secret');
    assert.equal(postUpgradeEnv.MODEL_KEY_ENCRYPTION_KEY, preUpgradeEnv.MODEL_KEY_ENCRYPTION_KEY, 'upgrade must preserve encryption key');
    assert.equal(postUpgradeEnv.DATABASE_URL, preUpgradeEnv.DATABASE_URL, 'upgrade must preserve DB credentials');
    assert.equal(postUpgradeEnv.ADMIN_EMAILS, preUpgradeEnv.ADMIN_EMAILS, 'upgrade must preserve ADMIN_EMAILS');

    // Original Admin & Taxpayer passwords and household MUST still work untouched!
    const postAdminLogin = await fetch(\`\${upgradeOutcome.urls.apiBaseUrl}/api/auth/login\`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin.pkg@luxtax.local', password: 'AdminPkgPassword2026!' }),
    });
    assert.equal(postAdminLogin.status, 200, 'Original Admin password must still work after in-place upgrade');
    const postAdminToken = (await postAdminLogin.json()).tokens.accessToken;

    const postModelsRes = await fetch(\`\${upgradeOutcome.urls.apiBaseUrl}/api/admin/models\`, {
      headers: { Authorization: \`Bearer \${postAdminToken}\` },
    });
    assert.equal(postModelsRes.status, 200);
    const postModels = await postModelsRes.json();
    assert.ok(postModels.some((m) => m.id === 'mdl-lmstudio-vision'), 'LM Studio vision model synced');
    assert.ok(postModels.some((m) => m.id === 'mdl-lmstudio-text'), 'LM Studio text model synced during upgrade');

    const postUserLogin = await fetch(\`\${upgradeOutcome.urls.apiBaseUrl}/api/auth/login\`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user.pkg@luxtax.local', password: 'UserPkgPassword2026!' }),
    });
    assert.equal(postUserLogin.status, 200, 'Original Taxpayer password must still work after in-place upgrade');
    const postUserToken = (await postUserLogin.json()).tokens.accessToken;
    const postHhRes = await fetch(\`\${upgradeOutcome.urls.apiBaseUrl}/api/households\`, {
      headers: { Authorization: \`Bearer \${postUserToken}\` },
    });
    assert.equal(postHhRes.status, 200);
    const postHouseholds = await postHhRes.json();
    assert.equal(postHouseholds[0]?.name, 'Dupont Packaged Household', 'Existing household preserved after upgrade');
    console.log('PASS: In-place upgrade preserved accounts, passwords, secrets, households, and synced AI routes cleanly.');

    console.log('\\nALL ISOLATED PACKAGED E2E CHECKS PASSED!');
  } finally {
    await supervisor.stop().catch(() => {});
    await stopCluster({ pgBinDir: paths.postgresBinDir, pgDataDir: paths.pgDataDir }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('\\nISOLATED PACKAGED E2E FAILED:', err);
  process.exit(1);
});
`;
  fs.writeFileSync(runnerScriptPath, runnerCode, 'utf8');

  try {
    const luxTaxExe = path.join(isolatedAppDir, 'Lux-Tax.exe');
    execFileSync(luxTaxExe, [runnerScriptPath, isolatedAppDir, isolatedDataDir], {
      cwd: isolatedAppDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'inherit',
      timeout: 180_000,
    });
  } finally {
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-packaged-e2e failed:', err);
  process.exit(1);
});
