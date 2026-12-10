import { RoomOrchestrator } from '../shared/orchestrator.js';
import { SUGGESTED_CHARACTERS } from '../shared/characters.js';
import { sanitizeSettingsPatch } from '../shared/validation.js';
import {
  generateBrowserCompletion,
  fetchOpenRouterModelsBrowser,
  fetchOllamaModelsBrowser,
} from './browserLlm.js';
import { completeOpenRouterAuthIfPresent } from './openrouterAuth.js';
import { loadBrowserSession, saveBrowserSession } from './browserSessionStorage.js';

const BROWSER_SETTINGS_KEY = 'couch-fight-browser-settings';
const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-haiku-5.5';
const SESSION_PERSIST_EVENTS = new Set([
  'message_added',
  'message_finalized',
  'characters_updated',
  'usage_updated',
  'chat_cleared',
]);

const PERSISTED_SETTING_KEYS = [
  'provider',
  'baseUrl',
  'model',
  'utilityModel',
  'apiKey',
  'biddingMode',
  'enablePromptCaching',
  'maxAutoTurns',
  'speakThreshold',
  'outrageInterrupts',
  'outrageThreshold',
  'outrageCooldownTurns',
  'streamCharsPerSec',
  'turnPauseMs',
];

function loadSavedBrowserSettings() {
  try {
    const raw = window.localStorage.getItem(BROWSER_SETTINGS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return sanitizeSettingsPatch(parsed);
  } catch {
    return null;
  }
}

function saveBrowserSettings(settings) {
  try {
    const toStore = {};
    for (const key of PERSISTED_SETTING_KEYS) {
      if (settings[key] !== undefined) {
        toStore[key] = settings[key];
      }
    }
    window.localStorage.setItem(BROWSER_SETTINGS_KEY, JSON.stringify(toStore));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

async function requestJson(url, options, fallbackMessage) {
  const res = await fetch(url, options);
  let data = null;
  let parseFailed = false;
  try {
    data = await res.json();
  } catch {
    parseFailed = true;
  }
  const isPlainObject = data !== null && typeof data === 'object' && !Array.isArray(data);
  if (!res.ok) {
    throw new Error((isPlainObject && data.error) || `${fallbackMessage} (${res.status})`);
  }
  if (parseFailed || !isPlainObject) {
    throw new Error(`${fallbackMessage} (invalid response)`);
  }
  if (data.ok === false) {
    throw new Error(data.error || `${fallbackMessage} (${res.status})`);
  }
  return data;
}

export function createTransport() {
  const demoProxyUrl = (import.meta.env.VITE_DEMO_PROXY_URL || '').trim();
  const staticModeForced = import.meta.env.VITE_STATIC_MODE === 'true';

  let mode = staticModeForced ? 'browser' : 'server';
  let demoQuota = null;
  let orchestrator = null;
  let orchestratorListener = null;
  let eventSource = null;
  let connected = false;

  async function probeServerState() {
    if (staticModeForced) return { available: false };
    try {
      const res = await fetch('/api/state');
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (res.status === 404 || res.status === 405 || !contentType.includes('application/json')) {
        return { available: false };
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        return { available: false };
      }
      const isPlainObject = data !== null && typeof data === 'object' && !Array.isArray(data);
      if (!res.ok) {
        return {
          available: true,
          error: (isPlainObject && data.error) || `Server returned ${res.status}`,
        };
      }
      if (!isPlainObject || !Array.isArray(data.characters)) {
        return { available: false };
      }
      return { available: true, data };
    } catch (err) {
      return {
        available: true,
        error: `Failed to connect to server: ${err?.message || String(err)}`,
      };
    }
  }

  function resolveInitialBrowserSettings(oauthKey, saved) {
    const sharedPrefs = {};
    if (saved) {
      for (const key of [
        'biddingMode',
        'enablePromptCaching',
        'maxAutoTurns',
        'speakThreshold',
        'outrageInterrupts',
        'outrageThreshold',
        'outrageCooldownTurns',
        'streamCharsPerSec',
        'turnPauseMs',
      ]) {
        if (saved[key] !== undefined) sharedPrefs[key] = saved[key];
      }
    }

    // 1. OAuth just completed -> switch to OpenRouter with default Haiku 5.5
    if (oauthKey) {
      return {
        ...sharedPrefs,
        provider: 'openrouter',
        baseUrl: DEFAULT_OPENROUTER_BASE_URL,
        model: DEFAULT_OPENROUTER_MODEL,
        apiKey: oauthKey,
      };
    }

    // 1b. Saved BYOK key (or explicitly saved keyless local provider) exists
    const hasSavedKey = Boolean(saved?.apiKey);
    const isSavedLocalKeyless =
      saved?.provider === 'ollama' || saved?.provider === 'openai-compatible';
    if (hasSavedKey || isSavedLocalKeyless) {
      const savedProvider =
        saved.provider === 'demo' && !demoProxyUrl ? 'openrouter' : saved.provider || 'openrouter';
      return {
        ...sharedPrefs,
        provider: savedProvider,
        baseUrl: saved.baseUrl || DEFAULT_OPENROUTER_BASE_URL,
        model: saved.model || DEFAULT_OPENROUTER_MODEL,
        apiKey: saved.apiKey || '',
      };
    }

    // 2. Demo proxy configured -> zero-key instant chat
    if (demoProxyUrl) {
      return {
        ...sharedPrefs,
        provider: 'demo',
        baseUrl: demoProxyUrl,
        model: 'demo',
        apiKey: '',
      };
    }

    // 3. Fallback -> OpenRouter ready for 1-click sign-in or pasted key
    return {
      ...sharedPrefs,
      provider: 'openrouter',
      baseUrl: DEFAULT_OPENROUTER_BASE_URL,
      model: DEFAULT_OPENROUTER_MODEL,
      apiKey: '',
    };
  }

  return {
    get mode() {
      return mode;
    },
    get demoProxyUrl() {
      return demoProxyUrl;
    },
    get demoQuota() {
      return demoQuota;
    },

    async connect(onEvent) {
      connected = true;

      let oauthResult = null;
      let oauthError = null;
      try {
        oauthResult = await completeOpenRouterAuthIfPresent();
      } catch (err) {
        oauthError = err?.message || 'OpenRouter sign-in failed.';
      }
      if (!connected) return null;

      const probe = await probeServerState();
      if (!connected) return null;

      if (probe.available) {
        mode = 'server';
        if (probe.error) {
          throw new Error(probe.error);
        }

        let initialData = probe.data;
        let oauthConnected = false;

        if (oauthResult?.key) {
          if (!connected) return null;
          try {
            const updated = await requestJson(
              '/api/settings',
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  provider: 'openrouter',
                  baseUrl: DEFAULT_OPENROUTER_BASE_URL,
                  model: DEFAULT_OPENROUTER_MODEL,
                  apiKey: oauthResult.key,
                }),
              },
              'Failed to apply OpenRouter sign-in key'
            );
            if (!connected) return null;
            if (updated?.settings) {
              initialData = { ...initialData, settings: updated.settings };
            }
            oauthConnected = true;
          } catch (err) {
            if (!connected) return null;
            oauthError = err?.message || 'Failed to save OpenRouter API key.';
          }
        }

        if (!connected) return null;

        eventSource = new EventSource('/api/events');
        eventSource.onmessage = (evt) => {
          try {
            const parsed = JSON.parse(evt.data);
            onEvent?.(parsed);
          } catch {
            // Ignore malformed SSE event
          }
        };
        eventSource.onerror = () => {
          if (connected && eventSource && eventSource.readyState === EventSource.CLOSED) {
            onEvent?.({
              type: 'error',
              payload: { message: 'Live connection to server closed.' },
            });
          }
        };

        return {
          mode,
          demoProxyUrl: '',
          demoQuota: null,
          snapshot: {
            characters: initialData.characters || [],
            messages: initialData.messages || [],
            activeStream: initialData.activeStream || null,
            status: initialData.status || { phase: 'idle' },
            paused: Boolean(initialData.paused),
            settings: initialData.settings || {},
            usage: initialData.usage || null,
            lastError: initialData.lastError || null,
          },
          suggestedCharacters: initialData.suggestedCharacters || SUGGESTED_CHARACTERS,
          ollamaModels: initialData.ollamaModels || [],
          openRouterModels: initialData.openRouterModels || [],
          oauthConnected,
          oauthError,
        };
      }

      if (!connected) return null;

      // Browser / Static mode: run RoomOrchestrator locally in the browser
      mode = 'browser';
      const saved = loadSavedBrowserSettings();
      const savedSession = loadBrowserSession();
      const initialSettings = resolveInitialBrowserSettings(oauthResult?.key || null, saved);
      const oauthConnected = Boolean(oauthResult?.key);

      if (oauthConnected) {
        saveBrowserSettings(initialSettings);
      }

      orchestrator = new RoomOrchestrator(initialSettings, {
        initialState: savedSession || undefined,
        completionFn: (args) =>
          generateBrowserCompletion({
            ...args,
            demoProxyUrl,
            onDemoQuota: (nextQuota) => {
              demoQuota = nextQuota;
              onEvent?.({ type: 'demo_quota', payload: nextQuota });
            },
          }),
      });

      orchestratorListener = (evt) => {
        if (SESSION_PERSIST_EVENTS.has(evt.type) && orchestrator) {
          saveBrowserSession({
            characters: orchestrator.characters,
            messages: orchestrator.messages,
            usage: orchestrator.usage,
          });
        }
        onEvent?.(evt);
      };
      orchestrator.on('event', orchestratorListener);

      return {
        mode,
        demoProxyUrl,
        demoQuota,
        snapshot: orchestrator.getSnapshot(),
        suggestedCharacters: SUGGESTED_CHARACTERS,
        ollamaModels: [],
        openRouterModels: [],
        oauthConnected,
        oauthError,
      };
    },

    disconnect() {
      connected = false;
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (orchestrator) {
        if (orchestratorListener) {
          orchestrator.off('event', orchestratorListener);
          orchestratorListener = null;
        }
        orchestrator.cancelActiveWork(null, { emitIdle: false });
        orchestrator = null;
      }
    },

    async sendMessage({ text, replyToId = null }) {
      if (mode === 'browser') {
        if (!orchestrator) throw new Error('Chat session is not ready');
        return orchestrator.handleUserMessage({ text, replyToId });
      }
      return requestJson(
        '/api/messages',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, replyToId }),
        },
        'Failed to send message'
      );
    },

    setTyping(typing) {
      if (mode === 'browser') {
        orchestrator?.setUserTyping(Boolean(typing));
        return;
      }
      fetch('/api/control/typing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ typing: Boolean(typing) }),
      }).catch(() => {});
    },

    async pause() {
      if (mode === 'browser') {
        orchestrator?.pause();
        return { ok: true, paused: true };
      }
      return requestJson('/api/control/pause', { method: 'POST' }, 'Failed to update pause state');
    },

    async resume() {
      if (mode === 'browser') {
        orchestrator?.resume();
        return { ok: true, paused: false };
      }
      return requestJson('/api/control/resume', { method: 'POST' }, 'Failed to update pause state');
    },

    async nudge() {
      if (mode === 'browser') {
        orchestrator?.nudge();
        return { ok: true };
      }
      return requestJson('/api/control/nudge', { method: 'POST' }, 'Failed to nudge conversation');
    },

    async clearChat() {
      if (mode === 'browser') {
        orchestrator?.clearChat();
        return { ok: true };
      }
      return requestJson('/api/control/clear', { method: 'POST' }, 'Failed to clear chat');
    },

    async addCharacter(payload) {
      if (mode === 'browser') {
        if (!orchestrator) throw new Error('Chat session is not ready');
        const character = orchestrator.addCharacter(payload);
        return { ok: true, character };
      }
      return requestJson(
        '/api/characters',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        'Failed to invite member'
      );
    },

    async toggleCharacter(id, enabled) {
      if (mode === 'browser') {
        if (!orchestrator) throw new Error('Chat session is not ready');
        const character = orchestrator.toggleCharacter(id, enabled);
        return { ok: true, character };
      }
      return requestJson(
        `/api/characters/${id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        },
        'Failed to update member'
      );
    },

    async removeCharacter(id) {
      if (mode === 'browser') {
        if (!orchestrator) throw new Error('Chat session is not ready');
        const character = orchestrator.removeCharacter(id);
        return { ok: true, character };
      }
      return requestJson(`/api/characters/${id}`, { method: 'DELETE' }, 'Failed to remove member');
    },

    async updateSettings(patch) {
      if (mode === 'browser') {
        if (!orchestrator) throw new Error('Chat session is not ready');
        const normalizedPatch = { ...patch };
        if (normalizedPatch.provider === 'demo' && demoProxyUrl) {
          normalizedPatch.baseUrl = demoProxyUrl;
          normalizedPatch.model = 'demo';
        }
        const updated = orchestrator.updateSettings(normalizedPatch);
        saveBrowserSettings(orchestrator.settings);
        return { ok: true, settings: updated };
      }
      return requestJson(
        '/api/settings',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        },
        'Failed to save settings'
      );
    },

    async refreshOllamaModels(baseUrl) {
      if (mode === 'browser') {
        const models = await fetchOllamaModelsBrowser(baseUrl);
        return { ok: true, models };
      }
      return requestJson(
        `/api/ollama/models?baseUrl=${encodeURIComponent(baseUrl)}`,
        undefined,
        'Failed to refresh Ollama models'
      );
    },

    async refreshOpenRouterModels(force = true) {
      if (mode === 'browser') {
        const models = await fetchOpenRouterModelsBrowser(force);
        return { ok: true, models };
      }
      const suffix = force ? '?refresh=1' : '';
      return requestJson(
        `/api/openrouter/models${suffix}`,
        undefined,
        'Failed to refresh OpenRouter models'
      );
    },
  };
}
