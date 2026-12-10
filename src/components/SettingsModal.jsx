import React, { useMemo, useRef, useState } from 'react';
import { X, RefreshCw, KeyRound, Trash2 } from 'lucide-react';
import { startOpenRouterAuth } from '../openrouterAuth.js';

function clampInt(val, min, max, fallback) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export const RECOMMENDED_OPENROUTER_IDS = [
  'anthropic/claude-haiku-5.5',
  'anthropic/claude-sonnet-5.5',
  'anthropic/claude-opus-5.5',
  'deepseek/deepseek-v4.1-flash',
  'google/gemini-3.1-flash-lite',
  'google/gemini-3.8-flash',
  'google/gemini-4-neon',
  'openai/gpt-6-luna',
  'openai/gpt-6.2-sol',
  'x-ai/grok-4.7',
];

export const PROVIDER_DEFAULTS = {
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-haiku-5.5',
    needsKey: true,
    models: RECOMMENDED_OPENROUTER_IDS.map((id) => ({ id, label: id })),
  },
  ollama: {
    label: 'Ollama (Local, Free)',
    baseUrl: 'http://127.0.0.1:11434',
    defaultModel: 'llama3.2',
    needsKey: false,
    models: [],
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    needsKey: true,
    models: [
      { id: 'gpt-4o-mini', label: 'gpt-4o-mini' },
      { id: 'gpt-4o', label: 'gpt-4o' },
      { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
      { id: 'gpt-4.1', label: 'gpt-4.1' },
    ],
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-3-5-haiku-latest',
    needsKey: true,
    models: [
      { id: 'claude-3-5-haiku-latest', label: 'claude-3-5-haiku-latest' },
      { id: 'claude-3-5-sonnet-latest', label: 'claude-3-5-sonnet-latest' },
      { id: 'claude-sonnet-4-20250514', label: 'claude-sonnet-4-20250514' },
    ],
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true,
    models: [
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash' },
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro' },
    ],
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    needsKey: true,
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'llama-3.3-70b-versatile' },
      { id: 'llama-3.1-8b-instant', label: 'llama-3.1-8b-instant' },
      { id: 'qwen-qwq-32b', label: 'qwen-qwq-32b' },
    ],
  },
  'openai-compatible': {
    label: 'Custom OpenAI-Compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    needsKey: false,
    models: [],
  },
};

export function formatOpenRouterLabel(m) {
  const price =
    m.promptPerM > 0 || m.completionPerM > 0
      ? ` ($${m.promptPerM.toFixed(2)}/$${m.completionPerM.toFixed(2)})`
      : '';
  return `${m.id}${price}`;
}

export default function SettingsModal({
  settings,
  mode = 'server',
  demoProxyUrl = '',
  ollamaModels,
  openRouterModels,
  onRefreshOllama,
  onRefreshOpenRouter,
  onSave,
  onClose,
}) {
  const [provider, setProvider] = useState(settings.provider || 'openrouter');
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl || 'https://openrouter.ai/api/v1');
  const [model, setModel] = useState(settings.model || '');
  const [customMode, setCustomMode] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [biddingMode, setBiddingMode] = useState(settings.biddingMode || 'auto');
  const [utilityModel, setUtilityModel] = useState(settings.utilityModel ?? '');
  const [outrageInterrupts, setOutrageInterrupts] = useState(Boolean(settings.outrageInterrupts));
  const [outrageThreshold, setOutrageThreshold] = useState(settings.outrageThreshold ?? 9);
  const [maxAutoTurns, setMaxAutoTurns] = useState(settings.maxAutoTurns ?? 3);
  const [streamCharsPerSec, setStreamCharsPerSec] = useState(settings.streamCharsPerSec ?? 15);
  const [saving, setSaving] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const backdropMouseDownRef = useRef(false);

  const isDemoProvider = provider === 'demo';
  const info =
    isDemoProvider
      ? {
          label: 'Free Demo (No Key Needed)',
          baseUrl: demoProxyUrl,
          defaultModel: 'demo',
          needsKey: false,
          models: [],
        }
      : PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.openrouter;

  const providerOptions = useMemo(() => {
    const entries = Object.entries(PROVIDER_DEFAULTS);
    if (demoProxyUrl) {
      return [['demo', { label: 'Free Demo (No Key Needed)' }], ...entries];
    }
    return entries;
  }, [demoProxyUrl]);

  const { recommendedOpenRouter, filteredOpenRouter } = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const byId = new Map((openRouterModels || []).map((m) => [m.id, m]));

    const rec = RECOMMENDED_OPENROUTER_IDS.map((id) => {
      const live = byId.get(id);
      return live
        ? { id: live.id, label: formatOpenRouterLabel(live) }
        : { id, label: id };
    }).filter((m) => !q || m.label.toLowerCase().includes(q));

    const recSet = new Set(RECOMMENDED_OPENROUTER_IDS);
    const all = (openRouterModels || [])
      .filter((m) => !recSet.has(m.id))
      .filter(
        (m) => !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q)
      )
      .map((m) => ({ id: m.id, label: formatOpenRouterLabel(m) }));

    return { recommendedOpenRouter: rec, filteredOpenRouter: all };
  }, [openRouterModels, modelFilter]);

  const staticOptions = useMemo(() => {
    if (provider === 'ollama') {
      return (ollamaModels || []).map((id) => ({ id, label: id }));
    }
    return info.models || [];
  }, [provider, ollamaModels, info.models]);

  const hasModelInDropdown = useMemo(() => {
    if (provider === 'openrouter') {
      return (
        recommendedOpenRouter.some((m) => m.id === model) ||
        filteredOpenRouter.some((m) => m.id === model)
      );
    }
    return staticOptions.some((m) => m.id === model);
  }, [provider, recommendedOpenRouter, filteredOpenRouter, staticOptions, model]);

  function handleProviderChange(nextProvider) {
    setProvider(nextProvider);
    setCustomMode(false);
    setModelFilter('');
    if (nextProvider === 'demo') {
      setBaseUrl(demoProxyUrl);
      setModel('demo');
      return;
    }
    const nextInfo = PROVIDER_DEFAULTS[nextProvider];
    if (nextInfo) {
      setBaseUrl(nextInfo.baseUrl);
      if (nextProvider === 'ollama' && ollamaModels.length > 0) {
        setModel(ollamaModels[0]);
      } else {
        setModel(nextInfo.defaultModel);
      }
    }
  }

  async function handleClearKey() {
    setClearingKey(true);
    setError(null);
    try {
      await onSave({ clearApiKey: true });
      setApiKey('');
    } catch (err) {
      setError(err?.message || 'Failed to clear API key');
    } finally {
      setClearingKey(false);
    }
  }

  async function handleOpenRouterSignIn() {
    setSigningIn(true);
    setError(null);
    try {
      await startOpenRouterAuth();
    } catch (err) {
      setSigningIn(false);
      setError(err?.message || 'Failed to start OpenRouter sign-in');
    }
  }

  async function handleRefresh(fn) {
    setRefreshing(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err?.message || 'Failed to refresh models');
    } finally {
      setRefreshing(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload = {
        provider,
        biddingMode,
        utilityModel,
        outrageInterrupts,
        outrageThreshold: clampInt(outrageThreshold, 6, 10, settings.outrageThreshold ?? 9),
        maxAutoTurns: clampInt(maxAutoTurns, 1, 12, settings.maxAutoTurns ?? 3),
        streamCharsPerSec: clampInt(streamCharsPerSec, 5, 120, settings.streamCharsPerSec ?? 15),
      };
      if (provider === 'demo') {
        payload.baseUrl = demoProxyUrl;
        payload.model = 'demo';
      } else {
        payload.baseUrl = baseUrl.trim();
        payload.model = model.trim();
        if (apiKey.trim()) {
          payload.apiKey = apiKey.trim();
        }
      }
      await onSave(payload);
      onClose();
    } catch (err) {
      setError(err?.message || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  }

  const showDropdown =
    !customMode &&
    provider !== 'openai-compatible' &&
    (provider === 'openrouter' || staticOptions.length > 0);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && backdropMouseDownRef.current) {
          onClose();
        }
        backdropMouseDownRef.current = false;
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h3 id="settings-modal-title">Room &amp; Model Settings</h3>
          <button
            type="button"
            className="tg-icon-btn small"
            onClick={onClose}
            aria-label="Close settings"
          >
            <X size={16} />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="modal-error" role="alert">{error}</div>}
          <div className="modal-section-title">Provider &amp; Model</div>

          <div className="field">
            <label>LLM Provider</label>
            <select value={provider} onChange={(e) => handleProviderChange(e.target.value)}>
              {providerOptions.map(([key, item]) => (
                <option key={key} value={key}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

          {isDemoProvider ? (
            <div className="tg-demo-info-card">
              <div className="tg-demo-info-text">
                Using the shared <strong>Free Demo</strong> proxy (daily turn limit applies). Sign
                in with OpenRouter to unlock all models &amp; unlimited turns.
              </div>
              <button
                type="button"
                className="tg-oauth-btn"
                disabled={signingIn}
                onClick={handleOpenRouterSignIn}
              >
                <KeyRound size={14} />
                {signingIn ? 'Redirecting...' : 'Sign in with OpenRouter'}
              </button>
            </div>
          ) : (
            <>
              <div className="field">
                <div className="field-label-row">
                  <label>Model</label>
                  <div className="field-label-actions">
                    {provider === 'openrouter' && (
                      <button
                        type="button"
                        className="tg-inline-btn"
                        disabled={refreshing}
                        onClick={() => handleRefresh(onRefreshOpenRouter)}
                      >
                        <RefreshCw size={11} /> {refreshing ? 'Refreshing...' : 'Refresh list'}
                      </button>
                    )}
                    {provider === 'ollama' && (
                      <button
                        type="button"
                        className="tg-inline-btn"
                        disabled={refreshing}
                        onClick={() => handleRefresh(() => onRefreshOllama(baseUrl))}
                      >
                        <RefreshCw size={11} /> {refreshing ? 'Refreshing...' : 'Refresh Ollama'}
                      </button>
                    )}
                    {provider !== 'openai-compatible' && (
                      <button
                        type="button"
                        className="tg-inline-btn"
                        onClick={() => setCustomMode((v) => !v)}
                      >
                        {customMode ? 'Use dropdown' : 'Custom ID'}
                      </button>
                    )}
                  </div>
                </div>

                {showDropdown ? (
                  <>
                    {provider === 'openrouter' && (openRouterModels || []).length > 20 && (
                      <input
                        type="text"
                        value={modelFilter}
                        onChange={(e) => setModelFilter(e.target.value)}
                        placeholder="Filter OpenRouter models (e.g. sonnet, gemini, deepseek, grok)..."
                        style={{ marginBottom: 7 }}
                      />
                    )}
                    <select
                      value={model}
                      onChange={(e) => {
                        if (e.target.value === '__custom__') {
                          setCustomMode(true);
                        } else {
                          setModel(e.target.value);
                        }
                      }}
                    >
                      {!hasModelInDropdown && model && (
                        <option value={model}>{model} (current)</option>
                      )}

                      {provider === 'openrouter' ? (
                        <>
                          {recommendedOpenRouter.length > 0 && (
                            <optgroup label="Recommended ($in/$out per 1M)">
                              {recommendedOpenRouter.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {filteredOpenRouter.length > 0 && (
                            <optgroup label={`All OpenRouter Models (${filteredOpenRouter.length})`}>
                              {filteredOpenRouter.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </>
                      ) : (
                        staticOptions.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))
                      )}
                      <option value="__custom__">Custom model ID...</option>
                    </select>
                  </>
                ) : (
                  <input
                    type="text"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={info.defaultModel}
                  />
                )}
              </div>

              <div className="field">
                <label>Base URL</label>
                <input type="text" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
              </div>

              {info.needsKey || provider === 'openai-compatible' ? (
                <div className="field">
                  <div className="field-label-row">
                    <label>
                      API Key{' '}
                      {settings.hasApiKey && provider === settings.provider
                        ? mode === 'browser'
                          ? '(saved in browser - leave blank to keep)'
                          : '(saved on server - leave blank to keep)'
                        : ''}
                    </label>
                    {settings.hasApiKey && provider === settings.provider && (
                      <button
                        type="button"
                        className="tg-inline-btn danger"
                        disabled={clearingKey}
                        onClick={handleClearKey}
                      >
                        <Trash2 size={11} /> {clearingKey ? 'Clearing...' : 'Clear key'}
                      </button>
                    )}
                  </div>
                  <div className={provider === 'openrouter' ? 'tg-apikey-row' : ''}>
                    <input
                      type="password"
                      autoComplete="off"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={
                        settings.hasApiKey && provider === settings.provider
                          ? '••••••••••••'
                          : 'Paste API key...'
                      }
                    />
                    {provider === 'openrouter' && (
                      <button
                        type="button"
                        className="tg-oauth-btn"
                        disabled={signingIn}
                        onClick={handleOpenRouterSignIn}
                        title="Connect your OpenRouter account via OAuth PKCE"
                      >
                        <KeyRound size={14} />
                        {signingIn ? 'Redirecting...' : 'Sign in with OpenRouter'}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}

          <div className="modal-divider" />
          <div className="modal-section-title">Debate &amp; Interruption Dynamics</div>

          <div className="field">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={outrageInterrupts}
                onChange={(e) => setOutrageInterrupts(e.target.checked)}
              />
              <span>Allow outraged psychologists to interrupt each other mid-sentence</span>
            </label>
          </div>

          <div className="field-row">
            <div className="field">
              <label>Outrage Threshold (6–10)</label>
              <input
                type="number"
                min={6}
                max={10}
                required={outrageInterrupts}
                value={outrageThreshold}
                onChange={(e) => setOutrageThreshold(e.target.value)}
                disabled={!outrageInterrupts}
              />
              <div className="field-hint">Higher = rarer, more dramatic mid-sentence cutoffs.</div>
            </div>

            <div className="field">
              <label>Max Bot Turns Per Prompt</label>
              <input
                type="number"
                min={1}
                max={12}
                required
                value={maxAutoTurns}
                onChange={(e) => setMaxAutoTurns(e.target.value)}
              />
              <div className="field-hint">Caps auto-arguing until you reply or click Keep Arguing.</div>
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label>Turn Bidding Mode</label>
              <select value={biddingMode} onChange={(e) => setBiddingMode(e.target.value)}>
                <option value="auto">Auto (Batch - fast &amp; 3× cheaper)</option>
                <option value="batch">Batch (Single fast scoring pass)</option>
                <option value="individual">Individual (Every character self-bids)</option>
              </select>
            </div>

            <div className="field">
              <label>Speaking Cadence (chars/sec)</label>
              <input
                type="number"
                min={5}
                max={120}
                required
                value={streamCharsPerSec}
                onChange={(e) => setStreamCharsPerSec(e.target.value)}
              />
              <div className="field-hint">Lower = slower typing &amp; more time to interrupt.</div>
            </div>
          </div>

          {provider === 'openrouter' && (
            <div className="field">
              <label>Turn &amp; Outrage Scoring Model</label>
              <select value={utilityModel} onChange={(e) => setUtilityModel(e.target.value)}>
                <option value="">
                  Auto (Claude Haiku 5.5 for paid models, same for :free)
                </option>
                <option value="same">Same as speaking model</option>
                <option value="deepseek/deepseek-v4.1-flash">
                  deepseek/deepseek-v4.1-flash ($0.12/$0.48)
                </option>
                <option value="google/gemini-3.1-flash-lite">
                  google/gemini-3.1-flash-lite ($0.25/$1.50)
                </option>
              </select>
              <div className="field-hint">
                Used only for invisible 0–10 turn/outrage scores - psychologists still speak with your chosen model.
              </div>
            </div>
          )}

          <div className="modal-actions">
            <button type="button" className="tg-modal-cancel" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="tg-modal-primary" disabled={saving}>
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
