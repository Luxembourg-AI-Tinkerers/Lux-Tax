import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface DesktopPaths {
  readonly resourcesDir: string;
  readonly apiDir: string;
  readonly webDir: string;
  readonly postgresDir: string;
  readonly postgresBinDir: string;
  readonly tesseractDir: string;
  readonly tesseractExePath: string;
  readonly tessdataDir: string;
  readonly migrationsDir: string;
  readonly userDataRoot: string;
  readonly configDir: string;
  readonly pgDataDir: string;
  readonly uploadsDir: string;
  readonly tmpDir: string;
  readonly logsDir: string;
  readonly backupsDir: string;
  readonly desktopEnvPath: string;
  readonly setupStatePath: string;
  readonly installChoicesPath: string;
  readonly bundledInstallChoicesPath: string;
}

export interface ResolveDesktopPathsOptions {
  readonly isPackaged: boolean;
  readonly resourcesDir?: string;
  readonly userDataRoot?: string;
  readonly appDir?: string;
}

export function defaultUserDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.LUXTAX_DATA_DIR ?? '').trim();
  if (override) return path.resolve(override);
  if (process.platform === 'win32') {
    const localAppData = (env.LOCALAPPDATA ?? '').trim();
    if (localAppData) return path.join(localAppData, 'Lux-Tax');
  }
  return path.join(os.homedir(), '.lux-tax');
}

export function resolveDesktopPaths(options: ResolveDesktopPathsOptions): DesktopPaths {
  const resourcesDir = options.resourcesDir
    ? path.resolve(options.resourcesDir)
    : options.isPackaged
      ? path.resolve(process.resourcesPath)
      : path.resolve(options.appDir ?? path.resolve(__dirname, '../..'), '.staged');

  const userDataRoot = options.userDataRoot
    ? path.resolve(options.userDataRoot)
    : defaultUserDataRoot();

  const apiDir = path.join(resourcesDir, 'api');
  const webDir = path.join(resourcesDir, 'web');
  const postgresDir = path.join(resourcesDir, 'postgres');
  const tesseractDir = path.join(resourcesDir, 'tesseract');
  const configDir = path.join(userDataRoot, 'config');

  return {
    resourcesDir,
    apiDir,
    webDir,
    postgresDir,
    postgresBinDir: path.join(postgresDir, 'bin'),
    tesseractDir,
    tesseractExePath: path.join(tesseractDir, 'tesseract.exe'),
    tessdataDir: path.join(tesseractDir, 'tessdata'),
    migrationsDir: path.join(apiDir, 'prisma', 'migrations'),
    userDataRoot,
    configDir,
    pgDataDir: path.join(userDataRoot, 'pgdata'),
    uploadsDir: path.join(userDataRoot, 'uploads'),
    tmpDir: path.join(userDataRoot, 'tmp'),
    logsDir: path.join(userDataRoot, 'logs'),
    backupsDir: path.join(userDataRoot, 'backups'),
    desktopEnvPath: path.join(configDir, 'desktop.env'),
    setupStatePath: path.join(configDir, 'setup-state.json'),
    installChoicesPath: path.join(configDir, 'install-choices.json'),
    bundledInstallChoicesPath: path.join(resourcesDir, 'install-choices.json'),
  };
}

export function ensureDesktopDirectories(paths: DesktopPaths): void {
  const dirs = [
    paths.userDataRoot,
    paths.configDir,
    paths.uploadsDir,
    paths.tmpDir,
    path.join(paths.tmpDir, 'notifications'),
    paths.logsDir,
    paths.backupsDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function isTesseractBundled(paths: DesktopPaths): boolean {
  return fs.existsSync(paths.tesseractExePath) && fs.existsSync(paths.tessdataDir);
}

/**
 * Restricts sensitive per-user directories (`config/`, `pgdata/`) to the
 * current Windows user so other local accounts cannot read secrets or tax data.
 */
export async function restrictDirectoryAcl(dirPath: string): Promise<void> {
  if (!fs.existsSync(dirPath)) return;
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
    return;
  }

  const username = (process.env.USERNAME ?? '').trim();
  if (!username) return;

  await new Promise<void>((resolve) => {
    execFile(
      'icacls.exe',
      [dirPath, '/inheritance:r', '/grant:r', `${username}:(OI)(CI)F`],
      { windowsHide: true, timeout: 10_000 },
      () => resolve(),
    );
  });
}
