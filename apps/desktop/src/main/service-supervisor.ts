import { type ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DesktopPaths } from './paths';
import { DesktopReverseProxy, listLanIpv4Addresses } from './lan-proxy';

export interface NodeRuntimeSpec {
  readonly executable: string;
  readonly extraEnv: Record<string, string>;
}

export function resolveNodeRuntime(): NodeRuntimeSpec {
  const override = (process.env.LUXTAX_NODE_EXECUTABLE ?? '').trim();
  if (override && fs.existsSync(override)) {
    return { executable: override, extraEnv: {} };
  }
  // Inside Electron (`Lux-Tax.exe`), running `process.execPath` with
  // `ELECTRON_RUN_AS_NODE=1` executes pure Node.js without needing a separate
  // 80 MB node.exe copy.
  if (process.versions.electron) {
    return {
      executable: process.execPath,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  return { executable: process.execPath, extraEnv: {} };
}

export async function runNodeScriptWithStdinJson<TResult>(params: {
  readonly scriptPath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly stdinPayload: unknown;
  readonly timeoutMs?: number;
}): Promise<TResult> {
  const runtime = resolveNodeRuntime();
  const timeoutMs = params.timeoutMs ?? 120_000;

  return new Promise<TResult>((resolve, reject) => {
    const child = spawn(runtime.executable, [params.scriptPath], {
      cwd: params.cwd,
      env: { ...process.env, ...params.env, ...runtime.extraEnv },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Script ${path.basename(params.scriptPath)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new Error(stderr || stdout || `Process exited with code ${code}`));
        return;
      }
      try {
        const lastJsonLine = stdout
          .split(/\r?\n/)
          .reverse()
          .find((line) => line.trim().startsWith('{'));
        if (!lastJsonLine) {
          throw new Error(`Expected JSON output from ${path.basename(params.scriptPath)}, got: ${stdout}`);
        }
        resolve(JSON.parse(lastJsonLine) as TResult);
      } catch (parseErr) {
        reject(parseErr);
      }
    });

    child.stdin?.write(`${JSON.stringify(params.stdinPayload)}\n`);
    child.stdin?.end();
  });
}

async function waitForHttpOk(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'No response';

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  throw new Error(`Service at ${url} did not become healthy within ${timeoutMs}ms (${lastError})`);
}

function killProcessTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid || child.killed || child.exitCode !== null) {
      resolve();
      return;
    }

    const done = () => resolve();
    child.once('exit', done);

    if (process.platform === 'win32') {
      execFile(
        'taskkill.exe',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 8_000 },
        () => resolve(),
      );
      return;
    }

    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 5_000);
  });
}

export interface RunningServiceUrls {
  readonly apiBaseUrl: string;
  readonly webBaseUrl: string;
  readonly lanAccessEnabled: boolean;
  readonly lanUrls: readonly string[];
}

export class DesktopServiceSupervisor {
  private apiProcess: ChildProcess | null = null;
  private webProcess: ChildProcess | null = null;
  private readonly proxy = new DesktopReverseProxy();
  private apiLogStream: fs.WriteStream | null = null;
  private webLogStream: fs.WriteStream | null = null;
  private currentUrls: RunningServiceUrls | null = null;

  get urls(): RunningServiceUrls | null {
    return this.currentUrls;
  }

  get isRunning(): boolean {
    return Boolean(this.apiProcess && this.webProcess && this.proxy.address);
  }

  private buildUrls(webPort: number, lanAccessEnabled: boolean): RunningServiceUrls {
    const baseUrl = `http://localhost:${webPort}`;
    const lanUrls = lanAccessEnabled
      ? listLanIpv4Addresses().map((ip) => `http://${ip}:${webPort}`)
      : [];
    return {
      apiBaseUrl: baseUrl,
      webBaseUrl: baseUrl,
      lanAccessEnabled,
      lanUrls,
    };
  }

  async setLanAccess(enabled: boolean): Promise<RunningServiceUrls> {
    if (!this.isRunning) {
      throw new Error('Cannot change LAN access while desktop services are stopped.');
    }
    const rebound = await this.proxy.rebind(enabled);
    this.currentUrls = this.buildUrls(rebound.port, rebound.lanAccessEnabled);
    return this.currentUrls;
  }

  async restart(
    paths: DesktopPaths,
    envVars: Readonly<Record<string, string>>,
  ): Promise<RunningServiceUrls> {
    if (this.isRunning || this.apiProcess || this.webProcess) {
      await this.stop();
    }
    return this.start(paths, envVars);
  }

  async start(
    paths: DesktopPaths,
    envVars: Readonly<Record<string, string>>,
  ): Promise<RunningServiceUrls> {
    if (this.isRunning && this.currentUrls) {
      return this.currentUrls;
    }

    const runtime = resolveNodeRuntime();
    const apiPort = Number(envVars.PORT || '13001');
    const webPort = Number(envVars.LUXTAX_WEB_PORT || '13000');
    const webInternalPort = Number(envVars.LUXTAX_WEB_INTERNAL_PORT || String(webPort + 2));
    const lanAccessEnabled = envVars.LUXTAX_LAN_ACCESS === 'true';
    const apiEntry = path.join(paths.apiDir, 'dist', 'src', 'main.js');
    const webEntry = path.join(paths.webDir, 'apps', 'web', 'server.js');

    if (!fs.existsSync(apiEntry)) {
      throw new Error(`Packaged API entrypoint not found: ${apiEntry}`);
    }
    if (!fs.existsSync(webEntry)) {
      throw new Error(`Packaged Web entrypoint not found: ${webEntry}`);
    }

    fs.mkdirSync(paths.logsDir, { recursive: true });
    this.apiLogStream = fs.createWriteStream(path.join(paths.logsDir, 'api.log'), { flags: 'a' });
    this.webLogStream = fs.createWriteStream(path.join(paths.logsDir, 'web.log'), { flags: 'a' });

    const apiEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...envVars,
      ...runtime.extraEnv,
      HOST: '127.0.0.1',
      PORT: String(apiPort),
      TRUST_PROXY: '127.0.0.1',
    };

    this.apiProcess = spawn(runtime.executable, [apiEntry], {
      cwd: paths.apiDir,
      env: apiEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.apiProcess.stdout?.pipe(this.apiLogStream);
    this.apiProcess.stderr?.pipe(this.apiLogStream);

    const webEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...runtime.extraEnv,
      NODE_ENV: 'production',
      HOSTNAME: '127.0.0.1',
      PORT: String(webInternalPort),
    };

    this.webProcess = spawn(runtime.executable, [webEntry], {
      cwd: path.join(paths.webDir, 'apps', 'web'),
      env: webEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.webProcess.stdout?.pipe(this.webLogStream);
    this.webProcess.stderr?.pipe(this.webLogStream);

    try {
      await Promise.all([
        waitForHttpOk(`http://127.0.0.1:${apiPort}/api/health/ready`, 45_000),
        waitForHttpOk(`http://127.0.0.1:${webInternalPort}/login`, 45_000),
      ]);

      const bound = await this.proxy.start({
        listenPort: webPort,
        apiPort,
        webInternalPort,
        lanAccessEnabled,
      });

      await Promise.all([
        waitForHttpOk(`http://127.0.0.1:${bound.port}/api/health/ready`, 10_000),
        waitForHttpOk(`http://127.0.0.1:${bound.port}/login`, 10_000),
      ]);

      this.currentUrls = this.buildUrls(bound.port, bound.lanAccessEnabled);
      return this.currentUrls;
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async stop(): Promise<void> {
    await this.proxy.stop().catch(() => {});
    const tasks: Promise<void>[] = [];
    if (this.webProcess) tasks.push(killProcessTree(this.webProcess));
    if (this.apiProcess) tasks.push(killProcessTree(this.apiProcess));
    await Promise.all(tasks);

    this.webProcess = null;
    this.apiProcess = null;
    this.currentUrls = null;

    this.webLogStream?.end();
    this.apiLogStream?.end();
    this.webLogStream = null;
    this.apiLogStream = null;
  }
}
