import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const cacheDir = path.join(desktopDir, '.vendor-cache');
const pgCacheDir = path.join(cacheDir, 'postgres');
const tessCacheDir = path.join(cacheDir, 'tesseract');

fs.mkdirSync(cacheDir, { recursive: true });

const REQUIRED_PG_EXES = [
  'postgres.exe',
  'pg_ctl.exe',
  'initdb.exe',
  'psql.exe',
  'createdb.exe',
  'pg_isready.exe',
  'pg_dump.exe',
  'pg_restore.exe',
];

const REQUIRED_TESSDATA_LANGS = ['fra', 'eng', 'deu'];
const TESSERACT_INSTALLER_URL =
  process.env.LUXTAX_TESSERACT_URL ||
  'https://github.com/tesseract-ocr/tesseract/releases/download/5.5.0/tesseract-ocr-w64-setup-5.5.0.20241111.exe';
const POSTGRES_ZIP_URL =
  process.env.LUXTAX_POSTGRES_URL ||
  'https://get.enterprisedb.com/postgresql/postgresql-17.4-1-windows-x64-binaries.zip';

function copyFileIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

function find7zaBinary() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(desktopDir, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
    path.resolve(desktopDir, '../../node_modules/7zip-bin/win/x64/7za.exe'),
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const pnpmRoot = path.resolve(desktopDir, '../../node_modules/.pnpm');
  if (fs.existsSync(pnpmRoot)) {
    for (const dir of fs.readdirSync(pnpmRoot)) {
      if (!dir.startsWith('7zip-bin@')) continue;
      const exe = path.join(pnpmRoot, dir, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  const ebCache = path.join(localAppData, 'electron-builder', 'Cache', 'nsis');
  if (localAppData && fs.existsSync(ebCache)) {
    for (const dir of fs.readdirSync(ebCache)) {
      const exe = path.join(ebCache, dir, 'Bin', '7za.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

async function downloadToFile(url, destPath, label) {
  console.log(`Downloading ${label} from ${url}...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Failed downloading ${label}: HTTP ${res.status}`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.part`;
  const writer = fs.createWriteStream(tempPath);
  const reader = res.body.getReader();
  let bytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      writer.write(Buffer.from(value));
    }
    await new Promise((resolve, reject) => {
      writer.end(() => resolve());
      writer.once('error', reject);
    });
    fs.renameSync(tempPath, destPath);
    console.log(`Downloaded ${label} (${(bytes / (1024 * 1024)).toFixed(1)} MB)`);
  } catch (err) {
    writer.destroy();
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    throw err;
  }
}

function findLocalPostgresDir() {
  const envDir = (process.env.LUXTAX_POSTGRES_DIR ?? '').trim();
  if (envDir && fs.existsSync(path.join(envDir, 'bin', 'initdb.exe'))) {
    return envDir;
  }

  const base = 'C:\\Program Files\\PostgreSQL';
  if (fs.existsSync(base)) {
    const versions = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => Number(d.name))
      .sort((a, b) => b - a);
    for (const ver of versions) {
      const dir = path.join(base, String(ver));
      if (fs.existsSync(path.join(dir, 'bin', 'initdb.exe'))) {
        return dir;
      }
    }
  }
  return null;
}

function computeRequiredBinDlls(binSrc, executables) {
  const dllByLower = new Map();
  for (const file of fs.readdirSync(binSrc)) {
    if (file.toLowerCase().endsWith('.dll')) {
      dllByLower.set(file.toLowerCase(), file);
    }
  }

  const needed = new Set();
  const queue = [...executables];
  const visited = new Set();

  while (queue.length > 0) {
    const fileName = queue.shift();
    const key = fileName.toLowerCase();
    if (visited.has(key)) continue;
    visited.add(key);

    const fullPath = path.join(binSrc, fileName);
    if (!fs.existsSync(fullPath)) continue;
    const raw = fs.readFileSync(fullPath).toString('latin1');
    for (const match of raw.matchAll(/[A-Za-z0-9_.+-]+\.dll/gi)) {
      const depLower = match[0].toLowerCase();
      const realName = dllByLower.get(depLower);
      if (realName && !needed.has(realName)) {
        needed.add(realName);
        queue.push(realName);
      }
    }
  }

  return [...needed].sort();
}

function isCorePostgresLibDll(fileName) {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith('.dll')) return false;
  return (
    lower === 'plpgsql.dll' ||
    lower === 'dict_snowball.dll' ||
    lower === 'libpqwalreceiver.dll' ||
    lower.startsWith('utf8_and_') ||
    lower.startsWith('latin') ||
    lower.startsWith('euc') ||
    lower.startsWith('cyrillic')
  );
}

function trimPostgresIntoCache(sourceRoot) {
  console.log(`Trimming portable PostgreSQL runtime from: ${sourceRoot}`);
  fs.rmSync(pgCacheDir, { recursive: true, force: true });
  const binSrc = path.join(sourceRoot, 'bin');
  const libSrc = path.join(sourceRoot, 'lib');
  const shareSrc = path.join(sourceRoot, 'share');

  const binDst = path.join(pgCacheDir, 'bin');
  const libDst = path.join(pgCacheDir, 'lib');
  const shareDst = path.join(pgCacheDir, 'share');
  fs.mkdirSync(binDst, { recursive: true });
  fs.mkdirSync(libDst, { recursive: true });
  fs.mkdirSync(shareDst, { recursive: true });

  // Copy required executables + exact transitive DLL closure (excludes PostGIS/GDAL/wxWidgets bloat)
  for (const exe of REQUIRED_PG_EXES) {
    if (!copyFileIfExists(path.join(binSrc, exe), path.join(binDst, exe))) {
      throw new Error(`Missing required PostgreSQL executable: ${exe} in ${binSrc}`);
    }
  }
  const requiredDlls = computeRequiredBinDlls(binSrc, REQUIRED_PG_EXES);
  for (const dll of requiredDlls) {
    copyFileIfExists(path.join(binSrc, dll), path.join(binDst, dll));
  }

  // Bundle MSVC runtime DLLs alongside postgres.exe / initdb.exe so clean
  // Windows PCs without Visual C++ 2015-2022 Redistributable can initialize
  // embedded PostgreSQL with zero external prerequisites.
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const system32 = path.join(systemRoot, 'System32');
  for (const vcDll of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
    if (!fs.existsSync(path.join(binDst, vcDll))) {
      copyFileIfExists(path.join(system32, vcDll), path.join(binDst, vcDll));
    }
  }

  // Copy only core server extension libraries (plpgsql, utf8 encodings, snowball)
  for (const file of fs.readdirSync(libSrc)) {
    if (isCorePostgresLibDll(file)) {
      copyFileIfExists(path.join(libSrc, file), path.join(libDst, file));
    }
  }

  // Copy core share files + timezone / tsearch data (excluding third-party PostGIS scripts)
  for (const entry of fs.readdirSync(shareSrc, { withFileTypes: true })) {
    if (entry.name.toLowerCase().startsWith('spatial_ref_sys')) continue;
    const from = path.join(shareSrc, entry.name);
    const to = path.join(shareDst, entry.name);
    if (entry.isFile()) {
      fs.copyFileSync(from, to);
    } else if (entry.isDirectory() && ['timezone', 'timezonesets', 'tsearch_data'].includes(entry.name)) {
      copyDirRecursive(from, to);
    }
  }
  // Keep only plpgsql extension metadata in share/extension
  const extSrc = path.join(shareSrc, 'extension');
  if (fs.existsSync(extSrc)) {
    const extDst = path.join(shareDst, 'extension');
    fs.mkdirSync(extDst, { recursive: true });
    for (const file of fs.readdirSync(extSrc)) {
      if (file.toLowerCase().startsWith('plpgsql')) {
        copyFileIfExists(path.join(extSrc, file), path.join(extDst, file));
      }
    }
  }

  console.log(`Portable PostgreSQL staged in ${pgCacheDir} (${requiredDlls.length} core DLLs)`);
}

async function ensurePortablePostgres() {
  const vcRuntimeDlls = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
  const pgBinCache = path.join(pgCacheDir, 'bin');
  if (REQUIRED_PG_EXES.every((exe) => fs.existsSync(path.join(pgBinCache, exe)))) {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const system32 = path.join(systemRoot, 'System32');
    for (const vcDll of vcRuntimeDlls) {
      if (!fs.existsSync(path.join(pgBinCache, vcDll))) {
        copyFileIfExists(path.join(system32, vcDll), path.join(pgBinCache, vcDll));
      }
    }
    console.log('Portable PostgreSQL cache already populated.');
    return;
  }

  const localDir = findLocalPostgresDir();
  if (localDir) {
    trimPostgresIntoCache(localDir);
    return;
  }

  const zipPath = path.join(cacheDir, 'postgresql-win-x64.zip');
  if (!fs.existsSync(zipPath)) {
    await downloadToFile(POSTGRES_ZIP_URL, zipPath, 'Portable PostgreSQL Windows x64');
  }

  const extractDir = path.join(cacheDir, 'pg-extract');
  fs.rmSync(extractDir, { recursive: true, force: true });
  const sevenZa = find7zaBinary();
  if (sevenZa) {
    execFileSync(sevenZa, ['x', zipPath, `-o${extractDir}`, '-y'], { stdio: 'inherit' });
  } else {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${extractDir}' -Force`],
      { stdio: 'inherit' },
    );
  }

  const pgsqlRoot = fs.existsSync(path.join(extractDir, 'pgsql', 'bin', 'initdb.exe'))
    ? path.join(extractDir, 'pgsql')
    : extractDir;
  trimPostgresIntoCache(pgsqlRoot);
  fs.rmSync(extractDir, { recursive: true, force: true });
}

async function ensureTessdata(tessdataDir) {
  fs.mkdirSync(tessdataDir, { recursive: true });
  for (const lang of REQUIRED_TESSDATA_LANGS) {
    const dest = path.join(tessdataDir, `${lang}.traineddata`);
    if (fs.existsSync(dest)) continue;
    const url = `https://github.com/tesseract-ocr/tessdata_fast/raw/main/${lang}.traineddata`;
    await downloadToFile(url, dest, `Tesseract tessdata_fast (${lang})`);
  }
}

async function ensurePortableTesseract() {
  if (process.env.LUXTAX_SKIP_TESSERACT === '1') {
    console.log('Skipping Tesseract OCR bundling (LUXTAX_SKIP_TESSERACT=1).');
    return;
  }

  const tessExeCached = path.join(tessCacheDir, 'tesseract.exe');
  const tessdataCached = path.join(tessCacheDir, 'tessdata');
  if (
    fs.existsSync(tessExeCached) &&
    REQUIRED_TESSDATA_LANGS.every((lang) => fs.existsSync(path.join(tessdataCached, `${lang}.traineddata`)))
  ) {
    console.log('Portable Tesseract OCR (EN/FR/DE) cache already populated.');
    return;
  }

  const localCandidates = [
    (process.env.LUXTAX_TESSERACT_DIR ?? '').trim(),
    'C:\\Program Files\\Tesseract-OCR',
    'C:\\Program Files (x86)\\Tesseract-OCR',
  ].filter(Boolean);

  const localTess = localCandidates.find((dir) => fs.existsSync(path.join(dir, 'tesseract.exe')));
  fs.mkdirSync(tessCacheDir, { recursive: true });

  if (localTess) {
    console.log(`Staging portable Tesseract from: ${localTess}`);
    copyFileIfExists(path.join(localTess, 'tesseract.exe'), tessExeCached);
    for (const file of fs.readdirSync(localTess)) {
      if (file.toLowerCase().endsWith('.dll')) {
        copyFileIfExists(path.join(localTess, file), path.join(tessCacheDir, file));
      }
    }
    if (fs.existsSync(path.join(localTess, 'tessdata'))) {
      fs.mkdirSync(tessdataCached, { recursive: true });
      for (const lang of REQUIRED_TESSDATA_LANGS) {
        copyFileIfExists(
          path.join(localTess, 'tessdata', `${lang}.traineddata`),
          path.join(tessdataCached, `${lang}.traineddata`),
        );
      }
    }
    await ensureTessdata(tessdataCached);
    return;
  }

  const sevenZa = find7zaBinary();
  if (!sevenZa) {
    console.warn(
      'Warning: 7za.exe not found and local Tesseract not installed. Run pnpm install first or set LUXTAX_TESSERACT_DIR.',
    );
    return;
  }

  const installerPath = path.join(cacheDir, 'tesseract-w64-setup.exe');
  if (!fs.existsSync(installerPath)) {
    await downloadToFile(TESSERACT_INSTALLER_URL, installerPath, 'Tesseract OCR 5.5 Windows x64');
  }

  const extractDir = path.join(cacheDir, 'tess-extract');
  fs.rmSync(extractDir, { recursive: true, force: true });
  execFileSync(sevenZa, ['x', installerPath, `-o${extractDir}`, '-y'], { stdio: 'inherit' });

  copyFileIfExists(path.join(extractDir, 'tesseract.exe'), tessExeCached);
  for (const file of fs.readdirSync(extractDir)) {
    if (file.toLowerCase().endsWith('.dll')) {
      copyFileIfExists(path.join(extractDir, file), path.join(tessCacheDir, file));
    }
  }
  fs.rmSync(extractDir, { recursive: true, force: true });

  await ensureTessdata(tessdataCached);
  console.log(`Portable Tesseract OCR (EN/FR/DE) staged in ${tessCacheDir}`);
}

async function main() {
  await ensurePortablePostgres();
  await ensurePortableTesseract();
  console.log('Vendor binary fetch & trim complete.');
}

main().catch((err) => {
  console.error('Failed to prepare vendor binaries:', err);
  process.exit(1);
});
