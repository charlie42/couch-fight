import dns from 'node:dns/promises';
import net from 'node:net';
import {
  ALLOWED_PROVIDERS,
  ALLOWED_BIDDING_MODES,
  MAX_MESSAGE_LENGTH,
  MAX_REPLY_ID_LENGTH,
  MAX_REPLY_TO_ID_LENGTH,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CHARACTER_SUBTITLE_LENGTH,
  MAX_CHARACTERS,
  MAX_MODEL_LENGTH,
  MAX_API_KEY_LENGTH,
  MAX_BASE_URL_LENGTH,
  validateHexColor,
  redactSecrets,
  parseClampedInt,
  sanitizeSettingsPatch as sharedSanitizeSettingsPatch,
} from '../shared/validation.js';

export {
  ALLOWED_PROVIDERS,
  ALLOWED_BIDDING_MODES,
  MAX_MESSAGE_LENGTH,
  MAX_REPLY_ID_LENGTH,
  MAX_REPLY_TO_ID_LENGTH,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CHARACTER_SUBTITLE_LENGTH,
  MAX_CHARACTERS,
  MAX_MODEL_LENGTH,
  MAX_API_KEY_LENGTH,
  MAX_BASE_URL_LENGTH,
  validateHexColor,
  redactSecrets,
  parseClampedInt,
};

export const SERVER_ALLOWED_PROVIDERS = new Set(
  Array.from(ALLOWED_PROVIDERS).filter((p) => p !== 'demo')
);

export const MAX_SSE_CLIENTS = 50;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function normalizeHostname(hostname) {
  const lower = String(hostname || '')
    .toLowerCase()
    .replace(/\.+$/, '');
  const unwrapped =
    lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unwrapped.split('%')[0];
}

export function isLoopbackHost(hostname) {
  const lower = String(hostname || '').toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  const normalized = normalizeHostname(lower);
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function extractHostHeaderHostname(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/?#@\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

function isBlockedIpv4Octets(a, b, c, d) {
  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 169.254.0.0/16 (IPv4 link-local & AWS/GCP/Azure metadata)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 (Alibaba Cloud metadata)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function parseIpv6Groups(ip) {
  let working = ip;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;

  const groups = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedIpv4FromGroups(hi, lo) {
  return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

export function isBlockedMetadataOrLinkLocalHost(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return true;

  // Cloud metadata hostnames
  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog'
  ) {
    return true;
  }

  // IPv4 checks
  const v4 = parseIpv4Octets(host);
  if (v4) {
    return isBlockedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  // IPv6 checks
  if (host.includes(':')) {
    const g = parseIpv6Groups(host);
    if (!g) return true;

    // Unspecified ::
    if (g.every((n) => n === 0)) return true;

    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true;

    // AWS IPv6 IMDS fd00:ec2::254
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true;
    }

    // IPv4-mapped ::ffff:a.b.c.d
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0xffff &&
      isBlockedIpv4FromGroups(g[6], g[7])
    ) {
      return true;
    }

    // IPv4-compatible ::a.b.c.d (exclude ::1 loopback)
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      (g[6] !== 0 || g[7] > 1) &&
      isBlockedIpv4FromGroups(g[6], g[7])
    ) {
      return true;
    }

    // NAT64 well-known prefix 64:ff9b::/96
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      isBlockedIpv4FromGroups(g[6], g[7])
    ) {
      return true;
    }

    // 6to4 prefix 2002::/16 (embeds IPv4 in groups 1..2)
    if (g[0] === 0x2002 && isBlockedIpv4FromGroups(g[1], g[2])) {
      return true;
    }
  }

  return false;
}

export function validateBaseUrl(rawUrl, { loopbackOnly = false } = {}) {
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

  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    throw new Error('Base URL host is not allowed (link-local, unspecified, or metadata endpoint)');
  }

  if (loopbackOnly && !isLoopbackHost(parsed.hostname)) {
    throw new Error('Base URL must point to localhost, 127.0.0.1, or [::1]');
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export async function assertSafeResolvedHost(urlStr, { lookup = dns.lookup } = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr));
  } catch {
    throw new Error('Invalid target URL');
  }

  const host = normalizeHostname(parsed.hostname);
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error('Target host is not allowed (link-local, unspecified, or metadata endpoint)');
  }

  // Literal IPs and localhost do not require DNS resolution checks
  if (net.isIP(host) !== 0 || host === 'localhost') {
    return;
  }

  const records = await lookup(host, { all: true, verbatim: true });
  for (const record of records || []) {
    if (record?.address && isBlockedMetadataOrLinkLocalHost(record.address)) {
      throw new Error(
        'Target host resolves to a disallowed address (link-local, unspecified, or metadata endpoint)'
      );
    }
  }
}

export function isAllowedOrigin(originOrReferer, { loopbackOnly = true, expectedHost = null } = {}) {
  if (typeof originOrReferer !== 'string' || !originOrReferer.trim()) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(originOrReferer);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (loopbackOnly) {
    return isLoopbackHost(parsed.hostname);
  }
  if (typeof expectedHost !== 'string' || !expectedHost.trim() || /[\s/?#@\\]/.test(expectedHost)) {
    return false;
  }
  try {
    const expected = new URL(`${parsed.protocol}//${expectedHost.trim()}`);
    return parsed.host.toLowerCase() === expected.host.toLowerCase();
  } catch {
    return false;
  }
}

export function sanitizeSettingsPatch(patch, options = {}) {
  const validateUrlFn =
    typeof options === 'function'
      ? options
      : typeof options?.validateUrlFn === 'function'
      ? options.validateUrlFn
      : (url) => validateBaseUrl(url, { loopbackOnly: false });

  const allowedProviders =
    options && typeof options === 'object' && options.allowedProviders instanceof Set
      ? options.allowedProviders
      : SERVER_ALLOWED_PROVIDERS;

  return sharedSanitizeSettingsPatch(patch, {
    ...(typeof options === 'object' && options !== null ? options : {}),
    validateUrlFn,
    allowedProviders,
  });
}
