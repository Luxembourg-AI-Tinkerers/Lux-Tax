import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { allocateDesktopPorts, findAvailablePort, isPortFree } from '../src/main/port-allocator';

describe('desktop port-allocator', () => {
  test('skips an occupied loopback port and picks the next free port', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const address = blocker.address() as net.AddressInfo;

    try {
      assert.equal(await isPortFree(address.port, '127.0.0.1'), false);
      const picked = await findAvailablePort(address.port, '127.0.0.1', 20);
      assert.notEqual(picked, address.port);
      assert.ok(picked > 0);
      assert.equal(await isPortFree(picked, '127.0.0.1'), true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  test('allocates four distinct ports for PostgreSQL, API, proxy Web, and internal Web', async () => {
    const ports = await allocateDesktopPorts();
    const set = new Set([ports.pgPort, ports.apiPort, ports.webPort, ports.webInternalPort]);
    assert.equal(set.size, 4);
  });
});
