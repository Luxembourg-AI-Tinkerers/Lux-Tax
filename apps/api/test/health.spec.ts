import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from '../src/modules/health/health.controller';

describe('HealthController', () => {
  test('GET /api/health returns ok with ISO timestamp', () => {
    const prisma = { $queryRawUnsafe: async () => [{ ok: 1 }] } as any;
    const controller = new HealthController(prisma);

    const result = controller.getHealth();
    assert.equal(result.status, 'ok');
    assert.ok(!Number.isNaN(Date.parse(result.timestamp)));
  });

  test('GET /api/health/ready returns ready when database answers SELECT 1', async () => {
    let queried = '';
    const prisma = {
      $queryRawUnsafe: async (sql: string) => {
        queried = sql;
        return [{ ok: 1 }];
      },
    } as any;
    const controller = new HealthController(prisma);

    const result = await controller.getReadiness();
    assert.equal(result.status, 'ready');
    assert.equal(result.database, 'up');
    assert.match(queried, /SELECT 1/i);
  });

  test('GET /api/health/ready throws 503 when database is unreachable', async () => {
    const prisma = {
      $queryRawUnsafe: async () => {
        throw new Error('ECONNREFUSED');
      },
    } as any;
    const controller = new HealthController(prisma);

    await assert.rejects(() => controller.getReadiness(), ServiceUnavailableException);
  });
});
