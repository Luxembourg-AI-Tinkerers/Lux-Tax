import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => Promise<ProcessResult>;

export const defaultProcessRunner: ProcessRunner = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        env: options?.env ?? process.env,
        timeout: options?.timeoutMs ?? 60_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stdout: stdout ?? '', stderr: stderr || error.message });
      },
    );
  });

function pgExecutable(pgBinDir: string, baseName: string): string {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return path.join(pgBinDir, `${baseName}${suffix}`);
}

export function buildPostgresqlConfAdditions(params: { readonly port: number }): string {
  return [
    '',
    '# --- Lux-Tax Desktop Hardening (Loopback-only) ---',
    "listen_addresses = '127.0.0.1'",
    `port = ${params.port}`,
    'max_connections = 40',
    'shared_buffers = 64MB',
    'password_encryption = scram-sha-256',
    'synchronous_commit = on',
    '',
  ].join('\n');
}

export function isClusterInitialized(pgDataDir: string): boolean {
  return fs.existsSync(path.join(pgDataDir, 'PG_VERSION'));
}

export async function initializeCluster(
  params: {
    readonly pgBinDir: string;
    readonly pgDataDir: string;
    readonly superuser: string;
    readonly password: string;
    readonly port: number;
  },
  runner: ProcessRunner = defaultProcessRunner,
): Promise<void> {
  if (isClusterInitialized(params.pgDataDir)) {
    return;
  }

  fs.mkdirSync(path.dirname(params.pgDataDir), { recursive: true });
  const pwFile = path.join(os.tmpdir(), `luxtax-pgpw-${crypto.randomBytes(12).toString('hex')}.tmp`);
  fs.writeFileSync(pwFile, params.password, { encoding: 'utf8', mode: 0o600 });

  try {
    const initdb = pgExecutable(params.pgBinDir, 'initdb');
    const result = await runner(initdb, [
      '-D',
      params.pgDataDir,
      '-U',
      params.superuser,
      '--encoding=UTF8',
      '--locale=C',
      '--auth=scram-sha-256',
      `--pwfile=${pwFile}`,
    ]);

    if (result.code !== 0) {
      throw new Error(`initdb failed (code ${result.code}): ${result.stderr || result.stdout}`);
    }

    const confPath = path.join(params.pgDataDir, 'postgresql.conf');
    fs.appendFileSync(confPath, buildPostgresqlConfAdditions({ port: params.port }), 'utf8');
  } finally {
    try {
      if (fs.existsSync(pwFile)) fs.unlinkSync(pwFile);
    } catch {
      // best effort cleanup
    }
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export function readRunningClusterPort(pgDataDir: string): number | null {
  const pidPath = path.join(pgDataDir, 'postmaster.pid');
  if (!fs.existsSync(pidPath)) return null;
  try {
    const lines = fs.readFileSync(pidPath, 'utf8').split(/\r?\n/);
    const pid = Number(lines[0]?.trim());
    if (!isProcessAlive(pid)) return null;
    const port = Number(lines[3]?.trim());
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    return port;
  } catch {
    return null;
  }
}

function removeStalePidIfDead(pgDataDir: string): void {
  const pidPath = path.join(pgDataDir, 'postmaster.pid');
  if (!fs.existsSync(pidPath)) return;
  try {
    const firstLine = fs.readFileSync(pidPath, 'utf8').split(/\r?\n/)[0]?.trim();
    const pid = Number(firstLine);
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (!isProcessAlive(pid)) {
      fs.unlinkSync(pidPath);
    }
  } catch {
    // ignore
  }
}

export async function startCluster(
  params: {
    readonly pgBinDir: string;
    readonly pgDataDir: string;
    readonly port: number;
    readonly logFile: string;
  },
  runner: ProcessRunner = defaultProcessRunner,
): Promise<void> {
  const pgCtl = pgExecutable(params.pgBinDir, 'pg_ctl');
  const pgIsReady = pgExecutable(params.pgBinDir, 'pg_isready');
  const status = await runner(pgCtl, ['-D', params.pgDataDir, 'status']);
  if (status.code === 0) {
    const runningPort = readRunningClusterPort(params.pgDataDir);
    if (runningPort === params.port) {
      const ready = await runner(pgIsReady, ['-h', '127.0.0.1', '-p', String(params.port)]);
      if (ready.code === 0) {
        return;
      }
    }
    // Already running on a different port (e.g. after a previous setup attempt) or unresponsive:
    // cleanly stop and restart bound to the requested loopback port.
    await stopCluster({ pgBinDir: params.pgBinDir, pgDataDir: params.pgDataDir }, runner);
  }

  removeStalePidIfDead(params.pgDataDir);
  fs.mkdirSync(path.dirname(params.logFile), { recursive: true });

  const startRes = await runner(pgCtl, [
    '-D',
    params.pgDataDir,
    '-l',
    params.logFile,
    '-o',
    `-p ${params.port} -h 127.0.0.1`,
    '-w',
    'start',
  ]);
  if (startRes.code !== 0) {
    throw new Error(`PostgreSQL failed to start (code ${startRes.code}): ${startRes.stderr || startRes.stdout}`);
  }

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const ready = await runner(pgIsReady, ['-h', '127.0.0.1', '-p', String(params.port)]);
    if (ready.code === 0) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Embedded PostgreSQL did not become ready on 127.0.0.1:${params.port}`);
}

export async function ensureDatabase(
  params: {
    readonly pgBinDir: string;
    readonly port: number;
    readonly superuser: string;
    readonly password: string;
    readonly dbName: string;
  },
  runner: ProcessRunner = defaultProcessRunner,
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(params.dbName)) {
    throw new Error(`Invalid database name: ${params.dbName}`);
  }

  const psql = pgExecutable(params.pgBinDir, 'psql');
  const env = { ...process.env, PGPASSWORD: params.password };

  const check = await runner(
    psql,
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(params.port),
      '-U',
      params.superuser,
      '-d',
      'postgres',
      '-tAc',
      `SELECT 1 FROM pg_database WHERE datname = '${params.dbName}';`,
    ],
    { env },
  );

  if (check.code === 0 && check.stdout.trim() === '1') {
    return;
  }

  const createdb = pgExecutable(params.pgBinDir, 'createdb');
  const createRes = await runner(
    createdb,
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(params.port),
      '-U',
      params.superuser,
      '-E',
      'UTF8',
      params.dbName,
    ],
    { env },
  );
  if (createRes.code !== 0) {
    throw new Error(`createdb "${params.dbName}" failed: ${createRes.stderr || createRes.stdout}`);
  }
}

export async function stopCluster(
  params: { readonly pgBinDir: string; readonly pgDataDir: string },
  runner: ProcessRunner = defaultProcessRunner,
): Promise<void> {
  if (!isClusterInitialized(params.pgDataDir)) return;
  const pgCtl = pgExecutable(params.pgBinDir, 'pg_ctl');
  await runner(pgCtl, ['-D', params.pgDataDir, '-m', 'fast', '-w', 'stop'], { timeoutMs: 20_000 });
}

export async function backupDatabase(
  params: {
    readonly pgBinDir: string;
    readonly port: number;
    readonly superuser: string;
    readonly password: string;
    readonly dbName: string;
    readonly outputSqlPath: string;
  },
  runner: ProcessRunner = defaultProcessRunner,
): Promise<void> {
  fs.mkdirSync(path.dirname(params.outputSqlPath), { recursive: true });
  const pgDump = pgExecutable(params.pgBinDir, 'pg_dump');
  const env = { ...process.env, PGPASSWORD: params.password };
  const result = await runner(
    pgDump,
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(params.port),
      '-U',
      params.superuser,
      '-d',
      params.dbName,
      '-f',
      params.outputSqlPath,
    ],
    { env, timeoutMs: 120_000 },
  );
  if (result.code !== 0) {
    throw new Error(`Database backup failed: ${result.stderr || result.stdout}`);
  }
}
