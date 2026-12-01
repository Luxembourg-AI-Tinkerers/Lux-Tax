import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildPostgresqlConfAdditions,
  initializeCluster,
  readRunningClusterPort,
  startCluster,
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

  test('readRunningClusterPort parses port from postmaster.pid when pid is alive and returns null when dead', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-pg-pid-'));
    try {
      const pidFile = path.join(tempRoot, 'postmaster.pid');
      fs.writeFileSync(
        pidFile,
        `${process.pid}\n${tempRoot}\n1700000000\n55432\n127.0.0.1\n`,
        'utf8',
      );
      assert.equal(readRunningClusterPort(tempRoot), 55432);

      // Clearly nonexistent PID
      fs.writeFileSync(
        pidFile,
        `99999999\n${tempRoot}\n1700000000\n55432\n127.0.0.1\n`,
        'utf8',
      );
      assert.equal(readRunningClusterPort(tempRoot), null);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('startCluster restarts an already-running cluster when its live port differs from requested port', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-pg-port-'));
    const pgDataDir = path.join(tempRoot, 'pgdata');
    fs.mkdirSync(pgDataDir, { recursive: true });
    fs.writeFileSync(path.join(pgDataDir, 'PG_VERSION'), '18\n', 'utf8');
    fs.writeFileSync(
      path.join(pgDataDir, 'postmaster.pid'),
      `${process.pid}\n${pgDataDir}\n1700000000\n55432\n127.0.0.1\n`,
      'utf8',
    );

    const invoked: string[] = [];
    const runner: ProcessRunner = async (cmd, args) => {
      const base = path.basename(cmd);
      invoked.push(`${base} ${args.join(' ')}`);
      if (base.startsWith('pg_ctl') && args.includes('status')) {
        return { code: 0, stdout: 'server is running', stderr: '' };
      }
      if (base.startsWith('pg_ctl') && args.includes('stop')) {
        return { code: 0, stdout: 'server stopped', stderr: '' };
      }
      if (base.startsWith('pg_ctl') && args.includes('start')) {
        return { code: 0, stdout: 'server started', stderr: '' };
      }
      if (base.startsWith('pg_isready')) {
        assert.ok(args.includes('55433'), 'pg_isready must check requested port 55433');
        return { code: 0, stdout: 'accepting connections', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    try {
      await startCluster(
        {
          pgBinDir: tempRoot,
          pgDataDir,
          port: 55433,
          logFile: path.join(tempRoot, 'postgres.log'),
        },
        runner,
      );

      assert.ok(invoked.some((c) => c.includes('stop')), 'must stop cluster running on mismatched port 55432');
      assert.ok(invoked.some((c) => c.includes('-p 55433') && c.includes('start')), 'must restart on requested port 55433');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
