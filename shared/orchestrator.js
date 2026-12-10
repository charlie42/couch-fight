import { DEFAULT_CHARACTERS, createCharacter } from './characters.js';
import {
  formatTranscript,
  buildSharedRoomSystemPrompt,
  buildSharedTranscriptBlock,
  buildCharacterTurnInstruction,
  buildInterruptContextNote,
  buildIndividualBidInstruction,
  buildBatchBidInstruction,
  buildIndividualOutrageInstruction,
  buildBatchOutrageInstruction,
} from './prompts.js';
import { cleanReply, parseSingleScore, parseScoreMap } from './parse.js';
import {
  MAX_CHARACTERS,
  MAX_MESSAGE_LENGTH,
  MAX_REPLY_ID_LENGTH,
  redactSecrets,
  sanitizeSettingsPatch,
} from './validation.js';

function makeId(prefix = 'msg') {
  const bytes = new Uint8Array(5);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${prefix}_${hex}`;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function splitIntoWordChunks(text) {
  return text.match(/\S+\s*/g) || [text];
}

function emptyUsageTotals() {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
}

function getUrlOriginSafe(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return '';
  try {
    return new URL(urlStr).origin.toLowerCase();
  } catch {
    return '';
  }
}

function cloneMessage(m) {
  return m.interruptedBy ? { ...m, interruptedBy: { ...m.interruptedBy } } : { ...m };
}

export class RoomOrchestrator {
  constructor(initialSettings = {}, options = {}) {
    const initialState = options.initialState || null;
    this._listeners = new Map();
    this.characters = Array.isArray(initialState?.characters)
      ? initialState.characters.map((c) => ({ ...c }))
      : DEFAULT_CHARACTERS.map((c) => ({ ...c }));
    this.messages = Array.isArray(initialState?.messages)
      ? initialState.messages.map(cloneMessage)
      : [];
    this.paused = false;
    this.turnEpoch = 0;
    this.botTurnsSinceUser = 0;
    this.status = { phase: 'idle', speakerId: null, speakerName: null, detail: '' };
    this.activeStream = null;
    this.activeAbortController = null;
    this.userTyping = false;
    this.userTypingTimer = null;
    this.userTypingWaiters = new Set();
    this.lastError = null;
    this.usage = initialState?.usage
      ? { ...emptyUsageTotals(), ...initialState.usage }
      : emptyUsageTotals();
    this.mockHandler = options.mockHandler || null;
    this.completionFn = options.completionFn || null;
    this.validateUrlFn = options.validateUrlFn || null;
    this.allowedProviders = options.allowedProviders || null;

    this.settings = {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      model: 'llama3.2',
      utilityModel: '', // '' = auto (Haiku 5.5 on paid OpenRouter, same elsewhere), 'same' = match speaking model
      biddingMode: 'auto',
      enablePromptCaching: true,
      maxAutoTurns: 3,
      speakThreshold: 6,
      outrageInterrupts: true,
      outrageThreshold: 9,
      outrageCooldownTurns: 3,
      streamCharsPerSec: 15,
      turnPauseMs: 1800,
      ...initialSettings,
    };
  }

  on(event, fn) {
    if (typeof fn !== 'function') return this;
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  off(event, fn) {
    const set = this._listeners.get(event);
    if (set) {
      set.delete(fn);
      if (set.size === 0) this._listeners.delete(event);
    }
    return this;
  }

  once(event, fn) {
    if (typeof fn !== 'function') return this;
    const wrapper = (payload) => {
      this.off(event, wrapper);
      fn(payload);
    };
    return this.on(event, wrapper);
  }

  emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return false;
    for (const fn of [...set]) {
      fn(payload);
    }
    return true;
  }

  getActiveCharacters() {
    return this.characters.filter((c) => c.enabled);
  }

  getPublicSettings() {
    const { apiKey, ...rest } = this.settings;
    return { ...rest, hasApiKey: Boolean(apiKey) };
  }

  getSnapshot() {
    return {
      characters: this.characters.map((c) => ({ ...c })),
      messages: this.messages.map(cloneMessage),
      activeStream: this.activeStream
        ? { ...this.activeStream.message, text: this.activeStream.emittedText }
        : null,
      status: { ...this.status },
      paused: this.paused,
      userTyping: this.userTyping,
      lastError: this.lastError,
      usage: { ...this.usage },
      settings: this.getPublicSettings(),
    };
  }

  emitEvent(type, payload) {
    this.emit('event', { type, payload, ts: Date.now() });
  }

  setStatus(phase, speaker = null, detail = '') {
    this.status = {
      phase,
      speakerId: speaker?.id || null,
      speakerName: speaker?.name || null,
      detail,
    };
    this.emitEvent('status', this.status);
  }

  recordUsage(u) {
    if (!u) return;
    this.usage = {
      calls: this.usage.calls + 1,
      promptTokens: this.usage.promptTokens + (u.promptTokens || 0),
      completionTokens: this.usage.completionTokens + (u.completionTokens || 0),
      cachedTokens: this.usage.cachedTokens + (u.cachedTokens || 0),
      costUsd: this.usage.costUsd + (u.costUsd || 0),
    };
    this.emitEvent('usage_updated', this.usage);
  }

  updateSettings(patch = {}) {
    const sanitized = sanitizeSettingsPatch(patch, {
      validateUrlFn: this.validateUrlFn || undefined,
      allowedProviders: this.allowedProviders || undefined,
    });
    const { clearApiKey, ...fields } = sanitized;
    const prevProvider = this.settings.provider;
    const prevOrigin = getUrlOriginSafe(this.settings.baseUrl);
    const providerChanged = fields.provider !== undefined && fields.provider !== prevProvider;
    const baseUrlOriginChanged =
      fields.baseUrl !== undefined && getUrlOriginSafe(fields.baseUrl) !== prevOrigin;

    Object.assign(this.settings, fields);
    if (clearApiKey || ((providerChanged || baseUrlOriginChanged) && fields.apiKey === undefined)) {
      this.settings.apiKey = '';
    }
    this.lastError = null;
    this.emitEvent('settings_updated', this.getPublicSettings());
    return this.getPublicSettings();
  }

  addCharacter({ name, subtitle, color }) {
    if (this.characters.length >= MAX_CHARACTERS) {
      throw new Error(`Maximum of ${MAX_CHARACTERS} characters allowed in a room`);
    }
    const character = createCharacter({
      name,
      subtitle,
      color,
      existingCharacters: this.characters,
    });
    this.characters.push(character);
    this.emitEvent(
      'characters_updated',
      this.characters.map((c) => ({ ...c }))
    );
    this.addSystemMessage(`${character.name} joined the consultation.`);
    return character;
  }

  toggleCharacter(id, enabled) {
    const target = this.characters.find((c) => c.id === id);
    if (!target) throw new Error('Character not found');
    target.enabled = enabled !== undefined ? Boolean(enabled) : !target.enabled;
    this.emitEvent(
      'characters_updated',
      this.characters.map((c) => ({ ...c }))
    );
    return target;
  }

  removeCharacter(id) {
    const idx = this.characters.findIndex((c) => c.id === id);
    if (idx === -1) throw new Error('Character not found');
    const [removed] = this.characters.splice(idx, 1);
    this.emitEvent(
      'characters_updated',
      this.characters.map((c) => ({ ...c }))
    );
    this.addSystemMessage(`${removed.name} left the room.`);
    return removed;
  }

  addSystemMessage(text) {
    const msg = {
      id: makeId('sys'),
      role: 'system',
      authorId: 'system',
      authorName: 'System',
      text,
      timestamp: Date.now(),
    };
    this.messages.push(msg);
    this.emitEvent('message_added', msg);
    return msg;
  }

  setUserTyping(isTyping, ttlMs = 4500) {
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
      this.userTypingTimer = null;
    }

    const next = Boolean(isTyping);
    const changed = this.userTyping !== next;
    this.userTyping = next;

    if (next && ttlMs > 0) {
      this.userTypingTimer = setTimeout(() => {
        this.userTypingTimer = null;
        this.setUserTyping(false);
      }, ttlMs);
    }

    if (!next) {
      for (const resolve of this.userTypingWaiters) resolve();
      this.userTypingWaiters.clear();
    }

    if (changed) {
      this.emitEvent('user_typing_changed', { userTyping: next });
    }
  }

  async waitWhileUserTyping(signal, resumeStatus = null) {
    if (!this.userTyping || signal?.aborted) return;
    const prevStatus = resumeStatus || { ...this.status };
    this.setStatus('holding', null, 'Waiting while you type...');
    await new Promise((resolve) => {
      if (!this.userTyping || signal?.aborted) return resolve();
      const done = () => {
        this.userTypingWaiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      this.userTypingWaiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
    if (!signal?.aborted && prevStatus && prevStatus.phase !== 'holding') {
      this.status = prevStatus;
      this.emitEvent('status', this.status);
    }
  }

  cancelActiveWork(interruptor = null, { emitIdle = true } = {}) {
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
      this.userTypingTimer = null;
    }
    this.userTyping = false;
    for (const resolve of this.userTypingWaiters) resolve();
    this.userTypingWaiters.clear();

    this.turnEpoch += 1;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    let interruptedMessage = null;
    if (this.activeStream) {
      const { message, emittedText } = this.activeStream;
      this.activeStream = null;
      const spoken = emittedText.trimEnd();
      if (spoken.length > 0 && interruptor) {
        const sealed = {
          ...message,
          text: spoken.endsWith("--") ? spoken : `${spoken}--`,
          streaming: false,
          interruptedBy: interruptor,
        };
        this.messages.push(sealed);
        interruptedMessage = sealed;
        this.emitEvent('message_finalized', sealed);
      } else {
        this.emitEvent('message_cancelled', { id: message.id });
      }
    }

    if (emitIdle) {
      this.setStatus('idle');
    }
    return interruptedMessage;
  }

  pause() {
    this.paused = true;
    this.cancelActiveWork(null);
    this.emitEvent('paused_changed', { paused: true });
  }

  resume() {
    this.paused = false;
    this.emitEvent('paused_changed', { paused: false });
    if (this.messages.some((m) => m.role !== 'system')) {
      this.botTurnsSinceUser = 0;
      const epoch = ++this.turnEpoch;
      this.runLoop(epoch);
    }
  }

  nudge() {
    if (this.getActiveCharacters().length === 0) return;
    this.paused = false;
    this.emitEvent('paused_changed', { paused: false });
    this.botTurnsSinceUser = 0;
    const epoch = ++this.turnEpoch;
    this.runLoop(epoch);
  }

  clearChat() {
    this.cancelActiveWork(null);
    this.messages = [];
    this.botTurnsSinceUser = 0;
    this.lastError = null;
    this.usage = emptyUsageTotals();
    this.emitEvent('usage_updated', this.usage);
    this.emitEvent('chat_cleared', {});
  }

  handleUserMessage({ text, replyToId = null }) {
    if (typeof text !== 'string') {
      throw new Error('Message text must be a string');
    }
    const cleanText = text.trim();
    if (!cleanText) throw new Error('Message text is required');
    if (cleanText.length > MAX_MESSAGE_LENGTH) {
      throw new Error(`Message text must be at most ${MAX_MESSAGE_LENGTH} characters`);
    }

    let cleanReplyToId = null;
    if (replyToId !== null && replyToId !== undefined && replyToId !== '') {
      if (typeof replyToId !== 'string' || replyToId.length > MAX_REPLY_ID_LENGTH) {
        throw new Error(`replyToId must be a string of at most ${MAX_REPLY_ID_LENGTH} characters`);
      }
      cleanReplyToId = replyToId;
    }

    if (/^\/(invite|add)\s+/i.test(cleanText)) {
      const rawName = cleanText.replace(/^\/(invite|add)\s+/i, '').trim();
      if (rawName) {
        const char = this.addCharacter({ name: rawName });
        return { command: 'invite', character: char };
      }
    }
    if (/^\/(kick|remove)\s+/i.test(cleanText)) {
      const query = cleanText.replace(/^\/(kick|remove)\s+/i, '').trim().toLowerCase();
      const match = this.characters.find(
        (c) => c.name.toLowerCase().includes(query) || c.id === query
      );
      if (match) {
        this.removeCharacter(match.id);
        return { command: 'remove', character: match };
      }
    }
    if (cleanText.toLowerCase() === '/clear') {
      this.clearChat();
      return { command: 'clear' };
    }

    const wasInterrupted = this.cancelActiveWork(
      {
        id: 'user',
        name: 'You',
        kind: 'user',
      },
      { emitIdle: false }
    );

    this.paused = false;
    this.emitEvent('paused_changed', { paused: false });
    this.lastError = null;
    this.botTurnsSinceUser = 0;

    const userMsg = {
      id: makeId('usr'),
      role: 'user',
      authorId: 'user',
      authorName: 'You',
      text: cleanText,
      replyToId: cleanReplyToId || (wasInterrupted ? wasInterrupted.id : null),
      interruptedSpeaker: wasInterrupted ? wasInterrupted.authorName : null,
      timestamp: Date.now(),
    };

    this.messages.push(userMsg);
    this.emitEvent('message_added', userMsg);

    const epoch = this.turnEpoch;
    this.runLoop(epoch);
    return { message: userMsg, interrupted: wasInterrupted };
  }

  effectiveBiddingMode() {
    if (this.settings.biddingMode === 'individual' || this.settings.biddingMode === 'batch') {
      return this.settings.biddingMode;
    }
    return 'batch';
  }

  effectiveUtilityModel() {
    const configured = String(this.settings.utilityModel || '').trim();
    if (configured === 'same') return this.settings.model;
    if (configured) return configured;

    const model = String(this.settings.model || '').trim();
    if (this.settings.provider === 'openrouter') {
      const isFreeModel = /:free\b/i.test(model) || model.toLowerCase() === 'openrouter/free';
      if (!isFreeModel) {
        return 'anthropic/claude-haiku-5.5';
      }
    }
    return this.settings.model;
  }

  async callLLM({
    systemPrompt,
    cachedPrefix = '',
    userPrompt,
    maxTokens,
    temperature,
    signal,
    model,
  }) {
    if (typeof this.completionFn !== 'function') {
      throw new Error('RoomOrchestrator requires a completionFn option');
    }
    const { text, usage } = await this.completionFn({
      provider: this.settings.provider,
      baseUrl: this.settings.baseUrl,
      apiKey: this.settings.apiKey,
      model: model || this.settings.model,
      systemPrompt,
      cachedPrefix,
      userPrompt,
      maxTokens,
      temperature,
      enablePromptCaching: this.settings.enablePromptCaching,
      signal,
      mockHandler: this.mockHandler,
    });
    if (signal?.aborted) return '';
    this.recordUsage(usage);
    return text;
  }

  async pickNextSpeaker(candidates, sharedSystem, sharedPrefix, signal, forceSpeak) {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) {
      return { character: candidates[0], score: 8, scores: { [candidates[0].id]: 8 } };
    }

    const lastMsg = this.messages[this.messages.length - 1];
    if (lastMsg && lastMsg.role === 'user') {
      if (lastMsg.replyToId) {
        const repliedMsg = this.messages.find((m) => m.id === lastMsg.replyToId);
        const directTarget = repliedMsg && candidates.find((c) => c.id === repliedMsg.authorId);
        if (directTarget) {
          return {
            character: directTarget,
            score: 10,
            scores: { [directTarget.id]: 10 },
            reason: 'direct_reply',
          };
        }
      }
      const lowerText = lastMsg.text.toLowerCase();
      const mentionedMatches = candidates.filter((c) => {
        const lastName = c.name.split(/\s+/).pop().toLowerCase();
        const escapedLast = lastName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordRe = new RegExp(`\\b${escapedLast}\\b`, 'i');
        return (
          lowerText.includes(`@${lastName}`) ||
          lowerText.includes(c.name.toLowerCase()) ||
          wordRe.test(lowerText)
        );
      });
      if (mentionedMatches.length === 1) {
        const mentioned = mentionedMatches[0];
        return {
          character: mentioned,
          score: 10,
          scores: { [mentioned.id]: 10 },
          reason: 'mention',
        };
      }
    }

    const mode = this.effectiveBiddingMode();
    const scoringModel = this.effectiveUtilityModel();
    let scores = {};

    if (mode === 'individual') {
      const results = await Promise.all(
        candidates.map(async (c) => {
          const raw = await this.callLLM({
            systemPrompt: sharedSystem,
            cachedPrefix: sharedPrefix,
            userPrompt: buildIndividualBidInstruction(c, this.botTurnsSinceUser),
            maxTokens: 12,
            temperature: 0.4,
            signal,
            model: scoringModel,
          });
          return [c.id, parseSingleScore(raw)];
        })
      );
      scores = Object.fromEntries(results);
    } else {
      const raw = await this.callLLM({
        systemPrompt: sharedSystem,
        cachedPrefix: sharedPrefix,
        userPrompt: buildBatchBidInstruction(candidates, this.botTurnsSinceUser),
        maxTokens: 80,
        temperature: 0.4,
        signal,
        model: scoringModel,
      });
      scores = parseScoreMap(raw, candidates);
    }

    // Subtle recency fairness so one loud persona (e.g. Freud) doesn't monopolize the room
    const recentBotIds = this.messages
      .filter((m) => m.role === 'assistant')
      .slice(-4)
      .map((m) => m.authorId);

    const ranked = candidates
      .map((c) => {
        const recentCount = recentBotIds.filter((id) => id === c.id).length;
        const recencyPenalty = recentCount * 0.9;
        const rawScore = scores[c.id] ?? 4;
        return {
          character: c,
          score: rawScore,
          adjustedScore: rawScore - recencyPenalty + Math.random() * 0.25,
        };
      })
      .sort((a, b) => b.adjustedScore - a.adjustedScore);

    // Progressive bar: leave room for the client to actually answer!
    const baseThreshold = Number(this.settings.speakThreshold) || 6;
    const prevWasOutrage = lastMsg?.isOutrageInterjection;
    const effectiveThreshold =
      this.botTurnsSinceUser <= 1
        ? baseThreshold
        : this.botTurnsSinceUser === 2
        ? prevWasOutrage
          ? Math.max(baseThreshold + 1, 7)
          : Math.max(baseThreshold + 2, 8)
        : 9;

    const winner = ranked[0];
    if (!forceSpeak && winner.score < effectiveThreshold) {
      return null;
    }

    return { character: winner.character, score: winner.score, scores };
  }

  async checkOutrage(listeners, speaker, partialText, sharedSystem, sharedPrefix, signal) {
    if (!this.settings.outrageInterrupts || listeners.length === 0) return null;

    const mode = this.effectiveBiddingMode();
    const scoringModel = this.effectiveUtilityModel();
    let scores = {};

    if (mode === 'individual') {
      const results = await Promise.all(
        listeners.map(async (c) => {
          const raw = await this.callLLM({
            systemPrompt: sharedSystem,
            cachedPrefix: sharedPrefix,
            userPrompt: buildIndividualOutrageInstruction(c, speaker.name, partialText),
            maxTokens: 12,
            temperature: 0.5,
            signal,
            model: scoringModel,
          });
          return [c.id, parseSingleScore(raw)];
        })
      );
      scores = Object.fromEntries(results);
    } else {
      const raw = await this.callLLM({
        systemPrompt: sharedSystem,
        cachedPrefix: sharedPrefix,
        userPrompt: buildBatchOutrageInstruction(listeners, speaker.name, partialText),
        maxTokens: 80,
        temperature: 0.5,
        signal,
        model: scoringModel,
      });
      scores = parseScoreMap(raw, listeners);
    }

    const recentBotIds = this.messages
      .filter((m) => m.role === 'assistant')
      .slice(-4)
      .map((m) => m.authorId);

    const ranked = listeners
      .map((c) => {
        const recentCount = recentBotIds.filter((id) => id === c.id).length;
        const rawScore = scores[c.id] ?? 0;
        return {
          character: c,
          score: rawScore,
          adjustedScore: rawScore - recentCount * 0.5 + Math.random() * 0.2,
        };
      })
      .sort((a, b) => b.adjustedScore - a.adjustedScore);

    const top = ranked[0];
    if (top && top.score >= this.settings.outrageThreshold) {
      return { character: top.character, score: top.score, scores };
    }
    return null;
  }

  async runLoop(epoch) {
    let pendingInterrupt = null;

    try {
      while (
        epoch === this.turnEpoch &&
        !this.paused &&
        this.botTurnsSinceUser < this.settings.maxAutoTurns
      ) {
        const active = this.getActiveCharacters();
        if (active.length === 0) break;

        const controller = new AbortController();
        this.activeAbortController = controller;
        const { signal } = controller;

        await this.waitWhileUserTyping(signal);
        if (epoch !== this.turnEpoch || signal.aborted) return;

        const dialogueMessages = this.messages.filter((m) => m.role !== 'system');
        const transcript = formatTranscript(dialogueMessages, 60);
        const sharedSystem = buildSharedRoomSystemPrompt(active);
        const sharedPrefix = buildSharedTranscriptBlock(transcript);
        const lastMsg = dialogueMessages[dialogueMessages.length - 1];

        let speaker = null;
        let replyToId = null;
        let contextNote = '';
        let isOutrageInterjection = false;

        if (pendingInterrupt) {
          speaker = pendingInterrupt.character;
          replyToId = pendingInterrupt.interruptedMessage.id;
          contextNote = buildInterruptContextNote(speaker, pendingInterrupt.interruptedMessage);
          isOutrageInterjection = true;
          pendingInterrupt = null;
        } else {
          this.setStatus('thinking', null, 'Reading the room...');
          const candidates =
            active.length > 1 && lastMsg?.role === 'assistant'
              ? active.filter((c) => c.id !== lastMsg.authorId)
              : active;

          const forceSpeak = this.botTurnsSinceUser === 0;
          const pick = await this.pickNextSpeaker(
            candidates,
            sharedSystem,
            sharedPrefix,
            signal,
            forceSpeak
          );
          if (epoch !== this.turnEpoch || signal.aborted) return;
          if (!pick) break;

          speaker = pick.character;
          if (lastMsg?.role === 'user' && lastMsg.replyToId) {
            replyToId = lastMsg.id;
          }
        }

        this.setStatus(
          'typing',
          speaker,
          isOutrageInterjection
            ? `${speaker.name} is jumping in outraged!`
            : `${speaker.name} is thinking...`
        );

        const rawReply = await this.callLLM({
          systemPrompt: sharedSystem,
          cachedPrefix: sharedPrefix,
          userPrompt: buildCharacterTurnInstruction(speaker, contextNote, this.botTurnsSinceUser),
          maxTokens: isOutrageInterjection ? 300 : 450,
          temperature: 0.9,
          signal,
        });

        if (epoch !== this.turnEpoch || signal.aborted) return;

        const fullText = cleanReply(rawReply, speaker.name);
        if (!fullText) {
          this.botTurnsSinceUser += 1;
          continue;
        }

        await this.waitWhileUserTyping(signal);
        if (epoch !== this.turnEpoch || signal.aborted) return;

        const msg = {
          id: makeId('bot'),
          role: 'assistant',
          authorId: speaker.id,
          authorName: speaker.name,
          authorColor: speaker.color,
          authorInitials: speaker.initials,
          authorSubtitle: speaker.subtitle,
          text: '',
          replyToId,
          isOutrageInterjection,
          streaming: true,
          timestamp: Date.now(),
        };

        this.activeStream = { message: msg, emittedText: '' };
        this.setStatus('streaming', speaker, `${speaker.name} is speaking...`);
        this.emitEvent('message_start', msg);

        const chunks = splitIntoWordChunks(fullText);
        const listeners = active.filter((c) => c.id !== speaker.id);
        const recentBots = this.messages.filter((m) => m.role === 'assistant');
        const cooldown = Number(this.settings.outrageCooldownTurns ?? 3);
        const recentHadOutrage =
          cooldown > 0 &&
          recentBots.slice(-cooldown).some((m) => m.interruptedBy?.kind === 'outrage');
        const canBeInterrupted =
          this.settings.outrageInterrupts &&
          !isOutrageInterjection &&
          !recentHadOutrage &&
          listeners.length > 0 &&
          fullText.length >= 65 &&
          this.botTurnsSinceUser + 1 < this.settings.maxAutoTurns;

        let outrageResult = null;
        let outragePromise = null;
        const outrageController = new AbortController();
        const onMainAbort = () => outrageController.abort();
        signal.addEventListener('abort', onMainAbort, { once: true });

        const previewIdx = Math.max(4, Math.floor(chunks.length * 0.5));
        const previewText = chunks.slice(0, previewIdx).join('').trim();

        if (canBeInterrupted && previewText.length >= 30) {
          outragePromise = this.checkOutrage(
            listeners,
            speaker,
            previewText,
            sharedSystem,
            sharedPrefix,
            outrageController.signal
          )
            .then((res) => {
              outrageResult = res;
              return res;
            })
            .catch(() => null);
        }

        const charsPerSec = Math.max(5, Number(this.settings.streamCharsPerSec) || 15);
        let wasCutOffByOutrage = false;
        const minCutIndex = Math.max(4, Math.floor(chunks.length * 0.38));
        const maxCutIndex = Math.max(minCutIndex + 1, chunks.length - 3);

        for (let i = 0; i < chunks.length; i += 1) {
          await this.waitWhileUserTyping(signal, {
            phase: 'streaming',
            speakerId: speaker.id,
            speakerName: speaker.name,
            detail: `${speaker.name} is speaking...`,
          });
          if (epoch !== this.turnEpoch || signal.aborted) return;

          const chunk = chunks[i];
          this.activeStream.emittedText += chunk;
          this.emitEvent('message_delta', {
            id: msg.id,
            delta: chunk,
            text: this.activeStream.emittedText,
          });

          if (outrageResult && i >= minCutIndex && i <= maxCutIndex) {
            wasCutOffByOutrage = true;
            break;
          }

          const delayMs = Math.max(30, Math.round((chunk.length / charsPerSec) * 1000));
          await sleepAbortable(delayMs, signal);
          if (epoch !== this.turnEpoch || signal.aborted) return;

          if (outrageResult && i >= minCutIndex && i <= maxCutIndex) {
            wasCutOffByOutrage = true;
            break;
          }
        }

        signal.removeEventListener('abort', onMainAbort);
        outrageController.abort();

        if (epoch !== this.turnEpoch || signal.aborted) return;

        const spokenText = this.activeStream.emittedText.trimEnd();
        this.activeStream = null;

        if (wasCutOffByOutrage && outrageResult) {
          const sealed = {
            ...msg,
            text: spokenText.endsWith("--") ? spokenText : `${spokenText}--`,
            streaming: false,
            interruptedBy: {
              id: outrageResult.character.id,
              name: outrageResult.character.name,
              kind: 'outrage',
              score: outrageResult.score,
            },
          };
          this.messages.push(sealed);
          this.emitEvent('message_finalized', sealed);
          this.emitEvent('outrage_interrupt', {
            interrupter: outrageResult.character,
            interruptedMessage: sealed,
            score: outrageResult.score,
          });
          this.botTurnsSinceUser += 1;
          pendingInterrupt = {
            character: outrageResult.character,
            interruptedMessage: sealed,
            score: outrageResult.score,
          };
          await sleepAbortable(350, signal);
          continue;
        } else {
          if (outragePromise) outragePromise.catch(() => {});
          const sealed = {
            ...msg,
            text: spokenText,
            streaming: false,
          };
          this.messages.push(sealed);
          this.emitEvent('message_finalized', sealed);
          this.botTurnsSinceUser += 1;
        }

        if (this.botTurnsSinceUser < this.settings.maxAutoTurns) {
          this.setStatus('waiting', null, 'Listening...');
          await sleepAbortable(this.settings.turnPauseMs, signal);
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError' || epoch !== this.turnEpoch) {
        return;
      }
      this.activeStream = null;
      this.lastError = redactSecrets(
        err?.message || String(err),
        this.settings.apiKey ? [this.settings.apiKey] : []
      );
      this.emitEvent('error', {
        message: this.lastError,
        ...(err?.code ? { code: err.code } : {}),
      });
    } finally {
      if (epoch === this.turnEpoch) {
        this.activeAbortController = null;
        this.setStatus('idle');
      }
    }
  }
}
