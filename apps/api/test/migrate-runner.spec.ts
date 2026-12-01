import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  discoverMigrations,
  provisionAppDatabaseRole,
  runPendingMigrations,
  type SqlQueryClient,
} from '../src/prisma/migrate-runner';

function createTempMigrationsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luxtax-migrations-'));
  fs.mkdirSync(path.join(dir, '20261108000000_init'));
  fs.writeFileSync(
    path.join(dir, '20261108000000_init', 'migration.sql'),
    'CREATE TABLE test_a (id INT PRIMARY KEY);\n',
  );
  fs.mkdirSync(path.join(dir, '20261109000000_second'));
  fs.writeFileSync(
    path.join(dir, '20261109000000_second', 'migration.sql'),
    'ALTER TABLE test_a ADD COLUMN name TEXT;\n',
  );
  return dir;
}

describe('Prisma-compatible pure-Node migration runner', () => {
  test('discovers migrations in lexicographical order with deterministic SHA-256 checksums', () => {
    const dir = createTempMigrationsDir();
    try {
      const migrations = discoverMigrations(dir);
      assert.equal(migrations.length, 2);
      assert.equal(migrations[0].name, '20261108000000_init');
      assert.equal(migrations[1].name, '20261109000000_second');
      assert.match(migrations[0].checksum, /^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('applies only pending migrations inside transactions and records Prisma metadata', async () => {
    const dir = createTempMigrationsDir();
    const executed: string[] = [];
    const insertedParams: unknown[][] = [];

    const client: SqlQueryClient = {
      query: async (sql: string, params?: readonly unknown[]) => {
        executed.push(sql.trim());
        if (params) insertedParams.push([...params]);
        if (sql.includes('SELECT migration_name FROM "_prisma_migrations"')) {
          return { rows: [{ migration_name: '20261108000000_init' }] };
        }
        return { rows: [] };
      },
    };

    try {
      const result = await runPendingMigrations(client, dir);
      assert.deepEqual(result.skipped, ['20261108000000_init']);
      assert.deepEqual(result.applied, ['20261109000000_second']);
      assert.equal(result.total, 2);
      assert.ok(executed.some((sql) => sql === 'BEGIN'));
      assert.ok(executed.some((sql) => sql.includes('ALTER TABLE test_a ADD COLUMN name TEXT')));
      assert.ok(executed.some((sql) => sql === 'COMMIT'));
      assert.equal(insertedParams.length, 1);
      assert.equal(insertedParams[0][2], '20261109000000_second');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rolls back transaction and identifies failing migration on SQL error', async () => {
    const dir = createTempMigrationsDir();
    const executed: string[] = [];
    const client: SqlQueryClient = {
      query: async (sql: string) => {
        executed.push(sql.trim());
        if (sql.includes('CREATE TABLE test_a')) {
          throw new Error('syntax error near test_a');
        }
        return { rows: [] };
      },
    };

    try {
      await assert.rejects(
        () => runPendingMigrations(client, dir),
        /20261108000000_init.*syntax error/,
      );
      assert.ok(executed.includes('ROLLBACK'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('provisions least-privilege app role and rejects invalid SQL identifiers', async () => {
    const statements: string[] = [];
    const client: SqlQueryClient = {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [] };
      },
    };

    await assert.rejects(
      () =>
        provisionAppDatabaseRole(client, {
          roleName: 'bad; DROP TABLE users;--',
          password: 'ValidRandomPassword123456',
          databaseName: 'luxtax',
        }),
      /Invalid PostgreSQL identifier/,
    );

    await provisionAppDatabaseRole(client, {
      roleName: 'luxtax_app',
      password: "Safe'Password123",
      databaseName: 'luxtax',
    });

    const combined = statements.join('\n');
    assert.match(combined, /NOSUPERUSER NOCREATEDB NOCREATEROLE/);
    assert.match(combined, /GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "luxtax_app"/);
    assert.match(combined, /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "luxtax_app"/);
    assert.doesNotMatch(combined, /GRANT luxtax_audit_purge/i);
  });
});
