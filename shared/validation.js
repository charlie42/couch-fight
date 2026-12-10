export const ALLOWED_PROVIDERS = new Set([
  'demo',
  'ollama',
  'openrouter',
  'openai',
  'anthropic',
  'gemini',
  'groq',
  'openai-compatible',
]);

export const ALLOWED_BIDDING_MODES = new Set(['auto', 'individual', 'batch']);

export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_REPLY_ID_LENGTH = 64;
export const MAX_REPLY_TO_ID_LENGTH = MAX_REPLY_ID_LENGTH;
export const MAX_CHARACTER_NAME_LENGTH = 60;
export const MAX_CHARACTER_SUBTITLE_LENGTH = 80;
export const MAX_CHARACTERS = 16;
export const MAX_MODEL_LENGTH = 160;
export const MAX_API_KEY_LENGTH = 512;
export const MAX_BASE_URL_LENGTH = 512;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function validateHexColor(color) {
  if (typeof color !== 'string' || !HEX_COLOR_RE.test(color)) {
    throw new Error('Color must be a valid 6-digit hex code (e.g. #8b5cf6)');
  }
  return color;
}

export function redactSecrets(text, knownSecrets = []) {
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

export function parseClampedInt(value, { name, min, max }) {
  const validType =
    typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  if (!validType) {
    throw new Error(`${name} must be a valid number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`${name} must be a finite number`);
  }
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function validateSimpleBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new Error('Base URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Base URL is required');
  }
  if (trimmed.length > MAX_BASE_URL_LENGTH) {
    throw new Error(`Base URL exceeds maximum length of ${MAX_BASE_URL_LENGTH} characters`);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Base URL must be a valid http:// or https:// URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not contain embedded credentials');
  }

  if (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Base URL must not contain query parameters or fragments');
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function sanitizeSettingsPatch(patch, options = {}) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Settings payload must be a JSON object');
  }

  const validateUrlFn =
    typeof options === 'function'
      ? options
      : typeof options?.validateUrlFn === 'function'
      ? options.validateUrlFn
      : validateSimpleBaseUrl;

  const allowedProviders =
    options && typeof options === 'object' && options.allowedProviders instanceof Set
      ? options.allowedProviders
      : ALLOWED_PROVIDERS;

  const sanitized = {};

  if (patch.provider !== undefined) {
    if (typeof patch.provider !== 'string' || !allowedProviders.has(patch.provider)) {
      throw new Error(
        `Invalid provider. Must be one of: ${Array.from(allowedProviders).join(', ')}`
      );
    }
    sanitized.provider = patch.provider;
  }

  if (patch.baseUrl !== undefined) {
    sanitized.baseUrl = validateUrlFn(patch.baseUrl);
  }

  if (patch.biddingMode !== undefined) {
    if (typeof patch.biddingMode !== 'string' || !ALLOWED_BIDDING_MODES.has(patch.biddingMode)) {
      throw new Error('Invalid biddingMode. Must be one of: auto, individual, batch');
    }
    sanitized.biddingMode = patch.biddingMode;
  }

  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string') {
      throw new Error('Model must be a string');
    }
    const cleanModel = patch.model.trim();
    if (!cleanModel) {
      throw new Error('Model must be a non-empty string');
    }
    if (cleanModel.length > MAX_MODEL_LENGTH) {
      throw new Error(`Model exceeds maximum length of ${MAX_MODEL_LENGTH} characters`);
    }
    if (/[\r\n\0]/.test(cleanModel)) {
      throw new Error('Model contains invalid control characters');
    }
    sanitized.model = cleanModel;
  }

  if (patch.utilityModel !== undefined) {
    if (typeof patch.utilityModel !== 'string') {
      throw new Error('Utility model must be a string');
    }
    const cleanUtil = patch.utilityModel.trim();
    if (cleanUtil.length > MAX_MODEL_LENGTH) {
      throw new Error(`Utility model exceeds maximum length of ${MAX_MODEL_LENGTH} characters`);
    }
    if (/[\r\n\0]/.test(cleanUtil)) {
      throw new Error('Utility model contains invalid control characters');
    }
    sanitized.utilityModel = cleanUtil;
  }

  if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string') {
      throw new Error('API key must be a string');
    }
    if (patch.apiKey !== '') {
      if (patch.apiKey.length > MAX_API_KEY_LENGTH) {
        throw new Error(`API key exceeds maximum length of ${MAX_API_KEY_LENGTH} characters`);
      }
      if (/[\r\n\0]/.test(patch.apiKey)) {
        throw new Error('API key contains invalid control characters');
      }
      sanitized.apiKey = patch.apiKey;
    }
  }

  if (patch.clearApiKey !== undefined) {
    sanitized.clearApiKey = Boolean(patch.clearApiKey);
  }

  if (patch.enablePromptCaching !== undefined) {
    sanitized.enablePromptCaching = Boolean(patch.enablePromptCaching);
  }

  if (patch.outrageInterrupts !== undefined) {
    sanitized.outrageInterrupts = Boolean(patch.outrageInterrupts);
  }

  const numericBounds = {
    maxAutoTurns: { min: 1, max: 12 },
    speakThreshold: { min: 0, max: 10 },
    outrageThreshold: { min: 6, max: 10 },
    outrageCooldownTurns: { min: 0, max: 10 },
    streamCharsPerSec: { min: 5, max: 120 },
    turnPauseMs: { min: 0, max: 10000 },
  };

  for (const [key, bounds] of Object.entries(numericBounds)) {
    if (patch[key] !== undefined) {
      sanitized[key] = parseClampedInt(patch[key], { name: key, ...bounds });
    }
  }

  return sanitized;
}
