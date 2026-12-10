import { redactSecrets } from '../shared/validation.js';

const PKCE_VERIFIER_STORAGE_KEY = 'couch-fight-or-pkce-verifier';
const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
const OPENROUTER_AUTH_KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';

// Memoizes the in-flight/settled PKCE callback exchange across React.StrictMode double-mounts
// (Mount 1 strips ?code= from the URL bar, so Mount 2 awaits this same promise).
let pendingAuthPromise = null;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Base64Url(value) {
  const encoded = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return toBase64Url(new Uint8Array(digest));
}

function stripAuthParamsFromUrl() {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('code');
    url.searchParams.delete('error');
    url.searchParams.delete('error_description');
    const cleanUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, '', cleanUrl);
  } catch {
    // Ignore history replace errors in restricted environments
  }
}

export async function startOpenRouterAuth() {
  if (
    typeof window === 'undefined' ||
    !globalThis.crypto?.getRandomValues ||
    !globalThis.crypto?.subtle?.digest
  ) {
    throw new Error('OpenRouter OAuth requires Web Crypto support in a secure browser context.');
  }

  pendingAuthPromise = null;

  const randomBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(randomBytes);
  const codeVerifier = toBase64Url(randomBytes);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  try {
    window.sessionStorage.setItem(PKCE_VERIFIER_STORAGE_KEY, codeVerifier);
  } catch {
    throw new Error('Unable to access sessionStorage for OpenRouter sign-in.');
  }

  const callbackUrl = window.location.origin + window.location.pathname;
  const authUrl =
    `${OPENROUTER_AUTH_URL}?callback_url=${encodeURIComponent(callbackUrl)}` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}` +
    '&code_challenge_method=S256';

  window.location.assign(authUrl);
}

export function completeOpenRouterAuthIfPresent() {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (pendingAuthPromise) return pendingAuthPromise;

  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const authError = params.get('error');
  const authErrorDesc = params.get('error_description');

  if (!code && !authError) {
    return Promise.resolve(null);
  }

  // Immediately strip auth query params from the URL bar while preserving other params & hash
  stripAuthParamsFromUrl();

  let codeVerifier = null;
  try {
    codeVerifier = window.sessionStorage.getItem(PKCE_VERIFIER_STORAGE_KEY);
    window.sessionStorage.removeItem(PKCE_VERIFIER_STORAGE_KEY);
  } catch {
    codeVerifier = null;
  }

  if (authError && !code) {
    const cleanMsg =
      authError === 'access_denied'
        ? 'OpenRouter sign-in was cancelled.'
        : redactSecrets(
            `OpenRouter sign-in failed: ${authErrorDesc || authError}`,
            codeVerifier ? [codeVerifier] : []
          );
    pendingAuthPromise = Promise.reject(new Error(cleanMsg));
    // Prevent unhandled rejection warning if caller catches asynchronously
    pendingAuthPromise.catch(() => {});
    return pendingAuthPromise;
  }

  const knownSecrets = [code, codeVerifier].filter(Boolean);

  pendingAuthPromise = (async () => {
    if (!codeVerifier) {
      throw new Error('OpenRouter sign-in session expired - please try again.');
    }

    let res;
    try {
      res = await fetch(OPENROUTER_AUTH_KEYS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: codeVerifier,
          code_challenge_method: 'S256',
        }),
      });
    } catch (err) {
      throw new Error(
        redactSecrets(
          `OpenRouter sign-in network error: ${err?.message || String(err)}`,
          knownSecrets
        )
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(
          `OpenRouter sign-in failed (${res.status}): ${
            errText.slice(0, 180) || 'Unable to exchange authorization code'
          }`,
          knownSecrets
        )
      );
    }

    const data = await res.json().catch(() => null);
    const key = typeof data?.key === 'string' ? data.key.trim() : '';
    if (!key) {
      throw new Error('OpenRouter sign-in did not return an API key.');
    }

    return { key };
  })();

  pendingAuthPromise.catch(() => {});
  return pendingAuthPromise;
}
