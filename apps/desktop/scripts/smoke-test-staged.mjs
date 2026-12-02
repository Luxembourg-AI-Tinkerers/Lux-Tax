import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');

// Use compiled desktop main modules directly to exercise the exact packaged runtime path!
const { resolveDesktopPaths } = require(path.join(desktopDir, 'dist', 'main', 'paths.js'));
const { stopCluster } = require(path.join(desktopDir, 'dist', 'main', 'postgres-manager.js'));
const { DesktopServiceSupervisor } = require(path.join(desktopDir, 'dist', 'main', 'service-supervisor.js'));
const { createDefaultProvisioningDeps, runInitialProvisioning } = require(
  path.join(desktopDir, 'dist', 'main', 'provisioning-service.js'),
);

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-staged-smoke-'));
  const stagedResources = path.join(desktopDir, '.staged');
  const paths = resolveDesktopPaths({
    isPackaged: false,
    resourcesDir: stagedResources,
    userDataRoot: tempRoot,
  });

  // Exercise Electron's own Node runtime via ELECTRON_RUN_AS_NODE=1 when available
  // so native N-API addons (argon2) and Prisma pg adapter are proven inside Electron's binary.
  let electronExe = null;
  try {
    electronExe = require(require.resolve('electron', { paths: [path.join(desktopDir, 'node_modules')] }));
  } catch {
    electronExe = null;
  }
  if (typeof electronExe === 'string' && fs.existsSync(electronExe)) {
    process.env.LUXTAX_NODE_EXECUTABLE = electronExe;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    console.log(`Running staged services under Electron Node runtime: ${electronExe}`);
  } else {
    console.log(`Running staged services under host Node runtime: ${process.execPath}`);
  }

  const supervisor = new DesktopServiceSupervisor();
  const baseDeps = createDefaultProvisioningDeps(supervisor);

  // Mock only the external LM Studio download step in smoke test so we verify
  // the real PostgreSQL + 23 migrations + seed-cli + API + Web + DB route wiring offline.
  const deps = {
    ...baseDeps,
    setupLmStudio: async (req) => ({
      ready: true,
      endpointUrl: `http://127.0.0.1:${req.port}/v1`,
      port: req.port,
      visionModelKey: 'qwen/qwen3-vl-4b',
      visionIdentifier: 'luxtax-vision',
      visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-4B)',
    }),
  };

  try {
    console.log(`\nRunning staged smoke test in isolated data dir: ${tempRoot}`);
    const outcome = await runInitialProvisioning(
      paths,
      {
        preset: 'ADMIN_PLUS_SEPARATE_TAXPAYER',
        primaryUser: {
          firstName: 'Platform',
          lastName: 'Operator',
          email: 'admin.smoke@luxtax.local',
          password: 'AdminSmokePassword2026!',
          isAdmin: true,
        },
        secondaryUser: {
          firstName: 'Jean',
          lastName: 'Dupont',
          email: 'taxpayer.smoke@luxtax.local',
          password: 'UserSmokePassword2026!',
          role: 'PRIMARY_FILER',
        },
        household: {
          name: 'Dupont Smoke Household',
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
        },
      },
      '0.2.10',
      (evt) => console.log(`  [${evt.stepId}] (${evt.status}) ${evt.message}`),
      deps,
    );

    const { apiBaseUrl, webBaseUrl, lanAccessEnabled } = outcome.urls;
    assert.equal(apiBaseUrl, webBaseUrl, 'Single-port reverse proxy must serve API and Web on the same origin');
    assert.equal(lanAccessEnabled, true, 'LAN proxy mode must be active');

    // 1. Verify Health Readiness
    const healthRes = await fetch(`${apiBaseUrl}/api/health/ready`);
    assert.equal(healthRes.status, 200, 'GET /api/health/ready must return 200');
    const healthBody = await healthRes.json();
    assert.equal(healthBody.status, 'ready');
    assert.equal(healthBody.database, 'up');

    // 2. Verify Next.js standalone login page renders
    const webRes = await fetch(`${webBaseUrl}/login`);
    assert.equal(webRes.status, 200, 'Next.js standalone /login must return 200');
    const html = await webRes.text();
    assert.match(html, /Luxembourg/i);

    // 3. Verify seeded Admin login + Admin Console + seeded LM Studio model
    const adminLoginRes = await fetch(`${apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin.smoke@luxtax.local',
        password: 'AdminSmokePassword2026!',
      }),
    });
    assert.equal(adminLoginRes.status, 200, 'Admin login must succeed');
    const adminLogin = await adminLoginRes.json();
    const adminToken = adminLogin.tokens.accessToken;

    const modelsRes = await fetch(`${apiBaseUrl}/api/admin/models`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(modelsRes.status, 200, 'Admin must access /api/admin/models');
    const models = await modelsRes.json();
    const lmsModel = models.find((m) => m.id === 'mdl-lmstudio-vision');
    assert.ok(lmsModel, 'Seeded LM Studio vision model must be registered in DB');
    assert.equal(lmsModel.endpointUrl, 'http://127.0.0.1:1234/v1');

    const routesRes = await fetch(`${apiBaseUrl}/api/admin/model-routes`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(routesRes.status, 200);
    const routes = await routesRes.json();
    const ocrRoute = routes.find((r) => r.taskName === 'document.ocr.receipt_scan');
    assert.equal(ocrRoute?.primaryModelId, 'mdl-lmstudio-vision');

    // 4. Verify seeded Standard Taxpayer login + household + 403 on Admin endpoint
    const userLoginRes = await fetch(`${apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'taxpayer.smoke@luxtax.local',
        password: 'UserSmokePassword2026!',
      }),
    });
    assert.equal(userLoginRes.status, 200, 'Standard taxpayer login must succeed');
    const userLogin = await userLoginRes.json();
    const userToken = userLogin.tokens.accessToken;

    const forbiddenAdmin = await fetch(`${apiBaseUrl}/api/admin/models`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(forbiddenAdmin.status, 403, 'Standard taxpayer must receive 403 on /api/admin/models');

    const hhRes = await fetch(`${apiBaseUrl}/api/households`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(hhRes.status, 200);
    const households = await hhRes.json();
    assert.equal(households.length, 1);
    assert.equal(households[0].name, 'Dupont Smoke Household');

    // 5. Verify LAN thin-client same-origin CORS rewrite vs cross-site rejection through the single-port proxy
    const proxyPort = Number(new URL(webBaseUrl).port);
    const lanOrigin = `http://192.168.99.42:${proxyPort}`;
    const lanCheck = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: proxyPort,
          path: '/api/health/ready',
          method: 'GET',
          headers: {
            host: `192.168.99.42:${proxyPort}`,
            origin: lanOrigin,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(lanCheck.status, 200);
    assert.equal(lanCheck.acao, lanOrigin, 'Same-origin LAN client must receive matching ACAO header');

    const crossSiteCheck = await fetch(`${webBaseUrl}/api/health/ready`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossSiteCheck.headers.get('access-control-allow-origin'), null, 'Cross-site origin must not be allowed');

    console.log('\nALL STAGED DESKTOP SMOKE CHECKS PASSED!');
  } finally {
    await supervisor.stop().catch(() => {});
    await stopCluster({ pgBinDir: paths.postgresBinDir, pgDataDir: paths.pgDataDir }).catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nSTAGED SMOKE TEST FAILED:', err);
  process.exit(1);
});
