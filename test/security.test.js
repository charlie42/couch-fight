import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from '../server/index.js';
import { generateCompletion, listOllamaModels } from '../server/llm.js';
import {
  MAX_SSE_CLIENTS,
  assertSafeResolvedHost,
  isAllowedOrigin,
  redactSecrets,
  sanitizeSettingsPatch,
  validateBaseUrl,
  validateHexColor,
} from '../server/security.js';

function rawHttpRequest({ port, host = '127.0.0.1', method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: data });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('validateBaseUrl enforces scheme, credentials, query/hash, expanded SSRF blocklist, and loopbackOnly', () => {
  assert.equal(validateBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(validateBaseUrl('https://openrouter.ai/api/v1///'), 'https://openrouter.ai/api/v1');
  assert.equal(
    validateBaseUrl('http://localhost:1234/v1', { loopbackOnly: true }),
    'http://localhost:1234/v1'
  );
  assert.equal(
    validateBaseUrl('http://[::1]:11434/', { loopbackOnly: true }),
    'http://[::1]:11434'
  );

  // Disallowed schemes
  assert.throws(() => validateBaseUrl('file:///etc/passwd'), /http:\/\/ or https:\/\//i);
  assert.throws(() => validateBaseUrl('ftp://127.0.0.1:21'), /http:\/\/ or https:\/\//i);
  assert.throws(() => validateBaseUrl('javascript:alert(1)'), /http:\/\/ or https:\/\//i);

  // Embedded credentials
  assert.throws(() => validateBaseUrl('http://user:pass@127.0.0.1:11434'), /credentials/i);
  assert.throws(() => validateBaseUrl('https://token@openrouter.ai/api/v1'), /credentials/i);

  // Query strings & fragments rejected
  assert.throws(() => validateBaseUrl('http://127.0.0.1:11434?foo=bar'), /query|fragment/i);
  assert.throws(() => validateBaseUrl('http://127.0.0.1:11434/v1#section'), /query|fragment/i);
  assert.throws(() => validateBaseUrl('https://openrouter.ai/api/v1?'), /query|fragment/i);
  assert.throws(() => validateBaseUrl('https://openrouter.ai/api/v1#'), /query|fragment/i);

  // Cloud metadata, unspecified, and link-local SSRF targets
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.goog/',
    'http://0.0.0.0:11434',
    'http://0.1.2.3:11434',
    'http://[::]:11434',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:0.0.0.0]/',
    'http://[::ffff:100.100.100.200]/',
    'http://[::a9fe:a9fe]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::1]/',
  ];
  for (const url of blockedUrls) {
    assert.throws(() => validateBaseUrl(url), /not allowed/i, `Expected ${url} to be blocked`);
  }

  // loopbackOnly restriction
  assert.throws(
    () => validateBaseUrl('https://openrouter.ai/api/v1', { loopbackOnly: true }),
    /localhost, 127\.0\.0\.1, or \[::1\]/i
  );
  assert.throws(
    () => validateBaseUrl('http://192.168.1.10:11434', { loopbackOnly: true }),
    /localhost, 127\.0\.0\.1, or \[::1\]/i
  );
});

test('assertSafeResolvedHost blocks domains resolving to metadata/unspecified IPs', async () => {
  await assert.rejects(
    () =>
      assertSafeResolvedHost('https://rebind.example/v1', {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /disallowed address/i
  );

  await assert.rejects(
    () =>
      assertSafeResolvedHost('https://rebind.example/v1', {
        lookup: async () => [{ address: '0.0.0.0', family: 4 }],
      }),
    /disallowed address/i
  );

  await assert.rejects(
    () =>
      assertSafeResolvedHost('https://rebind.example/v1', {
        lookup: async () => [{ address: 'fd00:ec2::254', family: 6 }],
      }),
    /disallowed address/i
  );

  // Public IP resolution is allowed
  await assertSafeResolvedHost('https://api.example/v1', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  // Literal loopback & localhost skip DNS lookup
  let called = false;
  await assertSafeResolvedHost('http://127.0.0.1:11434/api/tags', {
    lookup: async () => {
      called = true;
      return [];
    },
  });
  await assertSafeResolvedHost('http://localhost:11434/api/tags', {
    lookup: async () => {
      called = true;
      return [];
    },
  });
  assert.equal(called, false);
});

test('redactSecrets scrubs provider keys, JSON headers, query params, and knownSecrets', () => {
  const fakeOpenRouter = ['sk', 'or', 'v1', 'abc123def456ghi789'].join('-');
  const fakeOpenAI = ['sk', 'proj1234567890abcdef'].join('-');
  const fakeGroq = ['gsk', 'abcdefghijklmnop123456'].join('_');
  const fakeGemini = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWx'].join('');
  const customSecret = 'my+custom/secret=value!';

  const input = [
    `OpenRouter failed with ${fakeOpenRouter}`,
    `OpenAI key ${fakeOpenAI}`,
    `Groq key ${fakeGroq}`,
    `Gemini key ${fakeGemini}`,
    `Authorization: Bearer super_secret_token_999`,
    `{"x-api-key": "anthropic_raw_secret", "x-goog-api-key": "gemini_header_secret"}`,
    `Fallback query ?key=raw_secret_value&api_key=second_secret&ok=1`,
    `Custom literal ${customSecret} and encoded ${encodeURIComponent(customSecret)}`,
  ].join(' | ');

  const redacted = redactSecrets(input, [customSecret]);
  assert.ok(!redacted.includes(fakeOpenRouter));
  assert.ok(!redacted.includes(fakeOpenAI));
  assert.ok(!redacted.includes(fakeGroq));
  assert.ok(!redacted.includes(fakeGemini));
  assert.ok(redacted.includes('Groq key [REDACTED]'));
  assert.ok(redacted.includes('Gemini key [REDACTED]'));
  assert.ok(!redacted.includes('super_secret_token_999'));
  assert.ok(!redacted.includes('anthropic_raw_secret'));
  assert.ok(!redacted.includes('gemini_header_secret'));
  assert.ok(!redacted.includes('raw_secret_value'));
  assert.ok(!redacted.includes('second_secret'));
  assert.ok(!redacted.includes(customSecret));
  assert.ok(!redacted.includes(encodeURIComponent(customSecret)));
  assert.ok(redacted.includes('Bearer [REDACTED]'));
  assert.ok(redacted.includes('"x-api-key": "[REDACTED]"'));
  assert.ok(redacted.includes('"x-goog-api-key": "[REDACTED]"'));
  assert.ok(redacted.includes('key=[REDACTED]'));
  assert.ok(redacted.includes('api_key=[REDACTED]'));
  assert.ok(redacted.includes('&ok=1'));
});

test('validateHexColor accepts strict 6-digit hex and rejects CSS injection', () => {
  assert.equal(validateHexColor('#8b5cf6'), '#8b5cf6');
  assert.equal(validateHexColor('#00FFaa'), '#00FFaa');
  assert.throws(() => validateHexColor('#fff'));
  assert.throws(() => validateHexColor('red'));
  assert.throws(() => validateHexColor('#8b5cf6; background: url(https://evil.example)'));
});

test('sanitizeSettingsPatch validates allowlists, clamps bounds, and rejects array/whitespace confusion', () => {
  const clean = sanitizeSettingsPatch({
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1/',
    biddingMode: 'batch',
    model: '  anthropic/claude-haiku-5.5  ',
    maxAutoTurns: 99,
    speakThreshold: -5,
    outrageThreshold: 2,
    outrageCooldownTurns: 40,
    streamCharsPerSec: 500,
    turnPauseMs: 999999,
  });

  assert.equal(clean.provider, 'openrouter');
  assert.equal(clean.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(clean.biddingMode, 'batch');
  assert.equal(clean.model, 'anthropic/claude-haiku-5.5');
  assert.equal(clean.maxAutoTurns, 12);
  assert.equal(clean.speakThreshold, 0);
  assert.equal(clean.outrageThreshold, 6);
  assert.equal(clean.outrageCooldownTurns, 10);
  assert.equal(clean.streamCharsPerSec, 120);
  assert.equal(clean.turnPauseMs, 10000);

  assert.throws(() => sanitizeSettingsPatch({ provider: 'evil-provider' }), /Invalid provider/i);
  assert.throws(() => sanitizeSettingsPatch({ provider: 'demo' }), /Invalid provider/i);
  assert.throws(() => sanitizeSettingsPatch({ biddingMode: 'chaos' }), /Invalid biddingMode/i);
  assert.throws(() => sanitizeSettingsPatch({ model: '   ' }), /non-empty/i);
  assert.throws(() => sanitizeSettingsPatch({ model: 'm'.repeat(161) }), /160/);
  assert.throws(() => sanitizeSettingsPatch({ baseUrl: 'http://169.254.169.254' }), /not allowed/i);

  // Type confusion: arrays, whitespace strings, booleans, null, objects
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: [] }), /number/i);
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: '   ' }), /number/i);
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: true }), /number/i);
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: null }), /number/i);
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: {} }), /number/i);
  assert.throws(() => sanitizeSettingsPatch({ maxAutoTurns: 'not-a-number' }), /number/i);
});

test('safeFetch blocks HTTP redirects and Gemini uses x-goog-api-key header instead of query param', async () => {
  let receivedHeaders = null;
  let receivedUrl = null;

  const mockUpstream = http.createServer((req, res) => {
    if (req.url === '/redirect/api/tags') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    receivedHeaders = req.headers;
    receivedUrl = req.url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      })
    );
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const { port } = mockUpstream.address();

  try {
    // Redirect must be blocked
    await assert.rejects(
      () => listOllamaModels(`http://127.0.0.1:${port}/redirect`),
      /redirect blocked/i
    );

    // Gemini must pass API key in x-goog-api-key header, NOT in URL query string
    const fakeKey = 'test_gemini_header_key_value';
    const result = await generateCompletion({
      provider: 'gemini',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: fakeKey,
      model: 'gemini-2.5-flash',
      systemPrompt: 'System',
      userPrompt: 'Hello',
    });
    assert.equal(result.text, 'Hello from Gemini');
    assert.equal(receivedHeaders['x-goog-api-key'], fakeKey);
    assert.ok(!receivedUrl.includes('key='), `Expected no key query param, got: ${receivedUrl}`);
  } finally {
    mockUpstream.closeAllConnections?.();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('isAllowedOrigin handles both loopbackOnly and non-loopback expectedHost modes', () => {
  assert.equal(isAllowedOrigin('http://localhost:5173', { loopbackOnly: true }), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:3456', { loopbackOnly: true }), true);
  assert.equal(isAllowedOrigin('http://[::1]:3456', { loopbackOnly: true }), true);
  assert.equal(isAllowedOrigin('https://evil.example', { loopbackOnly: true }), false);

  assert.equal(
    isAllowedOrigin('http://192.168.1.50:3456', {
      loopbackOnly: false,
      expectedHost: '192.168.1.50:3456',
    }),
    true
  );
  assert.equal(
    isAllowedOrigin('http://192.168.1.50:3456/chat', {
      loopbackOnly: false,
      expectedHost: '192.168.1.50:3456',
    }),
    true
  );
  assert.equal(
    isAllowedOrigin('https://evil.example', {
      loopbackOnly: false,
      expectedHost: '192.168.1.50:3456',
    }),
    false
  );
});

test('HTTP server security headers, Host DNS-rebinding guard, cross-site GET/POST protection, key clearing, bounds, and SSE cap', async () => {
  const srv = await createServer({
    port: 0,
    mockHandler: async () => 'Short response.',
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Security headers and no x-powered-by
    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers.get('x-powered-by'), null);
    assert.equal(stateRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(stateRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(stateRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(
      stateRes.headers.get('permissions-policy'),
      'camera=(), microphone=(), geolocation=()'
    );
    assert.ok(stateRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));

    // 2. Host header DNS rebinding protection on loopback server
    const rebindRes = await rawHttpRequest({
      port: srv.port,
      path: '/api/state',
      headers: { Host: `attacker.rebind.example:${srv.port}` },
    });
    assert.equal(rebindRes.status, 403);

    const ipv6LoopbackHostRes = await rawHttpRequest({
      port: srv.port,
      path: '/api/state',
      headers: { Host: `[::1]:${srv.port}` },
    });
    assert.equal(ipv6LoopbackHostRes.status, 200);

    // 3. Cross-site protection on BOTH GET and mutating /api/* routes
    const crossSiteGetOllama = await fetch(`${base}/api/ollama/models`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteGetOllama.status, 403);

    const crossSiteOriginGet = await fetch(`${base}/api/state`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossSiteOriginGet.status, 403);

    const crossSiteRefererGet = await fetch(`${base}/api/ollama/models`, {
      headers: { Referer: 'https://evil.example/exploit.html' },
    });
    assert.equal(crossSiteRefererGet.status, 403);

    const localRefererGet = await fetch(`${base}/api/state`, {
      headers: { Referer: 'http://localhost:5173/' },
    });
    assert.equal(localRefererGet.status, 200);

    const badOriginPost = await fetch(`${base}/api/control/pause`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badOriginPost.status, 403);

    const nullOriginPatch = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ maxAutoTurns: 2 }),
    });
    assert.equal(nullOriginPatch.status, 403);

    const localOriginPost = await fetch(`${base}/api/control/pause`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(localOriginPost.status, 200);

    // 4. Switching provider or baseUrl origin clears stored apiKey unless a new one is supplied
    const setKeyRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'secret-openrouter-key-1',
      }),
    });
    assert.equal(setKeyRes.status, 200);
    assert.equal((await setKeyRes.json()).settings.hasApiKey, true);

    // Changing only path on same origin preserves apiKey
    const sameOriginRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://openrouter.ai/api/v2' }),
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal((await sameOriginRes.json()).settings.hasApiKey, true);

    // Changing baseUrl origin clears apiKey
    const diffOriginRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:1234/v1' }),
    });
    assert.equal(diffOriginRes.status, 200);
    assert.equal((await diffOriginRes.json()).settings.hasApiKey, false);

    // Set key again, then change provider -> clears apiKey
    await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'secret-key-2' }),
    });
    assert.equal(srv.orchestrator.getPublicSettings().hasApiKey, true);

    const diffProviderRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai' }),
    });
    assert.equal(diffProviderRes.status, 200);
    assert.equal((await diffProviderRes.json()).settings.hasApiKey, false);

    // 5. PATCH /api/settings returns 400 on invalid input & type confusion
    const badSettingsRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'unknown', baseUrl: 'http://169.254.169.254' }),
    });
    assert.equal(badSettingsRes.status, 400);
    const badSettingsJson = await badSettingsRes.json();
    assert.equal(badSettingsJson.ok, false);
    assert.ok(badSettingsJson.error);

    // Local Server mode rejects browser-only provider: 'demo' with 400
    const demoProviderRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'demo' }),
    });
    assert.equal(demoProviderRes.status, 400);
    assert.equal((await demoProviderRes.json()).ok, false);

    const arrayTurnsRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAutoTurns: [] }),
    });
    assert.equal(arrayTurnsRes.status, 400);

    // 6. GET /api/ollama/models rejects metadata / invalid baseUrl with 400
    const badOllamaRes = await fetch(
      `${base}/api/ollama/models?baseUrl=${encodeURIComponent('http://169.254.169.254/latest')}`
    );
    assert.equal(badOllamaRes.status, 400);

    // 7. Message length & replyToId bounds
    const longMsgRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(4001) }),
    });
    assert.equal(longMsgRes.status, 400);

    const longReplyRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', replyToId: 'r'.repeat(65) }),
    });
    assert.equal(longReplyRes.status, 400);

    // 8. Body limit 64kb
    const hugeBodyRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(70000) }),
    });
    assert.equal(hugeBodyRes.status, 413);
    const hugeBodyJson = await hugeBodyRes.json();
    assert.equal(hugeBodyJson.ok, false);

    // 9. Character bounds: name, subtitle, control chars, color, and room cap of 16
    const badColorRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Carl Rogers', color: 'not-a-color' }),
    });
    assert.equal(badColorRes.status, 400);

    const ctrlNameRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Carl\nRogers' }),
    });
    assert.equal(ctrlNameRes.status, 400);

    const ctrlSubRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Carl Rogers', subtitle: 'Person\r\nCentered' }),
    });
    assert.equal(ctrlSubRes.status, 400);

    const longNameRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'N'.repeat(61) }),
    });
    assert.equal(longNameRes.status, 400);

    const longSubRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Valid Name', subtitle: 'S'.repeat(81) }),
    });
    assert.equal(longSubRes.status, 400);

    // Room starts with 4 characters; add 12 more to reach 16, then 17th must fail
    for (let i = 0; i < 12; i += 1) {
      const addRes = await fetch(`${base}/api/characters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Guest ${i + 1}`, color: '#10b981' }),
      });
      assert.equal(addRes.status, 200);
    }
    const overCapRes = await fetch(`${base}/api/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Guest 13' }),
    });
    assert.equal(overCapRes.status, 400);

    // 10. Concurrent SSE client cap (50 allowed, 51st returns 503)
    const openReqs = [];
    try {
      for (let i = 0; i < MAX_SSE_CLIENTS; i += 1) {
        await new Promise((resolve) => {
          const req = http.get(`${base}/api/events`, (res) => {
            assert.equal(res.statusCode, 200);
            res.once('data', () => resolve());
          });
          req.on('error', () => {});
          openReqs.push(req);
        });
      }

      const overflowRes = await fetch(`${base}/api/events`);
      assert.equal(overflowRes.status, 503);
    } finally {
      for (const req of openReqs) req.destroy();
    }
  } finally {
    await srv.close();
  }
});
