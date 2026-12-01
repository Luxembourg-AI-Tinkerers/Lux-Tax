import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('desktop runtime API base URL resolution', () => {
  it('prefers window.__LUXTAX_DESKTOP__.apiBaseUrl when NEXT_PUBLIC_API_URL is unset', async () => {
    const prevEnv = process.env.NEXT_PUBLIC_API_URL;
    const prevWindow = (globalThis as { window?: unknown }).window;
    delete process.env.NEXT_PUBLIC_API_URL;

    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', hostname: 'localhost' },
      __LUXTAX_DESKTOP__: { apiBaseUrl: 'http://localhost:13001/' },
    };

    try {
      const { resolveApiBaseUrl } = await import('../src/lib/api');
      assert.equal(resolveApiBaseUrl(), 'http://localhost:13001');
    } finally {
      if (prevEnv !== undefined) process.env.NEXT_PUBLIC_API_URL = prevEnv;
      else delete process.env.NEXT_PUBLIC_API_URL;
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  it('still prioritizes NEXT_PUBLIC_API_URL over desktop runtime override', async () => {
    const prevEnv = process.env.NEXT_PUBLIC_API_URL;
    const prevWindow = (globalThis as { window?: unknown }).window;
    process.env.NEXT_PUBLIC_API_URL = 'https://prod-tax.example.lu';
    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', hostname: 'localhost' },
      __LUXTAX_DESKTOP__: { apiBaseUrl: 'http://localhost:13001' },
    };

    try {
      const { resolveApiBaseUrl } = await import('../src/lib/api');
      assert.equal(resolveApiBaseUrl(), 'https://prod-tax.example.lu');
    } finally {
      if (prevEnv !== undefined) process.env.NEXT_PUBLIC_API_URL = prevEnv;
      else delete process.env.NEXT_PUBLIC_API_URL;
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
