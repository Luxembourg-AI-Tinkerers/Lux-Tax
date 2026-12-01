import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type * as net from 'node:net';
import {
  DesktopReverseProxy,
  isApiProxyPath,
  listLanIpv4Addresses,
  resolveClientIp,
  sanitizeProxyTargetPath,
} from '../src/main/lan-proxy';

function startStubServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, res, Buffer.concat(chunks)));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('desktop single-port LAN reverse proxy', () => {
  test('listLanIpv4Addresses filters loopback, IPv6, and link-local 169.254 addresses', () => {
    const ips = listLanIpv4Addresses({
      Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      WiFi: [
        { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: 'fe80::1/64', scopeid: 1 },
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.42/24' },
        { address: '169.254.10.20', netmask: '255.255.0.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '169.254.10.20/16' },
      ],
      Ethernet: [
        { address: '10.0.0.15', netmask: '255.255.255.0', family: 'IPv4', mac: '11:22:33:44:55:66', internal: false, cidr: '10.0.0.15/24' },
      ],
    });
    assert.deepEqual(ips, ['10.0.0.15', '192.168.1.42']);
  });

  test('isApiProxyPath and sanitizeProxyTargetPath route strictly and reject malformed paths', () => {
    assert.equal(isApiProxyPath('/api'), true);
    assert.equal(isApiProxyPath('/api/auth/login'), true);
    assert.equal(isApiProxyPath('/api-docs'), false);
    assert.equal(isApiProxyPath('/login'), false);

    assert.equal(sanitizeProxyTargetPath('/api/health/ready?v=1'), '/api/health/ready?v=1');
    assert.equal(sanitizeProxyTargetPath('/api/../login'), '/login');
    assert.equal(sanitizeProxyTargetPath('//evil.example/api'), null);
    assert.equal(sanitizeProxyTargetPath('http://evil.example/api'), null);
    assert.equal(sanitizeProxyTargetPath('/api/\0bad'), null);
    assert.equal(resolveClientIp('::ffff:192.168.1.50'), '192.168.1.50');
    assert.equal(resolveClientIp('127.0.0.1'), '127.0.0.1');
  });

  test('routes /api/* to API upstream and /* to Web upstream, rewrites same-origin LAN Origin, and preserves cross-site Origin', async () => {
    const apiHits: Array<{ url?: string; origin?: string; xff?: string; body: string }> = [];
    const webHits: Array<{ url?: string; host?: string }> = [];

    const apiStub = await startStubServer((req, res, body) => {
      apiHits.push({
        url: req.url,
        origin: req.headers.origin as string | undefined,
        xff: req.headers['x-forwarded-for'] as string | undefined,
        body: body.toString('utf8'),
      });
      if (req.headers.origin === 'http://localhost:' + proxyPort) {
        res.setHeader('access-control-allow-origin', req.headers.origin);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, upstream: 'api' }));
    });

    const webStub = await startStubServer((req, res) => {
      webHits.push({ url: req.url, host: req.headers.host });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>Lux-Tax Web</html>');
    });

    const proxy = new DesktopReverseProxy();
    let proxyPort = 0;

    try {
      const bound = await proxy.start({
        listenPort: 0,
        apiPort: apiStub.port,
        webInternalPort: webStub.port,
        lanAccessEnabled: false,
      });
      proxyPort = bound.port;

      // 1. Web page routes to internal Web server
      const webRes = await fetch(`http://127.0.0.1:${proxyPort}/login`);
      assert.equal(webRes.status, 200);
      assert.equal(await webRes.text(), '<html>Lux-Tax Web</html>');
      assert.equal(webHits.length, 1);
      assert.equal(webHits[0].url, '/login');

      // 2. Same-origin LAN POST /api/auth/login rewrites Origin to localhost proxy origin for NestJS CORS
      //    and maps Access-Control-Allow-Origin back to the client's LAN origin, while overwriting spoofed X-Forwarded-For.
      const lanOrigin = `http://192.168.1.99:${proxyPort}`;
      const lanApiRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: proxyPort,
              path: '/api/auth/login',
              method: 'POST',
              headers: {
                host: `192.168.1.99:${proxyPort}`,
                origin: lanOrigin,
                'x-forwarded-for': '1.2.3.4',
                'content-type': 'application/json',
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks).toString('utf8'),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ email: 'a@b.lu' }));
        },
      );

      assert.equal(lanApiRes.status, 200);
      assert.equal(lanApiRes.headers['access-control-allow-origin'], lanOrigin);
      assert.equal(apiHits.length, 1);
      assert.equal(apiHits[0].origin, `http://localhost:${proxyPort}`);
      assert.equal(apiHits[0].xff, '127.0.0.1', 'spoofed client X-Forwarded-For must be overwritten');
      assert.equal(apiHits[0].body, JSON.stringify({ email: 'a@b.lu' }));

      // 3. Cross-site Origin is NOT rewritten (so NestJS CORS rejects evil.example)
      const crossSiteRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health/ready`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(crossSiteRes.status, 200);
      assert.equal(crossSiteRes.headers.get('access-control-allow-origin'), null);
      assert.equal(apiHits[1].origin, 'https://evil.example');

      // 4. Live rebind toggles between loopback and LAN (0.0.0.0) cleanly
      const rebound = await proxy.rebind(true);
      assert.equal(rebound.bindHost, '0.0.0.0');
      assert.equal(rebound.port, proxyPort);
      const afterRebind = await fetch(`http://127.0.0.1:${proxyPort}/api/health/ready`);
      assert.equal(afterRebind.status, 200);
    } finally {
      await proxy.stop();
      await closeServer(apiStub.server);
      await closeServer(webStub.server);
    }
  });
});
