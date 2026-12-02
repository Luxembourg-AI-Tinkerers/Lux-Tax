import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type LmStudioProfileId = 'compact-multimodal' | 'high-accuracy-pair' | 'custom';

export interface LmStudioProfileDefinition {
  readonly id: LmStudioProfileId;
  readonly label: string;
  readonly description: string;
  readonly approxSizeGb: number;
  readonly visionSlug: string;
  readonly visionDisplayName: string;
  readonly textSlug?: string;
  readonly textDisplayName?: string;
}

export const LMSTUDIO_MODEL_PROFILES: Record<
  Exclude<LmStudioProfileId, 'custom'>,
  LmStudioProfileDefinition
> = {
  'compact-multimodal': {
    id: 'compact-multimodal',
    label: 'Compact Multimodal (Recommended — ~3.3 GB)',
    description:
      'Single Qwen3-VL-4B GGUF model handling both photographed/scanned documents (Vision) and structured text extraction locally.',
    approxSizeGb: 3.3,
    visionSlug: 'qwen/qwen3-vl-4b',
    visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-4B)',
  },
  'high-accuracy-pair': {
    id: 'high-accuracy-pair',
    label: 'High-Accuracy Vision + Text Pair (~9.6 GB)',
    description:
      'Dedicated Qwen3-VL-8B vision model for complex scans/PDFs paired with Qwen3.5-4B for structured extraction.',
    approxSizeGb: 9.6,
    visionSlug: 'qwen/qwen3-vl-8b',
    visionDisplayName: 'LM Studio Local Vision (Qwen3-VL-8B)',
    textSlug: 'qwen/qwen3.5-4b',
    textDisplayName: 'LM Studio Local Extractor (Qwen3.5-4B)',
  },
};

export interface LmStudioSetupRequest {
  readonly enabled: boolean;
  readonly profile: LmStudioProfileId;
  readonly customVisionSlug?: string;
  readonly customTextSlug?: string;
  readonly port: number;
  readonly autoStart: boolean;
  readonly continueOnError?: boolean;
}

export interface LmStudioSetupOutcome {
  readonly ready: boolean;
  readonly endpointUrl: string;
  readonly port: number;
  readonly visionModelKey: string;
  readonly visionIdentifier: string;
  readonly visionDisplayName: string;
  readonly textModelKey?: string;
  readonly textIdentifier?: string;
  readonly textDisplayName?: string;
}

export interface LmStudioLocalModelInfo {
  readonly modelKey: string;
  readonly displayName: string;
  readonly vision: boolean;
  readonly sizeBytes?: number;
}

export interface LmStudioDetectionResult {
  readonly installed: boolean;
  readonly lmsPath: string | null;
  readonly serverRunning: boolean;
  readonly port: number;
  readonly loadedModels: readonly string[];
  readonly downloadedModelsCount: number;
}

export type LmStudioProgressCallback = (message: string, percent?: number) => void;

const MODEL_SLUG_RE = /^[a-zA-Z0-9._\/:@-]{2,160}$/;

export function validateModelSlug(slug: string): string {
  const trimmed = (slug ?? '').trim();
  if (!MODEL_SLUG_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid LM Studio model slug: "${slug}"`);
  }
  return trimmed;
}

export function resolveProfileModels(params: {
  readonly profile: LmStudioProfileId;
  readonly customVisionSlug?: string;
  readonly customTextSlug?: string;
}): {
  readonly visionSlug: string;
  readonly visionDisplayName: string;
  readonly textSlug?: string;
  readonly textDisplayName?: string;
} {
  if (params.profile === 'custom') {
    const visionSlug = validateModelSlug(params.customVisionSlug ?? '');
    const textSlug = params.customTextSlug?.trim()
      ? validateModelSlug(params.customTextSlug)
      : undefined;
    return {
      visionSlug,
      visionDisplayName: `LM Studio Local Vision (${visionSlug})`,
      textSlug,
      textDisplayName: textSlug ? `LM Studio Local Text (${textSlug})` : undefined,
    };
  }
  const def = LMSTUDIO_MODEL_PROFILES[params.profile];
  return {
    visionSlug: def.visionSlug,
    visionDisplayName: def.visionDisplayName,
    textSlug: def.textSlug,
    textDisplayName: def.textDisplayName,
  };
}

const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(0x1b)}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${String.fromCharCode(0x07)}]*(?:${String.fromCharCode(0x07)}|${String.fromCharCode(0x1b)}\\\\))`,
  'g',
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function parseDownloadProgress(line: string): number | null {
  const match = stripAnsi(line).match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  if (!match) return null;
  const pct = Math.round(Number(match[1]));
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return pct;
}

export function parseLmsModelsJson(rawStdout: string): readonly LmStudioLocalModelInfo[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start < 0 || end <= start) return [];

  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        const modelKey =
          typeof item.modelKey === 'string'
            ? item.modelKey
            : typeof item.path === 'string'
              ? item.path
              : typeof item.id === 'string'
                ? item.id
                : '';
        if (!modelKey) return null;
        return {
          modelKey,
          displayName: typeof item.displayName === 'string' ? item.displayName : modelKey,
          vision: Boolean(item.vision),
          sizeBytes: typeof item.sizeBytes === 'number' ? item.sizeBytes : undefined,
        } as LmStudioLocalModelInfo;
      })
      .filter((entry): entry is LmStudioLocalModelInfo => entry !== null);
  } catch {
    return [];
  }
}

export function findLmsBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const userProfile = env.USERPROFILE || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(userProfile, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const candidates = [
    path.join(userProfile, '.lmstudio', 'bin', 'lms.exe'),
    path.join(localAppData, 'Programs', 'LM Studio', 'resources', 'app', '.webpack', 'lms.exe'),
    path.join(programFiles, 'LM Studio', 'resources', 'app', '.webpack', 'lms.exe'),
    path.join(programFilesX86, 'LM Studio', 'resources', 'app', '.webpack', 'lms.exe'),
    path.join(userProfile, '.lmstudio', 'bin', 'lms'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const pathEntries = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const exe = path.join(dir, process.platform === 'win32' ? 'lms.exe' : 'lms');
    if (fs.existsSync(exe)) return exe;
  }

  return null;
}

function runExec(
  command: string,
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        resolve({
          code: typeof error.code === 'number' ? error.code : 1,
          stdout: stdout ?? '',
          stderr: stderr || error.message,
        });
      },
    );
  });
}

function runStreaming(
  command: string,
  args: readonly string[],
  onLine: (line: string) => void,
  timeoutMs = 30 * 60_000,
): Promise<{ code: number; tail: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tailLines: string[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${path.basename(command)}`));
    }, timeoutMs);

    const handleChunk = (chunk: Buffer) => {
      const text = stripAnsi(chunk.toString('utf8'));
      for (const rawLine of text.split(/\r?\n|\r/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (tailLines[tailLines.length - 1] !== line) {
          tailLines.push(line);
          if (tailLines.length > 20) tailLines.shift();
        }
        onLine(line);
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const errorLines = tailLines.filter((l) => /\berror:/i.test(l));
      const summary = errorLines.length > 0 ? errorLines.join('\n') : tailLines.slice(-5).join('\n');
      resolve({ code: code ?? 1, tail: summary });
    });
  });
}

export async function probeLmStudioServer(
  port = 1234,
): Promise<{ running: boolean; loadedModels: readonly string[] }> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return { running: false, loadedModels: [] };
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const loadedModels = (json.data ?? [])
      .map((entry) => entry.id)
      .filter((id): id is string => typeof id === 'string');
    return { running: true, loadedModels };
  } catch {
    return { running: false, loadedModels: [] };
  }
}

export interface LmStudioLoadedInstanceInfo {
  readonly modelKey: string;
  readonly identifier: string;
}

export function buildLmsLoadArgs(
  modelKey: string,
  identifier: string,
  ttlSeconds = 1800,
): readonly string[] {
  // Never pass `--auto`: LM Studio rejects it on non-Bionic backends
  // ("Error: This option is only available when using Bionic.").
  // Without `--auto`, LM Studio automatically selects optimal GPU offload
  // and default context length across standard llama.cpp / Vulkan / CUDA backends.
  return ['load', modelKey, '--identifier', identifier, '--ttl', String(ttlSeconds), '--yes'];
}

export function parseLmsLoadedInstancesJson(
  rawStdout: string,
): readonly LmStudioLoadedInstanceInfo[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: LmStudioLoadedInstanceInfo[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const modelKey = String(rec.modelKey ?? rec.path ?? '').trim();
      const identifier = String(rec.identifier ?? '').trim();
      if (modelKey && identifier) {
        results.push({ modelKey, identifier });
      }
    }
    return results;
  } catch {
    return [];
  }
}

export async function listLoadedInstances(
  lmsPath: string,
): Promise<readonly LmStudioLoadedInstanceInfo[]> {
  const res = await runExec(lmsPath, ['ps', '--json'], 15_000);
  if (res.code !== 0) return [];
  return parseLmsLoadedInstancesJson(res.stdout);
}

export async function listDownloadedModels(lmsPath: string): Promise<readonly LmStudioLocalModelInfo[]> {
  const res = await runExec(lmsPath, ['ls', '--llm', '--json'], 20_000);
  if (res.code !== 0) return [];
  return parseLmsModelsJson(res.stdout);
}

export async function detectLmStudioStatus(port = 1234): Promise<LmStudioDetectionResult> {
  const lmsPath = findLmsBinary();
  const probe = await probeLmStudioServer(port);
  const downloaded = lmsPath ? await listDownloadedModels(lmsPath) : [];
  return {
    installed: Boolean(lmsPath),
    lmsPath,
    serverRunning: probe.running,
    port,
    loadedModels: probe.loadedModels,
    downloadedModelsCount: downloaded.length,
  };
}

async function downloadFile(
  url: string,
  destPath: string,
  onProgress: LmStudioProgressCallback,
): Promise<void> {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download LM Studio installer (HTTP ${response.status})`);
  }
  const totalBytes = Number(response.headers.get('content-length') || '0');
  const writer = fs.createWriteStream(destPath);
  const reader = response.body.getReader();
  let downloaded = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.byteLength;
      writer.write(Buffer.from(value));
      if (totalBytes > 0) {
        const pct = Math.min(99, Math.round((downloaded / totalBytes) * 100));
        onProgress(
          `Downloading LM Studio installer (${Math.round(downloaded / (1024 * 1024))} MB / ${Math.round(totalBytes / (1024 * 1024))} MB)...`,
          pct,
        );
      }
    }
    await new Promise<void>((resolve, reject) => {
      writer.end(() => resolve());
      writer.once('error', reject);
    });
  } catch (err) {
    writer.destroy();
    throw err;
  }
}

export async function installLmStudio(onProgress: LmStudioProgressCallback): Promise<string> {
  const existing = findLmsBinary();
  if (existing) {
    onProgress(`Found existing LM Studio CLI at ${existing}`, 15);
    return existing;
  }

  onProgress('Installing LM Studio via Windows Package Manager (winget)...', 5);
  const wingetCheck = await runExec('winget.exe', ['--version'], 10_000);

  if (wingetCheck.code === 0) {
    const installRes = await runStreaming(
      'winget.exe',
      [
        'install',
        '--id',
        'ElementLabs.LMStudio',
        '--silent',
        '--accept-package-agreements',
        '--accept-source-agreements',
      ],
      (line) => {
        const pct = parseDownloadProgress(line);
        onProgress(line.slice(0, 120), pct ?? undefined);
      },
      15 * 60_000,
    );

    if (installRes.code === 0) {
      const lmsAfterWinget = findLmsBinary();
      if (lmsAfterWinget) {
        await runExec(lmsAfterWinget, ['bootstrap', '-y'], 20_000).catch(() => {});
        return findLmsBinary() ?? lmsAfterWinget;
      }
    }
  }

  // Fallback: direct official LM Studio Windows x64 installer (Nullsoft NSIS -> /S)
  onProgress('Downloading official LM Studio Windows installer (~650 MB)...', 10);
  const tempInstaller = path.join(os.tmpdir(), 'luxtax-lm-studio-setup.exe');
  try {
    await downloadFile('https://lmstudio.ai/download/latest/win32/x64', tempInstaller, onProgress);
    onProgress('Running silent LM Studio installation...', 85);
    const silentRes = await runExec(tempInstaller, ['/S'], 10 * 60_000);
    if (silentRes.code !== 0) {
      throw new Error(
        `LM Studio silent installer exited with code ${silentRes.code}: ${stripAnsi(silentRes.stderr || silentRes.stdout).trim()}`,
      );
    }
  } finally {
    try {
      if (fs.existsSync(tempInstaller)) fs.unlinkSync(tempInstaller);
    } catch {
      // ignore
    }
  }

  const resolved = findLmsBinary();
  if (!resolved) {
    throw new Error(
      'LM Studio installed, but lms.exe could not be located. Launch LM Studio once or verify %USERPROFILE%\\.lmstudio\\bin\\lms.exe.',
    );
  }
  await runExec(resolved, ['bootstrap', '-y'], 20_000).catch(() => {});
  return findLmsBinary() ?? resolved;
}

export async function ensureDaemonAndServer(
  lmsPath: string,
  port: number,
  onProgress: LmStudioProgressCallback,
): Promise<void> {
  const alreadyUp = await probeLmStudioServer(port);
  if (alreadyUp.running) {
    onProgress(`LM Studio server already online on 127.0.0.1:${port}.`);
    return;
  }

  onProgress('Starting LM Studio headless daemon (llmster)...');
  await runExec(lmsPath, ['daemon', 'up'], 45_000);

  onProgress(`Starting LM Studio loopback server on 127.0.0.1:${port}...`);
  const serverRes = await runExec(
    lmsPath,
    ['server', 'start', '--port', String(port), '--bind', '127.0.0.1'],
    30_000,
  );
  if (serverRes.code !== 0 && !/already running/i.test(`${serverRes.stdout} ${serverRes.stderr}`)) {
    throw new Error(`Failed to start LM Studio server: ${stripAnsi(serverRes.stderr || serverRes.stdout).trim()}`);
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const probe = await probeLmStudioServer(port);
    if (probe.running) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`LM Studio server did not respond at http://127.0.0.1:${port}/v1/models`);
}

function findMatchingDownloadedModel(
  models: readonly LmStudioLocalModelInfo[],
  slug: string,
  requireVision: boolean,
): LmStudioLocalModelInfo | undefined {
  const needle = slug.split('@')[0].toLowerCase();
  const baseName = needle.split('/').pop() ?? needle;
  return (
    models.find((m) => m.modelKey.toLowerCase() === needle && (!requireVision || m.vision)) ??
    models.find((m) => m.modelKey.toLowerCase().includes(baseName) && (!requireVision || m.vision)) ??
    models.find((m) => m.modelKey.toLowerCase().includes(baseName))
  );
}

async function ensureModelDownloadedAndLoaded(
  lmsPath: string,
  slug: string,
  identifier: string,
  requireVision: boolean,
  onProgress: LmStudioProgressCallback,
): Promise<string> {
  const safeSlug = validateModelSlug(slug);
  let downloaded = await listDownloadedModels(lmsPath);
  let matched = findMatchingDownloadedModel(downloaded, safeSlug, requireVision);

  if (!matched) {
    onProgress(`Downloading model ${safeSlug} (this may take a few minutes)...`, 0);
    const getRes = await runStreaming(
      lmsPath,
      ['get', safeSlug, '--gguf', '--yes'],
      (line) => {
        const pct = parseDownloadProgress(line);
        onProgress(`Downloading ${safeSlug}: ${line.slice(0, 100)}`, pct ?? undefined);
      },
      45 * 60_000,
    );
    if (getRes.code !== 0) {
      throw new Error(`Failed to download model ${safeSlug}: ${getRes.tail}`);
    }
    downloaded = await listDownloadedModels(lmsPath);
    matched = findMatchingDownloadedModel(downloaded, safeSlug, requireVision);
  } else {
    onProgress(`Model ${matched.modelKey} already downloaded locally.`, 100);
  }

  const modelKey = matched?.modelKey ?? safeSlug.split('@')[0];
  const loadedInstances = await listLoadedInstances(lmsPath);
  const existingForId = loadedInstances.find((inst) => inst.identifier === identifier);
  if (existingForId) {
    if (existingForId.modelKey.toLowerCase() === modelKey.toLowerCase()) {
      onProgress(`Model ${modelKey} is already loaded as "${identifier}".`, 100);
      return modelKey;
    }
    onProgress(`Unloading previous "${identifier}" (${existingForId.modelKey})...`);
    await runExec(lmsPath, ['unload', identifier], 30_000).catch(() => {});
  }

  onProgress(`Loading ${modelKey} as "${identifier}"...`, 0);
  const loadRes = await runStreaming(
    lmsPath,
    buildLmsLoadArgs(modelKey, identifier, 1800),
    (line) => {
      const pct = parseDownloadProgress(line);
      onProgress(`Loading ${modelKey}: ${line.slice(0, 100)}`, pct ?? undefined);
    },
    180_000,
  );
  if (loadRes.code !== 0 && !/already loaded|already in use|already exists/i.test(loadRes.tail)) {
    throw new Error(`Failed to load model ${modelKey}: ${stripAnsi(loadRes.tail).trim()}`);
  }
  return modelKey;
}

export async function setupLmStudioIntegration(
  request: LmStudioSetupRequest,
  onProgress: LmStudioProgressCallback,
): Promise<LmStudioSetupOutcome> {
  const models = resolveProfileModels({
    profile: request.profile,
    customVisionSlug: request.customVisionSlug,
    customTextSlug: request.customTextSlug,
  });

  const lmsPath = await installLmStudio(onProgress);
  await ensureDaemonAndServer(lmsPath, request.port, onProgress);

  const visionIdentifier = 'luxtax-vision';
  const visionModelKey = await ensureModelDownloadedAndLoaded(
    lmsPath,
    models.visionSlug,
    visionIdentifier,
    true,
    onProgress,
  );

  let textModelKey: string | undefined;
  let textIdentifier: string | undefined;
  if (models.textSlug) {
    textIdentifier = 'luxtax-text';
    textModelKey = await ensureModelDownloadedAndLoaded(
      lmsPath,
      models.textSlug,
      textIdentifier,
      false,
      onProgress,
    );
  }

  const probe = await probeLmStudioServer(request.port);
  if (!probe.running) {
    throw new Error(`LM Studio server probe failed on http://127.0.0.1:${request.port}/v1/models`);
  }

  return {
    ready: true,
    endpointUrl: `http://127.0.0.1:${request.port}/v1`,
    port: request.port,
    visionModelKey,
    visionIdentifier,
    visionDisplayName: models.visionDisplayName,
    textModelKey,
    textIdentifier,
    textDisplayName: models.textDisplayName,
  };
}

export async function startLmStudioBackground(params: {
  readonly port: number;
  readonly visionModelKey?: string;
  readonly visionIdentifier?: string;
  readonly textModelKey?: string;
  readonly textIdentifier?: string;
}): Promise<boolean> {
  const lmsPath = findLmsBinary();
  if (!lmsPath) return false;
  try {
    await ensureDaemonAndServer(lmsPath, params.port, () => {});
    if (params.visionModelKey) {
      await runExec(
        lmsPath,
        buildLmsLoadArgs(params.visionModelKey, params.visionIdentifier ?? 'luxtax-vision', 1800),
        120_000,
      );
    }
    if (params.textModelKey) {
      await runExec(
        lmsPath,
        buildLmsLoadArgs(params.textModelKey, params.textIdentifier ?? 'luxtax-text', 1800),
        120_000,
      );
    }
    return true;
  } catch {
    return false;
  }
}

export async function stopLmStudioServer(): Promise<void> {
  const lmsPath = findLmsBinary();
  if (!lmsPath) return;
  await runExec(lmsPath, ['server', 'stop'], 15_000).catch(() => {});
}
