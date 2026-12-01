import * as http from 'node:http';
import * as os from 'node:os';
import type * as net from 'node:net';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'upgrade',
]);

export interface DesktopProxyConfig {
  readonly listenPort: number;
  readonly apiPort: number;
  readonly webInternalPort: number;
  readonly lanAccessEnabled: boolean;
}

export interface BoundProxyAddress {
  readonly bindHost: '0.0.0.0' | '127.0.0.1';
  readonly port: number;
  readonly lanAccessEnabled: boolean;
}

/**
 * Returns sorted non-internal IPv4 addresses on this machine suitable for LAN
 * clients (excluding loopback 127.x and Windows APIPA link-local 169.254.x).
 */
export function listLanIpv4Addresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): readonly string[] {
  const ips = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.') || info.address.startsWith('127.')) continue;
      ips.add(info.address);
    }
  }
  return [...ips].sort();
}

export function isApiProxyPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Normalizes an incoming HTTP request-target to an absolute path + query string.
 * Rejects control characters, null bytes, and scheme/authority-relative targets
 * so the proxy can only address its fixed loopback upstreams.
 */
export function sanitizeProxyTargetPath(rawUrl: string | undefined): string | null {
  const target = rawUrl ?? '/';
  if (!target.startsWith('/') || target.startsWith('//')) return null;
  for (let i = 0; i < target.length; i += 1) {
    const code = target.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(target, 'http://127.0.0.1');
    if (parsed.origin !== 'http://127.0.0.1') return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function resolveClientIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) return '127.0.0.1';
  return remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
}

function buildUpstreamHeaders(params: {
  readonly incomingHeaders: http.IncomingHttpHeaders;
  readonly isApi: boolean;
  readonly proxyPort: number;
  readonly apiPort: number;
  readonly clientIp: string;
}): { readonly headers: http.OutgoingHttpHeaders; readonly rewrittenSameOrigin: string | null } {
  const connectionTokens = new Set<string>();
  const rawConn = params.incomingHeaders.connection;
  if (typeof rawConn === 'string') {
    for (const token of rawConn.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) connectionTokens.add(normalized);
    }
  }

  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(params.incomingHeaders)) {
    const lower = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    if (lower === 'x-forwarded-for' || lower === 'x-forwarded-proto' || lower === 'x-forwarded-host') {
      continue;
    }
    out[lower] = value;
  }

  const incomingHost = typeof params.incomingHeaders.host === 'string'
    ? params.incomingHeaders.host.trim()
    : '';
  const incomingOrigin = typeof params.incomingHeaders.origin === 'string'
    ? params.incomingHeaders.origin.trim()
    : '';

  // Overwrite forwarding headers from the real TCP socket so clients cannot spoof IPs.
  out['x-forwarded-for'] = params.clientIp;
  out['x-forwarded-proto'] = 'http';
  if (incomingHost) {
    out['x-forwarded-host'] = incomingHost;
  }

  let rewrittenSameOrigin: string | null = null;
  if (params.isApi) {
    out.host = `127.0.0.1:${params.apiPort}`;
    // When a LAN client accesses http://<lan-ip>:<port> and makes a same-origin
    // request to /api/*, rewrite Origin to the canonical localhost proxy origin
    // for NestJS CORS, while leaving cross-site Origins untouched so CORS blocks them.
    if (incomingOrigin && incomingHost && incomingOrigin.toLowerCase() === `http://${incomingHost.toLowerCase()}`) {
      rewrittenSameOrigin = incomingOrigin;
      out.origin = `http://localhost:${params.proxyPort}`;
    }
  }

  return { headers: out, rewrittenSameOrigin };
}

/**
 * Single-port local reverse proxy for Lux-Tax Desktop.
 *
 * Exposes a single HTTP port (`0.0.0.0:<port>` when LAN access is enabled, or
 * `127.0.0.1:<port>` for local-only mode) while keeping PostgreSQL, NestJS API,
 * Next.js standalone server, and LM Studio bound exclusively to `127.0.0.1`.
 */
export class DesktopReverseProxy {
  private server: http.Server | null = null;
  private config: DesktopProxyConfig | null = null;
  private bound: BoundProxyAddress | null = null;

  get address(): BoundProxyAddress | null {
    return this.bound;
  }

  async start(config: DesktopProxyConfig): Promise<BoundProxyAddress> {
    await this.stop();
    this.config = { ...config };
    const bindHost: '0.0.0.0' | '127.0.0.1' = config.lanAccessEnabled ? '0.0.0.0' : '127.0.0.1';

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
    server.requestTimeout = 120_000;
    server.headersTimeout = 30_000;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.listenPort, bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as net.AddressInfo;
    this.server = server;
    this.config = { ...config, listenPort: addr.port };
    this.bound = {
      bindHost,
      port: addr.port,
      lanAccessEnabled: config.lanAccessEnabled,
    };
    return this.bound;
  }

  async rebind(lanAccessEnabled: boolean): Promise<BoundProxyAddress> {
    if (!this.config) {
      throw new Error('Cannot rebind reverse proxy before it has been started.');
    }
    return this.start({ ...this.config, lanAccessEnabled });
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.bound = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const activeConfig = this.config;
    const activeBound = this.bound;
    if (!activeConfig || !activeBound) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Lux-Tax proxy is not ready.');
      return;
    }

    const safeTarget = sanitizeProxyTargetPath(req.url);
    if (!safeTarget) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Invalid request path.');
      return;
    }

    const queryIdx = safeTarget.indexOf('?');
    const pathname = queryIdx >= 0 ? safeTarget.slice(0, queryIdx) : safeTarget;
    const isApi = isApiProxyPath(pathname);
    const targetPort = isApi ? activeConfig.apiPort : activeConfig.webInternalPort;
    const clientIp = resolveClientIp(req.socket.remoteAddress);

    const { headers, rewrittenSameOrigin } = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      isApi,
      proxyPort: activeBound.port,
      apiPort: activeConfig.apiPort,
      clientIp,
    });

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method ?? 'GET',
        path: safeTarget,
        headers,
      },
      (upstreamRes) => {
        const resHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          const lower = key.toLowerCase();
          if (value === undefined || HOP_BY_HOP_HEADERS.has(lower)) continue;
          resHeaders[lower] = value;
        }
        if (
          rewrittenSameOrigin &&
          typeof resHeaders['access-control-allow-origin'] === 'string' &&
          resHeaders['access-control-allow-origin'].toLowerCase() === `http://localhost:${activeBound.port}`
        ) {
          resHeaders['access-control-allow-origin'] = rewrittenSameOrigin;
        }

        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        }
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.setTimeout(120_000, () => {
      upstreamReq.destroy(new Error('Upstream service timed out'));
    });

    upstreamReq.on('error', () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (isApi) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ statusCode: 502, message: 'Local Lux-Tax API service is unavailable.' }));
      } else {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Local Lux-Tax web service is starting or unavailable.');
      }
    });

    req.on('aborted', () => {
      upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  }
}
