import * as path from 'node:path';
import { Client } from 'pg';
import { provisionAppDatabaseRole, runPendingMigrations } from './migrate-runner';

interface MigrateCliInput {
  readonly databaseUrl?: string;
  readonly migrationsDir?: string;
  readonly appRole?: {
    readonly roleName: string;
    readonly password: string;
    readonly databaseName: string;
  };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  const rawInput = await readStdin();
  const parsed: MigrateCliInput = rawInput ? (JSON.parse(rawInput) as MigrateCliInput) : {};

  const databaseUrl = (parsed.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL (or stdin databaseUrl) is required for migrations');
  }

  const defaultMigrationsDir = path.resolve(__dirname, '../../../prisma/migrations');
  const migrationsDir = parsed.migrationsDir ? path.resolve(parsed.migrationsDir) : defaultMigrationsDir;

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await runPendingMigrations(client, migrationsDir);
    if (parsed.appRole) {
      await provisionAppDatabaseRole(client, parsed.appRole);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Migration failed: ${message}\n`);
  process.exit(1);
});
