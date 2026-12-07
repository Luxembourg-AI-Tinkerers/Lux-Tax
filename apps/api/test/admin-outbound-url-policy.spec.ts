import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  assertEndpointUrlAllowed,
  evaluateEndpointUrl,
  isForbiddenIp,
  isLoopbackHost,
  matchesDomain,
  resolveAllowedProbeTargets,
  stripTrailingSlashes,
} from '../src/modules/admin/outbound-url-policy';

/**
 * SSRF / credential-egress regression tests for the admin model probe.
 * Every case is pure: host names are resolved through an injected resolver, so
 * no test touches the network.
 */
const resolveTo =
  (...addresses: string[]) =>
  async (): Promise<readonly string[]> =>
    addresses;

describe('Outbound URL policy for admin model probes (M1)', () => {
  test('a public https endpoint is allowed', () => {
    const decision = evaluateEndpointUrl('https://api.mistral.ai/v1', { production: true });
    assert.strictEqual(decision.allowed, true);
    if (decision.allowed) assert.strictEqual(decision.url.hostname, 'api.mistral.ai');
  });

  test('a public IP literal over https is allowed, a non-standard port does not matter', () => {
    assert.strictEqual(evaluateEndpointUrl('https://93.184.216.34/v1').allowed, true);
    assert.strictEqual(evaluateEndpointUrl('https://api.openai.com:8443/v1').allowed, true);
  });

  test('plain http is rejected — except localhost outside production', () => {
    const publicHttp = evaluateEndpointUrl('http://api.mistral.ai/v1', { production: true });
    assert.strictEqual(publicHttp.allowed, false);
    if (!publicHttp.allowed) assert.match(publicHttp.reason, /plain http/);

    assert.strictEqual(evaluateEndpointUrl('http://api.mistral.ai/v1', { production: false }).allowed, false);
    assert.strictEqual(evaluateEndpointUrl('http://localhost:11434/v1', { production: false }).allowed, true);
    assert.strictEqual(evaluateEndpointUrl('http://127.0.0.1:11434/v1', { production: false }).allowed, true);
  });

  test('localhost and loopback are unreachable in production', () => {
    for (const url of [
      'https://localhost:11434/v1',
      'https://127.0.0.1/v1',
      'https://127.10.0.1/v1',
      'http://[::1]:8080/v1',
      'https://api.localhost/v1',
    ]) {
      const decision = evaluateEndpointUrl(url, { production: true });
      assert.strictEqual(decision.allowed, false, `${url} must be blocked`);
    }
  });

  test('cloud metadata endpoints are rejected by name and by address', () => {
    for (const url of [
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata/googleMetadata/v1/',
      'https://instance-data/latest/',
    ]) {
      const decision = evaluateEndpointUrl(url, { production: true });
      assert.strictEqual(decision.allowed, false, `${url} must be blocked`);
      if (!decision.allowed) assert.match(decision.reason, /metadata/);
    }

    const address = evaluateEndpointUrl('https://169.254.169.254/latest/meta-data/', { production: true });
    assert.strictEqual(address.allowed, false);
    if (!address.allowed) assert.match(address.reason, /blocked range/);
  });

  test('private, link-local and reserved IPv4 ranges are rejected', () => {
    for (const host of [
      '10.0.0.5',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '169.254.10.10',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
    ]) {
      const decision = evaluateEndpointUrl(`https://${host}/v1`);
      assert.strictEqual(decision.allowed, false, `${host} must be blocked`);
      if (!decision.allowed) assert.match(decision.reason, /blocked range/);
    }
  });

  test('public addresses next to a private block stay allowed', () => {
    // Guard against an off-by-one in the masks: these are outside 172.16/12.
    assert.strictEqual(evaluateEndpointUrl('https://172.15.0.1/v1').allowed, true);
    assert.strictEqual(evaluateEndpointUrl('https://172.32.0.1/v1').allowed, true);
    assert.strictEqual(evaluateEndpointUrl('https://11.0.0.1/v1').allowed, true);
  });

  test('IPv6 loopback, unique-local, link-local and IPv4-mapped addresses are rejected', () => {
    for (const host of [
      '[::1]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[fe80::1]',
      '[::]',
      '[::ffff:127.0.0.1]',
      '[::ffff:10.0.0.1]',
      '[ff02::1]',
    ]) {
      const decision = evaluateEndpointUrl(`https://${host}/v1`, { production: true });
      assert.strictEqual(decision.allowed, false, `${host} must be blocked`);
    }
    // A global unicast IPv6 literal is a legitimate endpoint.
    assert.strictEqual(evaluateEndpointUrl('https://[2606:4700:4700::1111]/v1').allowed, true);
  });

  test('obfuscated IPv4 literals are normalised before the check', () => {
    // WHATWG URL parsing turns decimal/hex/short forms into a dotted quad, so the
    // literal check sees 127.0.0.1 and not an opaque integer.
    for (const url of ['https://2130706433/v1', 'https://0x7f000001/v1', 'https://127.1/v1']) {
      assert.strictEqual(evaluateEndpointUrl(url, { production: true }).allowed, false, `${url} must be blocked`);
    }
  });

  test('URLs with embedded credentials or non-http schemes are rejected', () => {
    const credentials = evaluateEndpointUrl('https://user:secret@api.mistral.ai/v1');
    assert.strictEqual(credentials.allowed, false);
    if (!credentials.allowed) assert.match(credentials.reason, /credentials/);

    for (const url of ['ftp://api.mistral.ai/v1', 'file:///etc/passwd', 'gopher://127.0.0.1:6379/_INFO']) {
      assert.strictEqual(evaluateEndpointUrl(url).allowed, false, `${url} must be blocked`);
    }
  });

  test('a host name that resolves to a private address is rejected', async () => {
    const decision = await assertEndpointUrlAllowed('https://models.example.com/v1', {
      production: true,
      resolveHost: resolveTo('10.1.2.3'),
    });
    assert.strictEqual(decision.allowed, false);
    if (!decision.allowed) assert.match(decision.reason, /10\.1\.2\.3/);
  });

  test('a host name with one private answer is rejected even when another is public', async () => {
    const decision = await assertEndpointUrlAllowed('https://models.example.com/v1', {
      production: true,
      resolveHost: resolveTo('203.0.113.10', '192.168.0.7'),
    });
    assert.strictEqual(decision.allowed, false);
  });

  test('a host name that resolves to a public address is allowed', async () => {
    const decision = await assertEndpointUrlAllowed('https://models.example.com/v1', {
      production: true,
      resolveHost: resolveTo('203.0.113.10'),
    });
    assert.strictEqual(decision.allowed, true);
  });

  test('unresolvable or empty answers fail closed', async () => {
    const unresolvable = await assertEndpointUrlAllowed('https://models.example.com/v1', {
      production: true,
      resolveHost: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.strictEqual(unresolvable.allowed, false);
    if (!unresolvable.allowed) assert.match(unresolvable.reason, /could not be resolved/);

    const empty = await assertEndpointUrlAllowed('https://models.example.com/v1', {
      production: true,
      resolveHost: resolveTo(),
    });
    assert.strictEqual(empty.allowed, false);
  });

  test('an IP literal is never resolved through the injected resolver', async () => {
    let called = 0;
    const decision = await assertEndpointUrlAllowed('https://93.184.216.34/v1', {
      production: true,
      resolveHost: async () => {
        called += 1;
        return ['10.0.0.1'];
      },
    });
    assert.strictEqual(decision.allowed, true);
    assert.strictEqual(called, 0);
  });

  test('isForbiddenIp and isLoopbackHost classify addresses directly', () => {
    assert.strictEqual(isForbiddenIp('127.0.0.1'), true);
    assert.strictEqual(isForbiddenIp('127.0.0.1', true), false);
    assert.strictEqual(isForbiddenIp('10.0.0.1'), true);
    assert.strictEqual(isForbiddenIp('8.8.8.8'), false);
    assert.strictEqual(isForbiddenIp('::1'), true);
    assert.strictEqual(isForbiddenIp('fe80::1'), true);
    assert.strictEqual(isForbiddenIp('2606:4700:4700::1111'), false);
    assert.strictEqual(isLoopbackHost('localhost'), true);
    assert.strictEqual(isLoopbackHost('[::1]'), true);
    assert.strictEqual(isLoopbackHost('not-localhost.example'), false);
  });

  test('explicit LOCAL_MODEL_ALLOWED_ORIGINS allows only matching loopback origin in production', async () => {
    const allowedLocalOrigins = ['http://127.0.0.1:1234', 'http://localhost:1234'];

    const lmsIp = await assertEndpointUrlAllowed('http://127.0.0.1:1234/v1/models', {
      production: true,
      allowedLocalOrigins,
    });
    assert.strictEqual(lmsIp.allowed, true);

    const lmsLocalhost = await assertEndpointUrlAllowed('http://localhost:1234/v1/chat/completions', {
      production: true,
      allowedLocalOrigins,
      resolveHost: resolveTo('127.0.0.1'),
    });
    assert.strictEqual(lmsLocalhost.allowed, true);

    // Different loopback port (e.g. Postgres or API) must remain blocked.
    const wrongPort = await assertEndpointUrlAllowed('http://127.0.0.1:55432/v1', {
      production: true,
      allowedLocalOrigins,
    });
    assert.strictEqual(wrongPort.allowed, false);

    // Non-loopback origins in the allowlist are ignored (cannot bypass metadata/RFC1918 rules).
    const metadata = await assertEndpointUrlAllowed('http://169.254.169.254/latest/meta-data/', {
      production: true,
      allowedLocalOrigins: ['http://169.254.169.254', 'http://10.0.0.5:1234'],
    });
    assert.strictEqual(metadata.allowed, false);

    const rfc1918 = await assertEndpointUrlAllowed('http://10.0.0.5:1234/v1', {
      production: true,
      allowedLocalOrigins: ['http://10.0.0.5:1234'],
    });
    assert.strictEqual(rfc1918.allowed, false);
  });

  test('matchesDomain checks exact hostname or subdomain boundary and rejects substring spoofing', () => {
    assert.strictEqual(matchesDomain('anthropic.com', 'anthropic.com'), true);
    assert.strictEqual(matchesDomain('api.anthropic.com', 'anthropic.com'), true);
    assert.strictEqual(matchesDomain('API.OPENAI.COM', 'openai.com'), true);
    assert.strictEqual(matchesDomain('evil-anthropic.com', 'anthropic.com'), false);
    assert.strictEqual(matchesDomain('anthropic.com.evil.example', 'anthropic.com'), false);
    assert.strictEqual(matchesDomain('evil.example', 'anthropic.com'), false);
  });

  test('stripTrailingSlashes removes trailing slashes in linear time without regex backtracking', () => {
    assert.strictEqual(stripTrailingSlashes('https://api.mistral.ai/v1///'), 'https://api.mistral.ai/v1');
    assert.strictEqual(stripTrailingSlashes('/v1'), '/v1');
    assert.strictEqual(stripTrailingSlashes('///'), '');
    assert.strictEqual(stripTrailingSlashes(''), '');
    const hostile = `${'/'.repeat(50_000)}x`;
    assert.strictEqual(stripTrailingSlashes(hostile), hostile);
  });

  test('resolveAllowedProbeTargets maps allowlisted providers to canonical probe URLs and blocks arbitrary hosts/paths', async () => {
    const mistral = await resolveAllowedProbeTargets('https://api.mistral.ai/v1///', {
      production: true,
      resolveHost: resolveTo('104.18.1.1'),
    });
    assert.strictEqual(mistral.allowed, true);
    if (mistral.allowed) {
      assert.strictEqual(mistral.probeUrl, 'https://api.mistral.ai/v1/models');
      assert.strictEqual(mistral.chatUrl, 'https://api.mistral.ai/v1/chat/completions');
      assert.strictEqual(mistral.messagesUrl, null);
      assert.strictEqual(mistral.isAnthropic, false);
    }

    const anthropic = await resolveAllowedProbeTargets('https://api.anthropic.com/v1', {
      production: true,
      resolveHost: resolveTo('104.18.2.2'),
    });
    assert.strictEqual(anthropic.allowed, true);
    if (anthropic.allowed) {
      assert.strictEqual(anthropic.probeUrl, 'https://api.anthropic.com/v1/models');
      assert.strictEqual(anthropic.messagesUrl, 'https://api.anthropic.com/v1/messages');
      assert.strictEqual(anthropic.isAnthropic, true);
    }

    const anthropicMessages = await resolveAllowedProbeTargets('https://api.anthropic.com/v1/messages', {
      production: true,
      resolveHost: resolveTo('104.18.2.2'),
    });
    assert.strictEqual(anthropicMessages.allowed, true);
    if (anthropicMessages.allowed) {
      assert.strictEqual(anthropicMessages.probeUrl, 'https://api.anthropic.com/v1/models');
      assert.strictEqual(anthropicMessages.chatUrl, null);
      assert.strictEqual(anthropicMessages.messagesUrl, 'https://api.anthropic.com/v1/messages');
      assert.strictEqual(anthropicMessages.isAnthropic, true);
    }

    const groq = await resolveAllowedProbeTargets('https://api.groq.com/openai/v1/chat/completions', {
      production: true,
      resolveHost: resolveTo('104.18.3.3'),
    });
    assert.strictEqual(groq.allowed, true);
    if (groq.allowed) {
      assert.strictEqual(groq.probeUrl, 'https://api.groq.com/openai/v1/models');
      assert.strictEqual(groq.chatUrl, 'https://api.groq.com/openai/v1/chat/completions');
      assert.strictEqual(groq.messagesUrl, null);
    }

    // Arbitrary public host not in provider allowlist or MODEL_ALLOWED_ORIGINS is refused.
    const arbitrary = await resolveAllowedProbeTargets('https://evil.example/v1', {
      production: true,
      resolveHost: resolveTo('93.184.216.34'),
    });
    assert.strictEqual(arbitrary.allowed, false);
    if (!arbitrary.allowed) assert.match(arbitrary.reason, /MODEL_ALLOWED_ORIGINS/);

    // Operator-configured MODEL_ALLOWED_ORIGINS allows custom HTTPS gateway.
    const customAllowed = await resolveAllowedProbeTargets('https://llm.corp.example/api/v1', {
      production: true,
      allowedModelOrigins: ['https://llm.corp.example'],
      resolveHost: resolveTo('93.184.216.34'),
    });
    assert.strictEqual(customAllowed.allowed, true);
    if (customAllowed.allowed) {
      assert.strictEqual(customAllowed.probeUrl, 'https://llm.corp.example/api/v1/models');
      assert.strictEqual(customAllowed.chatUrl, 'https://llm.corp.example/api/v1/chat/completions');
      assert.strictEqual(customAllowed.messagesUrl, null);
    }

    // Non-probe paths on an allowlisted host are refused (prevents partial SSRF).
    const badPath = await resolveAllowedProbeTargets('https://api.openai.com/v1/organization/admin_api_keys', {
      production: true,
      resolveHost: resolveTo('104.18.4.4'),
    });
    assert.strictEqual(badPath.allowed, false);
    if (!badPath.allowed) assert.match(badPath.reason, /probe path/i);

    // Explicitly allowlisted desktop LM Studio loopback works in production.
    const desktopLms = await resolveAllowedProbeTargets('http://127.0.0.1:1234/v1', {
      production: true,
      allowedLocalOrigins: ['http://127.0.0.1:1234'],
    });
    assert.strictEqual(desktopLms.allowed, true);
    if (desktopLms.allowed) {
      assert.strictEqual(desktopLms.probeUrl, 'http://127.0.0.1:1234/v1/models');
      assert.strictEqual(desktopLms.messagesUrl, null);
    }
  });
});
