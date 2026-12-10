const OPENROUTER_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_DEMO_MODEL = 'anthropic/claude-haiku-5.5';
const DEFAULT_DAILY_LIMIT = 45;
const MAX_BODY_BYTES = 48 * 1024;
const MAX_MESSAGES = 8;
const MAX_TOTAL_CHARS = 24000;
const MAX_CONTENT_PARTS = 4;
const MAX_MEMORY_RATE_LIMIT_ENTRIES = 5000;
const UPSTREAM_TIMEOUT_MS = 30000;
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

// Per-isolate in-memory fallback when env.RATE_LIMIT_KV is not bound
const memoryRateLimits = new Map();

export function resetMemoryRateLimits() {
  memoryRateLimits.clear();
}

export function getDemoModel(env = {}) {
  const configured = typeof env?.DEMO_MODEL === 'string' ? env.DEMO_MODEL.trim() : '';
  return configured || DEFAULT_DEMO_MODEL;
}

export function getDailyLimit(env = {}) {
  const parsed = Number(env?.DAILY_LIMIT);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.floor(parsed);
  }
  return DEFAULT_DAILY_LIMIT;
}

export function scrubSecrets(text, knownSecrets = []) {
  if (text === null || text === undefined) return '';
  let output = String(text);

  if (Array.isArray(knownSecrets)) {
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string' || secret.trim().length === 0) continue;
      output = output.split(secret).join('[REDACTED]');
      const encoded = encodeURIComponent(secret);
      if (encoded && encoded !== secret) {
        output = output.split(encoded).join('[REDACTED]');
      }
    }
  }

  return output
    .replace(/sk-or-v1-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/gsk_[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/AIza[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/(["']?x-(?:goog-)?api-key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/\b((?:api_?)?key=)[^&\s"']+/gi, '$1[REDACTED]');
}

export function isOriginAllowed(origin, env = {}) {
  if (typeof origin !== 'string' || !origin.trim()) {
    return false;
  }

  const trimmedOrigin = origin.trim();
  const configuredList =
    typeof env?.ALLOWED_ORIGINS === 'string'
      ? env.ALLOWED_ORIGINS.split(',')
          .map((item) => {
            const raw = item.trim();
            if (!raw) return '';
            try {
              const parsed = new URL(raw);
              if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
              return parsed.origin;
            } catch {
              return '';
            }
          })
          .filter(Boolean)
      : [];

  if (configuredList.includes(trimmedOrigin)) {
    return true;
  }

  if (String(env?.ALLOW_LOCALHOST).toLowerCase() === 'true') {
    try {
      const parsed = new URL(trimmedOrigin);
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        parsed.origin === trimmedOrigin
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

function buildCorsHeaders(origin, methods = 'POST, OPTIONS') {
  const headers = {
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Demo-Remaining, X-Demo-Limit',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function getClientIp(request, env = {}) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp && cfIp.trim()) return cfIp.trim();
  if (String(env?.ALLOW_LOCALHOST).toLowerCase() === 'true') {
    const forwarded = request.headers.get('X-Forwarded-For');
    if (forwarded && forwarded.trim()) {
      return forwarded.split(',')[0].trim() || 'unknown';
    }
  }
  return 'unknown';
}

async function readBoundedBodyText(request, maxBytes) {
  if (!request.body) {
    return '';
  }
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error(`Request body exceeds ${Math.round(maxBytes / 1024)} KB limit`);
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      chunks.push(bytes);
    }
  } finally {
    reader.releaseLock?.();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function consumeRateLimit(request, env, nowMs) {
  const limit = getDailyLimit(env);
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const ip = getClientIp(request, env);
  const storageKey = `demo:${dayKey}:${ip}`;

  const kv = env?.RATE_LIMIT_KV;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    const rawCount = await kv.get(storageKey);
    const current = Number(rawCount) || 0;
    if (current >= limit) {
      return { allowed: false, limit, remaining: 0 };
    }
    const nextCount = current + 1;
    await kv.put(storageKey, String(nextCount), { expirationTtl: 86400 });
    return { allowed: true, limit, remaining: Math.max(0, limit - nextCount) };
  }

  // Prune stale days if map grows
  if (memoryRateLimits.size >= 1000) {
    const prefix = `demo:${dayKey}:`;
    for (const key of memoryRateLimits.keys()) {
      if (!key.startsWith(prefix)) {
        memoryRateLimits.delete(key);
      }
    }
  }

  const current = memoryRateLimits.get(storageKey) || 0;
  if (current >= limit) {
    return { allowed: false, limit, remaining: 0 };
  }

  // Cap total entries to prevent unbounded memory growth within an isolate
  if (!memoryRateLimits.has(storageKey)) {
    while (memoryRateLimits.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
      const oldestKey = memoryRateLimits.keys().next().value;
      if (oldestKey === undefined) break;
      memoryRateLimits.delete(oldestKey);
    }
  }

  const nextCount = current + 1;
  memoryRateLimits.set(storageKey, nextCount);
  return { allowed: true, limit, remaining: Math.max(0, limit - nextCount) };
}

export function sanitizeDemoPayload(body, env = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Request body must be a JSON object');
  }

  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > MAX_MESSAGES) {
    throw new Error(`messages must be an array with 1 to ${MAX_MESSAGES} items`);
  }

  let totalChars = 0;
  const sanitizedMessages = [];

  for (const item of body.messages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each message must be an object');
    }
    if (typeof item.role !== 'string' || !ALLOWED_ROLES.has(item.role)) {
      throw new Error('Each message role must be system, user, or assistant');
    }

    if (typeof item.content === 'string') {
      totalChars += item.content.length;
      if (totalChars > MAX_TOTAL_CHARS) {
        throw new Error(`Total message length exceeds ${MAX_TOTAL_CHARS} characters`);
      }
      sanitizedMessages.push({
        role: item.role,
        content: item.content,
      });
    } else if (Array.isArray(item.content)) {
      if (item.content.length < 1 || item.content.length > MAX_CONTENT_PARTS) {
        throw new Error(`Multipart message content must have 1 to ${MAX_CONTENT_PARTS} parts`);
      }
      const sanitizedParts = [];
      for (const part of item.content) {
        if (
          part === null ||
          typeof part !== 'object' ||
          Array.isArray(part) ||
          part.type !== 'text' ||
          typeof part.text !== 'string'
        ) {
          throw new Error('Only text content parts are allowed');
        }
        totalChars += part.text.length;
        if (totalChars > MAX_TOTAL_CHARS) {
          throw new Error(`Total message length exceeds ${MAX_TOTAL_CHARS} characters`);
        }
        const cleanPart = { type: 'text', text: part.text };
        if (part.cache_control && part.cache_control.type === 'ephemeral') {
          cleanPart.cache_control = { type: 'ephemeral' };
        }
        sanitizedParts.push(cleanPart);
      }
      sanitizedMessages.push({
        role: item.role,
        content: sanitizedParts,
      });
    } else {
      throw new Error('Message content must be a string or array of text parts');
    }
  }

  if (totalChars === 0) {
    throw new Error('Messages must contain non-empty text');
  }

  let maxTokens = 350;
  if (body.max_tokens !== undefined) {
    if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens)) {
      throw new Error('max_tokens must be a finite number');
    }
    maxTokens = Math.min(500, Math.max(1, Math.round(body.max_tokens)));
  }

  let temperature = 0.85;
  if (body.temperature !== undefined) {
    if (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature)) {
      throw new Error('temperature must be a finite number');
    }
    temperature = Math.min(1.2, Math.max(0, body.temperature));
  }

  return {
    model: getDemoModel(env),
    messages: sanitizedMessages,
    max_tokens: maxTokens,
    temperature,
    usage: { include: true },
    reasoning: { enabled: false },
  };
}

export async function handleDemoRequest(request, env = {}, options = {}) {
  const fetchFn = options.fetchFn || fetch;
  const now = options.now || (() => Date.now());
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const origin = request.headers.get('Origin');
  const demoModel = getDemoModel(env);

  if (pathname === '/health') {
    if (method === 'OPTIONS') {
      if (!isOriginAllowed(origin, env)) {
        return jsonResponse(
          { error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
          { status: 403 }
        );
      }
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(origin, 'GET, OPTIONS'),
      });
    }

    if (method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, { status: 405 });
    }

    if (origin && !isOriginAllowed(origin, env)) {
      return jsonResponse(
        { error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403 }
      );
    }

    const headers = origin ? buildCorsHeaders(origin, 'GET, OPTIONS') : {};
    return jsonResponse({ ok: true, model: demoModel }, { status: 200, headers });
  }

  if (pathname !== '/chat/completions') {
    return jsonResponse({ error: 'Not found', code: 'NOT_FOUND' }, { status: 404 });
  }

  if (method === 'OPTIONS') {
    if (!isOriginAllowed(origin, env)) {
      return jsonResponse(
        { error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403 }
      );
    }
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(origin, 'POST, OPTIONS'),
    });
  }

  if (method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, { status: 405 });
  }

  if (!isOriginAllowed(origin, env)) {
    return jsonResponse(
      { error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403 }
    );
  }

  const corsHeaders = buildCorsHeaders(origin, 'POST, OPTIONS');
  const apiKey = typeof env?.OPENROUTER_API_KEY === 'string' ? env.OPENROUTER_API_KEY.trim() : '';
  if (!apiKey) {
    return jsonResponse(
      { error: 'Demo proxy not configured', code: 'DEMO_UNAVAILABLE' },
      { status: 503, headers: corsHeaders }
    );
  }

  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      return jsonResponse(
        { error: 'Invalid Content-Length header', code: 'INVALID_REQUEST' },
        { status: 400, headers: corsHeaders }
      );
    }
    const declaredLength = Number(trimmedLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > MAX_BODY_BYTES) {
      return jsonResponse(
        { error: 'Request body exceeds 48 KB limit', code: 'PAYLOAD_TOO_LARGE' },
        { status: 413, headers: corsHeaders }
      );
    }
  }

  let rawText;
  try {
    rawText = await readBoundedBodyText(request, MAX_BODY_BYTES);
  } catch (err) {
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      return jsonResponse(
        { error: 'Request body exceeds 48 KB limit', code: 'PAYLOAD_TOO_LARGE' },
        { status: 413, headers: corsHeaders }
      );
    }
    return jsonResponse(
      { error: 'Failed to read request body', code: 'INVALID_REQUEST' },
      { status: 400, headers: corsHeaders }
    );
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return jsonResponse(
      { error: 'Invalid JSON request body', code: 'INVALID_REQUEST' },
      { status: 400, headers: corsHeaders }
    );
  }

  let upstreamBody;
  try {
    upstreamBody = sanitizeDemoPayload(parsedBody, env);
  } catch (err) {
    return jsonResponse(
      { error: err.message || 'Invalid request payload', code: 'INVALID_REQUEST' },
      { status: 400, headers: corsHeaders }
    );
  }

  const quota = await consumeRateLimit(request, env, now());
  const quotaHeaders = {
    ...corsHeaders,
    'X-Demo-Remaining': String(quota.remaining),
    'X-Demo-Limit': String(quota.limit),
  };

  if (!quota.allowed) {
    return jsonResponse(
      {
        error:
          'Free demo limit reached for today. Connect OpenRouter or paste your own key to keep chatting!',
        code: 'DEMO_LIMIT_REACHED',
      },
      { status: 429, headers: quotaHeaders }
    );
  }

  let upstreamRes;
  try {
    upstreamRes = await fetchFn(OPENROUTER_COMPLETIONS_URL, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout ? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) : undefined,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': origin,
        'X-Title': 'Couch Fight (Demo)',
      },
      body: JSON.stringify(upstreamBody),
    });
  } catch (err) {
    const scrubbed = scrubSecrets(err?.message || String(err), [apiKey]).slice(0, 220);
    return jsonResponse(
      { error: `Demo upstream failed: ${scrubbed}`, code: 'UPSTREAM_ERROR' },
      { status: 502, headers: quotaHeaders }
    );
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    return jsonResponse(
      { error: 'Demo upstream redirect blocked for security reasons', code: 'UPSTREAM_ERROR' },
      { status: 502, headers: quotaHeaders }
    );
  }

  if (upstreamRes.status === 402) {
    return jsonResponse(
      {
        error:
          'The free demo budget is currently exhausted. Connect OpenRouter or use your own API key to continue!',
        code: 'DEMO_BUDGET_EXHAUSTED',
      },
      { status: 402, headers: quotaHeaders }
    );
  }

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text().catch(() => '');
    const scrubbed = scrubSecrets(errText, [apiKey]).slice(0, 220);
    const status = upstreamRes.status >= 400 && upstreamRes.status < 600 ? upstreamRes.status : 502;
    return jsonResponse(
      {
        error: `Demo upstream error (${upstreamRes.status}): ${scrubbed || 'Request failed'}`,
        code: 'UPSTREAM_ERROR',
      },
      { status, headers: quotaHeaders }
    );
  }

  const responseText = await upstreamRes.text();
  return new Response(responseText, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...quotaHeaders,
    },
  });
}

export default {
  fetch(request, env) {
    return handleDemoRequest(request, env);
  },
};
