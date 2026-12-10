import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  cleanReply,
  parseSingleScore,
  parseScoreMap,
  filterOpenRouterModels,
  listOpenRouterModels,
  generateCompletion,
} from '../server/llm.js';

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

test('cleanReply strips think tags, wrapping quotes, speaker prefixes, and collapses whitespace', () => {
  assert.equal(cleanReply('', 'Carl Jung'), '');
  assert.equal(cleanReply(null, 'Carl Jung'), '');

  assert.equal(
    cleanReply('<think>internal reasoning\nwith lines</think>  Examine your dreams. ', 'Carl Jung'),
    'Examine your dreams.'
  );
  assert.equal(
    cleanReply('<THINK>UPPERCASE</THINK>"Look closely at the habit."', 'Aaron Beck'),
    'Look closely at the habit.'
  );
  assert.equal(
    cleanReply('“What social goal does this serve?”', 'Alfred Adler'),
    'What social goal does this serve?'
  );
  // Unmatched quotes should stay intact
  assert.equal(cleanReply('"Half quoted', 'Carl Jung'), '"Half quoted');

  // Speaker prefixes
  assert.equal(cleanReply('[Carl Jung]: The shadow speaks.', 'Carl Jung'), 'The shadow speaks.');
  assert.equal(cleanReply('Carl Jung: The shadow speaks.', 'Carl Jung'), 'The shadow speaks.');
  assert.equal(cleanReply('carl jung \u2014 The shadow speaks.', 'Carl Jung'), 'The shadow speaks.');
  assert.equal(cleanReply('B.F. Skinner - Reinforce the behavior.', 'B.F. Skinner'), 'Reinforce the behavior.');

  // Combined: think + curly quotes + prefix + newlines + extra spaces
  assert.equal(
    cleanReply(
      '<think>Plan response</think>\n“[Sigmund Freud]:  First line.\n\nSecond   line.”',
      'Sigmund Freud'
    ),
    'First line. Second line.'
  );
});

test('parseSingleScore handles valid integers, think tags, out-of-range values, and fallbacks', () => {
  assert.equal(parseSingleScore('0'), 0);
  assert.equal(parseSingleScore('7'), 7);
  assert.equal(parseSingleScore('10'), 10);
  assert.equal(parseSingleScore('<think>Maybe 9? No, wait.</think> 3'), 3);
  assert.equal(parseSingleScore('Score: 8/10'), 8);
  assert.equal(parseSingleScore('99'), 5); // out-of-range doesn't match \b(10|[0-9])\b -> default 5
  assert.equal(parseSingleScore('no score here'), 5);
  assert.equal(parseSingleScore(''), 5);
});

test('parseScoreMap handles valid JSON, think stripping, clamping, and malformed JSON regex fallback', () => {
  const candidates = [
    { id: 'carl-jung', name: 'Carl Jung' },
    { id: 'alfred-adler', name: 'Alfred Adler' },
    { id: 'aaron-beck', name: 'Aaron Beck' },
    { id: 'sigmund-freud', name: 'Sigmund Freud' },
  ];

  // Valid JSON with think tag, case-insensitive name, id key, and out-of-range values
  const jsonInput =
    '<think>{"Carl Jung": 1}</think>\n' +
    'Here are the scores: {"Carl Jung": 14, "alfred adler": -3, "aaron-beck": 8, "Sigmund Freud": 0}';
  assert.deepEqual(parseScoreMap(jsonInput, candidates), {
    'carl-jung': 10,
    'alfred-adler': 0,
    'aaron-beck': 8,
    'sigmund-freud': 0,
  });

  // Malformed JSON -> falls back to last-name regex extraction & default 5 for missing
  const malformed = '{ Carl Jung: 9, Adler -> 2, Beck = 10, missing }';
  assert.deepEqual(parseScoreMap(malformed, candidates), {
    'carl-jung': 9,
    'alfred-adler': 2,
    'aaron-beck': 10,
    'sigmund-freud': 5,
  });
});

test('generateCompletion OpenRouter sends cache_control, usage.include, and extracts cachedTokens and costUsd', async () => {
  const captured = [];

  await withMockServer(
    (req, res, body) => {
      captured.push({ url: req.url, method: req.method, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Archetypal insight.' } }],
          usage: {
            prompt_tokens: 420,
            completion_tokens: 35,
            prompt_tokens_details: { cached_tokens: 300 },
            cost: 0.00125,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      const result = await generateCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'test-or-key-1',
        model: 'test/openrouter-cached-ok',
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript so far',
        userPrompt: 'Respond now',
        maxTokens: 160,
        temperature: 0.7,
        enablePromptCaching: true,
      });

      assert.equal(captured.length, 1);
      assert.equal(captured[0].url, '/chat/completions');
      assert.equal(captured[0].headers.authorization, 'Bearer test-or-key-1');
      assert.equal(captured[0].headers['x-title'], 'Couch Fight');
      assert.deepEqual(captured[0].body.usage, { include: true });
      assert.deepEqual(captured[0].body.reasoning, { enabled: false });
      assert.equal(captured[0].body.max_tokens, 160);
      assert.deepEqual(captured[0].body.messages, [
        { role: 'system', content: 'Room rules' },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Transcript so far',
              cache_control: { type: 'ephemeral' },
            },
            {
              type: 'text',
              text: 'Respond now',
            },
          ],
        },
      ]);

      assert.equal(result.text, 'Archetypal insight.');
      assert.deepEqual(result.usage, {
        promptTokens: 420,
        completionTokens: 35,
        cachedTokens: 300,
        costUsd: 0.00125,
      });
    }
  );
});

test('generateCompletion OpenRouter handles mandatory-reasoning 400 fallback and caches it for subsequent calls', async () => {
  const requests = [];

  await withMockServer(
    (_req, res, body) => {
      requests.push(body);
      if (body.reasoning?.enabled === false) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Reasoning is mandatory for this model and cannot be disabled.' },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Minimal reasoning reply.' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0005 },
        })
      );
    },
    async ({ baseUrl }) => {
      const model = 'test/openrouter-mandatory-reasoning-model';

      // Call 1: starts disabled -> 400 -> retries minimal with max_tokens >= 1024
      const res1 = await generateCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'test-or-key-2',
        model,
        systemPrompt: 'Sys',
        userPrompt: 'First call',
        maxTokens: 140,
      });
      assert.equal(res1.text, 'Minimal reasoning reply.');
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0].reasoning, { enabled: false });
      assert.equal(requests[0].max_tokens, 140);
      assert.deepEqual(requests[1].reasoning, { effort: 'minimal' });
      assert.ok(requests[1].max_tokens >= 1024);

      // Call 2: model is cached as mandatory-reasoning, so first attempt immediately uses minimal + >=1024
      const res2 = await generateCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'test-or-key-2',
        model,
        systemPrompt: 'Sys',
        userPrompt: 'Second call',
        maxTokens: 120,
      });
      assert.equal(res2.text, 'Minimal reasoning reply.');
      assert.equal(requests.length, 3);
      assert.deepEqual(requests[2].reasoning, { effort: 'minimal' });
      assert.ok(requests[2].max_tokens >= 1024);
    }
  );
});

test('generateCompletion OpenRouter handles cache_control 400 fallback to plain string content', async () => {
  const requests = [];

  await withMockServer(
    (_req, res, body) => {
      requests.push(body);
      const userContent = body.messages?.[1]?.content;
      if (Array.isArray(userContent)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Invalid message content: cache_control blocks not supported' },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Plain string succeeded.' } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        })
      );
    },
    async ({ baseUrl }) => {
      const model = 'test/openrouter-no-cache-control-model';

      const res1 = await generateCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'test-or-key-3',
        model,
        systemPrompt: 'Sys',
        cachedPrefix: 'Shared prefix',
        userPrompt: 'Turn prompt',
        enablePromptCaching: true,
      });

      assert.equal(res1.text, 'Plain string succeeded.');
      assert.equal(requests.length, 2);
      assert.ok(Array.isArray(requests[0].messages[1].content));
      assert.equal(requests[1].messages[1].content, 'Shared prefix\n\nTurn prompt');

      // Subsequent call uses cached noCacheControlModels set directly
      const res2 = await generateCompletion({
        provider: 'openrouter',
        baseUrl,
        apiKey: 'test-or-key-3',
        model,
        systemPrompt: 'Sys',
        cachedPrefix: 'Shared prefix 2',
        userPrompt: 'Turn prompt 2',
        enablePromptCaching: true,
      });
      assert.equal(res2.text, 'Plain string succeeded.');
      assert.equal(requests.length, 3);
      assert.equal(requests[2].messages[1].content, 'Shared prefix 2\n\nTurn prompt 2');
    }
  );
});

test('generateCompletion Anthropic sends x-api-key header and accounts cache_read_input_tokens', async () => {
  let received = null;

  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [
            { type: 'text', text: 'First part. ' },
            { type: 'text', text: 'Second part.' },
          ],
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 380,
            output_tokens: 44,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      const result = await generateCompletion({
        provider: 'anthropic',
        baseUrl,
        apiKey: 'test-anthropic-key-xyz',
        model: 'claude-3-5-haiku-latest',
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript block',
        userPrompt: 'Your turn',
        maxTokens: 200,
        enablePromptCaching: true,
      });

      assert.equal(received.url, '/v1/messages');
      assert.equal(received.headers['x-api-key'], 'test-anthropic-key-xyz');
      assert.equal(received.headers['anthropic-version'], '2023-06-01');
      assert.equal(received.body.system, 'Room rules');
      assert.deepEqual(received.body.messages[0].content, [
        { type: 'text', text: 'Transcript block', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Your turn' },
      ]);

      assert.equal(result.text, 'First part. Second part.');
      assert.deepEqual(result.usage, {
        promptTokens: 500, // 120 input_tokens + 380 cache_read_input_tokens
        completionTokens: 44,
        cachedTokens: 380,
        costUsd: 0,
      });
    }
  );
});

test('generateCompletion Gemini sends x-goog-api-key header (never in URL) and accounts cachedContentTokenCount', async () => {
  let received = null;

  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: 'Cognitive distortion detected.' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 310,
            candidatesTokenCount: 28,
            cachedContentTokenCount: 250,
          },
        })
      );
    },
    async ({ baseUrl }) => {
      const apiKey = 'test-gemini-secret-key-987';
      const result = await generateCompletion({
        provider: 'gemini',
        baseUrl,
        apiKey,
        model: 'gemini-2.5-flash',
        systemPrompt: 'Room rules',
        cachedPrefix: 'Transcript',
        userPrompt: 'Respond',
        maxTokens: 180,
      });

      assert.equal(received.url, '/v1beta/models/gemini-2.5-flash:generateContent');
      assert.equal(received.headers['x-goog-api-key'], apiKey);
      assert.ok(!received.url.includes(apiKey), 'API key must never appear in URL');
      assert.ok(!received.url.includes('key='), 'Query param key= must not be present in URL');

      assert.equal(result.text, 'Cognitive distortion detected.');
      assert.deepEqual(result.usage, {
        promptTokens: 310,
        completionTokens: 28,
        cachedTokens: 250,
        costUsd: 0,
      });
    }
  );
});

test('generateCompletion redacts echoed secret keys from upstream 500 error bodies', async () => {
  const secretKey = 'super-opaque-secret-token-424242';
  const patternKey = ['sk', 'or', 'v1', 'deadbeef1234567890'].join('-');

  await withMockServer(
    (_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Upstream crash while handling key=${secretKey} and ${patternKey}`);
    },
    async ({ baseUrl }) => {
      for (const provider of ['openrouter', 'anthropic', 'gemini']) {
        await assert.rejects(
          () =>
            generateCompletion({
              provider,
              baseUrl,
              apiKey: secretKey,
              model: `test/${provider}-500-model`,
              systemPrompt: 'Sys',
              userPrompt: 'Hi',
            }),
          (err) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /500/);
            assert.ok(err.message.includes('[REDACTED]'), `Expected [REDACTED] in: ${err.message}`);
            assert.ok(!err.message.includes(secretKey), `Secret leaked in: ${err.message}`);
            assert.ok(!err.message.includes(patternKey), `Pattern secret leaked in: ${err.message}`);
            return true;
          }
        );
      }
    }
  );
});

test('filterOpenRouterModels excludes non-text/image/batch models and converts/clamps pricing', () => {
  const raw = [
    null,
    { name: 'Missing ID' },
    {
      id: 'openai/gpt-4o:batch',
      name: 'Batch Model',
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'google/gemini-2.5-flash-image',
      name: 'Image Suffix Model',
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'google/nano-banana',
      name: 'Nano Banana (Text+Image)',
      architecture: { output_modalities: ['text', 'image'] },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'openai/tts-1',
      name: 'Audio Only',
      architecture: { output_modalities: ['audio'] },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'openai/text-embedding-3-large',
      name: 'Embeddings Only',
      architecture: { output_modalities: ['embeddings'] },
      pricing: { prompt: '0.000001', completion: '0' },
    },
    {
      id: 'anthropic/claude-haiku-5.5',
      name: 'Claude Haiku 5.5',
      architecture: { output_modalities: ['text'] },
      pricing: {
        prompt: '0.0000008',
        completion: '0.000004',
        input_cache_read: '0.00000008',
      },
    },
    {
      id: 'meta/llama-negative-price',
      // name omitted -> should fall back to id
      architecture: { output_modalities: [] },
      pricing: {
        prompt: '-1',
        completion: 'not-a-number',
        input_cache_read: null,
      },
    },
    {
      id: 'mistral/no-cache-price',
      name: 'Mistral Small',
      pricing: {
        prompt: '0.0000002',
        completion: '0.0000006',
        input_cache_read: 'invalid',
      },
    },
  ];

  const models = filterOpenRouterModels(raw);
  assert.equal(models.length, 3);

  assert.equal(models[0].id, 'anthropic/claude-haiku-5.5');
  assert.equal(models[0].name, 'Claude Haiku 5.5');
  assert.ok(Math.abs(models[0].promptPerM - 0.8) < 1e-9);
  assert.ok(Math.abs(models[0].completionPerM - 4) < 1e-9);
  assert.ok(Math.abs(models[0].cacheReadPerM - 0.08) < 1e-9);

  assert.deepEqual(models[1], {
    id: 'meta/llama-negative-price',
    name: 'meta/llama-negative-price',
    promptPerM: 0,
    completionPerM: 0,
    cacheReadPerM: null,
  });

  assert.equal(models[2].id, 'mistral/no-cache-price');
  assert.ok(Math.abs(models[2].promptPerM - 0.2) < 1e-9);
  assert.ok(Math.abs(models[2].completionPerM - 0.6) < 1e-9);
  assert.equal(models[2].cacheReadPerM, null);
});

test('listOpenRouterModels fetches, caches for 10 minutes, and refreshes when force=true', async () => {
  let requests = 0;

  await withMockServer(
    (_req, res) => {
      requests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: `provider/model-v${requests}`,
              name: `Model v${requests}`,
              architecture: { output_modalities: ['text'] },
              pricing: {
                prompt: '0.000001',
                completion: '0.000002',
                input_cache_read: '0.00000025',
              },
            },
            {
              id: 'google/nano-banana',
              name: 'Filtered Out Image Model',
              architecture: { output_modalities: ['text', 'image'] },
              pricing: { prompt: '0.000001', completion: '0.000002' },
            },
          ],
        })
      );
    },
    async ({ baseUrl }) => {
      const modelsUrl = `${baseUrl}/models`;

      // Initial fetch (force=true ensures clean start regardless of module cache)
      const first = await listOpenRouterModels(true, { modelsUrl });
      assert.equal(requests, 1);
      assert.equal(first.length, 1);
      assert.equal(first[0].id, 'provider/model-v1');
      assert.ok(Math.abs(first[0].promptPerM - 1) < 1e-9);
      assert.ok(Math.abs(first[0].completionPerM - 2) < 1e-9);
      assert.ok(Math.abs(first[0].cacheReadPerM - 0.25) < 1e-9);

      // Cached call (force=false) must reuse cache without another HTTP request
      const second = await listOpenRouterModels(false, { modelsUrl });
      assert.equal(requests, 1);
      assert.deepEqual(second, first);

      // Force refresh hits upstream again and updates cache
      const refreshed = await listOpenRouterModels(true, { modelsUrl });
      assert.equal(requests, 2);
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0].id, 'provider/model-v2');
    }
  );
});
