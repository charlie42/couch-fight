import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Send,
  Reply,
  Settings,
  UserPlus,
  Pause,
  Play,
  Flame,
  Trash2,
  X,
  Zap,
  Eye,
  EyeOff,
  Sun,
  Moon,
  Menu,
  Pin,
  CheckCheck,
  KeyRound,
  Sparkles,
} from 'lucide-react';
import SettingsModal, {
  RECOMMENDED_OPENROUTER_IDS,
  PROVIDER_DEFAULTS,
  formatOpenRouterLabel,
} from './components/SettingsModal.jsx';
import InviteModal from './components/InviteModal.jsx';
import { createTransport } from './transport.js';
import { startOpenRouterAuth } from './openrouterAuth.js';

const THEME_STORAGE_KEY = 'couch-fight-theme';

const STARTER_CASES = [
  "I keep putting off a side project I genuinely want to build because I'm afraid it'll turn out mediocre.",
  "I had a dream last night that I showed up to my old high school completely unprepared for an exam, and now I can't stop thinking about my career.",
  "Every time my partner doesn't text back for two hours, I spiral into thinking they're secretly mad at me.",
  "I feel weirdly competitive with my younger sibling even though we're adults in totally different fields.",
];

function getInitialTheme() {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'day' || saved === 'night') return saved;
  } catch {
    // Ignore storage access errors
  }
  return 'night';
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function getAuthorNameColor(color, theme) {
  if (!color) return theme === 'day' ? '#3390ec' : '#6ab2f2';
  const key = color.toLowerCase();
  if (theme === 'day') {
    const dayOverrides = {
      '#f59e0b': '#9a5800',
      '#f97316': '#b84400',
      '#ec4899': '#b81d66',
      '#ef4444': '#c42323',
      '#84cc16': '#4d7c0f',
      '#10b981': '#047857',
      '#14b8a6': '#0f766e',
      '#0ea5e9': '#0369a1',
    };
    return dayOverrides[key] || color;
  }
  const nightOverrides = {
    '#8b5cf6': '#a78bfa',
    '#6366f1': '#818cf8',
  };
  return nightOverrides[key] || color;
}

function IncomingTail() {
  return (
    <svg
      className="tg-bubble-tail tail-left"
      viewBox="0 0 9 20"
      width="9"
      height="20"
      aria-hidden="true"
    >
      <path d="M9 0C8.6 11 5.2 17.2 0 20H9V0Z" fill="currentColor" />
    </svg>
  );
}

function OutgoingTail() {
  return (
    <svg
      className="tg-bubble-tail tail-right"
      viewBox="0 0 9 20"
      width="9"
      height="20"
      aria-hidden="true"
    >
      <path d="M0 0C0.4 11 3.8 17.2 9 20H0V0Z" fill="currentColor" />
    </svg>
  );
}

export default function App() {
  const [theme, setTheme] = useState(getInitialTheme);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const [characters, setCharacters] = useState([]);
  const [messages, setMessages] = useState([]);
  const [activeStream, setActiveStream] = useState(null);
  const [status, setStatus] = useState({ phase: 'idle', speakerId: null, speakerName: null, detail: '' });
  const [paused, setPaused] = useState(false);
  const [settings, setSettings] = useState({});
  const [usage, setUsage] = useState({
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  });
  const [suggestions, setSuggestions] = useState([]);
  const [ollamaModels, setOllamaModels] = useState([]);
  const [openRouterModels, setOpenRouterModels] = useState([]);
  const [error, setError] = useState(null);
  const [errorCode, setErrorCode] = useState(null);
  const [mode, setMode] = useState('server');
  const [demoProxyUrl, setDemoProxyUrl] = useState('');
  const [demoQuota, setDemoQuota] = useState(null);
  const [oauthNotice, setOauthNotice] = useState(null);
  const [signingIn, setSigningIn] = useState(false);

  const [input, setInput] = useState('');
  const [replyTo, setReplyTo] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showInvite, setShowInvite] = useState(false);

  const transportRef = useRef(null);
  const scrollRef = useRef(null);
  const forceScrollBottomRef = useRef(false);
  const inputRef = useRef(null);
  const lastTypingPingRef = useRef(0);
  const typingStateRef = useRef(false);

  // Sync theme to document root & localStorage
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage access errors
    }
  }, [theme]);

  // Auto-grow composer textarea height smoothly
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [input]);

  // Escape closes topmost open layer: modals -> mobile drawer -> reply banner
  useEffect(() => {
    function onKeyDown(e) {
      if (e.key !== 'Escape') return;
      if (showSettings) {
        setShowSettings(false);
      } else if (showInvite) {
        setShowInvite(false);
      } else if (sidebarOpen) {
        setSidebarOpen(false);
      } else if (replyTo) {
        setReplyTo(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSettings, showInvite, sidebarOpen, replyTo]);

  // Initial state load + transport subscription (Local Server SSE or Browser Mode)
  useEffect(() => {
    let active = true;
    let receivedSnapshot = false;
    const transport = createTransport();
    transportRef.current = transport;

    function handleEvent({ type, payload }) {
      if (!active) return;
      if (type === 'snapshot') {
        if (!receivedSnapshot && payload.messages?.length) {
          forceScrollBottomRef.current = true;
        }
        receivedSnapshot = true;
        setCharacters(payload.characters || []);
        setMessages(payload.messages || []);
        setActiveStream(payload.activeStream || null);
        setStatus(payload.status || { phase: 'idle' });
        setPaused(Boolean(payload.paused));
        setSettings(payload.settings || {});
        if (payload.usage) setUsage(payload.usage);
        if (payload.lastError) {
          setError(payload.lastError);
          setErrorCode(null);
        }
      } else if (type === 'message_added') {
        setMessages((prev) => (prev.some((m) => m.id === payload.id) ? prev : [...prev, payload]));
      } else if (type === 'message_start') {
        setActiveStream(payload);
      } else if (type === 'message_delta') {
        setActiveStream((prev) =>
          prev && prev.id === payload.id ? { ...prev, text: payload.text } : prev
        );
      } else if (type === 'message_finalized') {
        setActiveStream((prev) => (prev && prev.id === payload.id ? null : prev));
        setMessages((prev) => (prev.some((m) => m.id === payload.id) ? prev : [...prev, payload]));
      } else if (type === 'message_cancelled') {
        setActiveStream((prev) => (prev && prev.id === payload.id ? null : prev));
      } else if (type === 'status') {
        setStatus(payload);
      } else if (type === 'characters_updated') {
        setCharacters(payload);
      } else if (type === 'settings_updated') {
        setSettings(payload);
        setErrorCode(null);
        setError(null);
      } else if (type === 'usage_updated') {
        setUsage(payload);
      } else if (type === 'paused_changed') {
        setPaused(Boolean(payload.paused));
      } else if (type === 'chat_cleared') {
        setMessages([]);
        setActiveStream(null);
        setReplyTo(null);
        setError(null);
        setErrorCode(null);
      } else if (type === 'demo_quota') {
        setDemoQuota(payload);
      } else if (type === 'error') {
        setError(payload.message);
        setErrorCode(payload.code || null);
      }
    }

    transport
      .connect(handleEvent)
      .then((init) => {
        if (!active || !init) return;
        setMode(init.mode);
        setDemoProxyUrl(init.demoProxyUrl || '');
        if (init.demoQuota) setDemoQuota(init.demoQuota);

        if (!receivedSnapshot && init.snapshot) {
          if (init.snapshot.messages?.length) forceScrollBottomRef.current = true;
          setCharacters(init.snapshot.characters || []);
          setMessages(init.snapshot.messages || []);
          setActiveStream(init.snapshot.activeStream || null);
          setStatus(init.snapshot.status || { phase: 'idle' });
          setPaused(Boolean(init.snapshot.paused));
          setSettings(init.snapshot.settings || {});
          if (init.snapshot.usage) setUsage(init.snapshot.usage);
          if (init.snapshot.lastError) setError(init.snapshot.lastError);
        }

        setSuggestions(init.suggestedCharacters || []);
        setOllamaModels(init.ollamaModels || []);
        setOpenRouterModels(init.openRouterModels || []);

        if (init.oauthConnected) {
          setOauthNotice('Signed in with OpenRouter - Claude Haiku 5.5 and all models unlocked.');
        }
        if (init.oauthError) {
          setError(init.oauthError);
        }

        if (!init.openRouterModels?.length) {
          transport
            .refreshOpenRouterModels(false)
            .then((m) => {
              if (active && m?.models?.length) setOpenRouterModels(m.models);
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (active) setError(err?.message || 'Failed to initialize chat transport.');
      });

    return () => {
      active = false;
      transport.disconnect();
      if (transportRef.current === transport) {
        transportRef.current = null;
      }
    };
  }, []);

  // Auto-scroll to bottom on initial restore, new messages, or deltas
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (forceScrollBottomRef.current || distanceFromBottom < 220) {
      el.scrollTop = el.scrollHeight;
      forceScrollBottomRef.current = false;
    }
  }, [messages, activeStream?.text, status.phase]);

  const allDisplayedMessages = useMemo(() => {
    return activeStream ? [...messages, activeStream] : messages;
  }, [messages, activeStream]);

  const messageById = useMemo(() => {
    const map = new Map();
    for (const m of allDisplayedMessages) map.set(m.id, m);
    return map;
  }, [allDisplayedMessages]);

  const lastVisibleMessage = useMemo(() => {
    for (let i = allDisplayedMessages.length - 1; i >= 0; i -= 1) {
      if (allDisplayedMessages[i].role !== 'system') return allDisplayedMessages[i];
    }
    return allDisplayedMessages[allDisplayedMessages.length - 1] || null;
  }, [allDisplayedMessages]);

  const isBusy = status.phase !== 'idle';

  function notifyTyping(isTyping) {
    const now = Date.now();
    if (isTyping) {
      // Refresh the typing lease at most every 1.2s while actively typing
      if (typingStateRef.current && now - lastTypingPingRef.current < 1200) return;
      typingStateRef.current = true;
      lastTypingPingRef.current = now;
    } else {
      if (!typingStateRef.current) return;
      typingStateRef.current = false;
      lastTypingPingRef.current = 0;
    }
    transportRef.current?.setTyping(isTyping);
  }

  function handleInputChange(e) {
    const val = e.target.value;
    setInput(val);
    notifyTyping(val.trim().length > 0);
  }

  async function sendMessage(textToSend, replyId = replyTo?.id || null) {
    const clean = textToSend.trim();
    if (!clean) return;
    const prevReply = replyTo;
    const restoreDraft = () => {
      setInput((curr) => (curr ? curr : clean));
      if (prevReply) setReplyTo((curr) => curr || prevReply);
    };
    typingStateRef.current = false;
    lastTypingPingRef.current = 0;
    setError(null);
    setErrorCode(null);
    setOauthNotice(null);
    setInput('');
    setReplyTo(null);
    try {
      await transportRef.current?.sendMessage({ text: clean, replyToId: replyId });
    } catch (err) {
      restoreDraft();
      setError(err.message || 'Failed to send message');
    }
    inputRef.current?.focus();
  }

  async function handleTogglePause() {
    try {
      if (paused) {
        await transportRef.current?.resume();
      } else {
        await transportRef.current?.pause();
      }
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleNudge() {
    setError(null);
    setErrorCode(null);
    try {
      await transportRef.current?.nudge();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleClear() {
    try {
      await transportRef.current?.clearChat();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleInvite(payload) {
    await transportRef.current?.addCharacter(payload);
  }

  async function handleToggleCharacter(c) {
    try {
      await transportRef.current?.toggleCharacter(c.id, !c.enabled);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleRemoveCharacter(c) {
    try {
      await transportRef.current?.removeCharacter(c.id);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleSaveSettings(patch) {
    const data = await transportRef.current?.updateSettings(patch);
    if (data?.settings) setSettings(data.settings);
  }

  async function handleRefreshOllama(baseUrl) {
    const data = await transportRef.current?.refreshOllamaModels(baseUrl);
    setOllamaModels(data?.models || []);
  }

  async function handleRefreshOpenRouter() {
    const data = await transportRef.current?.refreshOpenRouterModels(true);
    setOpenRouterModels(data?.models || []);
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

  const quickModelOptions = useMemo(() => {
    const provider = settings.provider || 'openrouter';
    if (provider === 'openrouter') {
      const byId = new Map((openRouterModels || []).map((m) => [m.id, m]));
      const rec = RECOMMENDED_OPENROUTER_IDS.map((id) => {
        const live = byId.get(id);
        return { id, label: live ? formatOpenRouterLabel(live) : id };
      });
      const recSet = new Set(RECOMMENDED_OPENROUTER_IDS);
      const rest = (openRouterModels || [])
        .filter((m) => !recSet.has(m.id))
        .map((m) => ({ id: m.id, label: formatOpenRouterLabel(m) }));
      return { recommended: rec, all: rest };
    }
    if (provider === 'ollama') {
      return { recommended: (ollamaModels || []).map((id) => ({ id, label: id })), all: [] };
    }
    const info = PROVIDER_DEFAULTS[provider];
    return { recommended: info?.models || [], all: [] };
  }, [settings.provider, openRouterModels, ollamaModels]);

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      sendMessage(input);
    }
  }

  function handleStartReply(msg) {
    if (msg.streaming || msg.role === 'system') return;
    setReplyTo(msg);
    inputRef.current?.focus();
  }

  function handleRowDoubleClick(e, msg) {
    if (msg.streaming || msg.role === 'system') return;
    if (e.target.closest('.tg-msg-body') || e.target.closest('button')) return;
    if (window.getSelection()?.toString().trim()) return;
    handleStartReply(msg);
  }

  const activeCount = characters.filter((c) => c.enabled).length;

  // Live Telegram-style status label for header and active chat row
  const liveActivityText = useMemo(() => {
    if (paused) return 'Paused';
    if (status.phase === 'holding') return 'Holding off while you type...';
    if (isBusy) {
      if (status.phase === 'streaming' && status.speakerName) {
        return `${status.speakerName} is typing...`;
      }
      if (status.phase === 'typing' && status.speakerName) {
        if (status.detail && status.detail.toLowerCase().includes('outraged')) {
          return status.detail;
        }
        return `${status.speakerName} is typing...`;
      }
      return status.detail || `${status.speakerName || 'Someone'} is typing...`;
    }
    return '';
  }, [paused, status, isBusy]);

  const chatListPreview = useMemo(() => {
    if (liveActivityText) {
      return { text: liveActivityText, isTyping: !paused };
    }
    if (lastVisibleMessage) {
      if (lastVisibleMessage.role === 'system') {
        return { text: lastVisibleMessage.text, isTyping: false };
      }
      const prefix = lastVisibleMessage.role === 'user' ? 'You' : lastVisibleMessage.authorName;
      return { text: `${prefix}: ${lastVisibleMessage.text}`, isTyping: false };
    }
    return { text: `${activeCount} psychologists ready...`, isTyping: false };
  }, [liveActivityText, paused, lastVisibleMessage, activeCount]);

  const memberCountSubtitle =
    characters.length > 0 && activeCount !== characters.length
      ? `${activeCount} of ${characters.length} members`
      : `${activeCount} ${activeCount === 1 ? 'member' : 'members'}`;

  const cachedPct =
    usage.promptTokens > 0 ? Math.round((usage.cachedTokens / usage.promptTokens) * 100) : 0;

  const isDemoMode = mode === 'browser' && settings.provider === 'demo';
  const isDemoBlocked =
    errorCode === 'DEMO_LIMIT_REACHED' ||
    errorCode === 'DEMO_BUDGET_EXHAUSTED' ||
    errorCode === 'DEMO_UNAVAILABLE' ||
    (isDemoMode && demoQuota !== null && demoQuota.remaining <= 0);
  const needsKey =
    mode === 'browser' &&
    ((settings.provider === 'openrouter' && !settings.hasApiKey) ||
      isDemoBlocked ||
      ((settings.provider === 'openai' ||
        settings.provider === 'anthropic' ||
        settings.provider === 'gemini' ||
        settings.provider === 'groq') &&
        !settings.hasApiKey));

  return (
    <div className="tg-shell" data-theme={theme}>
      {/* Mobile drawer backdrop */}
      <div
        className={`tg-drawer-backdrop ${sidebarOpen ? 'open' : ''}`}
        onClick={() => setSidebarOpen(false)}
      />

      {/* Left Pane: Telegram Chat List & Group Members Sidebar */}
      <aside className={`tg-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="tg-sidebar-topbar">
          <div className="tg-sidebar-brand">
            <span className="tg-brand-mark" aria-hidden="true">
              Ψ
            </span>
            <h1 className="tg-app-title">Couch Fight</h1>
          </div>

          <div className="tg-sidebar-actions">
            <button
              className="tg-icon-btn accent-hover"
              onClick={() => setTheme((prev) => (prev === 'night' ? 'day' : 'night'))}
              title={theme === 'night' ? 'Switch to Telegram Classic Day' : 'Switch to Telegram Night'}
              aria-label={theme === 'night' ? 'Switch to Day theme' : 'Switch to Night theme'}
            >
              {theme === 'night' ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button
              className="tg-icon-btn mobile-only"
              onClick={() => setSidebarOpen(false)}
              title="Close sidebar"
              aria-label="Close sidebar"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Pinned Active Group Chat Row */}
        <div className="tg-chat-list">
          <div className="tg-chat-row" onClick={() => setSidebarOpen(false)}>
            <div className="tg-group-avatar" aria-hidden="true">
              Ψ
            </div>
            <div className="tg-chat-row-body">
              <div className="tg-chat-row-top">
                <span className="tg-chat-row-name">Case Consultation</span>
                <span className="tg-chat-row-meta">
                  <Pin size={11} />
                  {lastVisibleMessage?.timestamp ? formatTime(lastVisibleMessage.timestamp) : ''}
                </span>
              </div>
              <div className="tg-chat-row-bottom">
                <span className={`tg-chat-row-preview ${chatListPreview.isTyping ? 'typing' : ''}`}>
                  {chatListPreview.text}
                </span>
                <span className="tg-count-badge" title={`${activeCount} active members`}>
                  {activeCount}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Members in Group */}
        <div className="tg-members-section">
          <div className="tg-section-header">
            <span className="tg-section-title">Members in Group ({characters.length})</span>
            <button
              className="tg-section-invite-link"
              onClick={() => {
                setSidebarOpen(false);
                setShowInvite(true);
              }}
            >
              <UserPlus size={13} /> Invite
            </button>
          </div>

          <div className="tg-members-list">
            {characters.map((c) => {
              const speaking = status.speakerId === c.id;
              return (
                <div
                  key={c.id}
                  className={`tg-member-row ${speaking ? 'speaking' : ''} ${
                    !c.enabled ? 'disabled' : ''
                  }`}
                >
                  <div className="tg-avatar-wrap">
                    <div className="tg-avatar" style={{ backgroundColor: c.color }}>
                      {c.initials}
                    </div>
                    <span
                      className={`tg-presence-dot ${
                        speaking ? 'speaking' : !c.enabled ? 'muted' : ''
                      }`}
                    />
                  </div>
                  <div className="tg-member-info">
                    <div className="tg-member-name">{c.name}</div>
                    <div className={`tg-member-sub ${speaking ? 'speaking' : ''}`}>
                      {speaking
                        ? status.phase === 'streaming'
                          ? 'speaking...'
                          : 'typing...'
                        : c.subtitle}
                    </div>
                  </div>
                  <div className="tg-member-actions">
                    <button
                      className="tg-icon-btn small"
                      title={c.enabled ? 'Mute character' : 'Unmute character'}
                      onClick={() => handleToggleCharacter(c)}
                    >
                      {c.enabled ? <Eye size={14} /> : <EyeOff size={14} />}
                    </button>
                    <button
                      className="tg-icon-btn small danger"
                      title="Remove from group"
                      onClick={() => handleRemoveCharacter(c)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Compact Bottom Panel: Quick Model Switcher + Usage */}
        <div className="tg-sidebar-footer">
          {isDemoMode ? (
            <div className="tg-model-box">
              <div className="tg-model-label">
                <span>Model</span>
                <span className="tg-demo-badge">
                  <Sparkles size={10} />
                  Free Demo
                  {demoQuota ? ` · ${demoQuota.remaining}/${demoQuota.limit}` : ''}
                </span>
              </div>
              <button
                type="button"
                className="tg-demo-unlock-btn"
                disabled={signingIn}
                onClick={handleOpenRouterSignIn}
                title="Sign in with OpenRouter to unlock all models and unlimited turns"
              >
                <KeyRound size={13} />
                <span>{signingIn ? 'Redirecting...' : 'Sign in with OpenRouter'}</span>
              </button>
            </div>
          ) : (
            <div className="tg-model-box">
              <label className="tg-model-label" htmlFor="quick-model-select">
                <span>Model ({settings.provider || 'openrouter'})</span>
              </label>
              <select
                id="quick-model-select"
                className="tg-model-select"
                value={settings.model || ''}
                onChange={(e) => {
                  handleSaveSettings({ model: e.target.value }).catch((err) => {
                    setError(err.message || 'Failed to update model');
                  });
                }}
                title={
                  settings.provider && settings.model
                    ? `${settings.provider}: ${settings.model}`
                    : settings.model || 'Select model'
                }
              >
                {settings.model &&
                  !quickModelOptions.recommended.some((m) => m.id === settings.model) &&
                  !quickModelOptions.all.some((m) => m.id === settings.model) && (
                    <option value={settings.model}>{settings.model}</option>
                  )}
                {quickModelOptions.recommended.length > 0 && (
                  <optgroup label={settings.provider === 'openrouter' ? 'Recommended' : 'Models'}>
                    {quickModelOptions.recommended.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                )}
                {quickModelOptions.all.length > 0 && (
                  <optgroup label={`All Models (${quickModelOptions.all.length})`}>
                    {quickModelOptions.all.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>
          )}

          {usage.calls > 0 && (
            <div className="tg-footer-bar">
              <div
                className="tg-usage-pill"
                title={`Prompt: ${usage.promptTokens} tok (${usage.cachedTokens} cached) · Completion: ${usage.completionTokens} tok`}
              >
                <span>
                  {usage.costUsd > 0
                    ? `$${usage.costUsd < 0.01 ? usage.costUsd.toFixed(5) : usage.costUsd.toFixed(4)}`
                    : `${usage.promptTokens + usage.completionTokens} tok`}
                </span>
                <span className={usage.cachedTokens > 0 ? 'tg-usage-cached' : ''}>
                  {cachedPct}% cached
                </span>
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Chat Column */}
      <main className="tg-main">
        {/* Telegram 56px Top Header Bar */}
        <header className="tg-chat-header">
          <div className="tg-header-left">
            <button
              className="tg-icon-btn mobile-only"
              onClick={() => setSidebarOpen(true)}
              title="Open group info & members"
              aria-label="Toggle sidebar"
            >
              <Menu size={20} />
            </button>

            <div className="tg-header-info">
              <div className="tg-header-title">Case Consultation</div>
              <div
                className={`tg-header-sub ${
                  paused ? 'paused' : isBusy ? 'active' : ''
                }`}
              >
                {isBusy && !paused && (
                  <span className="tg-typing-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
                <span className="tg-header-sub-text">
                  {paused
                    ? 'Paused - click Resume or send a message'
                    : isBusy
                    ? liveActivityText
                    : memberCountSubtitle}
                </span>
              </div>
            </div>
          </div>

          <div className="tg-header-actions">
            <button
              className="tg-header-btn flame"
              onClick={handleNudge}
              disabled={messages.length === 0}
              title="Let them keep arguing without adding a message"
            >
              <Flame size={15} />
              <span className="tg-header-btn-label">Keep Arguing</span>
            </button>
            <button
              className={`tg-header-btn ${paused ? 'paused-active' : ''}`}
              onClick={handleTogglePause}
              title={paused ? 'Resume conversation' : 'Pause conversation'}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
              <span className="tg-header-btn-label">{paused ? 'Resume' : 'Pause'}</span>
            </button>
            <button
              className="tg-icon-btn"
              onClick={() => setShowSettings(true)}
              title="Room & Model Settings"
              aria-label="Settings"
            >
              <Settings size={17} />
            </button>
            <button
              className="tg-icon-btn danger"
              onClick={handleClear}
              title="Clear chat history (/clear)"
              aria-label="Clear chat"
            >
              <Trash2 size={17} />
            </button>
          </div>
        </header>

        {oauthNotice && (
          <div className="tg-notice-banner">
            <span>{oauthNotice}</span>
            <button
              className="tg-icon-btn small"
              onClick={() => setOauthNotice(null)}
              aria-label="Dismiss notice"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {error && (
          <div className="tg-error-banner">
            <span>{error}</span>
            <button
              className="tg-icon-btn small"
              onClick={() => {
                setError(null);
                setErrorCode(null);
              }}
              aria-label="Dismiss error"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Chat Canvas with Stationary Wallpaper + Scrolling Feed */}
        <div className="tg-canvas">
          <div className="tg-messages-scroll" ref={scrollRef}>
            <div className="tg-messages-inner">
              {allDisplayedMessages.length === 0 ? (
                <div className="tg-empty-state">
                  <div className="tg-empty-emblem" aria-hidden="true">
                    Ψ
                  </div>
                  <h2>Step onto the couch.</h2>
                  <p>
                    Share what&apos;s on your mind - Jung, Adler, Aaron Beck, and Freud will debate
                    your case in character, push back on each other, and even cut each other off
                    mid-sentence if outraged. Double-click any message to reply or interrupt them
                    anytime.
                  </p>
                  <div className="tg-starter-grid">
                    {STARTER_CASES.map((prompt) => (
                      <button
                        key={prompt}
                        className="tg-starter-card"
                        onClick={() => sendMessage(prompt)}
                      >
                        &ldquo;{prompt}&rdquo;
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  <div className="tg-date-pill">Today</div>

                  {allDisplayedMessages.map((msg) => {
                    if (msg.role === 'system') {
                      return (
                        <div key={msg.id} className="tg-system-pill">
                          {msg.text}
                        </div>
                      );
                    }

                    const isUser = msg.role === 'user';
                    const repliedMsg = msg.replyToId ? messageById.get(msg.replyToId) : null;
                    const senderColor = getAuthorNameColor(msg.authorColor, theme);
                    const replyAccentColor = repliedMsg
                      ? repliedMsg.role === 'user'
                        ? undefined
                        : getAuthorNameColor(repliedMsg.authorColor, theme)
                      : undefined;
                    const formattedTime = formatTime(msg.timestamp);

                    return (
                      <div
                        key={msg.id}
                        className={`tg-msg-row ${isUser ? 'user' : 'bot'}`}
                        onDoubleClick={(e) => handleRowDoubleClick(e, msg)}
                      >
                        {!isUser && (
                          <div
                            className="tg-avatar msg-avatar"
                            style={{ backgroundColor: msg.authorColor || '#5288c1' }}
                            title={msg.authorName}
                          >
                            {msg.authorInitials || '??'}
                          </div>
                        )}

                        <div className="tg-bubble-cluster">
                          <div
                            className={`tg-bubble ${msg.interruptedBy ? 'interrupted' : ''} ${
                              msg.isOutrageInterjection ? 'outrage-burst' : ''
                            }`}
                          >
                            {isUser ? <OutgoingTail /> : <IncomingTail />}

                            {!isUser && (
                              <div className="tg-bubble-head">
                                <span className="tg-sender-name" style={{ color: senderColor }}>
                                  {msg.authorName}
                                </span>
                                {msg.authorSubtitle && (
                                  <span className="tg-sender-school">{msg.authorSubtitle}</span>
                                )}
                                {msg.isOutrageInterjection && (
                                  <span className="tg-status-badge outrage">
                                    ⚡ Cut in outraged
                                  </span>
                                )}
                                {msg.interruptedBy && (
                                  <span className="tg-status-badge cutoff">
                                    Cut off by {msg.interruptedBy.name}
                                  </span>
                                )}
                              </div>
                            )}

                            {repliedMsg && (
                              <div
                                className="tg-reply-quote"
                                style={
                                  !isUser && replyAccentColor
                                    ? { borderLeftColor: replyAccentColor }
                                    : undefined
                                }
                              >
                                <span
                                  className="tg-reply-quote-author"
                                  style={
                                    !isUser && replyAccentColor
                                      ? { color: replyAccentColor }
                                      : undefined
                                  }
                                >
                                  {repliedMsg.authorName}
                                </span>
                                <span className="tg-reply-quote-text">{repliedMsg.text}</span>
                              </div>
                            )}

                            <div className="tg-msg-body">
                              <span>{msg.text}</span>
                              {msg.streaming && <span className="tg-stream-cursor" />}
                              <span className="tg-msg-meta">
                                {formattedTime && <span>{formattedTime}</span>}
                                {isUser && (
                                  <span className="tg-msg-check" aria-label="Delivered">
                                    <CheckCheck size={14} />
                                  </span>
                                )}
                              </span>
                            </div>
                          </div>

                          {!msg.streaming && (
                            <button
                              className="tg-reply-action"
                              title={`Reply to ${msg.authorName}`}
                              aria-label={`Reply to ${msg.authorName}`}
                              onClick={() => handleStartReply(msg)}
                            >
                              <Reply size={14} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {!activeStream &&
                    (status.phase === 'thinking' ||
                      status.phase === 'typing' ||
                      status.phase === 'holding') && (
                      <div className="tg-activity-pill">
                        <span className="tg-typing-dots" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>{status.detail || liveActivityText}</span>
                      </div>
                    )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Telegram Flat Bottom Composer Bar */}
        <div className="tg-composer-wrap">
          <div className="tg-composer-inner">
            {needsKey && (
              <div className="tg-connect-banner" role="region" aria-label="Connect API key">
                <div className="tg-connect-banner-copy">
                  <span className="tg-connect-banner-title">
                    {isDemoBlocked
                      ? errorCode === 'DEMO_BUDGET_EXHAUSTED'
                        ? 'Free demo budget is currently exhausted'
                        : errorCode === 'DEMO_UNAVAILABLE'
                        ? 'Free demo is currently unavailable'
                        : 'Free demo limit reached'
                      : 'Connect OpenRouter or paste an API key to chat'}
                  </span>
                  <span className="tg-connect-banner-sub">
                    {isDemoBlocked
                      ? 'Sign in with OpenRouter in one click or paste your own key to continue immediately.'
                      : 'Your key stays locally in your browser and talks directly to your chosen provider.'}
                  </span>
                </div>
                <div className="tg-connect-banner-actions">
                  <button
                    type="button"
                    className="tg-connect-primary-btn"
                    disabled={signingIn}
                    onClick={handleOpenRouterSignIn}
                  >
                    <KeyRound size={14} />
                    <span>{signingIn ? 'Redirecting...' : 'Sign in with OpenRouter'}</span>
                  </button>
                  <button
                    type="button"
                    className="tg-connect-secondary-btn"
                    onClick={() => setShowSettings(true)}
                  >
                    Paste API Key
                  </button>
                </div>
              </div>
            )}

            {replyTo && (
              <div className="tg-reply-banner">
                <span className="tg-reply-banner-icon">
                  <Reply size={16} />
                </span>
                <div className="tg-reply-banner-body">
                  <span className="tg-reply-banner-title">Reply to {replyTo.authorName}</span>
                  <span className="tg-reply-banner-snippet">{replyTo.text}</span>
                </div>
                <button
                  className="tg-icon-btn small"
                  onClick={() => setReplyTo(null)}
                  aria-label="Cancel reply"
                >
                  <X size={15} />
                </button>
              </div>
            )}

            {activeStream && (
              <div className="tg-interrupt-banner">
                <Zap size={13} />
                <span>
                  {status.phase === 'holding'
                    ? `${activeStream.authorName} paused while you type - hit Send to interrupt, or clear to let them finish.`
                    : `${activeStream.authorName} is speaking - start typing to pause them, or hit Send to interrupt.`}
                </span>
              </div>
            )}

            <form
              className="tg-composer-form"
              onSubmit={(e) => {
                e.preventDefault();
                sendMessage(input);
              }}
            >
              <textarea
                ref={inputRef}
                className="tg-composer-input"
                rows={1}
                value={input}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                placeholder={
                  activeStream
                    ? `Interrupt ${activeStream.authorName} with more info...`
                    : 'Write a message... (/invite Name, /clear)'
                }
              />
              <button
                type="submit"
                className={`tg-send-btn ${activeStream ? 'interrupt' : ''}`}
                disabled={!input.trim()}
                title={activeStream ? `Interrupt ${activeStream.authorName}` : 'Send message'}
                aria-label={activeStream ? 'Interrupt speaker' : 'Send message'}
              >
                {activeStream ? (
                  <Zap size={18} />
                ) : (
                  <Send size={18} className="tg-send-icon" />
                )}
              </button>
            </form>
          </div>
        </div>
      </main>

      {showSettings && (
        <SettingsModal
          settings={settings}
          mode={mode}
          demoProxyUrl={demoProxyUrl}
          ollamaModels={ollamaModels}
          openRouterModels={openRouterModels}
          onRefreshOllama={handleRefreshOllama}
          onRefreshOpenRouter={handleRefreshOpenRouter}
          onSave={handleSaveSettings}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showInvite && (
        <InviteModal
          suggestions={suggestions}
          existingNames={characters.map((c) => c.name)}
          onInvite={handleInvite}
          onClose={() => setShowInvite(false)}
        />
      )}
    </div>
  );
}
