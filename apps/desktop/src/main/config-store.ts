import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SetupAccountPreset } from '@luxtax/validation';

export interface InstallChoices {
  readonly installTesseract: boolean;
  readonly enableLmStudio: boolean;
  readonly installerRunId?: string;
  readonly isUpgrade?: boolean;
  readonly previousVersion?: string;
}

export interface StoredAccountSummary {
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly isAdmin: boolean;
}

export interface DesktopSetupState {
  readonly completed: boolean;
  readonly completedAt: string;
  readonly updatedAt?: string;
  readonly appVersion: string;
  readonly handledInstallerRunId?: string;
  readonly preset: SetupAccountPreset;
  readonly ports: {
    readonly pg: number;
    readonly api: number;
    readonly web: number;
    readonly webInternal?: number;
  };
  readonly lanAccessEnabled?: boolean;
  readonly ocrEnabled: boolean;
  readonly lmStudioEnabled: boolean;
  readonly lmStudioPort: number;
  readonly lmStudioAutoStart: boolean;
  readonly lmStudioVisionModelKey?: string;
  readonly lmStudioTextModelKey?: string;
  readonly accountsSummary?: readonly StoredAccountSummary[];
}

export interface BuildDesktopEnvParams {
  readonly apiPort: number;
  readonly webPort: number;
  readonly webInternalPort?: number;
  readonly pgPort: number;
  readonly lanAccessEnabled?: boolean;
  readonly dbName: string;
  readonly adminDbUser: string;
  readonly adminDbPassword: string;
  readonly appDbUser: string;
  readonly appDbPassword: string;
  readonly jwtAccessSecret: string;
  readonly modelKeyEncryptionKey: string;
  readonly adminEmails: readonly string[];
  readonly uploadDir: string;
  readonly tmpDir: string;
  readonly tesseractPath?: string | null;
  readonly tessdataDir?: string | null;
  readonly lmStudio?: {
    readonly enabled: boolean;
    readonly port: number;
    readonly autoStart: boolean;
    readonly visionModelKey?: string;
    readonly visionIdentifier?: string;
    readonly textModelKey?: string;
    readonly textIdentifier?: string;
  };
}

export function generateSecretHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function buildPostgresUrl(params: {
  readonly user: string;
  readonly password: string;
  readonly port: number;
  readonly dbName: string;
}): string {
  const user = encodeURIComponent(params.user);
  const password = encodeURIComponent(params.password);
  return `postgresql://${user}:${password}@127.0.0.1:${params.port}/${params.dbName}?schema=public`;
}

export function buildDesktopEnv(params: BuildDesktopEnvParams): Record<string, string> {
  const frontendUrl = `http://localhost:${params.webPort}`;
  const webInternalPort = params.webInternalPort ?? params.webPort + 2;
  const lanAccessEnabled = Boolean(params.lanAccessEnabled);
  const env: Record<string, string> = {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(params.apiPort),
    TRUST_PROXY: '127.0.0.1',
    LUXTAX_WEB_PORT: String(params.webPort),
    LUXTAX_WEB_INTERNAL_PORT: String(webInternalPort),
    LUXTAX_LAN_ACCESS: lanAccessEnabled ? 'true' : 'false',
    LUXTAX_PG_PORT: String(params.pgPort),
    DATABASE_URL: buildPostgresUrl({
      user: params.appDbUser,
      password: params.appDbPassword,
      port: params.pgPort,
      dbName: params.dbName,
    }),
    MIGRATION_DATABASE_URL: buildPostgresUrl({
      user: params.adminDbUser,
      password: params.adminDbPassword,
      port: params.pgPort,
      dbName: params.dbName,
    }),
    JWT_ACCESS_SECRET: params.jwtAccessSecret,
    MODEL_KEY_ENCRYPTION_KEY: params.modelKeyEncryptionKey,
    FRONTEND_URL: frontendUrl,
    // Keep CORS_ORIGINS strictly on http://localhost:<webPort> so NestJS production
    // runtime-config stays hardened; DesktopReverseProxy maps genuine same-origin LAN
    // requests (Origin === http://<Host>) to this canonical origin.
    CORS_ORIGINS: frontendUrl,
    ADMIN_EMAILS: params.adminEmails.map((e) => e.trim().toLowerCase()).filter(Boolean).join(','),
    RATE_LIMIT_ENABLED: 'true',
    RATE_LIMIT_IP_CAPACITY: '240',
    RATE_LIMIT_IP_REFILL: '4',
    EXPOSE_ERROR_DETAILS: 'false',
    PRISMA_LOG_QUERIES: 'false',
    UPLOAD_DIR: params.uploadDir,
    NOTIFICATION_OUTBOX_ENABLED: 'false',
    NOTIFICATION_EMAIL_SINK: path.join(params.tmpDir, 'notifications', 'email.jsonl'),
    NOTIFICATION_PUSH_SINK: path.join(params.tmpDir, 'notifications', 'push.jsonl'),
  };

  if (params.tesseractPath) {
    env.OCR_TESSERACT_PATH = params.tesseractPath;
    if (params.tessdataDir) {
      env.TESSDATA_PREFIX = params.tessdataDir;
    }
    env.OCR_LANGUAGES = 'fra+eng+deu';
    env.OCR_PSM = '6';
  }

  // Always allow the standard loopback-only local AI server ports (LM Studio :1234
  // and Ollama :11434, plus any custom LM Studio port) so desktop admins can connect
  // local inference models in the Admin Console at any time without opening LAN or
  // internal Lux-Tax ports (Postgres/API).
  const allowedLocalOrigins = [
    'http://127.0.0.1:1234',
    'http://localhost:1234',
    'http://127.0.0.1:11434',
    'http://localhost:11434',
  ];
  if (params.lmStudio?.port && params.lmStudio.port >= 1024 && params.lmStudio.port <= 65535) {
    for (const origin of [
      `http://127.0.0.1:${params.lmStudio.port}`,
      `http://localhost:${params.lmStudio.port}`,
    ]) {
      if (!allowedLocalOrigins.includes(origin)) {
        allowedLocalOrigins.push(origin);
      }
    }
  }
  env.LOCAL_MODEL_ALLOWED_ORIGINS = allowedLocalOrigins.join(',');
  env.VISION_MODEL_TIMEOUT_MS = '90000';

  if (params.lmStudio?.enabled) {
    const port = params.lmStudio.port;
    env.LMSTUDIO_ENABLED = 'true';
    env.LMSTUDIO_PORT = String(port);
    env.LMSTUDIO_AUTOSTART = params.lmStudio.autoStart ? 'true' : 'false';
    if (params.lmStudio.visionModelKey) {
      env.LMSTUDIO_VISION_MODEL_KEY = params.lmStudio.visionModelKey;
    }
    if (params.lmStudio.visionIdentifier) {
      env.LMSTUDIO_VISION_IDENTIFIER = params.lmStudio.visionIdentifier;
    }
    if (params.lmStudio.textModelKey) {
      env.LMSTUDIO_TEXT_MODEL_KEY = params.lmStudio.textModelKey;
    }
    if (params.lmStudio.textIdentifier) {
      env.LMSTUDIO_TEXT_IDENTIFIER = params.lmStudio.textIdentifier;
    }
  } else {
    env.LMSTUDIO_ENABLED = 'false';
  }

  return env;
}

function escapeEnvValue(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

export function formatEnvFile(entries: Readonly<Record<string, string>>): string {
  const lines = [
    '# Auto-generated by Lux-Tax Desktop Setup. Do not commit or share this file.',
    ...Object.entries(entries).map(([key, value]) => `${key}=${escapeEnvValue(value)}`),
    '',
  ];
  return lines.join('\n');
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function writeDesktopEnvFile(filePath: string, entries: Readonly<Record<string, string>>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, formatEnvFile(entries), { encoding: 'utf8', mode: 0o600 });
}

export function readDesktopEnvFile(filePath: string): Record<string, string> | null {
  if (!fs.existsSync(filePath)) return null;
  return parseEnvFile(fs.readFileSync(filePath, 'utf8'));
}

export function readInstallChoices(
  filePath: string,
  fallbackFilePath?: string,
): InstallChoices {
  const defaults: InstallChoices = { installTesseract: true, enableLmStudio: true };
  const hasPrimary = fs.existsSync(filePath);
  const hasFallback = Boolean(fallbackFilePath && fs.existsSync(fallbackFilePath));
  let targetPath: string | null = null;
  if (hasPrimary && hasFallback && fallbackFilePath) {
    try {
      const primaryMtime = fs.statSync(filePath).mtimeMs;
      const fallbackMtime = fs.statSync(fallbackFilePath).mtimeMs;
      targetPath = fallbackMtime > primaryMtime ? fallbackFilePath : filePath;
    } catch {
      targetPath = filePath;
    }
  } else if (hasPrimary) {
    targetPath = filePath;
  } else if (hasFallback && fallbackFilePath) {
    targetPath = fallbackFilePath;
  }
  if (!targetPath) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as Partial<InstallChoices>;
    return {
      installTesseract: typeof raw.installTesseract === 'boolean' ? raw.installTesseract : true,
      enableLmStudio: typeof raw.enableLmStudio === 'boolean' ? raw.enableLmStudio : true,
      installerRunId:
        typeof raw.installerRunId === 'string' && raw.installerRunId.trim()
          ? raw.installerRunId.trim()
          : undefined,
      isUpgrade: typeof raw.isUpgrade === 'boolean' ? raw.isUpgrade : undefined,
      previousVersion:
        typeof raw.previousVersion === 'string' && raw.previousVersion.trim()
          ? raw.previousVersion.trim()
          : undefined,
    };
  } catch {
    return defaults;
  }
}

export function readSetupState(filePath: string): DesktopSetupState | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as DesktopSetupState;
    return parsed?.completed === true ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSetupState(filePath: string, state: DesktopSetupState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}
