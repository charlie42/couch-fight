import { filterOpenRouterModels } from '../shared/parse.js';
import { redactSecrets, validateSimpleBaseUrl } from '../shared/validation.js';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

const reasoningMandatoryModels = new Set();
const noCacheControlModels = new Set();

let cachedOpenRouterModels = null;
let cachedOpenRouterAt = 0;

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

async function browserFetch(url, options = {}, knownSecrets = []) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const msg = err?.message || String(err);
    throw new Error(redactSecrets(msg, knownSecrets));
  }
}

function readDemoQuotaHeaders(headers, onDemoQuota) {
  if (!headers || typeof onDemoQuota !== 'function') return;
  const rawRemaining = headers.get('X-Demo-Remaining');
  const rawLimit = headers.get('X-Demo-Limit');
  if (rawRemaining === null || rawLimit === null) return;
  const remaining = Number(rawRemaining);
  const limit = Number(rawLimit);
  if (Number.isFinite(remaining) && Number.isFinite(limit) && remaining >= 0 && limit >= 0) {
    onDemoQuota({ remaining: Math.floor(remaining), limit: Math.floor(limit) });
  }
}

export async function fetchOpenRouterModelsBrowser(force = false) {
  if (!force && cachedOpenRouterModels && Date.now() - cachedOpenRouterAt < 10 * 60 * 1000) {
    return cachedOpenRouterModels;
  }
  const res = await browserFetch(OPENROUTER_MODELS_URL, {
    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  if (!res.ok) {
    throw new Error(`OpenRouter /models failed (${res.status})`);
  }
  const data = await res.json();
  const models = filterOpenRouterModels(data?.data || []);
  cachedOpenRouterModels = models;
  cachedOpenRouterAt = Date.now();
  return models;
}

export async function fetchOllamaModelsBrowser(baseUrl = 'http://127.0.0.1:11434') {
  const root = validateSimpleBaseUrl(baseUrl);
  const res = await browserFetch(`${root}/api/tags`, {
    signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
  });
  if (!res.ok) {
    throw new Error(`Ollama /api/tags failed (${res.status})`);
  }
  const data = await res.json();
  return (data?.models || []).map((m) => m.name);
}

/**
 * Generates text directly from the browser for static / GitHub Pages mode.
 * Returns `{ text, usage }`.
 */
export async function generateBrowserCompletion({
  provider = 'openrouter',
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
  demoProxyUrl,
  onDemoQuota,
}) {
  const knownSecrets = apiKey ? [apiKey] : [];

  if (provider === 'demo') {
    const rawProxy = String(demoProxyUrl || baseUrl || '').trim();
    if (!rawProxy) {
      const err = new Error(
        'Free demo proxy is not configured. Sign in with OpenRouter or paste an API key to chat.'
      );
      err.code = 'DEMO_UNAVAILABLE';
      throw err;
    }

    const root = validateSimpleBaseUrl(rawProxy);
    const messages = [{ role: 'system', content: systemPrompt }];
    if (enablePromptCaching && cachedPrefix) {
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
      messages.push({ role: 'user', content: `${cachedPrefix}\n\n${userPrompt}` });
    } else {
      messages.push({ role: 'user', content: userPrompt });
    }

    let res;
    try {
      res = await fetch(`${root}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          messages,
          max_tokens: maxTokens,
          temperature,
        }),
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      const wrapped = new Error(
        redactSecrets(
          `Free demo proxy is temporarily unreachable (${err?.message || 'network error'}). Sign in with OpenRouter or paste your own key to continue.`,
          knownSecrets
        )
      );
      wrapped.code = 'DEMO_UNAVAILABLE';
      throw wrapped;
    }

    readDemoQuotaHeaders(res.headers, onDemoQuota);

    if (!res.ok) {
      const rawText = await res.text().catch(() => '');
      let errData = null;
      try {
        errData = JSON.parse(rawText);
      } catch {
        errData = null;
      }

      let code = typeof errData?.code === 'string' ? errData.code : null;
      if (!code) {
        if (res.status === 429) code = 'DEMO_LIMIT_REACHED';
        else if (res.status === 402) code = 'DEMO_BUDGET_EXHAUSTED';
        else if (res.status === 503) code = 'DEMO_UNAVAILABLE';
      }

      const detail =
        typeof errData?.error === 'string' && errData.error.trim()
          ? errData.error.trim()
          : rawText.slice(0, 220) || `Demo proxy error (${res.status})`;
      const err = new Error(redactSecrets(detail, knownSecrets));
      if (code) err.code = code;
      throw err;
    }

    const data = await res.json();
    return {
      text: data?.choices?.[0]?.message?.content ?? '',
      usage: extractOpenAIUsage(data?.usage),
    };
  }

  if (provider === 'ollama') {
    const root = validateSimpleBaseUrl(baseUrl || 'http://127.0.0.1:11434');
    const combinedUser = cachedPrefix ? `${cachedPrefix}\n\n${userPrompt}` : userPrompt;
    const res = await browserFetch(
      `${root}/api/chat`,
      {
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
      },
      knownSecrets
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(`Ollama error ${res.status}: ${redactSecrets(errText).slice(0, 200)}`)
      );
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
    provider === 'openrouter' ||
    provider === 'openai' ||
    provider === 'groq' ||
    provider === 'openai-compatible'
  ) {
    const defaultBase =
      provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : provider === 'groq'
        ? 'https://api.groq.com/openai/v1'
        : provider === 'openai-compatible'
        ? 'http://127.0.0.1:1234/v1'
        : 'https://api.openai.com/v1';
    const root = validateSimpleBaseUrl(baseUrl || defaultBase);
    if (!apiKey && provider !== 'openai-compatible') {
      throw new Error(`API key required for ${provider}`);
    }

    const referer =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://couch-fight.local';

    const headers = {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(provider === 'openrouter'
        ? {
            'HTTP-Referer': referer,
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

    let res;
    let errText = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      res = await browserFetch(
        `${root}/chat/completions`,
        {
          method: 'POST',
          headers,
          signal,
          body: JSON.stringify(buildBody({ withCacheControl, reasoningMode })),
        },
        knownSecrets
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
    const root = validateSimpleBaseUrl(baseUrl || 'https://api.anthropic.com');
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

    const res = await browserFetch(
      `${root}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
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
      knownSecrets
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
    const root = validateSimpleBaseUrl(baseUrl || 'https://generativelanguage.googleapis.com');
    const combinedUser = cachedPrefix ? `${cachedPrefix}\n\n${userPrompt}` : userPrompt;
    const res = await browserFetch(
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
      knownSecrets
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
