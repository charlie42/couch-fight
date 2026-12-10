import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CHARACTERS } from '../shared/characters.js';
import { RoomOrchestrator } from '../shared/orchestrator.js';
import {
  BROWSER_SESSION_KEY,
  MAX_PERSISTED_MESSAGES,
  loadBrowserSession,
  saveBrowserSession,
  clearBrowserSession,
} from '../src/browserSessionStorage.js';

function createMockStorage({ failAboveBytes = Infinity } = {}) {
  const data = new Map();
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      const str = String(value);
      if (str.length > failAboveBytes) {
        throw new Error('QuotaExceededError');
      }
      data.set(key, str);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test('saveBrowserSession and loadBrowserSession round-trip messages, characters, and usage', () => {
  const storage = createMockStorage();
  const customChars = [
    ...DEFAULT_CHARACTERS.map((c) => ({ ...c })),
    {
      id: 'carl-rogers',
      name: 'Carl Rogers',
      subtitle: 'Person-Centered Therapy',
      color: '#10b981',
      initials: 'CR',
      enabled: true,
    },
  ];
  customChars[3].enabled = false;

  const messages = [
    {
      id: 'usr_1',
      role: 'user',
      authorId: 'user',
      authorName: 'You',
      text: 'I keep procrastinating on my project.',
      replyToId: null,
      timestamp: 1700000001000,
    },
    {
      id: 'msg_1',
      role: 'assistant',
      authorId: 'carl-jung',
      authorName: 'Carl Jung',
      authorSubtitle: 'Analytical Psychology',
      authorColor: '#8b5cf6',
      authorInitials: 'CJ',
      text: 'What are you avoiding in the shadow--',
      replyToId: 'usr_1',
      streaming: false,
      interruptedBy: {
        id: 'alfred-adler',
        name: 'Alfred Adler',
        kind: 'outrage',
        score: 9,
      },
      timestamp: 1700000002000,
    },
    {
      id: 'msg_2',
      role: 'assistant',
      authorId: 'alfred-adler',
      authorName: 'Alfred Adler',
      authorSubtitle: 'Individual Psychology',
      authorColor: '#f59e0b',
      authorInitials: 'AA',
      text: 'It is fear of being tested, not a mystical shadow.',
      replyToId: 'msg_1',
      streaming: false,
      isOutrageInterjection: true,
      timestamp: 1700000003000,
    },
    {
      id: 'msg_live',
      role: 'assistant',
      authorId: 'aaron-beck',
      authorName: 'Aaron Beck',
      text: 'Still streaming...',
      streaming: true,
      timestamp: 1700000004000,
    },
    {
      id: 'sys_1',
      role: 'system',
      authorId: 'system',
      authorName: 'System',
      text: 'Carl Rogers joined the consultation.',
      timestamp: 1700000005000,
    },
  ];

  const usage = {
    calls: 3,
    promptTokens: 450,
    completionTokens: 90,
    cachedTokens: 200,
    costUsd: 0.0012,
  };

  assert.equal(saveBrowserSession({ characters: customChars, messages, usage }, storage), true);
  assert.ok(storage.data.has(BROWSER_SESSION_KEY));

  const loaded = loadBrowserSession(storage);
  assert.ok(loaded);
  assert.equal(loaded.characters.length, 5);
  assert.equal(loaded.characters[3].enabled, false);
  assert.equal(loaded.characters[4].name, 'Carl Rogers');
  // Streaming message must be excluded
  assert.equal(loaded.messages.length, 4);
  assert.equal(loaded.messages[1].interruptedBy.kind, 'outrage');
  assert.equal(loaded.messages[1].interruptedBy.score, 9);
  assert.equal(loaded.messages[2].isOutrageInterjection, true);
  assert.equal(loaded.messages[3].role, 'system');
  assert.deepEqual(loaded.usage, usage);
});

test('saveBrowserSession removes storage key when chat is empty and roster is default', () => {
  const storage = createMockStorage();
  saveBrowserSession(
    {
      characters: DEFAULT_CHARACTERS,
      messages: [
        {
          id: 'usr_1',
          role: 'user',
          authorId: 'user',
          authorName: 'You',
          text: 'Hello',
          timestamp: 1700000000000,
        },
      ],
      usage: { calls: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 0, costUsd: 0 },
    },
    storage
  );
  assert.equal(storage.data.has(BROWSER_SESSION_KEY), true);

  // Clearing messages + usage with default roster deletes the key completely
  saveBrowserSession(
    {
      characters: DEFAULT_CHARACTERS,
      messages: [],
      usage: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
    },
    storage
  );
  assert.equal(storage.data.has(BROWSER_SESSION_KEY), false);
});

test('loadBrowserSession sanitizes corrupted data, rejects bad colors/versions, and caps length', () => {
  const storage = createMockStorage();

  // Corrupt JSON
  storage.setItem(BROWSER_SESSION_KEY, '{not valid json');
  assert.equal(loadBrowserSession(storage), null);

  // Wrong version
  storage.setItem(BROWSER_SESSION_KEY, JSON.stringify({ version: 99, messages: [] }));
  assert.equal(loadBrowserSession(storage), null);

  // Malicious color & duplicate IDs & > MAX_PERSISTED_MESSAGES
  const manyMessages = [];
  for (let i = 0; i < MAX_PERSISTED_MESSAGES + 25; i += 1) {
    manyMessages.push({
      id: `usr_${i}`,
      role: 'user',
      authorId: 'user',
      authorName: 'You',
      text: `Message ${i}`,
      timestamp: 1700000000000 + i,
    });
  }
  manyMessages.push({
    id: `usr_${MAX_PERSISTED_MESSAGES + 24}`, // duplicate ID
    role: 'user',
    authorId: 'user',
    authorName: 'You',
    text: 'Duplicate',
    timestamp: 1700000999999,
  });

  storage.setItem(
    BROWSER_SESSION_KEY,
    JSON.stringify({
      version: 1,
      characters: [
        {
          id: 'bad-color',
          name: 'Test Thinker',
          subtitle: 'School',
          color: 'red; background:url(javascript:alert(1))',
          initials: 'TT',
          enabled: true,
        },
      ],
      messages: manyMessages,
      usage: { calls: -5, promptTokens: 'NaN', completionTokens: 12, cachedTokens: 3, costUsd: -1 },
    })
  );

  const loaded = loadBrowserSession(storage);
  assert.ok(loaded);
  assert.equal(loaded.characters.length, 1);
  assert.equal(loaded.characters[0].color, '#8b5cf6');
  assert.equal(loaded.messages.length, MAX_PERSISTED_MESSAGES - 1);
  assert.equal(loaded.messages[0].id, 'usr_26');
  assert.deepEqual(loaded.usage, {
    calls: 0,
    promptTokens: 0,
    completionTokens: 12,
    cachedTokens: 3,
    costUsd: 0,
  });

  clearBrowserSession(storage);
  assert.equal(storage.data.has(BROWSER_SESSION_KEY), false);
});

test('saveBrowserSession trims message history when storage quota is tight', () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({
    id: `usr_${i}`,
    role: 'user',
    authorId: 'user',
    authorName: 'You',
    text: `Entry ${i}: ${'x'.repeat(80)}`,
    timestamp: 1700000000000 + i,
  }));

  // Allow enough space for ~20 messages + default characters, but not 120 or 60
  const storage = createMockStorage({ failAboveBytes: 5500 });
  const saved = saveBrowserSession({ characters: DEFAULT_CHARACTERS, messages, usage: {} }, storage);
  assert.equal(saved, true);

  const loaded = loadBrowserSession(storage);
  assert.ok(loaded);
  assert.equal(loaded.messages.length, 20);
  assert.equal(loaded.messages[0].id, 'usr_100');
  assert.equal(loaded.messages[19].id, 'usr_119');

  // Trailing streaming items must not crowd out valid messages under tight quota
  const withTrailingStreams = [
    ...messages.slice(0, 10),
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `stream_${i}`,
      role: 'assistant',
      authorId: 'carl-jung',
      authorName: 'Carl Jung',
      text: 'Live chunk...',
      streaming: true,
      timestamp: 1700001000000 + i,
    })),
  ];
  const tightStorage = createMockStorage({ failAboveBytes: 2200 });
  assert.equal(
    saveBrowserSession(
      { characters: DEFAULT_CHARACTERS, messages: withTrailingStreams, usage: {} },
      tightStorage
    ),
    true
  );
  const loadedTight = loadBrowserSession(tightStorage);
  assert.ok(loadedTight);
  assert.equal(loadedTight.messages.length, 5);
  assert.equal(loadedTight.messages[0].id, 'usr_5');
  assert.equal(loadedTight.messages[4].id, 'usr_9');
});

test('RoomOrchestrator hydrates from saved browser session and /CLEAR wipes stored messages', async () => {
  const storage = createMockStorage();

  const persist = (orch) => {
    saveBrowserSession(
      {
        characters: orch.characters,
        messages: orch.messages,
        usage: orch.usage,
      },
      storage
    );
  };

  const completionFn = async ({ userPrompt }) => {
    const usage = {
      promptTokens: 120,
      completionTokens: 20,
      cachedTokens: 80,
      costUsd: 0.0004,
    };
    if (userPrompt.includes('wants to speak next')) {
      return {
        text: JSON.stringify({
          'Carl Jung': 8,
          'Alfred Adler': 2,
          'Aaron Beck': 2,
          'Sigmund Freud': 2,
          'Carl Rogers': 2,
        }),
        usage,
      };
    }
    return { text: 'Notice what you are resisting right now.', usage };
  };

  const orch1 = new RoomOrchestrator(
    {
      provider: 'demo',
      maxAutoTurns: 1,
      outrageInterrupts: false,
      streamCharsPerSec: 120,
      turnPauseMs: 0,
    },
    { completionFn }
  );

  const persistEvents = new Set([
    'message_added',
    'message_finalized',
    'characters_updated',
    'usage_updated',
    'chat_cleared',
  ]);
  orch1.on('event', (evt) => {
    if (persistEvents.has(evt.type)) persist(orch1);
  });

  // Case-insensitive /Invite command
  const inviteRes = orch1.handleUserMessage({ text: '/Invite Carl Rogers' });
  assert.equal(inviteRes.command, 'invite');

  const idlePromise = new Promise((resolve) => {
    let seenBusy = false;
    const onEvt = (evt) => {
      if (evt.type === 'status' && evt.payload.phase !== 'idle') seenBusy = true;
      if (seenBusy && evt.type === 'status' && evt.payload.phase === 'idle') {
        orch1.off('event', onEvt);
        resolve();
      }
    };
    orch1.on('event', onEvt);
  });

  orch1.handleUserMessage({ text: 'Why do I hesitate before starting?' });
  await idlePromise;

  // Simulate full page reload by constructing a fresh orchestrator from storage
  const restored = loadBrowserSession(storage);
  assert.ok(restored);
  const orch2 = new RoomOrchestrator(
    { provider: 'demo', maxAutoTurns: 1, outrageInterrupts: false },
    { initialState: restored, completionFn }
  );
  orch2.on('event', (evt) => {
    if (persistEvents.has(evt.type)) persist(orch2);
  });

  assert.equal(orch2.characters.length, 5);
  assert.ok(orch2.characters.some((c) => c.name === 'Carl Rogers'));
  assert.equal(orch2.messages.length, 3); // system invite + user + Jung
  assert.equal(orch2.messages[2].authorName, 'Carl Jung');
  assert.ok(orch2.usage.calls > 0);

  // Case-insensitive /CLEAR wipes messages and usage from orchestrator and localStorage
  const clearRes = orch2.handleUserMessage({ text: '/CLEAR' });
  assert.equal(clearRes.command, 'clear');
  assert.equal(orch2.messages.length, 0);
  assert.equal(orch2.usage.calls, 0);

  const afterClear = loadBrowserSession(storage);
  assert.ok(afterClear);
  assert.equal(afterClear.messages.length, 0);
  assert.equal(afterClear.usage.calls, 0);
  // Custom roster is still preserved across /clear
  assert.equal(afterClear.characters.length, 5);

  // Case-insensitive /KICK and /Remove
  const kickRes = orch2.handleUserMessage({ text: '/KICK rogers' });
  assert.equal(kickRes.command, 'remove');
  assert.equal(kickRes.character.name, 'Carl Rogers');
  const removeRes = orch2.handleUserMessage({ text: '/Remove Freud' });
  assert.equal(removeRes.command, 'remove');
  assert.equal(removeRes.character.id, 'sigmund-freud');
});

test('browserSessionStorage guards prototype keys, control chars, invalid rosters, and throwing storage', () => {
  const storage = createMockStorage();

  // Prototype keys + control characters in metadata + NUL stripped from text (newline preserved)
  storage.setItem(
    BROWSER_SESSION_KEY,
    JSON.stringify({
      version: 1,
      characters: [
        { id: '__proto__', name: 'Proto', subtitle: 'Bad', color: '#8b5cf6', enabled: true },
        { id: 'constructor', name: 'Ctor', subtitle: 'Bad', color: '#8b5cf6', enabled: true },
        { id: 'toString', name: 'Str', subtitle: 'Bad', color: '#8b5cf6', enabled: true },
        { id: 'bad\nid', name: 'Ctrl', subtitle: 'Bad', color: '#8b5cf6', enabled: true },
        { id: 'valid-one', name: 'Valid One', subtitle: 'Good', color: '#10b981', enabled: true },
      ],
      messages: [
        {
          id: 'bad\rid',
          role: 'user',
          authorId: 'user',
          authorName: 'You',
          text: 'Drop me',
          timestamp: 1700000000000,
        },
        {
          id: 'usr_int',
          role: 'user',
          authorId: 'user',
          authorName: 'You',
          text: 'Line 1\nLine 2\0cleaned',
          interruptedSpeaker: 'Carl Jung',
          replyToId: 'msg_cut',
          timestamp: 1700000001000,
        },
        {
          id: 'msg_cut',
          role: 'assistant',
          authorId: 'carl-jung',
          authorName: 'Carl Jung',
          authorColor: 'red; background:url(javascript:alert(1))',
          text: 'Hold on--',
          interruptedBy: { id: 'user', name: 'You', kind: 'user' },
          timestamp: 1700000000500,
        },
      ],
      usage: { calls: true, promptTokens: '100', completionTokens: 5, cachedTokens: 0, costUsd: 0 },
    })
  );

  const loaded = loadBrowserSession(storage);
  assert.ok(loaded);
  assert.equal(loaded.characters.length, 1);
  assert.equal(loaded.characters[0].id, 'valid-one');
  assert.equal(loaded.messages.length, 2);
  assert.equal(loaded.messages[0].text, 'Line 1\nLine 2cleaned');
  assert.equal(loaded.messages[0].interruptedSpeaker, 'Carl Jung');
  assert.equal(loaded.messages[1].interruptedBy.kind, 'user');
  assert.equal(loaded.messages[1].authorColor, undefined);
  assert.equal(loaded.usage.calls, 0);
  assert.equal(loaded.usage.promptTokens, 0);
  assert.equal(loaded.usage.completionTokens, 5);

  // All-invalid characters fall back to undefined (so RoomOrchestrator uses defaults)
  storage.setItem(
    BROWSER_SESSION_KEY,
    JSON.stringify({ version: 1, characters: [{ bad: 1 }], messages: [], usage: {} })
  );
  assert.equal(loadBrowserSession(storage).characters, undefined);

  // Explicitly empty characters array is preserved
  storage.setItem(
    BROWSER_SESSION_KEY,
    JSON.stringify({ version: 1, characters: [], messages: [], usage: {} })
  );
  assert.deepEqual(loadBrowserSession(storage).characters, []);

  // Null or throwing storage never crashes
  assert.equal(loadBrowserSession(null), null);
  assert.equal(saveBrowserSession({ characters: [], messages: [], usage: {} }, null), false);
  assert.equal(clearBrowserSession(null), false);

  const brokenStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
    removeItem() {
      throw new Error('SecurityError');
    },
  };
  assert.equal(loadBrowserSession(brokenStorage), null);
  assert.equal(saveBrowserSession({ characters: [], messages: [], usage: {} }, brokenStorage), false);
  assert.equal(clearBrowserSession(brokenStorage), false);
});

test('clearing messages under quota pressure wipes old saved chat even with custom roster', () => {
  const customChars = [
    ...DEFAULT_CHARACTERS.map((c) => ({ ...c })),
    {
      id: 'carl-rogers',
      name: 'Carl Rogers',
      subtitle: 'Person-Centered Therapy',
      color: '#10b981',
      initials: 'CR',
      enabled: true,
    },
  ];
  const data = new Map();
  let blockWrites = false;
  const storage = {
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      if (blockWrites) throw new Error('QuotaExceededError');
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
  };

  saveBrowserSession(
    {
      characters: customChars,
      messages: [
        {
          id: 'usr_1',
          role: 'user',
          authorId: 'user',
          authorName: 'You',
          text: 'Private thought',
          timestamp: 1700000000000,
        },
      ],
      usage: { calls: 1, promptTokens: 20, completionTokens: 10, cachedTokens: 0, costUsd: 0 },
    },
    storage
  );
  assert.equal(data.has(BROWSER_SESSION_KEY), true);

  // Quota is full when user clears chat -> old messages must still be removed
  blockWrites = true;
  const saved = saveBrowserSession(
    {
      characters: customChars,
      messages: [],
      usage: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
    },
    storage
  );
  assert.equal(saved, false);
  assert.equal(data.has(BROWSER_SESSION_KEY), false);
});

test('RoomOrchestrator snapshot and character events return fresh array copies for React state', () => {
  const orch = new RoomOrchestrator();
  const snap = orch.getSnapshot();
  const emitted = [];
  orch.on('event', (evt) => {
    if (evt.type === 'characters_updated') emitted.push(evt.payload);
  });

  orch.toggleCharacter('carl-jung', false);
  assert.equal(emitted.length, 1);
  assert.notEqual(emitted[0], snap.characters);
  assert.equal(snap.characters[0].enabled, true);
  assert.equal(emitted[0][0].enabled, false);

  orch.removeCharacter('sigmund-freud');
  assert.equal(emitted.length, 2);
  assert.notEqual(emitted[1], emitted[0]);
  assert.equal(emitted[0].length, 4);
  assert.equal(emitted[1].length, 3);
});
