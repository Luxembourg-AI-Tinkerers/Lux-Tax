import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import {
  bootstrapSeedSchema,
  executeBootstrapSeed,
  syncAiGovernanceRoutes,
} from './bootstrap-seed';

interface SeedCliEnvelope {
  readonly mode?: 'bootstrap' | 'ai-routes-only';
  readonly databaseUrl?: string;
  readonly seed?: unknown;
  readonly lmStudio?: unknown;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error('seed-cli requires a JSON payload on stdin (passwords are never accepted via CLI args)');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  const rawInput = await readStdin();
  if (!rawInput) {
    throw new Error('Empty stdin payload received by seed-cli');
  }

  const envelope = JSON.parse(rawInput) as SeedCliEnvelope;
  const databaseUrl = (envelope.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL (or stdin databaseUrl) is required for seeding');
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  try {
    if (envelope.mode === 'ai-routes-only') {
      const parsedLmStudio = bootstrapSeedSchema.shape.lmStudio.parse(envelope.lmStudio);
      const lmStudioConfigured = await syncAiGovernanceRoutes(prisma, parsedLmStudio);
      process.stdout.write(`${JSON.stringify({ mode: 'ai-routes-only', lmStudioConfigured })}\n`);
      return;
    }

    const parsedSeed = bootstrapSeedSchema.parse(envelope.seed ?? envelope);
    const result = await executeBootstrapSeed(prisma, parsedSeed);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Seed failed: ${message}\n`);
  process.exit(1);
});
