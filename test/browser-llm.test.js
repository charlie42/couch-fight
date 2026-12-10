import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateBrowserCompletion } from '../src/browserLlm.js';
import { RoomOrchestrator } from '../shared/orchestrator.js';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function withMockServer(requestHandler, fn) {
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req);
      await requestHandler(req, res, body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, port, server });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function waitForIdleAfterBusy(orchestrator, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let seenBusy = false;
    const timer = setTimeout(() => {
      orchestrator.off('event', onEvent);
      reject(new Error('Timed out waiting for orchestrator to return to idle'));
    }, timeoutMs);

    function onEvent(evt) {
      if (evt.type === 'status' && evt.payload.phase !== 'idle') seenBusy = true;
      if (seenBusy && evt.type === 'status' && evt.payload.phase === 'idle') {
        clearTimeout(timer);
        orchestrator.off('event', onEvent);
        resolve();
      }
    }

    orchestrator.on('event', onEvent);
  });
}

test('generateBrowserCompletion demo provider calls proxy, reports quota, maps error codes, and scrubs secrets', async () => {
  // Missing proxy URL throws DEMO_UNAVAILABLE immediately
  await assert.rejects(
    () =>
      generateBrowserCompletion({
        provider: 'demo',
        demoProxyUrl: '',
        systemPrompt: 'Sys',
        userPrompt: 'Hi',
      }),
    (err) => err.code === 'DEMO_UNAVAILABLE'
  );

  let mode = 'ok';
  let captured = null;
  const quotas = [];

  await withMockServer(
    (req, res, body) => {
      captured = { url: req.url, method: req.method, body };
      if (mode === 'ok') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Demo-Remaining': '44',
          'X-Demo-Limit': '45',
        });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Demo reply here.' } }],
            usage: {
              prompt_tokens: 200,
              completion_tokens: 18,
              prompt_tokens_details: { cached_tokens: 150 },
              cost: 0.0003,
            },
          })
        );
        return;
      }
      if (mode === '429') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'X-Demo-Remaining': '0',
          'X-Demo-Limit': '45',
        });
        res.end(JSON.stringify({ error: 'Limit reached', code: 'DEMO_LIMIT_REACHED' }));
        return;
      }
      if (mode === '402') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Budget exhausted' })); // tests status-code fallback mapping
        return;
      }
      if (mode === '503') {
        const leakedPattern = ['sk', 'or', 'v1', 'leakedsecret987654'].join('-');
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `Proxy unavailable with ${leakedPattern} and custom-demo-secret-xyz`,
            code: 'DEMO_UNAVAILABLE',
          })
        );
      }
    },
    async ({ baseUrl }) => {
      const result = await generateBrowserCompletion({
        provider: 'demo',
        demoProxyUrl: baseUrl,
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript prefix',
        userPrompt: 'Speak now',
        maxTokens: 200,
        temperature: 0.8,
        onDemoQuota: (q) => quotas.push(q),
      });

      assert.equal(captured.url, '/chat/completions');
      assert.equal(captured.method, 'POST');
      assert.equal(captured.body.max_tokens, 200);
      assert.equal(captured.body.temperature, 0.8);
      assert.deepEqual(captured.body.messages, [
        { role: 'system', content: 'Room rules' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Transcript prefix', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'Speak now' },
          ],
        },
      ]);
      assert.equal(result.text, 'Demo reply here.');
      assert.deepEqual(result.usage, {
        promptTokens: 200,
        completionTokens: 18,
        cachedTokens: 150,
        costUsd: 0.0003,
      });
      assert.deepEqual(quotas, [{ remaining: 44, limit: 45 }]);

      // 429 -> DEMO_LIMIT_REACHED + quota update
      mode = '429';
      await assert.rejects(
        () =>
          generateBrowserCompletion({
            provider: 'demo',
            demoProxyUrl: baseUrl,
            systemPrompt: 'Sys',
            userPrompt: 'Hi',
            onDemoQuota: (q) => quotas.push(q),
          }),
        (err) => err.code === 'DEMO_LIMIT_REACHED'
      );
      assert.deepEqual(quotas[1], { remaining: 0, limit: 45 });

      // 402 -> DEMO_BUDGET_EXHAUSTED
      mode = '402';
      await assert.rejects(
        () =>
          generateBrowserCompletion({
            provider: 'demo',
            demoProxyUrl: baseUrl,
            systemPrompt: 'Sys',
            userPrompt: 'Hi',
          }),
        (err) => err.code === 'DEMO_BUDGET_EXHAUSTED'
      );

      // 503 -> DEMO_UNAVAILABLE + secret redaction
      mode = '503';
      await assert.rejects(
        () =>
          generateBrowserCompletion({
            provider: 'demo',
            demoProxyUrl: baseUrl,
            apiKey: 'custom-demo-secret-xyz',
            systemPrompt: 'Sys',
            userPrompt: 'Hi',
          }),
        (err) => {
          assert.equal(err.code, 'DEMO_UNAVAILABLE');
          assert.ok(err.message.includes('[REDACTED]'));
          assert.ok(!err.message.includes('leakedsecret987654'));
          assert.ok(!err.message.includes('custom-demo-secret-xyz'));
          return true;
        }
      );
    }
  );
});

test('generateBrowserCompletion openrouter sends cache_control + usage.include and handles mandatory-reasoning and cache_control 400 fallbacks', async () => {
  const requests = [];

  await withMockServer(
    (_req, res, body) => {
      requests.push(body);
      if (body.model === 'browser/mandatory-reasoning' && body.reasoning?.enabled === false) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Reasoning is mandatory for this model' } }));
        return;
      }
      if (body.model === 'browser/no-cache-control' && Array.isArray(body.messages?.[1]?.content)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'cache_control blocks unsupported' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `ok:${body.model}` } }],
          usage: {
            prompt_tokens: 300,
            completion_tokens: 25,
            prompt_tokens_details: { cached_tokens: 210 },
            cost: 0.0009,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      // 1. Standard cached OpenRouter call
      const ok = await generateBrowserCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'browser-or-key',
        model: 'browser/cached-ok',
        systemPrompt: 'Rules',
        cachedPrefix: 'Prefix',
        userPrompt: 'Turn',
        maxTokens: 150,
      });
      assert.equal(ok.text, 'ok:browser/cached-ok');
      assert.deepEqual(ok.usage, {
        promptTokens: 300,
        completionTokens: 25,
        cachedTokens: 210,
        costUsd: 0.0009,
      });
      assert.deepEqual(requests[0].usage, { include: true });
      assert.deepEqual(requests[0].reasoning, { enabled: false });
      assert.deepEqual(requests[0].messages[1].content, [
        { type: 'text', text: 'Prefix', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Turn' },
      ]);

      // 2. Mandatory-reasoning 400 fallback + caching on second call
      const mr1 = await generateBrowserCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'browser-or-key',
        model: 'browser/mandatory-reasoning',
        systemPrompt: 'Rules',
        userPrompt: 'First',
        maxTokens: 120,
      });
      assert.equal(mr1.text, 'ok:browser/mandatory-reasoning');
      assert.deepEqual(requests[1].reasoning, { enabled: false });
      assert.equal(requests[1].max_tokens, 120);
      assert.deepEqual(requests[2].reasoning, { effort: 'minimal' });
      assert.ok(requests[2].max_tokens >= 1024);

      const mr2 = await generateBrowserCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'browser-or-key',
        model: 'browser/mandatory-reasoning',
        systemPrompt: 'Rules',
        userPrompt: 'Second',
        maxTokens: 100,
      });
      assert.equal(mr2.text, 'ok:browser/mandatory-reasoning');
      assert.equal(requests.length, 4); // single request on cached retry
      assert.deepEqual(requests[3].reasoning, { effort: 'minimal' });
      assert.ok(requests[3].max_tokens >= 1024);

      // 3. cache_control 400 fallback to plain string + caching on second call
      const nc1 = await generateBrowserCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'browser-or-key',
        model: 'browser/no-cache-control',
        systemPrompt: 'Rules',
        cachedPrefix: 'Shared',
        userPrompt: 'Turn 1',
      });
      assert.equal(nc1.text, 'ok:browser/no-cache-control');
      assert.ok(Array.isArray(requests[4].messages[1].content));
      assert.equal(requests[5].messages[1].content, 'Shared\n\nTurn 1');

      const nc2 = await generateBrowserCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'browser-or-key',
        model: 'browser/no-cache-control',
        systemPrompt: 'Rules',
        cachedPrefix: 'Shared 2',
        userPrompt: 'Turn 2',
      });
      assert.equal(nc2.text, 'ok:browser/no-cache-control');
      assert.equal(requests.length, 7);
      assert.equal(requests[6].messages[1].content, 'Shared 2\n\nTurn 2');
    }
  );
});

test('generateBrowserCompletion anthropic sends direct-browser-access + x-api-key headers and accounts cached tokens', async () => {
  let received = null;

  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'Direct browser Anthropic reply.' }],
          usage: { input_tokens: 80, cache_read_input_tokens: 220, output_tokens: 15 },
        })
      );
    },
    async ({ baseUrl }) => {
      const result = await generateBrowserCompletion({
        provider: 'anthropic',
        baseUrl,
        apiKey: 'browser-anthropic-key',
        model: 'claude-3-5-haiku-latest',
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript',
        userPrompt: 'Reply',
      });

      assert.equal(received.url, '/v1/messages');
      assert.equal(received.headers['x-api-key'], 'browser-anthropic-key');
      assert.equal(received.headers['anthropic-version'], '2023-06-01');
      assert.equal(received.headers['anthropic-dangerous-direct-browser-access'], 'true');
      assert.equal(result.text, 'Direct browser Anthropic reply.');
      assert.deepEqual(result.usage, {
        promptTokens: 300,
        completionTokens: 15,
        cachedTokens: 220,
        costUsd: 0,
      });
    }
  );
});

test('generateBrowserCompletion gemini sends x-goog-api-key header (never in URL) and accounts cached tokens', async () => {
  let received = null;

  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Direct browser Gemini reply.' }] } }],
          usageMetadata: {
            promptTokenCount: 180,
            candidatesTokenCount: 19,
            cachedContentTokenCount: 120,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      const apiKey = 'browser-gemini-secret-key';
      const result = await generateBrowserCompletion({
        provider: 'gemini',
        baseUrl,
        apiKey,
        model: 'gemini-2.5-flash',
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript',
        userPrompt: 'Reply',
      });

      assert.equal(received.url, '/v1beta/models/gemini-2.5-flash:generateContent');
      assert.equal(received.headers['x-goog-api-key'], apiKey);
      assert.ok(!received.url.includes(apiKey), 'API key must never appear in URL');
      assert.ok(!received.url.includes('key='), 'key= query param must not be present');
      assert.equal(result.text, 'Direct browser Gemini reply.');
      assert.deepEqual(result.usage, {
        promptTokens: 180,
        completionTokens: 19,
        cachedTokens: 120,
        costUsd: 0,
      });
    }
  );
});

test('pure browser RoomOrchestrator completes a multi-turn debate via generateBrowserCompletion against a mock HTTP proxy', async () => {
  let remaining = 10;
  let bidTurn = 0;
  let forceLimitError = false;
  const quotas = [];

  await withMockServer(
    (_req, res, body) => {
      if (forceLimitError) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'X-Demo-Remaining': '0',
          'X-Demo-Limit': '10',
        });
        res.end(JSON.stringify({ error: 'Daily limit reached', code: 'DEMO_LIMIT_REACHED' }));
        return;
      }

      remaining = Math.max(0, remaining - 1);
      const userContent = body.messages?.[1]?.content;
      const turnText = Array.isArray(userContent)
        ? userContent.map((p) => p.text).join('\n')
        : String(userContent || '');

      let reply;
      if (turnText.includes('wants to speak next')) {
        bidTurn += 1;
        reply =
          bidTurn === 1
            ? JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 5, 'Aaron Beck': 4, 'Sigmund Freud': 4 })
            : JSON.stringify({ 'Carl Jung': 3, 'Alfred Adler': 9, 'Aaron Beck': 5, 'Sigmund Freud': 4 });
      } else if (turnText.includes('as Carl Jung')) {
        reply = 'Your shadow guards what you fear.';
      } else if (turnText.includes('as Alfred Adler')) {
        reply = 'Avoidance protects pride from testing.';
      } else {
        reply = 'Examine the pattern.';
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Demo-Remaining': String(remaining),
        'X-Demo-Limit': '10',
      });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: {
            prompt_tokens: 150,
            completion_tokens: 12,
            prompt_tokens_details: { cached_tokens: 100 },
            cost: 0.0002,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      const orchestrator = new RoomOrchestrator(
        {
          provider: 'demo',
          baseUrl,
          biddingMode: 'auto',
          outrageInterrupts: false,
          maxAutoTurns: 2,
          streamCharsPerSec: 120,
          turnPauseMs: 10,
        },
        {
          completionFn: (args) =>
            generateBrowserCompletion({
              ...args,
              demoProxyUrl: baseUrl,
              onDemoQuota: (q) => quotas.push(q),
            }),
        }
      );

      // demo provider in 'auto' mode defaults to batch bidding to conserve quota
      assert.equal(orchestrator.effectiveBiddingMode(), 'batch');

      const idlePromise = waitForIdleAfterBusy(orchestrator);
      orchestrator.handleUserMessage({ text: 'I procrastinate whenever the stakes feel high.' });
      await idlePromise;

      // User + Jung + Adler (2-turn multi-psychologist debate)
      assert.equal(orchestrator.messages.length, 3);
      assert.equal(orchestrator.messages[1].authorName, 'Carl Jung');
      assert.equal(orchestrator.messages[1].text, 'Your shadow guards what you fear.');
      assert.equal(orchestrator.messages[2].authorName, 'Alfred Adler');
      assert.equal(orchestrator.messages[2].text, 'Avoidance protects pride from testing.');

      // 2 batch bids + 2 replies = 4 HTTP calls, usage + quota tracked
      assert.equal(orchestrator.usage.calls, 4);
      assert.equal(orchestrator.usage.cachedTokens, 400);
      assert.ok(orchestrator.usage.costUsd > 0);
      assert.equal(quotas.length, 4);
      assert.deepEqual(quotas[quotas.length - 1], { remaining: 6, limit: 10 });

      // Verify DEMO_LIMIT_REACHED error code propagates cleanly through shared RoomOrchestrator
      forceLimitError = true;
      let emittedError = null;
      const onEvt = (evt) => {
        if (evt.type === 'error') emittedError = evt.payload;
      };
      orchestrator.on('event', onEvt);
      const errIdlePromise = waitForIdleAfterBusy(orchestrator);
      orchestrator.handleUserMessage({ text: 'One more question?' });
      await errIdlePromise;
      orchestrator.off('event', onEvt);

      assert.equal(emittedError?.code, 'DEMO_LIMIT_REACHED');
      assert.equal(orchestrator.status.phase, 'idle');
      assert.equal(orchestrator.activeStream, null);
    }
  );
});

test('completeOpenRouterAuthIfPresent memoizes PKCE exchange across React.StrictMode double-mounts and handles cancellation + secret scrubbing', async () => {
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  function makeMockWindow(href) {
    const store = new Map();
    const replacedUrls = [];
    const currentUrl = new URL(href);
    const mockWin = {
      location: {
        get href() {
          return currentUrl.href;
        },
        get origin() {
          return currentUrl.origin;
        },
        get pathname() {
          return currentUrl.pathname;
        },
        get search() {
          return currentUrl.search;
        },
        assign() {},
      },
      history: {
        state: null,
        replaceState(_state, _title, nextUrl) {
          replacedUrls.push(nextUrl);
          const updated = new URL(nextUrl, currentUrl.origin);
          currentUrl.pathname = updated.pathname;
          currentUrl.search = updated.search;
          currentUrl.hash = updated.hash;
        },
      },
      sessionStorage: {
        getItem(k) {
          return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
          store.set(k, String(v));
        },
        removeItem(k) {
          store.delete(k);
        },
      },
    };
    return { mockWin, store, replacedUrls };
  }

  try {
    // 1. StrictMode double-mount: Mount 1 strips ?code=, Mount 2 awaits exact same promise -> 1 POST total
    {
      const { mockWin, store, replacedUrls } = makeMockWindow(
        'https://example.github.io/couch-fight/?code=auth_code_secret_1&foo=bar#sec'
      );
      store.set('couch-fight-or-pkce-verifier', 'pkce_verifier_secret_1');
      globalThis.window = mockWin;

      let postCalls = 0;
      globalThis.fetch = async (url, init) => {
        postCalls += 1;
        assert.equal(url, 'https://openrouter.ai/api/v1/auth/keys');
        const body = JSON.parse(init.body);
        assert.equal(body.code, 'auth_code_secret_1');
        assert.equal(body.code_verifier, 'pkce_verifier_secret_1');
        assert.equal(body.code_challenge_method, 'S256');
        return new Response(JSON.stringify({ key: ['sk', 'or', 'v1', 'exchanged-key'].join('-') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const mod = await import('../src/openrouterAuth.js?case=strictmode');
      const p1 = mod.completeOpenRouterAuthIfPresent();
      assert.equal(replacedUrls[0], '/couch-fight/?foo=bar#sec');
      // Mount 2 runs after ?code= was already stripped from window.location.search
      assert.equal(mockWin.location.search, '?foo=bar');
      const p2 = mod.completeOpenRouterAuthIfPresent();
      assert.equal(p1, p2, 'Second StrictMode mount must receive the exact same memoized promise');

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.deepEqual(r1, { key: ['sk', 'or', 'v1', 'exchanged-key'].join('-') });
      assert.deepEqual(r2, { key: ['sk', 'or', 'v1', 'exchanged-key'].join('-') });
      assert.equal(postCalls, 1);
      assert.equal(store.has('couch-fight-or-pkce-verifier'), false);
    }

    // 2. User cancels authorization (?error=access_denied) -> strips URL params, clears verifier, memoizes rejection
    {
      const { mockWin, store, replacedUrls } = makeMockWindow(
        'https://example.github.io/couch-fight/?error=access_denied&error_description=User+cancelled&keep=1'
      );
      store.set('couch-fight-or-pkce-verifier', 'verifier_to_clear');
      globalThis.window = mockWin;

      const mod = await import('../src/openrouterAuth.js?case=cancelled');
      const p1 = mod.completeOpenRouterAuthIfPresent();
      const p2 = mod.completeOpenRouterAuthIfPresent();
      assert.equal(p1, p2);
      assert.equal(replacedUrls[0], '/couch-fight/?keep=1');
      assert.equal(store.has('couch-fight-or-pkce-verifier'), false);

      await assert.rejects(() => p1, /cancelled/i);
    }

    // 3. Exchange failure scrubs code and codeVerifier from error messages
    {
      const { mockWin, store } = makeMockWindow(
        'https://example.github.io/couch-fight/?code=secret_auth_code_xyz'
      );
      store.set('couch-fight-or-pkce-verifier', 'secret_pkce_verifier_xyz');
      globalThis.window = mockWin;

      globalThis.fetch = async () =>
        new Response('Bad exchange for secret_auth_code_xyz and secret_pkce_verifier_xyz', {
          status: 400,
        });

      const mod = await import('../src/openrouterAuth.js?case=redact');
      await assert.rejects(
        () => mod.completeOpenRouterAuthIfPresent(),
        (err) => {
          assert.ok(err.message.includes('[REDACTED]'));
          assert.ok(!err.message.includes('secret_auth_code_xyz'));
          assert.ok(!err.message.includes('secret_pkce_verifier_xyz'));
          return true;
        }
      );
    }
  } finally {
    if (origWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = origWindow;
    }
    globalThis.fetch = origFetch;
  }
});
