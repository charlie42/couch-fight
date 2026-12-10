import { assertSafeResolvedHost, redactSecrets, validateBaseUrl } from './security.js';
import {
  cleanReply,
  parseSingleScore,
  parseScoreMap,
  filterOpenRouterModels,
} from '../shared/parse.js';

export { cleanReply, parseSingleScore, parseScoreMap, filterOpenRouterModels };

async function safeFetch(url, options = {}, { knownSecrets = [] } = {}) {
  await assertSafeResolvedHost(url);
  try {
    return await fetch(url, { ...options, redirect: 'error' });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const msg = err?.message || String(err);
    const causeMsg = err?.cause?.message || '';
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
      throw new Error('Upstream HTTP redirect blocked for security reasons');
    }
    const combined = causeMsg ? `${msg} (${causeMsg})` : msg;
    throw new Error(redactSecrets(combined, knownSecrets));
  }
}

export async function listOllamaModels(baseUrl = 'http://127.0.0.1:11434') {
  const root = validateBaseUrl(baseUrl, { loopbackOnly: false });
  const url = `${root}/api/tags`;
  const res = await safeFetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`Ollama /api/tags failed (${res.status})`);
  const data = await res.json();
  return (data.models || []).map((m) => m.name);
}

let cachedOpenRouterModels = null;
let cachedOpenRouterAt = 0;
const reasoningMandatoryModels = new Set();
const noCacheControlModels = new Set();

export async function listOpenRouterModels(
  force = false,
  { modelsUrl = 'https://openrouter.ai/api/v1/models' } = {}
) {
  if (!force && cachedOpenRouterModels && Date.now() - cachedOpenRouterAt < 10 * 60 * 1000) {
    return cachedOpenRouterModels;
  }
  const validatedUrl = validateBaseUrl(modelsUrl, { loopbackOnly: false });
  const res = await safeFetch(validatedUrl, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`OpenRouter /models failed (${res.status})`);
  const data = await res.json();
  const models = filterOpenRouterModels(data.data || []);
  cachedOpenRouterModels = models;
  cachedOpenRouterAt = Date.now();
  return models;
}

function emptyUsage() {
  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
}

function extractOpenAIUsage(rawUsage) {
  if (!rawUsage) return emptyUsage();
  return {
    promptTokens: Number(rawUsage.prompt_tokens || 0),
    completionTokens: Number(rawUsage.completion_tokens || 0),
    cachedTokens: Number(
      rawUsage.prompt_tokens_details?.cached_tokens ||
        rawUsage.cache_read_input_tokens ||
        0
    ),
    costUsd: Number(rawUsage.cost || 0),
  };
}

/**
 * Generates text with optional shared cacheable prefix (`cachedPrefix`).
 * Returns `{ text, usage }`.
 */
export async function generateCompletion({
  provider = 'ollama',
  baseUrl,
  apiKey,
  model,
  systemPrompt,
  cachedPrefix = '',
  userPrompt,
  maxTokens = 140,
  temperature = 0.85,
  enablePromptCaching = true,
  signal,
  mockHandler,
}) {
  if (provider === 'mock') {
    const combinedUser = cachedPrefix ? `${cachedPrefix}\n\n${userPrompt}` : userPrompt;
    const text =
      typeof mockHandler === 'function'
        ? await mockHandler({
            systemPrompt,
            cachedPrefix,
            userPrompt: combinedUser,
            turnPrompt: userPrompt,
            maxTokens,
            temperature,
            signal,
          })
        : 'In my view, we should examine the underlying pattern here rather than rushing to conclusions.';
    return { text, usage: emptyUsage() };
  }

  if (provider === 'ollama') {
    const root = validateBaseUrl(baseUrl || 'http://127.0.0.1:11434', { loopbackOnly: false });
    const combinedUser = cachedPrefix ? `${cachedPrefix}\n\n${userPrompt}` : userPrompt;
    const res = await safeFetch(`${root}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        keep_alive: '15m',
        options: {
          temperature,
          num_predict: maxTokens,
          num_ctx: 2048,
        },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: combinedUser },
        ],
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(redactSecrets(`Ollama error ${res.status}: ${redactSecrets(errText).slice(0, 200)}`));
    }
    const data = await res.json();
    return {
      text: data?.message?.content ?? '',
      usage: {
        promptTokens: Number(data?.prompt_eval_count || 0),
        completionTokens: Number(data?.eval_count || 0),
        cachedTokens: 0,
        costUsd: 0,
      },
    };
  }

  if (
    provider === 'openai' ||
    provider === 'openrouter' ||
    provider === 'groq' ||
    provider === 'openai-compatible'
  ) {
    const defaultBase =
      provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : provider === 'groq'
        ? 'https://api.groq.com/openai/v1'
        : 'https://api.openai.com/v1';
    const root = validateBaseUrl(baseUrl || defaultBase, { loopbackOnly: false });
    if (!apiKey && provider !== 'openai-compatible') {
      throw new Error(`API key required for ${provider}`);
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(provider === 'openrouter'
        ? {
            'HTTP-Referer': 'http://localhost:3456',
            'X-Title': 'Couch Fight',
          }
        : {}),
    };

    const buildBody = ({ withCacheControl, reasoningMode }) => {
      const messages = [];
      if (withCacheControl && cachedPrefix) {
        messages.push({ role: 'system', content: systemPrompt });
        messages.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: cachedPrefix,
              cache_control: { type: 'ephemeral' },
            },
            {
              type: 'text',
              text: userPrompt,
            },
          ],
        });
      } else if (cachedPrefix) {
        messages.push({ role: 'system', content: systemPrompt });
        messages.push({ role: 'user', content: `${cachedPrefix}\n\n${userPrompt}` });
      } else {
        messages.push({ role: 'system', content: systemPrompt });
        messages.push({ role: 'user', content: userPrompt });
      }

      // Mandatory-reasoning models spend completion tokens on hidden thinking,
      // so give them generous headroom to avoid truncating visible output or scores.
      const effectiveMaxTokens =
        reasoningMode === 'disabled' ? maxTokens : Math.max(maxTokens, 1024);

      const body = {
        model,
        temperature,
        max_tokens: effectiveMaxTokens,
        messages,
      };

      if (provider === 'openrouter') {
        body.usage = { include: true };
        if (reasoningMode === 'disabled') {
          body.reasoning = { enabled: false };
        } else if (reasoningMode === 'minimal') {
          body.reasoning = { effort: 'minimal' };
        }
        // 'default' omits `reasoning` so the endpoint uses its native mandatory setting
      }
      return body;
    };

    let withCacheControl =
      provider === 'openrouter' && enablePromptCaching && !noCacheControlModels.has(model);
    let reasoningMode =
      provider === 'openrouter'
        ? reasoningMandatoryModels.has(model)
          ? 'minimal'
          : 'disabled'
        : 'default';

    const knownSecrets = apiKey ? [apiKey] : [];
    let res;
    let errText = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      res = await safeFetch(
        `${root}/chat/completions`,
        {
          method: 'POST',
          headers,
          signal,
          body: JSON.stringify(buildBody({ withCacheControl, reasoningMode })),
        },
        { knownSecrets }
      );
      if (res.ok) break;

      errText = await res.text().catch(() => '');
      if (res.status === 400 && provider === 'openrouter') {
        if (/reasoning/i.test(errText)) {
          if (reasoningMode === 'disabled') {
            reasoningMandatoryModels.add(model);
            reasoningMode = 'minimal';
            continue;
          }
          if (reasoningMode === 'minimal') {
            reasoningMode = 'default';
            continue;
          }
        }
        if (withCacheControl && cachedPrefix) {
          noCacheControlModels.add(model);
          withCacheControl = false;
          continue;
        }
      }
      break;
    }

    if (!res.ok) {
      throw new Error(
        redactSecrets(
          `${provider} error ${res.status}: ${redactSecrets(errText, knownSecrets).slice(0, 220)}`,
          knownSecrets
        )
      );
    }
    const data = await res.json();
    return {
      text: data?.choices?.[0]?.message?.content ?? '',
      usage: extractOpenAIUsage(data?.usage),
    };
  }

  if (provider === 'anthropic') {
    if (!apiKey) throw new Error('API key required for Anthropic');
    const root = validateBaseUrl(baseUrl || 'https://api.anthropic.com', { loopbackOnly: false });

    const userContent = cachedPrefix
      ? [
          {
            type: 'text',
            text: cachedPrefix,
            ...(enablePromptCaching ? { cache_control: { type: 'ephemeral' } } : {}),
          },
          { type: 'text', text: userPrompt },
        ]
      : userPrompt;

    const knownSecrets = [apiKey];
    const res = await safeFetch(
      `${root}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal,
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature,
          system: systemPrompt,
          messages: [{ role: 'user', content: userContent }],
        }),
      },
      { knownSecrets }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(
          `Anthropic error ${res.status}: ${redactSecrets(errText, knownSecrets).slice(0, 220)}`,
          knownSecrets
        )
      );
    }
    const data = await res.json();
    const u = data?.usage || {};
    return {
      text: (data?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(''),
      usage: {
        promptTokens: Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0),
        completionTokens: Number(u.output_tokens || 0),
        cachedTokens: Number(u.cache_read_input_tokens || 0),
        costUsd: 0,
      },
    };
  }

  if (provider === 'gemini') {
    if (!apiKey) throw new Error('API key required for Gemini');
    const root = validateBaseUrl(baseUrl || 'https://generativelanguage.googleapis.com', {
      loopbackOnly: false,
    });
    const combinedUser = cachedPrefix ? `${cachedPrefix}\n\n${userPrompt}` : userPrompt;
    const knownSecrets = [apiKey];
    const res = await safeFetch(
      `${root}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: combinedUser }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: maxTokens,
          },
        }),
      },
      { knownSecrets }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(
          `Gemini error ${res.status}: ${redactSecrets(errText, knownSecrets).slice(0, 220)}`,
          knownSecrets
        )
      );
    }
    const data = await res.json();
    const u = data?.usageMetadata || {};
    return {
      text: (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''),
      usage: {
        promptTokens: Number(u.promptTokenCount || 0),
        completionTokens: Number(u.candidatesTokenCount || 0),
        cachedTokens: Number(u.cachedContentTokenCount || 0),
        costUsd: 0,
      },
    };
  }

  throw new Error(`Unsupported provider: ${provider}`);
}
