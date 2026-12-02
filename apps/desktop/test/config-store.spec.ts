import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildDesktopEnv,
  formatEnvFile,
  generateSecretHex,
  parseEnvFile,
  readInstallChoices,
  readSetupState,
  writeSetupState,
} from '../src/main/config-store';

describe('desktop config-store', () => {
  test('generates cryptographically strong hex secrets', () => {
    const a = generateSecretHex(32);
    const b = generateSecretHex(32);
    assert.match(a, /^[a-f0-9]{64}$/);
    assert.notEqual(a, b);
  });

  test('round-trips formatted .env values with special characters safely', () => {
    const original = {
      DATABASE_URL: 'postgresql://luxtax_app:abc123@127.0.0.1:55432/luxtax?schema=public',
      ADMIN_EMAILS: 'admin@luxtax.local,ops@luxtax.local',
      OCR_TESSERACT_PATH: 'C:\\Program Files\\Lux-Tax\\resources\\tesseract\\tesseract.exe',
      LOCAL_MODEL_ALLOWED_ORIGINS: 'http://127.0.0.1:1234,http://localhost:1234',
    };
    const serialized = formatEnvFile(original);
    const parsed = parseEnvFile(serialized);
    assert.deepEqual(parsed, original);
  });

  test('buildDesktopEnv sets loopback binding, admin allowlist, OCR, and LM Studio flags without leaking user passwords', () => {
    const env = buildDesktopEnv({
      apiPort: 13001,
      webPort: 13000,
      pgPort: 55432,
      dbName: 'luxtax',
      adminDbUser: 'luxtax_admin',
      adminDbPassword: 'a'.repeat(40),
      appDbUser: 'luxtax_app',
      appDbPassword: 'b'.repeat(40),
      jwtAccessSecret: 'c'.repeat(64),
      modelKeyEncryptionKey: 'd'.repeat(64),
      adminEmails: ['admin@example.lu'],
      uploadDir: 'C:\\Users\\Eva\\AppData\\Local\\Lux-Tax\\uploads',
      tmpDir: 'C:\\Users\\Eva\\AppData\\Local\\Lux-Tax\\tmp',
      tesseractPath: 'C:\\Lux-Tax\\resources\\tesseract\\tesseract.exe',
      tessdataDir: 'C:\\Lux-Tax\\resources\\tesseract\\tessdata',
      lmStudio: {
        enabled: true,
        port: 1234,
        autoStart: true,
        visionModelKey: 'qwen/qwen3-vl-4b',
        visionIdentifier: 'luxtax-vision',
      },
    });

    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.HOST, '127.0.0.1');
    assert.equal(env.TRUST_PROXY, '127.0.0.1');
    assert.equal(env.LUXTAX_LAN_ACCESS, 'false');
    assert.equal(env.LUXTAX_WEB_INTERNAL_PORT, '13002');
    assert.equal(env.FRONTEND_URL, 'http://localhost:13000');
    assert.equal(env.ADMIN_EMAILS, 'admin@example.lu');
    assert.equal(
      env.LOCAL_MODEL_ALLOWED_ORIGINS,
      'http://127.0.0.1:1234,http://localhost:1234,http://127.0.0.1:11434,http://localhost:11434',
    );
    assert.equal(env.VISION_MODEL_TIMEOUT_MS, '90000');
    assert.equal(env.OCR_LANGUAGES, 'fra+eng+deu');
    assert.ok(env.DATABASE_URL.includes('luxtax_app'));
    assert.ok(env.MIGRATION_DATABASE_URL.includes('luxtax_admin'));

    const lanEnv = buildDesktopEnv({
      apiPort: 13001,
      webPort: 13000,
      webInternalPort: 13002,
      pgPort: 55432,
      lanAccessEnabled: true,
      dbName: 'luxtax',
      adminDbUser: 'luxtax_admin',
      adminDbPassword: 'a'.repeat(40),
      appDbUser: 'luxtax_app',
      appDbPassword: 'b'.repeat(40),
      jwtAccessSecret: 'c'.repeat(64),
      modelKeyEncryptionKey: 'd'.repeat(64),
      adminEmails: ['admin@example.lu'],
      uploadDir: 'C:\\Users\\Eva\\AppData\\Local\\Lux-Tax\\uploads',
      tmpDir: 'C:\\Users\\Eva\\AppData\\Local\\Lux-Tax\\tmp',
    });
    assert.equal(lanEnv.HOST, '127.0.0.1', 'API itself must remain loopback-only behind proxy');
    assert.equal(lanEnv.TRUST_PROXY, '127.0.0.1');
    assert.equal(lanEnv.LUXTAX_LAN_ACCESS, 'true');
    assert.equal(lanEnv.CORS_ORIGINS, 'http://localhost:13000');
    assert.equal(
      lanEnv.LOCAL_MODEL_ALLOWED_ORIGINS,
      'http://127.0.0.1:1234,http://localhost:1234,http://127.0.0.1:11434,http://localhost:11434',
      'Desktop env must allow local LM Studio and Ollama loopback endpoints even when LM Studio was not enabled during setup',
    );
    assert.equal(lanEnv.VISION_MODEL_TIMEOUT_MS, '90000');
  });

  test('reads install-choices.json (with fallback path and installerRunId) and setup-state.json gracefully', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-cfg-'));
    try {
      assert.deepEqual(readInstallChoices(path.join(dir, 'missing.json')), {
        installTesseract: true,
        enableLmStudio: true,
      });

      // Fallback bundled choices (per-machine All Users installs)
      const fallbackChoicesPath = path.join(dir, 'bundled-choices.json');
      fs.writeFileSync(
        fallbackChoicesPath,
        JSON.stringify({
          installTesseract: true,
          enableLmStudio: true,
          installerRunId: '0.2.8',
          isUpgrade: true,
          previousVersion: '0.2.7',
        }),
      );
      assert.deepEqual(readInstallChoices(path.join(dir, 'missing.json'), fallbackChoicesPath), {
        installTesseract: true,
        enableLmStudio: true,
        installerRunId: '0.2.8',
        isUpgrade: true,
        previousVersion: '0.2.7',
      });

      const choicesPath = path.join(dir, 'install-choices.json');
      fs.writeFileSync(
        choicesPath,
        JSON.stringify({ installTesseract: false, enableLmStudio: false, installerRunId: '0.2.8' }),
      );
      assert.deepEqual(readInstallChoices(choicesPath, fallbackChoicesPath), {
        installTesseract: false,
        enableLmStudio: false,
        installerRunId: '0.2.8',
        isUpgrade: undefined,
        previousVersion: undefined,
      });

      // When a stale per-user file exists from an older version and a newer per-machine
      // bundled install-choices.json is written on upgrade, prefer the newer bundled file.
      const olderTime = new Date(Date.now() - 60_000);
      const newerTime = new Date(Date.now() + 10_000);
      fs.writeFileSync(
        choicesPath,
        JSON.stringify({ installTesseract: true, enableLmStudio: false }),
      );
      fs.utimesSync(choicesPath, olderTime, olderTime);
      fs.utimesSync(fallbackChoicesPath, newerTime, newerTime);
      assert.deepEqual(readInstallChoices(choicesPath, fallbackChoicesPath), {
        installTesseract: true,
        enableLmStudio: true,
        installerRunId: '0.2.8',
        isUpgrade: true,
        previousVersion: '0.2.7',
      });

      const statePath = path.join(dir, 'setup-state.json');
      assert.equal(readSetupState(statePath), null);

      writeSetupState(statePath, {
        completed: true,
        completedAt: '2026-12-01T12:00:00.000Z',
        appVersion: '0.1.0',
        preset: 'ADMIN_AND_TAXPAYER',
        ports: { pg: 55432, api: 13001, web: 13000 },
        ocrEnabled: true,
        lmStudioEnabled: true,
        lmStudioPort: 1234,
        lmStudioAutoStart: true,
        lmStudioVisionModelKey: 'qwen/qwen3-vl-4b',
      });
      const loaded = readSetupState(statePath);
      assert.equal(loaded?.completed, true);
      assert.equal(loaded?.lmStudioEnabled, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
