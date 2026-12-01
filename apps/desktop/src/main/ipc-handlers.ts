import { ipcMain, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { bootstrapSeedSchema } from '@luxtax/validation';
import { readInstallChoices, type DesktopSetupState } from './config-store';
import { listLanIpv4Addresses } from './lan-proxy';
import { isTesseractBundled, type DesktopPaths } from './paths';
import {
  LMSTUDIO_MODEL_PROFILES,
  detectLmStudioStatus,
  validateModelSlug,
} from './lmstudio-manager';
import {
  createDefaultProvisioningDeps,
  runInitialProvisioning,
  type ProvisioningOutcome,
  type ProvisioningProgressEvent,
  type SetupWizardSubmission,
} from './provisioning-service';
import type { DesktopServiceSupervisor } from './service-supervisor';

const wizardSubmissionSchema = bootstrapSeedSchema.and(
  z.object({
    enableOcr: z.boolean().default(true),
    enableLanAccess: z.boolean().default(true),
    lmStudio: z
      .object({
        enabled: z.boolean().default(false),
        profile: z.enum(['compact-multimodal', 'high-accuracy-pair', 'custom']).default('compact-multimodal'),
        customVisionSlug: z.string().trim().optional(),
        customTextSlug: z.string().trim().optional(),
        port: z.number().int().min(1024).max(65535).default(1234),
        autoStart: z.boolean().default(true),
        continueOnError: z.boolean().default(false),
      })
      .superRefine((cfg, ctx) => {
        if (cfg.enabled && cfg.profile === 'custom') {
          try {
            validateModelSlug(cfg.customVisionSlug ?? '');
          } catch (e) {
            ctx.addIssue({
              code: 'custom',
              path: ['customVisionSlug'],
              message: e instanceof Error ? e.message : 'Invalid custom vision model slug',
            });
          }
          if (cfg.customTextSlug?.trim()) {
            try {
              validateModelSlug(cfg.customTextSlug);
            } catch (e) {
              ctx.addIssue({
                code: 'custom',
                path: ['customTextSlug'],
                message: e instanceof Error ? e.message : 'Invalid custom text model slug',
              });
            }
          }
        }
      }),
  }),
);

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
    const installChoices = readInstallChoices(params.paths.installChoicesPath);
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
