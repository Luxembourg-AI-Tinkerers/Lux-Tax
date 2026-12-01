interface WizardContextResponse {
  appVersion: string;
  dataDir: string;
  tesseractBundled: boolean;
  lanIps: string[];
  installChoices: {
    installTesseract: boolean;
    enableLmStudio: boolean;
  };
  lmStudioStatus: {
    installed: boolean;
    lmsPath: string | null;
    serverRunning: boolean;
    port: number;
    loadedModels: string[];
    downloadedModelsCount: number;
  };
}

interface WizardProgressEvent {
  stepId: string;
  status: 'running' | 'done' | 'skipped' | 'warning' | 'error';
  message: string;
  percent?: number;
}

interface WizardRunResponse {
  ok: boolean;
  error?: string;
  summary?: {
    accounts: Array<{
      email: string;
      firstName: string;
      lastName: string;
      isAdmin: boolean;
      householdRole: string;
    }>;
    households: Array<{ name: string }>;
    workspaces: Array<{ taxYear: number; taxClass: string }>;
    adminEmails: string[];
    ocrEnabled: boolean;
    lanAccessEnabled: boolean;
    lanUrls: string[];
    webBaseUrl: string;
    lmStudioEnabled: boolean;
    lmStudioModel: string | null;
    lmStudioWarning: string | null;
  };
}

interface LuxTaxWizardApi {
  getContext: () => Promise<WizardContextResponse>;
  detectLmStudio: (port: number) => Promise<WizardContextResponse['lmStudioStatus']>;
  runSetup: (payload: unknown) => Promise<WizardRunResponse>;
  launchApp: () => Promise<{ ok: boolean }>;
  onProgress: (listener: (event: WizardProgressEvent) => void) => () => void;
}

interface Window {
  luxtaxWizard: LuxTaxWizardApi;
}

(() => {
  const COMMON_PASSWORDS = new Set([
    'password1',
    'password12',
    'password123',
    'passw0rd1',
    '12345678',
    '123456789',
    'qwerty12',
    'qwerty123',
    'letmein1',
    'welcome1',
    'iloveyou1',
    'admin123',
  ]);

  let currentStep = 1;
  let tesseractBundled = false;

  const byId = <T extends HTMLElement>(id: string): T => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing wizard element #${id}`);
    return el as T;
  };

  const errorBanner = byId<HTMLDivElement>('form-error');
  const setupLog = byId<HTMLPreElement>('setup-log');

  function showError(msg: string | null): void {
    if (!msg) {
      errorBanner.textContent = '';
      errorBanner.classList.add('hidden');
      return;
    }
    errorBanner.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function appendLog(line: string): void {
    const time = new Date().toLocaleTimeString();
    setupLog.textContent += `[${time}] ${line}\n`;
    setupLog.scrollTop = setupLog.scrollHeight;
  }

  function selectedPreset(): string {
    const checked = document.querySelector<HTMLInputElement>('input[name="preset"]:checked');
    return checked?.value ?? 'TAXPAYER_SINGLE';
  }

  function selectedLmsProfile(): string {
    const checked = document.querySelector<HTMLInputElement>('input[name="lms-profile"]:checked');
    return checked?.value ?? 'compact-multimodal';
  }

  function goToStep(step: number): void {
    currentStep = step;
    showError(null);
    document.querySelectorAll<HTMLElement>('.step-panel').forEach((panel) => {
      panel.classList.toggle('hidden', Number(panel.dataset.step) !== step);
    });
    document.querySelectorAll<HTMLElement>('[data-step-pill]').forEach((pill) => {
      const idx = Number(pill.dataset.stepPill);
      pill.classList.toggle('active', idx === step);
      pill.classList.toggle('done', idx < step);
    });
  }

  function syncPresetUi(): void {
    const preset = selectedPreset();
    document.querySelectorAll<HTMLElement>('[data-preset-card]').forEach((card) => {
      card.classList.toggle('selected', card.dataset.presetCard === preset);
    });

    const secondarySection = byId<HTMLElement>('secondary-section');
    const primaryHeading = byId<HTMLElement>('primary-heading');
    const secondaryHeading = byId<HTMLElement>('secondary-heading');
    const taxClassSelect = byId<HTMLSelectElement>('tax-class');

    if (preset === 'TAXPAYER_JOINT') {
      primaryHeading.textContent = 'Primary Taxpayer Account';
      secondaryHeading.textContent = 'Spouse / Co-Filer Account';
      secondarySection.classList.remove('hidden');
      taxClassSelect.value = 'CLASS_2';
    } else if (preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER') {
      primaryHeading.textContent = 'Platform Administrator Account';
      secondaryHeading.textContent = 'Standard Taxpayer Account';
      secondarySection.classList.remove('hidden');
    } else if (preset === 'ADMIN_AND_TAXPAYER') {
      primaryHeading.textContent = 'Platform Administrator & Taxpayer Account';
      secondarySection.classList.add('hidden');
    } else {
      primaryHeading.textContent = 'Primary Taxpayer Account';
      secondarySection.classList.add('hidden');
    }
  }

  function validatePassword(pw: string, confirm: string, label: string): string | null {
    if (pw.length < 8) return `${label}: password must be at least 8 characters long.`;
    if (pw.length > 128) return `${label}: password must be under 128 characters.`;
    if (!/[A-Za-z]/.test(pw)) return `${label}: password must include at least one letter.`;
    if (!/[0-9]/.test(pw)) return `${label}: password must include at least one number.`;
    if (COMMON_PASSWORDS.has(pw.toLowerCase())) {
      return `${label}: password is too common; please pick a stronger password.`;
    }
    if (pw !== confirm) return `${label}: passwords do not match.`;
    return null;
  }

  function validateStep2(): string | null {
    const preset = selectedPreset();
    const first = byId<HTMLInputElement>('primary-first').value.trim();
    const last = byId<HTMLInputElement>('primary-last').value.trim();
    const email = byId<HTMLInputElement>('primary-email').value.trim();
    const pw = byId<HTMLInputElement>('primary-password').value;
    const pwConfirm = byId<HTMLInputElement>('primary-password-confirm').value;

    if (!first || !last) return 'Please enter first and last name for the primary account.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Please enter a valid primary email address.';
    const primaryPwErr = validatePassword(pw, pwConfirm, 'Primary account');
    if (primaryPwErr) return primaryPwErr;

    const needsSecondary = preset === 'TAXPAYER_JOINT' || preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER';
    if (needsSecondary) {
      const sFirst = byId<HTMLInputElement>('secondary-first').value.trim();
      const sLast = byId<HTMLInputElement>('secondary-last').value.trim();
      const sEmail = byId<HTMLInputElement>('secondary-email').value.trim();
      const sPw = byId<HTMLInputElement>('secondary-password').value;
      const sPwConfirm = byId<HTMLInputElement>('secondary-password-confirm').value;

      if (!sFirst || !sLast) return 'Please enter first and last name for the second account.';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sEmail)) return 'Please enter a valid email address for the second account.';
      if (sEmail.toLowerCase() === email.toLowerCase()) {
        return 'Primary and secondary accounts must use different email addresses.';
      }
      const secPwErr = validatePassword(sPw, sPwConfirm, 'Second account');
      if (secPwErr) return secPwErr;
    }

    const hhName = byId<HTMLInputElement>('household-name').value.trim();
    if (!hhName) return 'Please enter a household name.';
    return null;
  }

  function syncLmStudioUi(): void {
    const enabled = byId<HTMLInputElement>('enable-lmstudio').checked;
    byId<HTMLElement>('lmstudio-options').classList.toggle('hidden', !enabled);
    const isCustom = selectedLmsProfile() === 'custom';
    byId<HTMLElement>('custom-slug-fields').classList.toggle('hidden', !isCustom);
  }

  function renderLmStudioStatus(status: WizardContextResponse['lmStudioStatus']): void {
    const bar = byId<HTMLElement>('lms-status-bar');
    if (status.installed) {
      const serverNote = status.serverRunning
        ? `Server online on 127.0.0.1:${status.port} (${status.loadedModels.length} loaded)`
        : `Installed (${status.downloadedModelsCount} local model(s) on disk) — server will auto-start`;
      bar.textContent = `LM Studio detected: ${serverNote}`;
    } else {
      bar.textContent =
        'LM Studio not detected yet — ticking this box will auto-install LM Studio, download the required model(s), and configure Lux-Tax routes automatically.';
    }
  }

  function resetProgressUi(): void {
    setupLog.textContent = '';
    byId<HTMLElement>('download-bar-wrap').classList.add('hidden');
    byId<HTMLElement>('step4-error-actions').classList.add('hidden');
    document.querySelectorAll<HTMLLIElement>('[data-progress-step]').forEach((li) => {
      li.className = '';
      const small = li.querySelector('small');
      if (small) small.textContent = 'Waiting...';
    });
  }

  function handleProgressEvent(evt: WizardProgressEvent): void {
    appendLog(`[${evt.stepId.toUpperCase()} / ${evt.status}] ${evt.message}`);
    const row = document.querySelector<HTMLLIElement>(`[data-progress-step="${evt.stepId}"]`);
    if (row) {
      row.className = `status-${evt.status}`;
      const small = row.querySelector('small');
      if (small) small.textContent = evt.message;
    }

    const barWrap = byId<HTMLElement>('download-bar-wrap');
    if (evt.stepId === 'lmstudio' && typeof evt.percent === 'number' && evt.status === 'running') {
      barWrap.classList.remove('hidden');
      byId<HTMLElement>('download-bar-text').textContent = evt.message;
      byId<HTMLElement>('download-bar-pct').textContent = `${evt.percent}%`;
      byId<HTMLElement>('download-bar-fill').style.width = `${evt.percent}%`;
    } else if (evt.stepId === 'lmstudio' && evt.status !== 'running') {
      barWrap.classList.add('hidden');
    }
  }

  function buildSubmissionPayload(): Record<string, unknown> {
    const preset = selectedPreset();
    const isAdmin = preset === 'ADMIN_AND_TAXPAYER' || preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER';
    const needsSecondary = preset === 'TAXPAYER_JOINT' || preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER';
    const lmsEnabled = byId<HTMLInputElement>('enable-lmstudio').checked;
    const lmsPort = Number(byId<HTMLInputElement>('lms-port').value) || 1234;

    return {
      preset,
      primaryUser: {
        firstName: byId<HTMLInputElement>('primary-first').value.trim(),
        lastName: byId<HTMLInputElement>('primary-last').value.trim(),
        email: byId<HTMLInputElement>('primary-email').value.trim(),
        password: byId<HTMLInputElement>('primary-password').value,
        isAdmin,
      },
      ...(needsSecondary
        ? {
            secondaryUser: {
              firstName: byId<HTMLInputElement>('secondary-first').value.trim(),
              lastName: byId<HTMLInputElement>('secondary-last').value.trim(),
              email: byId<HTMLInputElement>('secondary-email').value.trim(),
              password: byId<HTMLInputElement>('secondary-password').value,
              role: preset === 'TAXPAYER_JOINT' ? 'CO_FILER' : 'PRIMARY_FILER',
            },
          }
        : {}),
      household: {
        name: byId<HTMLInputElement>('household-name').value.trim(),
        taxYear: Number(byId<HTMLSelectElement>('tax-year').value) === 2026 ? 2026 : 2025,
        taxClass: byId<HTMLSelectElement>('tax-class').value,
        taxResidence: byId<HTMLSelectElement>('tax-residence').value,
      },
      includeDemoData: byId<HTMLInputElement>('include-demo-data').checked,
      enableOcr: tesseractBundled && byId<HTMLInputElement>('enable-ocr').checked,
      enableLanAccess: byId<HTMLInputElement>('enable-lan-access').checked,
      lmStudio: {
        enabled: lmsEnabled,
        profile: selectedLmsProfile(),
        customVisionSlug: byId<HTMLInputElement>('custom-vision-slug').value.trim() || undefined,
        customTextSlug: byId<HTMLInputElement>('custom-text-slug').value.trim() || undefined,
        port: lmsPort,
        autoStart: byId<HTMLInputElement>('lms-autostart').checked,
        continueOnError: byId<HTMLInputElement>('lms-continue-on-error').checked,
      },
    };
  }

  function renderSummary(summary: NonNullable<WizardRunResponse['summary']>): void {
    const accountsEl = byId<HTMLUListElement>('summary-accounts');
    accountsEl.textContent = '';
    for (const acc of summary.accounts) {
      const li = document.createElement('li');
      const roleLabel = acc.isAdmin
        ? `Platform Admin & ${acc.householdRole}`
        : acc.householdRole;
      li.textContent = `${acc.firstName} ${acc.lastName} (${acc.email}) — ${roleLabel}`;
      accountsEl.appendChild(li);
    }

    const servicesEl = byId<HTMLUListElement>('summary-services');
    servicesEl.textContent = '';
    const items = [
      `Single-Port Reverse Proxy: ${
        summary.lanAccessEnabled
          ? summary.lanUrls.length > 0
            ? `LAN Enabled (${summary.lanUrls.join(', ')})`
            : `LAN Enabled (${summary.webBaseUrl})`
          : `Local only (${summary.webBaseUrl})`
      }`,
      'Embedded PostgreSQL Database: Running locally (127.0.0.1)',
      `Offline Tesseract OCR (EN/FR/DE): ${summary.ocrEnabled ? 'Enabled' : 'Disabled'}`,
      `LM Studio Local AI: ${
        summary.lmStudioEnabled
          ? `Enabled & routed (${summary.lmStudioModel ?? 'configured'})`
          : 'Not configured'
      }`,
    ];
    for (const text of items) {
      const li = document.createElement('li');
      li.textContent = text;
      servicesEl.appendChild(li);
    }

    const warningEl = byId<HTMLElement>('summary-warning');
    if (summary.lmStudioWarning) {
      warningEl.textContent = summary.lmStudioWarning;
      warningEl.classList.remove('hidden');
    } else {
      warningEl.classList.add('hidden');
    }
  }

  async function runSetup(): Promise<void> {
    if (byId<HTMLInputElement>('enable-lmstudio').checked && selectedLmsProfile() === 'custom') {
      const slug = byId<HTMLInputElement>('custom-vision-slug').value.trim();
      if (!slug) {
        showError('Please enter a custom LM Studio vision model slug (e.g. qwen/qwen3-vl-4b).');
        return;
      }
    }

    goToStep(4);
    resetProgressUi();
    appendLog('Starting Lux-Tax local provisioning...');

    const result = await window.luxtaxWizard.runSetup(buildSubmissionPayload());
    if (!result.ok || !result.summary) {
      showError(result.error ?? 'Setup failed. Inspect the live setup log for details.');
      byId<HTMLElement>('step4-error-actions').classList.remove('hidden');
      return;
    }

    renderSummary(result.summary);
    goToStep(5);
  }

  async function init(): Promise<void> {
    window.luxtaxWizard.onProgress(handleProgressEvent);

    document.querySelectorAll<HTMLInputElement>('input[name="preset"]').forEach((radio) => {
      radio.addEventListener('change', syncPresetUi);
    });

    byId<HTMLInputElement>('primary-last').addEventListener('blur', () => {
      const hhInput = byId<HTMLInputElement>('household-name');
      const last = byId<HTMLInputElement>('primary-last').value.trim();
      if (!hhInput.value.trim() && last) {
        hhInput.value = `${last} Household`;
      }
    });

    byId<HTMLInputElement>('enable-lmstudio').addEventListener('change', syncLmStudioUi);
    document.querySelectorAll<HTMLInputElement>('input[name="lms-profile"]').forEach((radio) => {
      radio.addEventListener('change', syncLmStudioUi);
    });

    byId<HTMLButtonElement>('btn-step1-next').addEventListener('click', () => goToStep(2));
    byId<HTMLButtonElement>('btn-step2-back').addEventListener('click', () => goToStep(1));
    byId<HTMLButtonElement>('btn-step2-next').addEventListener('click', () => {
      const err = validateStep2();
      if (err) {
        showError(err);
        return;
      }
      goToStep(3);
    });
    byId<HTMLButtonElement>('btn-step3-back').addEventListener('click', () => goToStep(2));
    byId<HTMLButtonElement>('btn-start-setup').addEventListener('click', () => void runSetup());
    byId<HTMLButtonElement>('btn-step4-back').addEventListener('click', () => goToStep(3));
    byId<HTMLButtonElement>('btn-step4-retry').addEventListener('click', () => void runSetup());

    byId<HTMLButtonElement>('btn-recheck-lms').addEventListener('click', async () => {
      const port = Number(byId<HTMLInputElement>('lms-port').value) || 1234;
      byId<HTMLElement>('lms-status-bar').textContent = 'Checking LM Studio...';
      const status = await window.luxtaxWizard.detectLmStudio(port);
      renderLmStudioStatus(status);
    });

    byId<HTMLButtonElement>('btn-launch-workspace').addEventListener('click', async () => {
      await window.luxtaxWizard.launchApp();
    });

    const ctx = await window.luxtaxWizard.getContext();
    byId<HTMLElement>('app-version').textContent = `v${ctx.appVersion}`;
    byId<HTMLElement>('data-dir-hint').textContent = `Data location: ${ctx.dataDir}`;

    tesseractBundled = ctx.tesseractBundled;
    const ocrCheckbox = byId<HTMLInputElement>('enable-ocr');
    const ocrText = byId<HTMLElement>('ocr-status-text');
    if (ctx.tesseractBundled) {
      ocrCheckbox.checked = ctx.installChoices.installTesseract;
      ocrText.textContent = 'Bundled offline Tesseract OCR (fra + eng + deu) detected and ready.';
    } else {
      ocrCheckbox.checked = false;
      ocrCheckbox.disabled = true;
      ocrText.textContent =
        'Not installed during setup. Native PDF text extraction works out of the box; re-run installer to add offline OCR.';
    }

    const lanText = byId<HTMLElement>('lan-status-text');
    if (ctx.lanIps && ctx.lanIps.length > 0) {
      const previewUrls = ctx.lanIps.map((ip) => `http://${ip}:13000`).join(', ');
      lanText.textContent = `Other devices on your local network can open ${previewUrls} through this PC's single-port proxy. PostgreSQL, API, and LM Studio remain strictly on 127.0.0.1. Toggleable anytime from the system tray.`;
    }

    byId<HTMLInputElement>('enable-lmstudio').checked = ctx.installChoices.enableLmStudio;
    renderLmStudioStatus(ctx.lmStudioStatus);
    syncPresetUi();
    syncLmStudioUi();
  }

  window.addEventListener('DOMContentLoaded', () => {
    void init();
  });
})();
