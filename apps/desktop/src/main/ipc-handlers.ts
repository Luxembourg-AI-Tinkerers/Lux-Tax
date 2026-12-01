import { ipcMain, type BrowserWindow } from 'electron';
import { readInstallChoices, type DesktopSetupState } from './config-store';
import { listLanIpv4Addresses } from './lan-proxy';
import { isTesseractBundled, type DesktopPaths } from './paths';
import { LMSTUDIO_MODEL_PROFILES, detectLmStudioStatus } from './lmstudio-manager';
import {
  createDefaultProvisioningDeps,
  runInitialProvisioning,
  type ProvisioningOutcome,
  type ProvisioningProgressEvent,
  type SetupWizardSubmission,
} from './provisioning-service';
import type { DesktopServiceSupervisor } from './service-supervisor';
import { wizardSubmissionSchema } from './wizard-schema';

export function registerWizardIpcHandlers(params: {
  readonly paths: DesktopPaths;
  readonly appVersion: string;
  readonly supervisor: DesktopServiceSupervisor;
  readonly getWizardWindow: () => BrowserWindow | null;
  readonly onProvisioningCompleted: (outcome: ProvisioningOutcome) => void;
  readonly onLaunchWorkspace: () => Promise<void>;
}): void {
  const deps = createDefaultProvisioningDeps(params.supervisor);
  let provisioningInFlight = false;

  ipcMain.handle('wizard:get-context', async () => {
    const installChoices = readInstallChoices(
      params.paths.installChoicesPath,
      params.paths.bundledInstallChoicesPath,
    );
    const lmStudioStatus = await detectLmStudioStatus(1234);
    const tesseractBundled = isTesseractBundled(params.paths);
    return {
      appVersion: params.appVersion,
      dataDir: params.paths.userDataRoot,
      tesseractBundled,
      lanIps: listLanIpv4Addresses(),
      installChoices,
      lmStudioStatus,
      lmStudioProfiles: Object.values(LMSTUDIO_MODEL_PROFILES),
    };
  });

  ipcMain.handle('wizard:detect-lmstudio', async (_event, port: unknown) => {
    const safePort = typeof port === 'number' && port >= 1024 && port <= 65535 ? port : 1234;
    return detectLmStudioStatus(safePort);
  });

  ipcMain.handle('wizard:run-setup', async (_event, rawPayload: unknown) => {
    if (provisioningInFlight) {
      return { ok: false, error: 'Setup is already running.' };
    }
    const parsed = wizardSubmissionSchema.safeParse(rawPayload);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return {
        ok: false,
        error: first ? `${first.path.join('.') || 'Input'}: ${first.message}` : 'Invalid setup form input',
      };
    }

    provisioningInFlight = true;
    const emit = (progressEvent: ProvisioningProgressEvent) => {
      const win = params.getWizardWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('wizard:progress', progressEvent);
      }
    };

    try {
      const outcome = await runInitialProvisioning(
        params.paths,
        parsed.data as SetupWizardSubmission,
        params.appVersion,
        emit,
        deps,
      );
      params.onProvisioningCompleted(outcome);
      return {
        ok: true,
        summary: {
          accounts: outcome.seedResult.accounts,
          households: outcome.seedResult.households,
          workspaces: outcome.seedResult.workspaces,
          adminEmails: outcome.seedResult.adminEmails,
          ocrEnabled: outcome.setupState.ocrEnabled,
          lanAccessEnabled: Boolean(outcome.urls.lanAccessEnabled),
          lanUrls: [...outcome.urls.lanUrls],
          webBaseUrl: outcome.urls.webBaseUrl,
          lmStudioEnabled: outcome.setupState.lmStudioEnabled,
          lmStudioModel: outcome.setupState.lmStudioVisionModelKey ?? null,
          lmStudioWarning: outcome.lmStudioWarning,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    } finally {
      provisioningInFlight = false;
    }
  });

  ipcMain.handle('wizard:launch-app', async () => {
    await params.onLaunchWorkspace();
    return { ok: true };
  });
}

export type { DesktopSetupState };
