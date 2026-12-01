import * as fs from 'node:fs';
import * as path from 'node:path';
import { Menu, Tray, clipboard, dialog, nativeImage, shell } from 'electron';
import type { DesktopPaths } from './paths';
import { readDesktopEnvFile, readSetupState } from './config-store';
import { listLanIpv4Addresses } from './lan-proxy';
import { backupDatabase } from './postgres-manager';
import {
  probeLmStudioServer,
  startLmStudioBackground,
  stopLmStudioServer,
} from './lmstudio-manager';
import type { RunningServiceUrls } from './service-supervisor';

export interface TrayController {
  readonly refresh: () => Promise<void>;
  readonly destroy: () => void;
}

export function createDesktopTray(params: {
  readonly iconPath: string;
  readonly paths: DesktopPaths;
  readonly getServiceUrls: () => RunningServiceUrls | null;
  readonly onToggleLanAccess: (enabled: boolean) => Promise<void>;
  readonly onOpenWorkspace: () => void;
  readonly onOpenSetupWizard: () => void;
  readonly onQuit: () => Promise<void>;
}): TrayController {
  const image = fs.existsSync(params.iconPath)
    ? nativeImage.createFromPath(params.iconPath)
    : nativeImage.createEmpty();

  const tray = new Tray(image);
  tray.setToolTip('Luxembourg Personal Tax Workspace (Lux-Tax)');
  tray.on('double-click', () => params.onOpenWorkspace());

  const handleBackup = async () => {
    const env = readDesktopEnvFile(params.paths.desktopEnvPath);
    const state = readSetupState(params.paths.setupStatePath);
    if (!env?.MIGRATION_DATABASE_URL || !state) {
      dialog.showErrorBox('Backup Unavailable', 'Complete initial setup before creating a database backup.');
      return;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const defaultPath = path.join(params.paths.backupsDir, `luxtax-backup-${stamp}.sql`);
    const saveResult = await dialog.showSaveDialog({
      title: 'Backup Lux-Tax Database',
      defaultPath,
      filters: [{ name: 'PostgreSQL SQL Backup', extensions: ['sql'] }],
    });
    if (saveResult.canceled || !saveResult.filePath) return;

    try {
      const parsed = new URL(env.MIGRATION_DATABASE_URL);
      await backupDatabase({
        pgBinDir: params.paths.postgresBinDir,
        port: Number(parsed.port || state.ports.pg),
        superuser: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        dbName: parsed.pathname.replace(/^\//, '') || 'luxtax',
        outputSqlPath: saveResult.filePath,
      });
      dialog.showMessageBox({
        type: 'info',
        title: 'Backup Complete',
        message: `Tax database backed up cleanly to:\n${saveResult.filePath}`,
      });
    } catch (err) {
      dialog.showErrorBox('Backup Failed', err instanceof Error ? err.message : String(err));
    }
  };

  const refresh = async () => {
    const state = readSetupState(params.paths.setupStatePath);
    const urls = params.getServiceUrls();
    const lmsPort = state?.lmStudioPort ?? 1234;
    const lmsProbe = state?.lmStudioEnabled ? await probeLmStudioServer(lmsPort) : { running: false, loadedModels: [] };
    const lanEnabled = urls?.lanAccessEnabled ?? Boolean(state?.lanAccessEnabled);
    const webPort = state?.ports.web ?? 13000;
    const lanUrls =
      urls?.lanUrls && urls.lanUrls.length > 0
        ? urls.lanUrls
        : lanEnabled
          ? listLanIpv4Addresses().map((ip) => `http://${ip}:${webPort}`)
          : [];
    const primaryLanUrl = lanUrls[0] ?? null;

    const template: Electron.MenuItemConstructorOptions[] = [
      { label: 'Open Lux-Tax Workspace', click: () => params.onOpenWorkspace() },
      { type: 'separator' },
      {
        label: `Single-Port Proxy: ${
          lanEnabled
            ? primaryLanUrl
              ? `LAN (${primaryLanUrl})`
              : `LAN (0.0.0.0:${webPort})`
            : `Local only (127.0.0.1:${webPort})`
        }`,
        enabled: false,
      },
      ...(lanEnabled && primaryLanUrl
        ? [
            {
              label: `Copy Local Network URL (${primaryLanUrl})`,
              click: () => {
                clipboard.writeText(primaryLanUrl);
              },
            },
          ]
        : []),
      ...(state
        ? [
            {
              label: lanEnabled ? 'Disable Local Network (LAN) Access' : 'Enable Local Network (LAN) Access',
              click: async () => {
                try {
                  await params.onToggleLanAccess(!lanEnabled);
                  await refresh();
                } catch (err) {
                  dialog.showErrorBox(
                    'Network Setting Failed',
                    err instanceof Error ? err.message : String(err),
                  );
                }
              },
            },
          ]
        : []),
      { type: 'separator' },
      {
        label: `Embedded PostgreSQL: ${state ? `Running (127.0.0.1:${state.ports.pg})` : 'Not initialized'}`,
        enabled: false,
      },
      {
        label: `Offline OCR (Tesseract): ${state?.ocrEnabled ? 'Enabled (EN/FR/DE)' : 'Disabled'}`,
        enabled: false,
      },
      {
        label: `LM Studio Local AI: ${
          state?.lmStudioEnabled
            ? lmsProbe.running
              ? `Running (127.0.0.1:${lmsPort})`
              : 'Stopped'
            : 'Not configured'
        }`,
        enabled: false,
      },
      ...(state?.lmStudioEnabled
        ? [
            lmsProbe.running
              ? {
                  label: 'Stop LM Studio Local Server',
                  click: async () => {
                    await stopLmStudioServer();
                    await refresh();
                  },
                }
              : {
                  label: 'Start LM Studio Local Server',
                  click: async () => {
                    await startLmStudioBackground({
                      port: lmsPort,
                      visionModelKey: state.lmStudioVisionModelKey,
                      textModelKey: state.lmStudioTextModelKey,
                    });
                    await refresh();
                  },
                },
          ]
        : []),
      { type: 'separator' },
      { label: 'Backup Tax Database (.sql)...', click: () => void handleBackup() },
      { label: 'Add Account / Reconfigure Integrations...', click: () => params.onOpenSetupWizard() },
      { label: 'Open Local Data Folder', click: () => void shell.openPath(params.paths.userDataRoot) },
      { label: 'Open Logs Folder', click: () => void shell.openPath(params.paths.logsDir) },
      { type: 'separator' },
      { label: 'Quit Lux-Tax', click: () => void params.onQuit() },
    ];

    tray.setContextMenu(Menu.buildFromTemplate(template));
  };

  void refresh();

  return {
    refresh,
    destroy: () => tray.destroy(),
  };
}
