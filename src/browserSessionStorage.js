import { DEFAULT_CHARACTERS, makeInitials } from '../shared/characters.js';
import {
  MAX_CHARACTERS,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CHARACTER_SUBTITLE_LENGTH,
  MAX_REPLY_ID_LENGTH,
  validateHexColor,
} from '../shared/validation.js';

export const BROWSER_SESSION_KEY = 'couch-fight-browser-session';
export const MAX_PERSISTED_MESSAGES = 200;

const SESSION_VERSION = 1;
const MAX_STORED_TEXT_LENGTH = 8000;
const ALLOWED_ROLES = new Set(['user', 'assistant', 'system']);
const ALLOWED_INTERRUPT_KINDS = new Set(['user', 'outrage']);
const CONTROL_CHAR_RE = /[\r\n\0]/;
const SAFE_CHAR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/i;

function isSafeCharacterId(id) {
  return (
    typeof id === 'string' &&
    SAFE_CHAR_ID_RE.test(id) &&
    id !== '__proto__' &&
    !(id in Object.prototype)
  );
}

function getDefaultStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function safeHexColor(color, fallback = null) {
  try {
    return validateHexColor(color);
  } catch {
    return fallback;
  }
}

function cleanShortString(val, maxLen) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeCharacter(raw, seenIds) {
  if (!isPlainObject(raw)) return null;
  const id = cleanShortString(raw.id, 80);
  const name = cleanShortString(raw.name, MAX_CHARACTER_NAME_LENGTH);
  if (!id || !isSafeCharacterId(id) || !name || seenIds.has(id)) return null;

  const subtitle =
    cleanShortString(raw.subtitle, MAX_CHARACTER_SUBTITLE_LENGTH) || 'Guest Thinker';
  const color = safeHexColor(raw.color, '#8b5cf6');
  const initials = cleanShortString(raw.initials, 4) || makeInitials(name);

  seenIds.add(id);
  return {
    id,
    name,
    subtitle,
    color,
    initials,
    enabled: raw.enabled !== false,
  };
}

function sanitizeInterruptedBy(raw) {
  if (!isPlainObject(raw)) return null;
  const id = cleanShortString(raw.id, 80);
  const name = cleanShortString(raw.name, MAX_CHARACTER_NAME_LENGTH);
  const kind = ALLOWED_INTERRUPT_KINDS.has(raw.kind) ? raw.kind : null;
  if (!id || !name || !kind) return null;

  const result = { id, name, kind };
  if (typeof raw.score === 'number' && Number.isFinite(raw.score)) {
    result.score = raw.score;
  }
  return result;
}

function sanitizeMessage(raw, seenIds) {
  if (!isPlainObject(raw)) return null;
  if (raw.streaming === true) return null;

  const id = cleanShortString(raw.id, MAX_REPLY_ID_LENGTH);
  const role = ALLOWED_ROLES.has(raw.role) ? raw.role : null;
  const authorId = cleanShortString(raw.authorId, 80);
  const authorName = cleanShortString(raw.authorName, MAX_CHARACTER_NAME_LENGTH);
  if (!id || !role || !authorId || !authorName || seenIds.has(id)) return null;

  if (typeof raw.text !== 'string') return null;
  const text = raw.text.replace(/\0/g, '').slice(0, MAX_STORED_TEXT_LENGTH);
  if (!text.trim()) return null;

  const timestamp =
    typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : Date.now();

  seenIds.add(id);
  const msg = {
    id,
    role,
    authorId,
    authorName,
    text,
    timestamp,
  };

  if (role === 'assistant') {
    msg.streaming = false;
    const subtitle = cleanShortString(raw.authorSubtitle, MAX_CHARACTER_SUBTITLE_LENGTH);
    if (subtitle) msg.authorSubtitle = subtitle;
    const color = safeHexColor(raw.authorColor);
    if (color) msg.authorColor = color;
    const initials = cleanShortString(raw.authorInitials, 4);
    if (initials) msg.authorInitials = initials;
    if (raw.isOutrageInterjection === true) msg.isOutrageInterjection = true;
    const interruptedBy = sanitizeInterruptedBy(raw.interruptedBy);
    if (interruptedBy) msg.interruptedBy = interruptedBy;
  }

  if (role === 'user') {
    const interruptedSpeaker = cleanShortString(raw.interruptedSpeaker, MAX_CHARACTER_NAME_LENGTH);
    if (interruptedSpeaker) msg.interruptedSpeaker = interruptedSpeaker;
  }

  if (role !== 'system') {
    const replyToId = cleanShortString(raw.replyToId, MAX_REPLY_ID_LENGTH);
    msg.replyToId = replyToId || null;
  }

  return msg;
}

function nonNegativeNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

function sanitizeUsage(raw) {
  if (!isPlainObject(raw)) {
    return {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    };
  }
  return {
    calls: Math.floor(nonNegativeNumber(raw.calls)),
    promptTokens: Math.floor(nonNegativeNumber(raw.promptTokens)),
    completionTokens: Math.floor(nonNegativeNumber(raw.completionTokens)),
    cachedTokens: Math.floor(nonNegativeNumber(raw.cachedTokens)),
    costUsd: nonNegativeNumber(raw.costUsd),
  };
}

function areDefaultCharacters(characters) {
  if (!Array.isArray(characters) || characters.length !== DEFAULT_CHARACTERS.length) {
    return false;
  }
  return DEFAULT_CHARACTERS.every((def, idx) => {
    const curr = characters[idx];
    return (
      curr &&
      curr.id === def.id &&
      curr.name === def.name &&
      curr.subtitle === def.subtitle &&
      curr.color === def.color &&
      curr.initials === def.initials &&
      curr.enabled === def.enabled
    );
  });
}

function buildPayload({ characters, messages, usage }, maxMessages) {
  const seenCharIds = new Set();
  const cleanCharacters = Array.isArray(characters)
    ? characters
        .slice(0, MAX_CHARACTERS)
        .map((c) => sanitizeCharacter(c, seenCharIds))
        .filter(Boolean)
    : DEFAULT_CHARACTERS.map((c) => ({ ...c }));

  const seenMsgIds = new Set();
  const recentMessages = Array.isArray(messages) ? messages.slice(-maxMessages) : [];
  const cleanMessages = recentMessages
    .map((m) => sanitizeMessage(m, seenMsgIds))
    .filter(Boolean);

  return {
    version: SESSION_VERSION,
    characters: cleanCharacters,
    messages: cleanMessages,
    usage: sanitizeUsage(usage),
  };
}

export function loadBrowserSession(storage = getDefaultStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BROWSER_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.version !== SESSION_VERSION) return null;

    let characters;
    if (Array.isArray(parsed.characters)) {
      const seenCharIds = new Set();
      const validChars = parsed.characters
        .slice(0, MAX_CHARACTERS)
        .map((c) => sanitizeCharacter(c, seenCharIds))
        .filter(Boolean);
      if (parsed.characters.length === 0 || validChars.length > 0) {
        characters = validChars;
      }
    }

    const seenMsgIds = new Set();
    const rawMessages = Array.isArray(parsed.messages)
      ? parsed.messages.slice(-MAX_PERSISTED_MESSAGES)
      : [];
    const messages = rawMessages.map((m) => sanitizeMessage(m, seenMsgIds)).filter(Boolean);

    return {
      characters,
      messages,
      usage: sanitizeUsage(parsed.usage),
    };
  } catch {
    return null;
  }
}

export function saveBrowserSession(session, storage = getDefaultStorage()) {
  if (!storage || !isPlainObject(session)) return false;

  const payload = buildPayload(session, MAX_PERSISTED_MESSAGES);
  if (
    payload.messages.length === 0 &&
    payload.usage.calls === 0 &&
    areDefaultCharacters(payload.characters)
  ) {
    return clearBrowserSession(storage);
  }

  const caps = [MAX_PERSISTED_MESSAGES, 60, 20, 5];
  let prevCount = Infinity;
  for (const cap of caps) {
    const candidate =
      cap === MAX_PERSISTED_MESSAGES
        ? payload
        : { ...payload, messages: payload.messages.slice(-cap) };
    if (candidate.messages.length >= prevCount) continue;
    prevCount = candidate.messages.length;
    try {
      storage.setItem(BROWSER_SESSION_KEY, JSON.stringify(candidate));
      return true;
    } catch {
      // Retry with fewer messages if storage quota is tight
    }
  }

  // If clearing messages failed under tight quota, wipe the key so old chats never come back
  if (payload.messages.length === 0) {
    clearBrowserSession(storage);
  }
  return false;
}

export function clearBrowserSession(storage = getDefaultStorage()) {
  if (!storage) return false;
  try {
    storage.removeItem(BROWSER_SESSION_KEY);
    return true;
  } catch {
    return false;
  }
}
