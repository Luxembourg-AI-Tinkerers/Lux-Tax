import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const stagedDir = path.join(desktopDir, '.staged');
const vendorCacheDir = path.join(desktopDir, '.vendor-cache');

function run(command, cwd = repoRoot, extraEnv = {}) {
  console.log(`\n> ${command}`);
  execSync(command, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
  });
}

function copyDir(src, dst, opts = {}) {
  if (!fs.existsSync(src)) {
    throw new Error(`Expected source directory does not exist: ${src}`);
  }
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    dereference: opts.dereference ?? true,
    filter: opts.filter,
  });
}

function copyCompiledWorkspacePackage(pkgName, sourceDir, targetNodeModulesDir) {
  const dest = path.join(targetNodeModulesDir, ...pkgName.split('/'));
  copyDir(sourceDir, dest, {
    dereference: true,
    filter: (src) => {
      const rel = path.relative(sourceDir, src);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return top !== 'node_modules' && top !== 'test' && top !== 'src' && !top.endsWith('.tsbuildinfo');
    },
  });
}

function resolveInstalledVersion(pkgName, searchPaths) {
  try {
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`, { paths: searchPaths });
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    return parsed.version;
  } catch {
    return null;
  }
}

function pruneNonWindowsArgon2(apiStagedDir) {
  const prebuildsDir = path.join(apiStagedDir, 'node_modules', 'argon2', 'prebuilds');
  if (!fs.existsSync(prebuildsDir)) return;
  for (const target of fs.readdirSync(prebuildsDir)) {
    if (target !== 'win32-x64') {
      fs.rmSync(path.join(prebuildsDir, target), { recursive: true, force: true });
    }
  }
}

function copyGeneratedPrismaClient(stagedApiDir) {
  const clientMain = require.resolve('@prisma/client', {
    paths: [path.join(repoRoot, 'apps', 'api', 'node_modules')],
  });
  const sourceDotPrisma = path.resolve(path.dirname(clientMain), '../../.prisma/client');
  if (!fs.existsSync(sourceDotPrisma)) {
    throw new Error(`Generated .prisma/client not found at ${sourceDotPrisma}. Run prisma generate first.`);
  }
  copyDir(sourceDotPrisma, path.join(stagedApiDir, 'node_modules', '.prisma', 'client'));
}

function stageStandaloneApi(stagedApiDir) {
  fs.mkdirSync(stagedApiDir, { recursive: true });
  const apiPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps', 'api', 'package.json'), 'utf8'));
  const apiSearchPaths = [
    path.join(repoRoot, 'apps', 'api', 'node_modules'),
    path.join(repoRoot, 'packages', 'validation', 'node_modules'),
    path.join(repoRoot, 'node_modules'),
  ];

  // Build exact pinned production manifest (excluding workspace:* and unused ioredis? keep exact deps!)
  const prodDeps = {};
  for (const [dep, spec] of Object.entries(apiPkg.dependencies || {})) {
    if (String(spec).startsWith('workspace:')) continue;
    prodDeps[dep] = resolveInstalledVersion(dep, apiSearchPaths) || spec;
  }
  // @luxtax/validation runtime dependency
  prodDeps.zod = resolveInstalledVersion('zod', apiSearchPaths) || '^4.6.7';

  const stagedPkg = {
    name: '@luxtax/api-standalone',
    version: apiPkg.version || '0.1.0',
    private: true,
    dependencies: prodDeps,
    overrides: {
      fastify: '5.12.8',
      'fast-uri': '4.2.3',
      qs: '6.17.1',
    },
  };

  const stagedPkgContent = `${JSON.stringify(stagedPkg, null, 2)}\n`;
  const stagedPkgPath = path.join(stagedApiDir, 'package.json');
  const existingPkgContent = fs.existsSync(stagedPkgPath)
    ? fs.readFileSync(stagedPkgPath, 'utf8')
    : null;
  const reuseApiNodeModules =
    existingPkgContent === stagedPkgContent &&
    fs.existsSync(path.join(stagedApiDir, 'node_modules', '@nestjs', 'core', 'package.json'));

  if (!reuseApiNodeModules) {
    fs.writeFileSync(stagedPkgPath, stagedPkgContent, 'utf8');
    // Install flat, symlink-free production node_modules (argon2 ships prebuilt win32-x64 N-API binary)
    run(
      'npm install --omit=dev --ignore-scripts --no-audit --no-fund --legacy-peer-deps',
      stagedApiDir,
    );
  } else {
    console.log('Reusing existing flat staged API node_modules (manifest unchanged).');
  }

  // Copy compiled workspace packages & generated Prisma client
  const stagedNodeMods = path.join(stagedApiDir, 'node_modules');
  copyCompiledWorkspacePackage('@luxtax/contracts', path.join(repoRoot, 'packages', 'contracts'), stagedNodeMods);
  copyCompiledWorkspacePackage('@luxtax/tax-engine', path.join(repoRoot, 'packages', 'tax-engine'), stagedNodeMods);
  copyCompiledWorkspacePackage('@luxtax/validation', path.join(repoRoot, 'packages', 'validation'), stagedNodeMods);
  copyGeneratedPrismaClient(stagedApiDir);

  // Copy compiled NestJS dist (including migrate-cli.js & seed-cli.js) + Prisma migrations + golden vision fixture
  copyDir(path.join(repoRoot, 'apps', 'api', 'dist'), path.join(stagedApiDir, 'dist'));
  fs.rmSync(path.join(stagedApiDir, 'dist', 'test'), { recursive: true, force: true });
  const visionFixtureSrc = path.join(repoRoot, 'apps', 'api', 'test', 'fixtures', 'receipt-remuneration-2025.png');
  if (!fs.existsSync(visionFixtureSrc)) {
    throw new Error(`Expected golden vision benchmark fixture at: ${visionFixtureSrc}`);
  }
  fs.mkdirSync(path.join(stagedApiDir, 'fixtures'), { recursive: true });
  fs.copyFileSync(visionFixtureSrc, path.join(stagedApiDir, 'fixtures', 'receipt-remuneration-2025.png'));
  copyDir(path.join(repoRoot, 'apps', 'api', 'prisma', 'migrations'), path.join(stagedApiDir, 'prisma', 'migrations'));
  fs.copyFileSync(
    path.join(repoRoot, 'apps', 'api', 'prisma', 'schema.prisma'),
    path.join(stagedApiDir, 'prisma', 'schema.prisma'),
  );
  pruneNonWindowsArgon2(stagedApiDir);
}

function stageDereferencedDesktopNodeModules(stagedDesktopModsDir) {
  fs.rmSync(stagedDesktopModsDir, { recursive: true, force: true });
  fs.mkdirSync(stagedDesktopModsDir, { recursive: true });

  copyCompiledWorkspacePackage('@luxtax/contracts', path.join(repoRoot, 'packages', 'contracts'), stagedDesktopModsDir);
  copyCompiledWorkspacePackage('@luxtax/validation', path.join(repoRoot, 'packages', 'validation'), stagedDesktopModsDir);

  const zodPkgJson = require.resolve('zod/package.json', {
    paths: [path.join(desktopDir, 'node_modules'), path.join(repoRoot, 'packages', 'validation', 'node_modules')],
  });
  copyDir(path.dirname(zodPkgJson), path.join(stagedDesktopModsDir, 'zod'), { dereference: true });
}

function assertExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Staging verification failed — missing ${label}: ${filePath}`);
  }
}

function copyRealDirNoSymlinks(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyRealDirNoSymlinks(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

function stageStandaloneWeb(stagedWebDir) {
  const nextStandaloneDir = path.join(repoRoot, 'apps', 'web', '.next', 'standalone');
  const nextStaticDir = path.join(repoRoot, 'apps', 'web', '.next', 'static');
  const webPublicDir = path.join(repoRoot, 'apps', 'web', 'public');

  fs.rmSync(stagedWebDir, { recursive: true, force: true });
  fs.mkdirSync(stagedWebDir, { recursive: true });

  const standaloneWebApp = path.join(nextStandaloneDir, 'apps', 'web');
  const targetWebApp = path.join(stagedWebDir, 'apps', 'web');
  fs.mkdirSync(targetWebApp, { recursive: true });
  for (const entry of fs.readdirSync(standaloneWebApp, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
    const from = path.join(standaloneWebApp, entry.name);
    const to = path.join(targetWebApp, entry.name);
    if (entry.isDirectory()) {
      copyRealDirNoSymlinks(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }

  const targetNodeModules = path.join(stagedWebDir, 'node_modules');
  fs.mkdirSync(targetNodeModules, { recursive: true });
  const standalonePnpm = path.join(nextStandaloneDir, 'node_modules', '.pnpm');
  if (fs.existsSync(standalonePnpm)) {
    const storeDirs = fs
      .readdirSync(standalonePnpm, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'node_modules')
      .map((d) => d.name)
      .sort();

    for (const storeEntry of storeDirs) {
      const innerNm = path.join(standalonePnpm, storeEntry, 'node_modules');
      if (!fs.existsSync(innerNm)) continue;
      for (const pkgEntry of fs.readdirSync(innerNm, { withFileTypes: true })) {
        if (pkgEntry.isSymbolicLink()) continue;
        if (pkgEntry.name.startsWith('@') && pkgEntry.isDirectory()) {
          const scopeSrc = path.join(innerNm, pkgEntry.name);
          for (const scopedPkg of fs.readdirSync(scopeSrc, { withFileTypes: true })) {
            if (scopedPkg.isSymbolicLink() || !scopedPkg.isDirectory()) continue;
            copyRealDirNoSymlinks(
              path.join(scopeSrc, scopedPkg.name),
              path.join(targetNodeModules, pkgEntry.name, scopedPkg.name),
            );
          }
        } else if (pkgEntry.isDirectory()) {
          copyRealDirNoSymlinks(
            path.join(innerNm, pkgEntry.name),
            path.join(targetNodeModules, pkgEntry.name),
          );
        }
      }
    }
  } else if (fs.existsSync(path.join(nextStandaloneDir, 'node_modules'))) {
    copyRealDirNoSymlinks(path.join(nextStandaloneDir, 'node_modules'), targetNodeModules);
  }

  copyRealDirNoSymlinks(nextStaticDir, path.join(targetWebApp, '.next', 'static'));
  if (fs.existsSync(webPublicDir)) {
    copyRealDirNoSymlinks(webPublicDir, path.join(targetWebApp, 'public'));
  }
}

async function main() {
  const skipBuild = process.env.LUXTAX_SKIP_BUILD === '1';

  // 1. Generate icons & fetch vendor binaries (PostgreSQL + Tesseract OCR)
  execFileSync(process.execPath, [path.join(__dirname, 'generate-icons.mjs')], { stdio: 'inherit' });
  execFileSync(process.execPath, [path.join(__dirname, 'fetch-vendor-binaries.mjs')], { stdio: 'inherit' });

  if (!skipBuild) {
    // 2. Build shared packages + API
    run('pnpm --filter @luxtax/contracts --filter @luxtax/validation --filter @luxtax/design-tokens --filter @luxtax/api-client --filter @luxtax/tax-engine run build');
    run('pnpm --filter @luxtax/api run build');

    // 3. Build Next.js standalone bundle for desktop (same-origin /api via single-port reverse proxy)
    run('pnpm --filter @luxtax/web run build', repoRoot, {
      LUXTAX_DESKTOP_BUILD: 'true',
      NEXT_PUBLIC_SAME_ORIGIN_API: 'true',
      NEXT_TELEMETRY_DISABLED: '1',
    });
  }

  fs.mkdirSync(stagedDir, { recursive: true });

  // 5. Stage self-contained API production tree
  const stagedApiDir = path.join(stagedDir, 'api');
  stageStandaloneApi(stagedApiDir);

  // 6. Stage flattened Next.js standalone output + static assets
  const stagedWebDir = path.join(stagedDir, 'web');
  stageStandaloneWeb(stagedWebDir);

  // 7. Stage dereferenced Electron main runtime deps (@luxtax/validation, @luxtax/contracts, zod)
  stageDereferencedDesktopNodeModules(path.join(stagedDir, 'desktop-node-modules'));

  // 8. Stage portable PostgreSQL & optional Tesseract OCR + desktop assets
  fs.rmSync(path.join(stagedDir, 'postgres'), { recursive: true, force: true });
  copyDir(path.join(vendorCacheDir, 'postgres'), path.join(stagedDir, 'postgres'));
  fs.rmSync(path.join(stagedDir, 'tesseract'), { recursive: true, force: true });
  if (fs.existsSync(path.join(vendorCacheDir, 'tesseract', 'tesseract.exe'))) {
    copyDir(path.join(vendorCacheDir, 'tesseract'), path.join(stagedDir, 'tesseract'));
  } else {
    fs.mkdirSync(path.join(stagedDir, 'tesseract'), { recursive: true });
  }
  fs.rmSync(path.join(stagedDir, 'assets'), { recursive: true, force: true });
  copyDir(path.join(desktopDir, 'assets'), path.join(stagedDir, 'assets'));

  // 9. Verify critical staged artifacts
  assertExists(path.join(stagedApiDir, 'dist', 'src', 'main.js'), 'API main.js');
  assertExists(path.join(stagedApiDir, 'dist', 'src', 'prisma', 'migrate-cli.js'), 'API migrate-cli.js');
  assertExists(path.join(stagedApiDir, 'dist', 'src', 'prisma', 'seed-cli.js'), 'API seed-cli.js');
  assertExists(path.join(stagedApiDir, 'node_modules', '.prisma', 'client', 'default.js'), 'Generated Prisma client');
  assertExists(path.join(stagedApiDir, 'node_modules', 'argon2', 'prebuilds', 'win32-x64', 'argon2.glibc.node'), 'Argon2 win32-x64 prebuild');
  assertExists(path.join(stagedApiDir, 'prisma', 'migrations', '20261108000000_init', 'migration.sql'), 'Prisma migrations');
  assertExists(path.join(stagedApiDir, 'fixtures', 'receipt-remuneration-2025.png'), 'Golden vision benchmark fixture');
  assertExists(path.join(stagedWebDir, 'apps', 'web', 'server.js'), 'Next.js standalone server.js');
  assertExists(path.join(stagedDir, 'desktop-node-modules', 'zod', 'package.json'), 'Desktop zod');
  assertExists(path.join(stagedDir, 'postgres', 'bin', 'initdb.exe'), 'Portable PostgreSQL initdb.exe');
  assertExists(path.join(stagedDir, 'postgres', 'bin', 'pg_ctl.exe'), 'Portable PostgreSQL pg_ctl.exe');
  assertExists(path.join(stagedDir, 'postgres', 'bin', 'postgres.exe'), 'Portable PostgreSQL postgres.exe');

  console.log(`\nStaging complete and verified at: ${stagedDir}`);
}

main().catch((err) => {
  console.error('Staging failed:', err);
  process.exit(1);
});
