import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SqlQueryClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface DiscoveredMigration {
  readonly name: string;
  readonly filePath: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationRunResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly total: number;
}

export interface AppDatabaseRoleOptions {
  readonly roleName: string;
  readonly password: string;
  readonly databaseName: string;
}

/** Exact `_prisma_migrations` table structure expected by Prisma 7. */
export const MIGRATION_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id"                  VARCHAR(36) PRIMARY KEY NOT NULL,
  "checksum"            VARCHAR(64) NOT NULL,
  "finished_at"         TIMESTAMPTZ,
  "migration_name"      VARCHAR(255) NOT NULL,
  "logs"                TEXT,
  "rolled_back_at"      TIMESTAMPTZ,
  "started_at"          TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
);
`;

const PG_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;

function assertPgIdentifier(value: string, label: string): string {
  if (!PG_IDENTIFIER_RE.test(value)) {
    throw new Error(`Invalid PostgreSQL identifier for ${label}: "${value}"`);
  }
  return value;
}

function escapePgLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function discoverMigrations(migrationsDir: string): readonly DiscoveredMigration[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const migrations: DiscoveredMigration[] = [];
  for (const name of entries) {
    const filePath = path.join(migrationsDir, name, 'migration.sql');
    if (!fs.existsSync(filePath)) continue;
    const rawBuffer = fs.readFileSync(filePath);
    const sql = rawBuffer.toString('utf8');
    const checksum = crypto.createHash('sha256').update(rawBuffer).digest('hex');
    migrations.push({ name, filePath, sql, checksum });
  }
  return migrations;
}

export async function runPendingMigrations(
  client: SqlQueryClient,
  migrationsDir: string,
): Promise<MigrationRunResult> {
  const discovered = discoverMigrations(migrationsDir);
  await client.query(MIGRATION_TABLE_DDL);

  const existingResult = await client.query(
    'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;',
  );
  const alreadyApplied = new Set(
    existingResult.rows
      .map((row) => row.migration_name)
      .filter((name): name is string => typeof name === 'string'),
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of discovered) {
    if (alreadyApplied.has(migration.name)) {
      skipped.push(migration.name);
      continue;
    }

    await client.query('BEGIN');
    try {
      await client.query(migration.sql);
      await client.query(
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
         VALUES ($1, $2, NOW(), $3, 1);`,
        [crypto.randomUUID(), migration.checksum, migration.name],
      );
      await client.query('COMMIT');
      applied.push(migration.name);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Migration "${migration.name}" failed: ${message}`);
    }
  }

  return {
    applied,
    skipped,
    total: discovered.length,
  };
}

/**
 * Provisions a least-privilege application role (NOSUPERUSER, NOT a member of
 * `luxtax_audit_purge`) so desktop runtime connections preserve the append-only
 * audit trail invariant (M4 / API-10).
 */
export async function provisionAppDatabaseRole(
  client: SqlQueryClient,
  options: AppDatabaseRoleOptions,
): Promise<void> {
  const roleName = assertPgIdentifier(options.roleName, 'roleName');
  const databaseName = assertPgIdentifier(options.databaseName, 'databaseName');
  if (!options.password || options.password.length < 16) {
    throw new Error('Application database role password must be at least 16 characters');
  }

  const passwordLiteral = escapePgLiteral(options.password);
  const roleLiteral = escapePgLiteral(roleName);

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${roleLiteral}) THEN
        EXECUTE format(
          'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE',
          ${roleLiteral},
          ${passwordLiteral}
        );
      ELSE
        EXECUTE format(
          'ALTER ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE',
          ${roleLiteral},
          ${passwordLiteral}
        );
      END IF;
    END
    $$;
  `);

  await client.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${roleName}";`);
  await client.query(`GRANT USAGE ON SCHEMA public TO "${roleName}";`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${roleName}";`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${roleName}";`);
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${roleName}";`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${roleName}";`,
  );
}
