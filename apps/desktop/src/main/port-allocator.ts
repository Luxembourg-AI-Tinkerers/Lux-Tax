import * as net from 'node:net';

export interface AllocatedDesktopPorts {
  readonly pgPort: number;
  readonly apiPort: number;
  readonly webPort: number;
  readonly webInternalPort: number;
}

export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

function getEphemeralPort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not determine ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

export async function findAvailablePort(
  preferredPort: number,
  host = '127.0.0.1',
  maxAttempts = 40,
  exclude: ReadonlySet<number> = new Set(),
): Promise<number> {
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidate = preferredPort + offset;
    if (candidate > 65535 || exclude.has(candidate)) continue;
    if (await isPortFree(candidate, host)) {
      return candidate;
    }
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const ephemeral = await getEphemeralPort(host);
    if (!exclude.has(ephemeral)) return ephemeral;
  }
  throw new Error(`Could not find an available loopback port near ${preferredPort}`);
}

export interface AllocateDesktopPortsOptions {
  readonly pgPort?: number;
  readonly reusePgPort?: number;
  readonly apiPort?: number;
  readonly webPort?: number;
  readonly webInternalPort?: number;
  readonly lanAccessEnabled?: boolean;
}

export async function allocateDesktopPorts(
  preferred?: AllocateDesktopPortsOptions,
): Promise<AllocatedDesktopPorts> {
  const used = new Set<number>();
  const pgPort =
    typeof preferred?.reusePgPort === 'number' &&
    Number.isInteger(preferred.reusePgPort) &&
    preferred.reusePgPort >= 1024 &&
    preferred.reusePgPort <= 65535
      ? preferred.reusePgPort
      : await findAvailablePort(preferred?.pgPort ?? 55432, '127.0.0.1', 40, used);
  used.add(pgPort);
  const proxyBindHost = preferred?.lanAccessEnabled ? '0.0.0.0' : '127.0.0.1';
  const webPort = await findAvailablePort(preferred?.webPort ?? 13000, proxyBindHost, 40, used);
  used.add(webPort);
  const apiPort = await findAvailablePort(preferred?.apiPort ?? 13001, '127.0.0.1', 40, used);
  used.add(apiPort);
  const webInternalPort = await findAvailablePort(
    preferred?.webInternalPort ?? 13002,
    '127.0.0.1',
    40,
    used,
  );
  return { pgPort, apiPort, webPort, webInternalPort };
}
