import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleDemoRequest,
  isOriginAllowed,
  resetMemoryRateLimits,
  sanitizeDemoPayload,
} from '../worker/index.js';

const ALLOWED_ORIGIN = 'https://example.github.io';
const BASE_ENV = {
  OPENROUTER_API_KEY: ['sk', 'or', 'v1', 'worker-demo-secret-1234567890'].join('-'),
  DEMO_MODEL: 'anthropic/claude-haiku-5.5',
  ALLOWED_ORIGINS: `${ALLOWED_ORIGIN}, https://demo.example.com`,
  ALLOW_LOCALHOST: 'false',
  DAILY_LIMIT: '10',
};

function makeReq(path, { method = 'POST', origin = ALLOWED_ORIGIN, headers = {}, body } = {}) {
  const reqHeaders = new Headers(headers);
  if (origin !== null && origin !== undefined) {
    reqHeaders.set('Origin', origin);
  }
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!reqHeaders.has('Content-Type')) {
      reqHeaders.set('Content-Type', 'application/json');
    }
  }
  return new Request(`https://demo-worker.example${path}`, init);
}

test('GET /health returns 200 with CORS for allowed origins, 200 without CORS for non-browser probes, and 403 for disallowed origins', async () => {
  // Allowed exact origin
  const okRes = await handleDemoRequest(
    makeReq('/health', { method: 'GET', origin: ALLOWED_ORIGIN }),
    BASE_ENV
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.notEqual(okRes.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(okRes.headers.get('Vary'), 'Origin');
  assert.equal(okRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(await okRes.json(), { ok: true, model: 'anthropic/claude-haiku-5.5' });

  // ALLOWED_ORIGINS tolerates trailing slashes by normalizing to origin
  assert.equal(
    isOriginAllowed(ALLOWED_ORIGIN, { ...BASE_ENV, ALLOWED_ORIGINS: `${ALLOWED_ORIGIN}/` }),
    true
  );

  // Localhost allowed only when ALLOW_LOCALHOST === 'true'
  const localOk = await handleDemoRequest(
    makeReq('/health', { method: 'GET', origin: 'http://localhost:5173' }),
    { ...BASE_ENV, ALLOW_LOCALHOST: 'true' }
  );
  assert.equal(localOk.status, 200);
  assert.equal(localOk.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');

  // Direct health probe without Origin header
  const probeRes = await handleDemoRequest(
    makeReq('/health', { method: 'GET', origin: null }),
    BASE_ENV
  );
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.headers.get('Access-Control-Allow-Origin'), null);
  assert.deepEqual(await probeRes.json(), { ok: true, model: 'anthropic/claude-haiku-5.5' });

  // Disallowed origin returns 403
  const badRes = await handleDemoRequest(
    makeReq('/health', { method: 'GET', origin: 'https://evil.example' }),
    BASE_ENV
  );
  assert.equal(badRes.status, 403);
  assert.equal(badRes.headers.get('Access-Control-Allow-Origin'), null);
  const badJson = await badRes.json();
  assert.equal(badJson.code, 'ORIGIN_NOT_ALLOWED');
});

test('OPTIONS /chat/completions enforces exact ALLOWED_ORIGINS and ALLOW_LOCALHOST with no wildcard CORS', async () => {
  // Exact match from ALLOWED_ORIGINS
  const allowed = await handleDemoRequest(
    makeReq('/chat/completions', { method: 'OPTIONS', origin: ALLOWED_ORIGIN }),
    BASE_ENV
  );
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.notEqual(allowed.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(allowed.headers.get('Access-Control-Expose-Headers') || '', /X-Demo-Remaining/);
  assert.match(allowed.headers.get('Access-Control-Expose-Headers') || '', /X-Demo-Limit/);

  // Localhost rejected when ALLOW_LOCALHOST !== 'true'
  const localDenied = await handleDemoRequest(
    makeReq('/chat/completions', { method: 'OPTIONS', origin: 'http://localhost:5173' }),
    BASE_ENV
  );
  assert.equal(localDenied.status, 403);
  assert.equal(localDenied.headers.get('Access-Control-Allow-Origin'), null);

  // Localhost allowed when ALLOW_LOCALHOST === 'true'
  const localAllowed = await handleDemoRequest(
    makeReq('/chat/completions', { method: 'OPTIONS', origin: 'http://localhost:5173' }),
    { ...BASE_ENV, ALLOW_LOCALHOST: 'true' }
  );
  assert.equal(localAllowed.status, 204);
  assert.equal(localAllowed.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');

  // https localhost or attacker subdomain must be rejected
  assert.equal(
    isOriginAllowed('https://localhost:5173', { ...BASE_ENV, ALLOW_LOCALHOST: 'true' }),
    false
  );
  const evil = await handleDemoRequest(
    makeReq('/chat/completions', { method: 'OPTIONS', origin: 'https://evil.example' }),
    { ...BASE_ENV, ALLOW_LOCALHOST: 'true' }
  );
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);
});

test('POST /chat/completions returns 503 DEMO_UNAVAILABLE when OPENROUTER_API_KEY is missing', async () => {
  const res = await handleDemoRequest(
    makeReq('/chat/completions', {
      body: { messages: [{ role: 'user', content: 'Hello' }] },
    }),
    { ...BASE_ENV, OPENROUTER_API_KEY: '' }
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  const json = await res.json();
  assert.equal(json.code, 'DEMO_UNAVAILABLE');
});

test('POST /chat/completions validates size limits, JSON syntax, and message structure', async () => {
  const noopFetch = async () => {
    throw new Error('Upstream should not be called for invalid payloads');
  };

  // Oversized body (>48 KB)
  const bigRes = await handleDemoRequest(
    makeReq('/chat/completions', {
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(50 * 1024) }] }),
    }),
    BASE_ENV,
    { fetchFn: noopFetch }
  );
  assert.equal(bigRes.status, 413);
  assert.equal((await bigRes.json()).code, 'PAYLOAD_TOO_LARGE');

  // Oversized via Content-Length header
  const bigHeaderRes = await handleDemoRequest(
    makeReq('/chat/completions', {
      headers: { 'Content-Length': String(49 * 1024) },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    }),
    BASE_ENV,
    { fetchFn: noopFetch }
  );
  assert.equal(bigHeaderRes.status, 413);
  assert.equal(bigHeaderRes.headers.get('X-Content-Type-Options'), 'nosniff');

  // Invalid / negative / non-numeric Content-Length headers rejected upfront with 400
  for (const badLen of ['-1', 'abc', '12.5', '']) {
    const badLenRes = await handleDemoRequest(
      makeReq('/chat/completions', {
        headers: { 'Content-Length': badLen },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
      BASE_ENV,
      { fetchFn: noopFetch }
    );
    assert.equal(badLenRes.status, 400, `Expected 400 for Content-Length: ${JSON.stringify(badLen)}`);
    assert.equal((await badLenRes.json()).code, 'INVALID_REQUEST');
  }

  // Chunked streaming body >48 KB without Content-Length cancels reader immediately on overflow
  let chunksPulled = 0;
  let streamCancelled = false;
  const chunkPayload = new TextEncoder().encode('x'.repeat(16 * 1024));
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled <= 10) {
        controller.enqueue(chunkPayload);
      } else {
        controller.close();
      }
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const chunkedReq = new Request('https://demo-worker.example/chat/completions', {
    method: 'POST',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'Content-Type': 'application/json',
    },
    body: stream,
    duplex: 'half',
  });
  const chunkedRes = await handleDemoRequest(chunkedReq, BASE_ENV, { fetchFn: noopFetch });
  assert.equal(chunkedRes.status, 413);
  assert.equal((await chunkedRes.json()).code, 'PAYLOAD_TOO_LARGE');
  assert.equal(streamCancelled, true, 'Stream reader must cancel as soon as 48 KB is exceeded');
  assert.ok(chunksPulled <= 5, `Expected early cancel after ~4 chunks, got ${chunksPulled}`);

  // Malformed JSON
  const badJsonRes = await handleDemoRequest(
    makeReq('/chat/completions', { body: '{not valid json' }),
    BASE_ENV,
    { fetchFn: noopFetch }
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal((await badJsonRes.json()).code, 'INVALID_REQUEST');

  // Invalid messages variants
  const invalidPayloads = [
    { messages: [] }, // empty
    { messages: Array.from({ length: 9 }, () => ({ role: 'user', content: 'hi' })) }, // >8 messages
    { messages: [{ role: 'user', content: 'a'.repeat(24001) }] }, // >24k chars
    { messages: [{ role: 'tool', content: 'hi' }] }, // invalid role
    {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://evil.example/a.png' } }],
        },
      ],
    }, // non-text multipart part
    { messages: [{ role: 'user', content: '' }] }, // empty text
  ];

  for (const payload of invalidPayloads) {
    const res = await handleDemoRequest(
      makeReq('/chat/completions', { body: payload }),
      BASE_ENV,
      { fetchFn: noopFetch }
    );
    assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload).slice(0, 80)}`);
    assert.equal((await res.json()).code, 'INVALID_REQUEST');
  }
});

test('POST /chat/completions locks model, clamps params, preserves cache_control, and sends usage/reasoning flags', async () => {
  resetMemoryRateLimits();
  let capturedUrl = null;
  let capturedInit = null;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'Archetypal response.' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0004 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  // Direct check on low-end clamping too
  const clampedLow = sanitizeDemoPayload(
    {
      model: 'anthropic/claude-opus-5.5',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: -10,
      temperature: -2,
    },
    BASE_ENV
  );
  assert.equal(clampedLow.model, 'anthropic/claude-haiku-5.5');
  assert.equal(clampedLow.max_tokens, 1);
  assert.equal(clampedLow.temperature, 0);

  const res = await handleDemoRequest(
    makeReq('/chat/completions', {
      headers: { 'CF-Connecting-IP': '203.0.113.10' },
      body: {
        model: 'anthropic/claude-opus-5.5', // must be ignored & locked to env.DEMO_MODEL
        max_tokens: 4000, // clamped to 500
        temperature: 2.5, // clamped to 1.2
        messages: [
          { role: 'system', content: 'Room rules' },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Shared transcript prefix',
                cache_control: { type: 'ephemeral' },
              },
              {
                type: 'text',
                text: 'Respond as Jung',
              },
            ],
          },
        ],
      },
    }),
    BASE_ENV,
    { fetchFn: mockFetch, now: () => Date.UTC(2026, 11, 10, 12, 0, 0) }
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('X-Demo-Limit'), '10');
  assert.equal(res.headers.get('X-Demo-Remaining'), '9');

  assert.equal(capturedUrl, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(capturedInit.headers.Authorization, `Bearer ${BASE_ENV.OPENROUTER_API_KEY}`);
  assert.equal(capturedInit.headers['HTTP-Referer'], ALLOWED_ORIGIN);
  assert.ok(capturedInit.signal instanceof AbortSignal, 'Upstream fetch should set timeout signal');

  const forwarded = JSON.parse(capturedInit.body);
  assert.equal(forwarded.model, 'anthropic/claude-haiku-5.5');
  assert.equal(forwarded.max_tokens, 500);
  assert.equal(forwarded.temperature, 1.2);
  assert.deepEqual(forwarded.usage, { include: true });
  assert.deepEqual(forwarded.reasoning, { enabled: false });
  assert.deepEqual(forwarded.messages[1].content, [
    {
      type: 'text',
      text: 'Shared transcript prefix',
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: 'Respond as Jung',
    },
  ]);

  const json = await res.json();
  assert.equal(json.choices[0].message.content, 'Archetypal response.');
});

test('POST /chat/completions enforces per-IP daily rate limiting with both in-memory fallback and KV store', async () => {
  resetMemoryRateLimits();
  let upstreamCalls = 0;
  const mockFetch = async () => {
    upstreamCalls += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: `ok-${upstreamCalls}` } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const day1 = Date.UTC(2026, 11, 10, 10, 0, 0);
  const day2 = Date.UTC(2026, 11, 11, 10, 0, 0);
  const memEnv = { ...BASE_ENV, DAILY_LIMIT: '2' };
  const validBody = { messages: [{ role: 'user', content: 'Hello' }] };

  // 1. In-memory fallback
  const r1 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.1' }, body: validBody }),
    memEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('X-Demo-Remaining'), '1');
  assert.equal(r1.headers.get('X-Demo-Limit'), '2');

  const r2 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.1' }, body: validBody }),
    memEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('X-Demo-Remaining'), '0');
  assert.equal(r2.headers.get('X-Demo-Limit'), '2');

  const r3 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.1' }, body: validBody }),
    memEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(r3.status, 429);
  assert.equal(r3.headers.get('X-Demo-Remaining'), '0');
  assert.equal(r3.headers.get('X-Demo-Limit'), '2');
  assert.equal((await r3.json()).code, 'DEMO_LIMIT_REACHED');
  assert.equal(upstreamCalls, 2, 'Blocked 429 request must not call upstream');

  // Different IP still has its own quota; same IP resets next UTC day
  const otherIp = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.2' }, body: validBody }),
    memEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(otherIp.status, 200);
  assert.equal(otherIp.headers.get('X-Demo-Remaining'), '1');

  const nextDay = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.1' }, body: validBody }),
    memEnv,
    { fetchFn: mockFetch, now: () => day2 }
  );
  assert.equal(nextDay.status, 200);
  assert.equal(nextDay.headers.get('X-Demo-Remaining'), '1');

  // 2. Mock RATE_LIMIT_KV store (trusts CF-Connecting-IP in production; ignores X-Forwarded-For unless ALLOW_LOCALHOST === 'true')
  const kvMap = new Map();
  const kvPuts = [];
  const mockKv = {
    async get(key) {
      return kvMap.has(key) ? kvMap.get(key) : null;
    },
    async put(key, value, opts) {
      kvMap.set(key, value);
      kvPuts.push({ key, value, opts });
    },
  };
  const kvEnv = { ...BASE_ENV, DAILY_LIMIT: '2', RATE_LIMIT_KV: mockKv };

  const k1 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '203.0.113.55' }, body: validBody }),
    kvEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(k1.status, 200);
  assert.equal(k1.headers.get('X-Demo-Remaining'), '1');
  assert.equal(k1.headers.get('X-Demo-Limit'), '2');
  assert.deepEqual(kvPuts[0], {
    key: 'demo:2026-12-10:203.0.113.55',
    value: '1',
    opts: { expirationTtl: 86400 },
  });

  const k2 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '203.0.113.55' }, body: validBody }),
    kvEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(k2.status, 200);
  assert.equal(k2.headers.get('X-Demo-Remaining'), '0');

  const k3 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '203.0.113.55' }, body: validBody }),
    kvEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(k3.status, 429);
  assert.equal(k3.headers.get('X-Demo-Remaining'), '0');
  assert.equal(k3.headers.get('X-Demo-Limit'), '2');
  assert.equal((await k3.json()).code, 'DEMO_LIMIT_REACHED');

  // X-Forwarded-For is ignored when ALLOW_LOCALHOST !== 'true' (falls back to 'unknown')
  const xffIgnored = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'X-Forwarded-For': '198.51.100.99' }, body: validBody }),
    kvEnv,
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(xffIgnored.status, 200);
  assert.equal(kvPuts[kvPuts.length - 1].key, 'demo:2026-12-10:unknown');

  // X-Forwarded-For is honored when ALLOW_LOCALHOST === 'true'
  const xffLocal = await handleDemoRequest(
    makeReq('/chat/completions', {
      headers: { 'X-Forwarded-For': '198.51.100.99, 10.0.0.1' },
      body: validBody,
    }),
    { ...kvEnv, ALLOW_LOCALHOST: 'true' },
    { fetchFn: mockFetch, now: () => day1 }
  );
  assert.equal(xffLocal.status, 200);
  assert.equal(kvPuts[kvPuts.length - 1].key, 'demo:2026-12-10:198.51.100.99');
});

test('POST /chat/completions maps upstream 402 to DEMO_BUDGET_EXHAUSTED and scrubs secrets on upstream 500', async () => {
  resetMemoryRateLimits();
  const validBody = { messages: [{ role: 'user', content: 'Hello' }] };

  // Upstream 402 -> DEMO_BUDGET_EXHAUSTED
  const res402 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.77' }, body: validBody }),
    BASE_ENV,
    {
      fetchFn: async () => new Response('Insufficient credits', { status: 402 }),
      now: () => Date.UTC(2026, 11, 10, 12, 0, 0),
    }
  );
  assert.equal(res402.status, 402);
  assert.equal(res402.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal(res402.headers.get('X-Demo-Limit'), '10');
  const json402 = await res402.json();
  assert.equal(json402.code, 'DEMO_BUDGET_EXHAUSTED');

  // Upstream 500 echoing secrets -> scrubbed
  const opaqueSecret = 'my-opaque-demo-worker-secret-999';
  const patternSecret = ['sk', 'or', 'v1', 'abcdef1234567890'].join('-');
  const res500 = await handleDemoRequest(
    makeReq('/chat/completions', { headers: { 'CF-Connecting-IP': '198.51.100.78' }, body: validBody }),
    { ...BASE_ENV, OPENROUTER_API_KEY: opaqueSecret },
    {
      fetchFn: async () =>
        new Response(
          `Upstream crashed with key=${opaqueSecret} and ${patternSecret} Bearer leaked_tok`,
          { status: 500 }
        ),
      now: () => Date.UTC(2026, 11, 10, 12, 0, 0),
    }
  );
  assert.equal(res500.status, 500);
  const json500 = await res500.json();
  assert.equal(json500.code, 'UPSTREAM_ERROR');
  assert.ok(json500.error.includes('[REDACTED]'));
  assert.ok(!json500.error.includes(opaqueSecret), 'Opaque API key leaked');
  assert.ok(!json500.error.includes(patternSecret), 'Pattern key leaked');
  assert.ok(!json500.error.includes('leaked_tok'), 'Bearer token leaked');
});
