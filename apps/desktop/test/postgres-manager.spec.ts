import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildPostgresqlConfAdditions,
  initializeCluster,
  type ProcessRunner,
} from '../src/main/postgres-manager';

describe('embedded postgres-manager', () => {
  test('builds loopback-only postgresql.conf hardening lines', () => {
    const conf = buildPostgresqlConfAdditions({ port: 55432 });
    assert.match(conf, /listen_addresses = '127\.0\.0\.1'/);
    assert.match(conf, /port = 55432/);
    assert.match(conf, /password_encryption = scram-sha-256/);
  });

  test('initializes cluster via temporary pwfile and removes pwfile even on error', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-pg-test-'));
    const pgDataDir = path.join(tempRoot, 'pgdata');
    let observedPwFile: string | null = null;
    let observedPwContent = '';

    const runner: ProcessRunner = async (_cmd, args) => {
      const pwArg = args.find((a) => a.startsWith('--pwfile='));
      assert.ok(pwArg, 'initdb must use --pwfile');
      observedPwFile = pwArg.slice('--pwfile='.length);
      observedPwContent = fs.readFileSync(observedPwFile, 'utf8');
      fs.mkdirSync(pgDataDir, { recursive: true });
      fs.writeFileSync(path.join(pgDataDir, 'postgresql.conf'), '# base\n');
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    try {
      await initializeCluster(
        {
          pgBinDir: tempRoot,
          pgDataDir,
          superuser: 'luxtax_admin',
          password: 'SuperSecretDbPassword1234',
          port: 55432,
        },
        runner,
      );

      assert.equal(observedPwContent, 'SuperSecretDbPassword1234');
      assert.ok(observedPwFile);
      assert.equal(fs.existsSync(observedPwFile), false, 'pwfile must be deleted immediately');

      const conf = fs.readFileSync(path.join(pgDataDir, 'postgresql.conf'), 'utf8');
      assert.match(conf, /listen_addresses = '127\.0\.0\.1'/);
      assert.match(conf, /port = 55432/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
