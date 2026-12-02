import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserWindow, app, dialog, shell } from 'electron';
import {
  buildDesktopEnv,
  readDesktopEnvFile,
  readInstallChoices,
  readSetupState,
  writeDesktopEnvFile,
  writeSetupState,
} from './config-store';
import { ensureDesktopDirectories, isTesseractBundled, resolveDesktopPaths } from './paths';
import { allocateDesktopPorts } from './port-allocator';
import {
  isClusterInitialized,
  readRunningClusterPort,
  startCluster,
  stopCluster,
} from './postgres-manager';
import { startLmStudioBackground } from './lmstudio-manager';
import { DesktopServiceSupervisor, runNodeScriptWithStdinJson, type RunningServiceUrls } from './service-supervisor';
import { registerWizardIpcHandlers } from './ipc-handlers';
import { createDesktopTray, type TrayController } from './tray-menu';
import {
  detectExistingInstallation,
  type ProvisioningOutcome,
  type UpgradeOutcome,
} from './provisioning-service';

const supervisor = new DesktopServiceSupervisor();
let mainWindow: BrowserWindow | null = null;
let wizardWindow: BrowserWindow | null = null;
let currentWizardMode: 'auto' | 'add-account' = 'auto';
let tray: TrayController | null = null;
let isQuitting = false;
let latestUrls: RunningServiceUrls | null = null;

const desktopPaths = resolveDesktopPaths({
  isPackaged: app.isPackaged,
  appDir: path.resolve(__dirname, '../..'),
});

function resolveAppIconPath(): string {
  const candidates = [
    path.join(desktopPaths.resourcesDir, 'assets', 'icon.ico'),
    path.resolve(__dirname, '../../assets/icon.ico'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

function resolveTrayIconPath(): string {
  const candidates = [
    path.join(desktopPaths.resourcesDir, 'assets', 'tray-icon.png'),
    path.resolve(__dirname, '../../assets/tray-icon.png'),
    resolveAppIconPath(),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function createSplashHtml(message: string): string {
  const safeMsg = message.replace(/[<>&"]/g, '');
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><head><meta charset="utf-8"><title>Lux-Tax</title>
<style>
  body { margin:0; font-family: "Segoe UI", system-ui, sans-serif; background:#0e1014; color:#f4f4f5;
         display:flex; align-items:center; justify-content:center; height:100vh; }
  .card { width:380px; background:#161920; border:1px solid #27272a; border-radius:16px; padding:32px; text-align:center; }
  .badge { width:48px; height:48px; border-radius:14px; background:#09090b; color:#38bdf8;
           display:flex; align-items:center; justify-content:center; margin:0 auto 16px; font-weight:800; font-size:20px; border:1px solid #27272a; }
  h1 { margin:0 0 8px; font-size:16px; font-weight:700; }
  p { margin:0 0 20px; font-size:13px; color:#a1a1aa; }
  .bar { height:5px; background:#27272a; border-radius:999px; overflow:hidden; }
  .bar > div { width:45%; height:100%; background:#38bdf8; animation: slide 1.2s ease-in-out infinite; }
  @keyframes slide { 0%{transform:translateX(-100%)} 100%{transform:translateX(260%)} }
</style></head><body>
  <div class="card">
    <div class="badge">LT</div>
    <h1>Luxembourg Personal Tax Workspace</h1>
    <p>${safeMsg}</p>
    <div class="bar"><div></div></div>
  </div>
</body></html>`)}`;
}

async function bootConfiguredRuntime(): Promise<RunningServiceUrls> {
  if (supervisor.isRunning && supervisor.urls) {
    return supervisor.urls;
  }

  ensureDesktopDirectories(desktopPaths);
  const setupState = readSetupState(desktopPaths.setupStatePath);
  const storedEnv = readDesktopEnvFile(desktopPaths.desktopEnvPath);

  if (!setupState || !storedEnv || !isClusterInitialized(desktopPaths.pgDataDir)) {
    throw new Error('Desktop configuration is incomplete; setup wizard is required.');
  }

  const lanAccessEnabled =
    typeof setupState.lanAccessEnabled === 'boolean'
      ? setupState.lanAccessEnabled
      : storedEnv.LUXTAX_LAN_ACCESS === 'true';

  // Re-verify preferred ports in case another local process took one, while
  // reusing our own embedded PostgreSQL cluster's port if it is already running.
  const runningPgPort = readRunningClusterPort(desktopPaths.pgDataDir);
  const ports = await allocateDesktopPorts({
    pgPort: runningPgPort ?? setupState.ports.pg,
    reusePgPort: runningPgPort ?? undefined,
    apiPort: setupState.ports.api,
    webPort: setupState.ports.web,
    webInternalPort: setupState.ports.webInternal ?? setupState.ports.web + 2,
    lanAccessEnabled,
  });

  const migUrl = new URL(storedEnv.MIGRATION_DATABASE_URL);
  const appUrl = new URL(storedEnv.DATABASE_URL);
  const dbName = appUrl.pathname.replace(/^\//, '') || 'luxtax';

  const installChoices = readInstallChoices(
    desktopPaths.installChoicesPath,
    desktopPaths.bundledInstallChoicesPath,
  );
  const ocrBundled = isTesseractBundled(desktopPaths);
  const isNewInstallerRun = Boolean(
    installChoices.installerRunId && installChoices.installerRunId !== setupState.handledInstallerRunId,
  );
  const effectiveOcrEnabled = !ocrBundled
    ? false
    : isNewInstallerRun
      ? installChoices.installTesseract
      : setupState.ocrEnabled;

  const runtimeEnv = buildDesktopEnv({
    apiPort: ports.apiPort,
    webPort: ports.webPort,
    webInternalPort: ports.webInternalPort,
    pgPort: ports.pgPort,
    lanAccessEnabled,
    dbName,
    adminDbUser: decodeURIComponent(migUrl.username),
    adminDbPassword: decodeURIComponent(migUrl.password),
    appDbUser: decodeURIComponent(appUrl.username),
    appDbPassword: decodeURIComponent(appUrl.password),
    jwtAccessSecret: storedEnv.JWT_ACCESS_SECRET,
    modelKeyEncryptionKey: storedEnv.MODEL_KEY_ENCRYPTION_KEY,
    adminEmails: (storedEnv.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean),
    uploadDir: desktopPaths.uploadsDir,
    tmpDir: desktopPaths.tmpDir,
    tesseractPath: effectiveOcrEnabled ? desktopPaths.tesseractExePath : null,
    tessdataDir: effectiveOcrEnabled ? desktopPaths.tessdataDir : null,
    lmStudio: setupState.lmStudioEnabled
      ? {
          enabled: true,
          port: setupState.lmStudioPort,
          autoStart: setupState.lmStudioAutoStart,
          visionModelKey: setupState.lmStudioVisionModelKey,
          visionIdentifier:
            storedEnv.LMSTUDIO_VISION_IDENTIFIER || setupState.lmStudioVisionModelKey || 'luxtax-vision',
          textModelKey: setupState.lmStudioTextModelKey,
          textIdentifier:
            storedEnv.LMSTUDIO_TEXT_IDENTIFIER || setupState.lmStudioTextModelKey || 'luxtax-text',
        }
      : { enabled: false, port: setupState.lmStudioPort, autoStart: false },
  });

  const currentAppVersion = app.getVersion();
  const versionChanged = setupState.appVersion !== currentAppVersion;
  const envChanged =
    ports.pgPort !== setupState.ports.pg ||
    ports.apiPort !== setupState.ports.api ||
    ports.webPort !== setupState.ports.web ||
    ports.webInternalPort !== setupState.ports.webInternal ||
    effectiveOcrEnabled !== setupState.ocrEnabled ||
    storedEnv.TRUST_PROXY !== runtimeEnv.TRUST_PROXY ||
    storedEnv.LUXTAX_LAN_ACCESS !== runtimeEnv.LUXTAX_LAN_ACCESS ||
    storedEnv.LOCAL_MODEL_ALLOWED_ORIGINS !== runtimeEnv.LOCAL_MODEL_ALLOWED_ORIGINS ||
    (storedEnv.OCR_TESSERACT_PATH ?? '') !== (runtimeEnv.OCR_TESSERACT_PATH ?? '') ||
    (storedEnv.TESSDATA_PREFIX ?? '') !== (runtimeEnv.TESSDATA_PREFIX ?? '');

  if (envChanged) {
    writeDesktopEnvFile(desktopPaths.desktopEnvPath, runtimeEnv);
  }

  await startCluster({
    pgBinDir: desktopPaths.postgresBinDir,
    pgDataDir: desktopPaths.pgDataDir,
    port: ports.pgPort,
    logFile: path.join(desktopPaths.logsDir, 'postgres.log'),
  });

  // Apply any newly shipped schema migrations automatically after app upgrades.
  await runNodeScriptWithStdinJson({
    scriptPath: path.join(desktopPaths.apiDir, 'dist', 'src', 'prisma', 'migrate-cli.js'),
    cwd: desktopPaths.apiDir,
    env: {},
    stdinPayload: {
      databaseUrl: runtimeEnv.MIGRATION_DATABASE_URL,
      migrationsDir: desktopPaths.migrationsDir,
    },
    timeoutMs: 90_000,
  });

  if (envChanged || versionChanged || isNewInstallerRun) {
    writeSetupState(desktopPaths.setupStatePath, {
      ...setupState,
      appVersion: currentAppVersion,
      ...(versionChanged ? { updatedAt: new Date().toISOString() } : {}),
      handledInstallerRunId: installChoices.installerRunId ?? setupState.handledInstallerRunId,
      ocrEnabled: effectiveOcrEnabled,
      lanAccessEnabled,
      ports: {
        pg: ports.pgPort,
        api: ports.apiPort,
        web: ports.webPort,
        webInternal: ports.webInternalPort,
      },
    });
  }

  const urls = await supervisor.start(desktopPaths, runtimeEnv);
  latestUrls = urls;

  // Non-blocking LM Studio warm-up in the background if configured & autostart enabled.
  if (setupState.lmStudioEnabled && setupState.lmStudioAutoStart) {
    void startLmStudioBackground({
      port: setupState.lmStudioPort,
      visionModelKey: setupState.lmStudioVisionModelKey,
      visionIdentifier: runtimeEnv.LMSTUDIO_VISION_IDENTIFIER || 'luxtax-vision',
      textModelKey: setupState.lmStudioTextModelKey,
      textIdentifier: runtimeEnv.LMSTUDIO_TEXT_IDENTIFIER || 'luxtax-text',
    }).then(() => tray?.refresh());
  }

  return urls;
}

function openWorkspaceWindow(urls: RunningServiceUrls): void {
  const setupState = readSetupState(desktopPaths.setupStatePath);
  const additionalArguments = [
    `--luxtax-api-url=${urls.apiBaseUrl}`,
    `--luxtax-version=${app.getVersion()}`,
    `--luxtax-ocr=${setupState?.ocrEnabled ? '1' : '0'}`,
    `--luxtax-lmstudio=${setupState?.lmStudioEnabled ? '1' : '0'}`,
  ];

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    title: 'Luxembourg Personal Tax Workspace',
    icon: resolveAppIconPath(),
    backgroundColor: '#0e1014',
    webPreferences: {
      preload: path.join(__dirname, '../preload/app-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  // Guard navigation and popups: keep internal localhost navigation inside the
  // app, and route official HTTPS links (MyGuichet, ACD, Legilux) to the OS browser.
  const allowedOrigin = new URL(urls.webBaseUrl).origin;
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const targetOrigin = new URL(targetUrl).origin;
      if (targetOrigin !== allowedOrigin) {
        event.preventDefault();
        if (isSafeExternalUrl(targetUrl)) {
          void shell.openExternal(targetUrl);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadURL(`${urls.webBaseUrl}/login`);
}

function openSetupWizardWindow(mode: 'auto' | 'add-account' = 'auto'): void {
  currentWizardMode = mode;
  if (wizardWindow && !wizardWindow.isDestroyed()) {
    wizardWindow.show();
    wizardWindow.focus();
    return;
  }

  const hasExisting = Boolean(detectExistingInstallation(desktopPaths));
  const title =
    mode === 'add-account'
      ? 'Lux-Tax — Add Account'
      : hasExisting
        ? 'Lux-Tax — Update & Configure Installation'
        : 'Lux-Tax Initial Setup Wizard';

  wizardWindow = new BrowserWindow({
    width: 860,
    height: 760,
    minWidth: 760,
    minHeight: 640,
    title,
    icon: resolveAppIconPath(),
    backgroundColor: '#0e1014',
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/wizard-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  wizardWindow.setMenuBarVisibility(false);
  wizardWindow.on('closed', () => {
    wizardWindow = null;
    if (!mainWindow && !latestUrls && !readSetupState(desktopPaths.setupStatePath)) {
      void shutdownAndQuit();
    }
  });

  const wizardHtmlPath = path.resolve(__dirname, '../wizard/index.html');
  void wizardWindow.loadFile(wizardHtmlPath);
}

async function shutdownAndQuit(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;

  try {
    await supervisor.stop();
  } catch {
    // ignore
  }
  try {
    await stopCluster({
      pgBinDir: desktopPaths.postgresBinDir,
      pgDataDir: desktopPaths.pgDataDir,
    });
  } catch {
    // ignore
  }

  tray?.destroy();
  tray = null;
  app.quit();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (wizardWindow && !wizardWindow.isDestroyed()) {
      wizardWindow.show();
      wizardWindow.focus();
    }
  });

  app.on('before-quit', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      void shutdownAndQuit();
    }
  });

  app.whenReady().then(async () => {
    ensureDesktopDirectories(desktopPaths);

    registerWizardIpcHandlers({
      paths: desktopPaths,
      appVersion: app.getVersion(),
      supervisor,
      getWizardWindow: () => wizardWindow,
      getWizardMode: () => currentWizardMode,
      onProvisioningCompleted: (outcome: ProvisioningOutcome) => {
        latestUrls = outcome.urls;
        void tray?.refresh();
      },
      onUpdateCompleted: (outcome: UpgradeOutcome) => {
        latestUrls = outcome.urls;
        void tray?.refresh();
      },
      onLaunchWorkspace: async () => {
        const urls = latestUrls ?? (await bootConfiguredRuntime());
        openWorkspaceWindow(urls);
        if (wizardWindow && !wizardWindow.isDestroyed()) {
          wizardWindow.close();
        }
      },
    });

    tray = createDesktopTray({
      iconPath: resolveTrayIconPath(),
      paths: desktopPaths,
      getServiceUrls: () => latestUrls ?? supervisor.urls,
      onToggleLanAccess: async (enabled: boolean) => {
        const state = readSetupState(desktopPaths.setupStatePath);
        const storedEnv = readDesktopEnvFile(desktopPaths.desktopEnvPath);
        if (state) {
          writeSetupState(desktopPaths.setupStatePath, { ...state, lanAccessEnabled: enabled });
        }
        if (storedEnv) {
          writeDesktopEnvFile(desktopPaths.desktopEnvPath, {
            ...storedEnv,
            LUXTAX_LAN_ACCESS: enabled ? 'true' : 'false',
          });
        }
        if (supervisor.isRunning) {
          latestUrls = await supervisor.setLanAccess(enabled);
        }
      },
      onOpenWorkspace: () => {
        if (latestUrls) {
          openWorkspaceWindow(latestUrls);
        } else {
          openSetupWizardWindow();
        }
      },
      onOpenSetupWizard: () => openSetupWizardWindow(),
      onQuit: () => shutdownAndQuit(),
    });

    const forceAddAccount = process.argv.includes('--add-account');
    const forceSetup = process.argv.includes('--setup') || forceAddAccount;
    const existingSetup = readSetupState(desktopPaths.setupStatePath);
    const installChoices = readInstallChoices(
      desktopPaths.installChoicesPath,
      desktopPaths.bundledInstallChoicesPath,
    );
    const pendingLmStudioFromInstaller =
      Boolean(existingSetup) &&
      installChoices.enableLmStudio &&
      !existingSetup!.lmStudioEnabled &&
      Boolean(installChoices.installerRunId) &&
      installChoices.installerRunId !== existingSetup!.handledInstallerRunId;

    if (
      forceSetup ||
      !existingSetup ||
      !isClusterInitialized(desktopPaths.pgDataDir) ||
      pendingLmStudioFromInstaller
    ) {
      openSetupWizardWindow(forceAddAccount ? 'add-account' : 'auto');
      return;
    }

    // Show clean splash window while embedded PostgreSQL, API, and Web warm up.
    const splash = new BrowserWindow({
      width: 440,
      height: 280,
      frame: false,
      resizable: false,
      icon: resolveAppIconPath(),
      backgroundColor: '#0e1014',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const splashMessage =
      existingSetup.appVersion !== app.getVersion()
        ? `Updating Lux-Tax (v${existingSetup.appVersion} -> v${app.getVersion()}) and applying database migrations...`
        : 'Starting local database and Luxembourg tax engine...';
    void splash.loadURL(createSplashHtml(splashMessage));

    try {
      const urls = await bootConfiguredRuntime();
      splash.close();
      openWorkspaceWindow(urls);
      void tray?.refresh();
    } catch (err) {
      splash.close();
      const message = err instanceof Error ? err.message : String(err);
      const choice = await dialog.showMessageBox({
        type: 'error',
        title: 'Lux-Tax Startup Error',
        message: 'Lux-Tax could not start its local services.',
        detail: `${message}\n\nLogs are located in: ${desktopPaths.logsDir}`,
        buttons: ['Open Setup Wizard', 'Open Logs', 'Quit'],
        defaultId: 0,
      });
      if (choice.response === 0) {
        openSetupWizardWindow();
      } else if (choice.response === 1) {
        void shell.openPath(desktopPaths.logsDir);
        void shutdownAndQuit();
      } else {
        void shutdownAndQuit();
      }
    }
  });
}
