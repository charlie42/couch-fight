import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.js';
import { RoomOrchestrator } from '../server/orchestrator.js';

const distIndexPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist',
  'index.html'
);

function waitForEvent(orchestrator, predicate, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      orchestrator.off('event', onEvent);
      reject(new Error('Timed out waiting for orchestrator event'));
    }, timeoutMs);

    function onEvent(evt) {
      if (predicate(evt)) {
        clearTimeout(timer);
        orchestrator.off('event', onEvent);
        resolve(evt);
      }
    }

    orchestrator.on('event', onEvent);
  });
}

function waitForIdleAfterBusy(orchestrator, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let seenBusy = false;
    const timer = setTimeout(() => {
      orchestrator.off('event', onEvent);
      reject(new Error('Timed out waiting for orchestrator to return to idle'));
    }, timeoutMs);

    function onEvent(evt) {
      if (evt.type === 'status' && evt.payload.phase !== 'idle') seenBusy = true;
      if (seenBusy && evt.type === 'status' && evt.payload.phase === 'idle') {
        clearTimeout(timer);
        orchestrator.off('event', onEvent);
        resolve();
      }
    }

    orchestrator.on('event', onEvent);
  });
}

function connectSse(url, timeoutMs = 6000) {
  const events = [];
  let closing = false;
  let settledSnapshot = false;
  let settledIdle = false;
  let seenBusy = false;
  let resolveSnapshot;
  let rejectSnapshot;
  let resolveIdle;
  let rejectIdle;

  const snapshotTimer = setTimeout(() => {
    if (!settledSnapshot) {
      settledSnapshot = true;
      rejectSnapshot(new Error('Timed out waiting for SSE snapshot event'));
    }
  }, timeoutMs);

  const idleTimer = setTimeout(() => {
    if (!settledIdle) {
      settledIdle = true;
      rejectIdle(new Error('Timed out waiting for SSE stream to reach idle'));
    }
  }, timeoutMs);

  const failAll = (err) => {
    if (closing) return;
    if (!settledSnapshot) {
      settledSnapshot = true;
      clearTimeout(snapshotTimer);
      rejectSnapshot(err);
    }
    if (!settledIdle) {
      settledIdle = true;
      clearTimeout(idleTimer);
      rejectIdle(err);
    }
  };

  const snapshotReady = new Promise((resolve, reject) => {
    resolveSnapshot = resolve;
    rejectSnapshot = reject;
  });

  const idleAfterBusy = new Promise((resolve, reject) => {
    resolveIdle = resolve;
    rejectIdle = reject;
  });
  // Avoid unhandledRejection if caller fails before awaiting idleAfterBusy
  idleAfterBusy.catch(() => {});

  const req = http.get(url, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      failAll(new Error(`Unexpected SSE HTTP status: ${res.statusCode}`));
      return;
    }
    const contentType = res.headers['content-type'] || '';
    if (!/text\/event-stream/i.test(contentType)) {
      res.resume();
      failAll(new Error(`Unexpected SSE content-type: ${contentType}`));
      return;
    }

    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk;
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const line = frame.trim();
        if (!line.startsWith('data:')) continue;
        try {
          const evt = JSON.parse(line.slice(5).trim());
          events.push(evt);
          if (evt.type === 'snapshot' && !settledSnapshot) {
            settledSnapshot = true;
            clearTimeout(snapshotTimer);
            resolveSnapshot(evt);
          }
          if (evt.type === 'status' && evt.payload.phase !== 'idle') seenBusy = true;
          if (seenBusy && evt.type === 'status' && evt.payload.phase === 'idle' && !settledIdle) {
            settledIdle = true;
            clearTimeout(idleTimer);
            resolveIdle();
          }
        } catch (err) {
          failAll(err);
        }
      }
    });
    res.on('error', failAll);
  });

  req.on('error', failAll);

  return {
    events,
    snapshotReady,
    idleAfterBusy,
    close() {
      closing = true;
      clearTimeout(snapshotTimer);
      clearTimeout(idleTimer);
      req.destroy();
    },
  };
}

describe('RoomOrchestrator', { concurrency: 3 }, () => {

test('outraged psychologist interrupts another psychologist mid-sentence', async () => {
  let outrageTriggered = false;

  const mockHandler = async ({ turnPrompt }) => {
    // Batch or individual bidding
    if (
      turnPrompt.includes('wants to speak next') ||
      turnPrompt.includes('how strongly you want to speak next')
    ) {
      return JSON.stringify({
        'Carl Jung': 9,
        'Alfred Adler': 5,
        'Aaron Beck': 6,
        'Sigmund Freud': 4,
      });
    }

    // Outrage check while Jung is speaking
    if (turnPrompt.includes('is mid-sentence saying:')) {
      outrageTriggered = true;
      return JSON.stringify({
        'Alfred Adler': 4,
        'Aaron Beck': 9,
        'Sigmund Freud': 5,
      });
    }

    // Aaron Beck's outraged interjection
    if (turnPrompt.includes('as Aaron Beck') && turnPrompt.includes('MID-SENTENCE')) {
      return 'Hold on, Carl--there is zero empirical evidence for a collective shadow causing procrastination! Let us look at the actual automatic thought right before they avoid the task.';
    }

    // Carl Jung's long initial statement (gets cut off mid-sentence!)
    if (turnPrompt.includes('as Carl Jung')) {
      return 'Your procrastination is clearly the archetypal shadow sabotaging your conscious ego because you refuse to integrate the dark mythical forces lurking beneath your persona and dreams.';
    }

    return 'Let us examine this from a grounded perspective.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: true,
      outrageThreshold: 8,
      maxAutoTurns: 2,
      streamCharsPerSec: 120,
      turnPauseMs: 50,
    });

    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);

    const res = await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'I keep procrastinating on my project.' }),
    });
    const body = await res.json();
    assert.equal(body.ok, true);

    await idlePromise;

    assert.equal(outrageTriggered, true, 'Outrage check should have fired');
    const msgs = srv.orchestrator.messages;
    // User msg + cut-off Jung msg + outraged Beck interjection
    assert.equal(msgs.length, 3);
    assert.equal(msgs[1].authorName, 'Carl Jung');
    assert.equal(msgs[1].interruptedBy?.name, 'Aaron Beck');
    assert.equal(msgs[1].interruptedBy?.kind, 'outrage');
    assert.ok(msgs[1].text.endsWith("--"), `Expected mid-sentence cutoff, got: ${msgs[1].text}`);
    assert.ok(
      msgs[1].text.length < 160,
      `Expected truncated speech, got full length (${msgs[1].text.length})`
    );

    assert.equal(msgs[2].authorName, 'Aaron Beck');
    assert.equal(msgs[2].isOutrageInterjection, true);
    assert.equal(msgs[2].replyToId, msgs[1].id);
  } finally {
    await srv.close();
  }
});

test('user interrupts a streaming psychologist mid-sentence and replies to specific speaker', async () => {
  let freudTurnCount = 0;

  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({
        'Carl Jung': 4,
        'Alfred Adler': 5,
        'Aaron Beck': 4,
        'Sigmund Freud': 9,
      });
    }
    if (turnPrompt.includes('is mid-sentence saying:')) {
      return JSON.stringify({ 'Carl Jung': 2, 'Alfred Adler': 2, 'Aaron Beck': 2 });
    }
    if (turnPrompt.includes('as Sigmund Freud')) {
      freudTurnCount += 1;
      if (freudTurnCount === 1) {
        return 'Clearly this entire hesitation traces back to an unresolved Oedipal conflict from early childhood where parental authority crushed your instinctual drives into neurotic avoidance.';
      }
      return 'Aha, interrupting me so defensively only confirms the resistance I was about to uncover!';
    }
    if (turnPrompt.includes('as Alfred Adler')) {
      return 'Forget the past for a moment--what social purpose does this perfectionism serve right now?';
    }
    return 'Interesting.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 45, // Slow enough to interrupt mid-sentence cleanly
      turnPauseMs: 50,
    });

    // Wait until Freud has emitted at least 35 chars, then interrupt as the user!
    const midStreamPromise = waitForEvent(
      srv.orchestrator,
      (evt) => evt.type === 'message_delta' && evt.payload.text.length >= 35
    );

    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Why do I hesitate before launching things?' }),
    });

    await midStreamPromise;

    // Now interrupt Freud mid-sentence!
    const idleAfterInterrupt = waitForEvent(
      srv.orchestrator,
      (evt) => evt.type === 'status' && evt.payload.phase === 'idle'
    );

    const interruptRes = await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Wait no, my parents were super supportive!' }),
    });
    const interruptJson = await interruptRes.json();
    assert.equal(interruptJson.ok, true);
    assert.equal(interruptJson.interrupted?.authorName, 'Sigmund Freud');

    await idleAfterInterrupt;

    const msgs = srv.orchestrator.messages;
    // User1, Freud (cut off by You), User2 (interrupt), Freud (reacting to direct reply/interrupt)
    assert.equal(msgs.length, 4);
    assert.equal(msgs[1].authorName, 'Sigmund Freud');
    assert.equal(msgs[1].interruptedBy?.kind, 'user');
    assert.ok(msgs[1].text.endsWith("--"));
    assert.ok(msgs[1].text.length < 130);
    assert.equal(msgs[2].text, 'Wait no, my parents were super supportive!');
    assert.equal(msgs[3].authorName, 'Sigmund Freud');
    assert.ok(msgs[3].text.includes('interrupting me'));

    // Also test /invite slash command + direct reply targeting
    const inviteRes = await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/invite Carl Rogers' }),
    });
    const inviteJson = await inviteRes.json();
    assert.equal(inviteJson.command, 'invite');
    assert.equal(inviteJson.character.name, 'Carl Rogers');
    assert.ok(srv.orchestrator.characters.some((c) => c.name === 'Carl Rogers'));
  } finally {
    await srv.close();
  }
});

test('bots pause typing while the user is typing and resume when the user stops', async () => {
  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 3, 'Aaron Beck': 3, 'Sigmund Freud': 3 });
    }
    if (turnPrompt.includes('is mid-sentence saying:')) {
      return JSON.stringify({ 'Alfred Adler': 1, 'Aaron Beck': 1, 'Sigmund Freud': 1 });
    }
    return 'Let us pause and examine carefully what this quiet hesitation might be pointing toward in your life right now.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 35,
      turnPauseMs: 50,
    });

    const firstDelta = waitForEvent(
      srv.orchestrator,
      (evt) => evt.type === 'message_delta' && evt.payload.text.length >= 15
    );

    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' }),
    });

    const deltaEvt = await firstDelta;
    const lenAtPause = deltaEvt.payload.text.length;

    // Simulate user typing -> wait deterministically for holding state before measuring zero deltas
    const holdingPromise = waitForEvent(
      srv.orchestrator,
      (evt) => evt.type === 'status' && evt.payload.phase === 'holding'
    );
    await fetch(`http://127.0.0.1:${srv.port}/api/control/typing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ typing: true }),
    });
    await holdingPromise;

    let deltasWhileHolding = 0;
    const countDeltas = (evt) => {
      if (evt.type === 'message_delta') deltasWhileHolding += 1;
    };
    srv.orchestrator.on('event', countDeltas);
    await new Promise((r) => setTimeout(r, 350));
    srv.orchestrator.off('event', countDeltas);

    assert.equal(deltasWhileHolding, 0, 'Should not emit deltas while user is typing');
    assert.equal(srv.orchestrator.status.phase, 'holding');
    assert.ok(srv.orchestrator.activeStream.emittedText.length >= lenAtPause);

    // Stop typing -> bot should resume and finish cleanly
    const idlePromise = waitForEvent(
      srv.orchestrator,
      (evt) => evt.type === 'status' && evt.payload.phase === 'idle'
    );
    await fetch(`http://127.0.0.1:${srv.port}/api/control/typing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ typing: false }),
    });
    await idlePromise;

    assert.equal(srv.orchestrator.messages.length, 2);
    assert.ok(srv.orchestrator.messages[1].text.endsWith('right now.'));
  } finally {
    await srv.close();
  }
});

test('outrage cooldown prevents back-to-back outrage cutoffs within outrageCooldownTurns', async () => {
  let outrageChecks = 0;
  let bidRound = 0;

  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      bidRound += 1;
      if (bidRound === 1) {
        return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 4, 'Aaron Beck': 5, 'Sigmund Freud': 4 });
      }
      return JSON.stringify({ 'Carl Jung': 3, 'Alfred Adler': 9, 'Aaron Beck': 3, 'Sigmund Freud': 4 });
    }
    if (turnPrompt.includes('is mid-sentence saying:')) {
      outrageChecks += 1;
      return JSON.stringify({ 'Alfred Adler': 4, 'Aaron Beck': 9, 'Sigmund Freud': 4 });
    }
    if (turnPrompt.includes('as Aaron Beck') && turnPrompt.includes('MID-SENTENCE')) {
      return 'Hold on, Carl--test that claim empirically!';
    }
    if (turnPrompt.includes('as Carl Jung')) {
      return 'Procrastination arises when the archetypal shadow rebels against conscious ego goals relentlessly.';
    }
    if (turnPrompt.includes('as Alfred Adler')) {
      return 'Avoidance protects fragile self-esteem from failing publicly in front of other people.';
    }
    return 'Let us consider this carefully.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: true,
      outrageThreshold: 8,
      outrageCooldownTurns: 2,
      maxAutoTurns: 3,
      streamCharsPerSec: 120,
      turnPauseMs: 15,
    });

    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Why do I stall before finishing projects?' }),
    });
    await idlePromise;

    // Only turn 1 (Jung) should trigger outrage; turn 3 (Adler) is within cooldown=2 so outrage must NOT run
    assert.equal(outrageChecks, 1, 'Outrage check should be suppressed during cooldown');
    const msgs = srv.orchestrator.messages;
    assert.equal(msgs.length, 4); // User, Jung (cut off), Beck (outrage), Adler (uninterrupted)
    assert.equal(msgs[1].authorName, 'Carl Jung');
    assert.equal(msgs[1].interruptedBy?.kind, 'outrage');
    assert.equal(msgs[2].authorName, 'Aaron Beck');
    assert.equal(msgs[2].isOutrageInterjection, true);
    assert.equal(msgs[3].authorName, 'Alfred Adler');
    assert.equal(msgs[3].interruptedBy, undefined);
    assert.ok(msgs[3].text.endsWith('other people.'));
  } finally {
    await srv.close();
  }
});

test('bare whole-word last-name mention routes directly while multi-name mention falls back to bidding', async () => {
  let bidCalls = 0;

  const mockHandler = async ({ turnPrompt }) => {
    if (
      turnPrompt.includes('wants to speak next') ||
      turnPrompt.includes('how strongly you want to speak next')
    ) {
      bidCalls += 1;
      return JSON.stringify({ 'Carl Jung': 4, 'Alfred Adler': 5, 'Aaron Beck': 9, 'Sigmund Freud': 6 });
    }
    if (turnPrompt.includes('as Alfred Adler')) return 'Social interest matters.';
    if (turnPrompt.includes('as Aaron Beck')) return 'Check the evidence.';
    return 'Noted.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 120,
      turnPauseMs: 10,
    });

    // 1. Single bare whole-word last-name mention -> routes directly to Alfred Adler with 0 bid calls
    const idle1 = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'what adler is saying makes sense' }),
    });
    await idle1;
    assert.equal(bidCalls, 0, 'Single last-name mention should skip bidding');
    assert.equal(srv.orchestrator.messages[1].authorName, 'Alfred Adler');

    // 2. Partial word ("beckoned") should NOT match Beck -> falls back to bidding
    const idle2 = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'I feel beckoned to try something new.' }),
    });
    await idle2;
    assert.equal(bidCalls, 1, 'Substring inside another word must not trigger mention routing');

    // 3. Multi-name mention -> falls back to bidding (Aaron Beck wins the bid)
    const idle3 = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'what do adler and freud disagree on?' }),
    });
    await idle3;
    assert.equal(bidCalls, 2, 'Multi-name mention must fall back to bidding');
    assert.equal(srv.orchestrator.messages[5].authorName, 'Aaron Beck');
  } finally {
    await srv.close();
  }
});

test('recency fairness penalty prevents a recent speaker from dominating tied bids', async () => {
  const mockHandler = async () =>
    JSON.stringify({
      'Carl Jung': 8,
      'Alfred Adler': 8,
      'Aaron Beck': 4,
      'Sigmund Freud': 4,
    });

  const orchestrator = new RoomOrchestrator(
    { provider: 'mock', biddingMode: 'batch', speakThreshold: 6 },
    { mockHandler }
  );

  // Seed recent history where Carl Jung spoke twice in the last 4 assistant turns
  orchestrator.messages.push(
    { id: 'b1', role: 'assistant', authorId: 'carl-jung', authorName: 'Carl Jung', text: 'First.' },
    { id: 'b2', role: 'assistant', authorId: 'aaron-beck', authorName: 'Aaron Beck', text: 'Second.' },
    { id: 'b3', role: 'assistant', authorId: 'carl-jung', authorName: 'Carl Jung', text: 'Third.' },
    { id: 'u1', role: 'user', authorId: 'user', authorName: 'You', text: 'What next?' }
  );

  const active = orchestrator.getActiveCharacters();
  // Penalty for Jung is 2 * 0.9 = 1.8 vs 0 for Adler, well above 0.25 jitter -> Adler always wins
  for (let i = 0; i < 10; i += 1) {
    const pick = await orchestrator.pickNextSpeaker(active, 'sys', 'prefix', null, false);
    assert.equal(pick.character.id, 'alfred-adler');
    assert.equal(pick.score, 8);
  }
});

test('progressive speaking threshold yields the floor back to the user on turn 2 when bids fall short', async () => {
  let bidCalls = 0;

  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      bidCalls += 1;
      // Top score is always 7:
      // turn 0: forceSpeak = true -> passes
      // turn 1: effectiveThreshold = 6 -> 7 >= 6 passes
      // turn 2: effectiveThreshold = max(6 + 2, 8) = 8 -> 7 < 8 yields floor!
      return JSON.stringify({
        'Carl Jung': 7,
        'Alfred Adler': 7,
        'Aaron Beck': 5,
        'Sigmund Freud': 5,
      });
    }
    return 'Brief grounded remark.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      speakThreshold: 6,
      maxAutoTurns: 4,
      streamCharsPerSec: 120,
      turnPauseMs: 10,
    });

    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'I feel stuck at work.' }),
    });
    await idlePromise;

    assert.equal(bidCalls, 3, 'Should bid on turns 0, 1, and 2 before yielding');
    // User message + 2 bot turns (stopped short of maxAutoTurns=4)
    assert.equal(srv.orchestrator.messages.length, 3);
    assert.equal(srv.orchestrator.botTurnsSinceUser, 2);
  } finally {
    await srv.close();
  }
});

test('controls, slash commands, and character mute/unmute/remove endpoints work end-to-end', async () => {
  let turnCounter = 0;
  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({
        'Carl Jung': 9,
        'Alfred Adler': 7,
        'Aaron Beck': 8,
        'Sigmund Freud': 6,
      });
    }
    turnCounter += 1;
    if (turnCounter === 1) {
      return 'Let us take a slow and careful look at every single detail before deciding anything.';
    }
    return `Short reply ${turnCounter}.`;
  };

  const srv = await createServer({ port: 0, mockHandler });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 45,
      turnPauseMs: 10,
    });

    // Start a message, wait for first delta, then pause mid-stream
    const firstDelta = waitForEvent(srv.orchestrator, (e) => e.type === 'message_delta');
    await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello everyone' }),
    });
    await firstDelta;

    const pauseRes = await fetch(`${base}/api/control/pause`, { method: 'POST' });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).paused, true);
    assert.equal(srv.orchestrator.paused, true);
    assert.equal(srv.orchestrator.status.phase, 'idle');
    assert.equal(srv.orchestrator.activeStream, null);

    // Speed up for remaining turns
    srv.orchestrator.updateSettings({ streamCharsPerSec: 120 });

    // Resume -> triggers a bot turn because dialogue exists
    const idleAfterResume = waitForIdleAfterBusy(srv.orchestrator);
    const resumeRes = await fetch(`${base}/api/control/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    assert.equal((await resumeRes.json()).paused, false);
    await idleAfterResume;
    assert.equal(srv.orchestrator.messages.length, 2);

    // Nudge ("Keep Arguing") -> triggers another bot turn
    const idleAfterNudge = waitForIdleAfterBusy(srv.orchestrator);
    const nudgeRes = await fetch(`${base}/api/control/nudge`, { method: 'POST' });
    assert.equal(nudgeRes.status, 200);
    await idleAfterNudge;
    assert.equal(srv.orchestrator.messages.length, 3);

    // Mute / unmute via PATCH /api/characters/:id
    const muteRes = await fetch(`${base}/api/characters/carl-jung`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(muteRes.status, 200);
    assert.equal((await muteRes.json()).character.enabled, false);
    assert.ok(!srv.orchestrator.getActiveCharacters().some((c) => c.id === 'carl-jung'));

    const unmuteRes = await fetch(`${base}/api/characters/carl-jung`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(unmuteRes.status, 200);
    assert.equal((await unmuteRes.json()).character.enabled, true);
    assert.ok(srv.orchestrator.getActiveCharacters().some((c) => c.id === 'carl-jung'));

    const missingPatchRes = await fetch(`${base}/api/characters/nonexistent`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(missingPatchRes.status, 404);

    // Delete via DELETE /api/characters/:id
    const delRes = await fetch(`${base}/api/characters/sigmund-freud`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).character.id, 'sigmund-freud');
    assert.ok(!srv.orchestrator.characters.some((c) => c.id === 'sigmund-freud'));

    const missingDelRes = await fetch(`${base}/api/characters/nonexistent`, { method: 'DELETE' });
    assert.equal(missingDelRes.status, 404);

    // Slash command /kick
    const kickRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/kick adler' }),
    });
    const kickJson = await kickRes.json();
    assert.equal(kickJson.ok, true);
    assert.equal(kickJson.command, 'remove');
    assert.equal(kickJson.character.id, 'alfred-adler');
    assert.ok(!srv.orchestrator.characters.some((c) => c.id === 'alfred-adler'));

    // POST /api/control/clear resets messages and usage
    assert.ok(srv.orchestrator.messages.length > 0);
    assert.ok(srv.orchestrator.usage.calls > 0);
    const clearCtrlRes = await fetch(`${base}/api/control/clear`, { method: 'POST' });
    assert.equal(clearCtrlRes.status, 200);
    assert.equal(srv.orchestrator.messages.length, 0);
    assert.equal(srv.orchestrator.usage.calls, 0);

    // Slash command /clear
    srv.orchestrator.addSystemMessage('Temporary notice');
    assert.equal(srv.orchestrator.messages.length, 1);
    const slashClearRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/clear' }),
    });
    const slashClearJson = await slashClearRes.json();
    assert.equal(slashClearJson.ok, true);
    assert.equal(slashClearJson.command, 'clear');
    assert.equal(srv.orchestrator.messages.length, 0);
  } finally {
    await srv.close();
  }
});

test('typing hold auto-expires after TTL and resumes streaming automatically', async () => {
  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 3, 'Aaron Beck': 3, 'Sigmund Freud': 3 });
    }
    return 'Let us pause carefully here and examine how this quiet hesitation shapes your choices and expectations across the entire week right now.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 40,
      turnPauseMs: 10,
    });

    const firstDelta = waitForEvent(srv.orchestrator, (e) => e.type === 'message_delta');
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Quick check' }),
    });
    await firstDelta;

    const holdingPromise = waitForEvent(
      srv.orchestrator,
      (e) => e.type === 'status' && e.payload.phase === 'holding'
    );
    const autoClearedPromise = waitForEvent(
      srv.orchestrator,
      (e) => e.type === 'user_typing_changed' && e.payload.userTyping === false
    );
    const idlePromise = waitForEvent(
      srv.orchestrator,
      (e) => e.type === 'status' && e.payload.phase === 'idle',
      8000
    );

    const startedAt = Date.now();
    srv.orchestrator.setUserTyping(true, 280);
    assert.equal(srv.orchestrator.userTyping, true);

    await holdingPromise;
    await autoClearedPromise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 220, `Expected typing hold TTL (~280ms) to elapse, got ${elapsedMs}ms`);
    assert.equal(srv.orchestrator.userTyping, false);

    await idlePromise;
    assert.equal(srv.orchestrator.messages.length, 2);
    assert.ok(srv.orchestrator.messages[1].text.endsWith('right now.'));
  } finally {
    await srv.close();
  }
});

test('live HTTP SSE /api/events streams full event lifecycle and built static / returns 200 when present', async () => {
  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 4, 'Aaron Beck': 4, 'Sigmund Freud': 4 });
    }
    return 'Welcome to the room.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  const base = `http://127.0.0.1:${srv.port}`;
  let sse = null;

  try {
    // Only assert static / when dist/index.html is built so fresh clones pass before `npm run build`
    if (fs.existsSync(distIndexPath)) {
      const rootRes = await fetch(`${base}/`);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get('content-type') || '', /text\/html/i);
      const html = await rootRes.text();
      assert.match(html, /<!doctype html>|<html/i);
    }

    sse = connectSse(`${base}/api/events`, 6000);

    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 120,
      turnPauseMs: 10,
    });

    const snapshotEvt = await sse.snapshotReady;
    assert.equal(snapshotEvt.type, 'snapshot');
    assert.ok(Array.isArray(snapshotEvt.payload.characters));

    const postRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello everyone!' }),
    });
    assert.equal(postRes.status, 200);

    await sse.idleAfterBusy;

    const types = new Set(sse.events.map((e) => e.type));
    for (const expectedType of [
      'snapshot',
      'message_added',
      'message_start',
      'message_delta',
      'message_finalized',
      'usage_updated',
      'status',
    ]) {
      assert.ok(types.has(expectedType), `Expected SSE event type "${expectedType}"`);
    }

    const finalized = sse.events.find((e) => e.type === 'message_finalized');
    assert.equal(finalized.payload.authorName, 'Carl Jung');
    assert.equal(finalized.payload.text, 'Welcome to the room.');
  } finally {
    if (sse) sse.close();
    await srv.close();
  }
});

test('biddingMode individual runs parallel per-character bids and outrage, and effectiveBiddingMode auto defaults to batch', async () => {
  // Verify effectiveBiddingMode() defaults to batch for cost/speed while honoring explicit overrides
  const ollamaAuto = new RoomOrchestrator({ provider: 'ollama', biddingMode: 'auto' });
  assert.equal(ollamaAuto.effectiveBiddingMode(), 'batch');

  const openRouterAuto = new RoomOrchestrator({ provider: 'openrouter', biddingMode: 'auto' });
  assert.equal(openRouterAuto.effectiveBiddingMode(), 'batch');

  const openAiAuto = new RoomOrchestrator({ provider: 'openai', biddingMode: 'auto' });
  assert.equal(openAiAuto.effectiveBiddingMode(), 'batch');

  const explicitBatch = new RoomOrchestrator({ provider: 'openrouter', biddingMode: 'batch' });
  assert.equal(explicitBatch.effectiveBiddingMode(), 'batch');

  const explicitIndividual = new RoomOrchestrator({ provider: 'ollama', biddingMode: 'individual' });
  assert.equal(explicitIndividual.effectiveBiddingMode(), 'individual');

  // End-to-end individual bidding + individual outrage check
  const bidCallers = [];
  const outrageCallers = [];

  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('how strongly you want to speak next')) {
      const m = turnPrompt.match(/Acting strictly as ([^,]+),/);
      const name = m ? m[1] : 'unknown';
      bidCallers.push(name);
      return name === 'Carl Jung' ? '9' : '4';
    }
    if (turnPrompt.includes('is mid-sentence saying:') && turnPrompt.includes('MID-SENTENCE RIGHT NOW')) {
      const m = turnPrompt.match(/Acting strictly as ([^,]+),/);
      const name = m ? m[1] : 'unknown';
      outrageCallers.push(name);
      return name === 'Aaron Beck' ? '10' : '2';
    }
    if (turnPrompt.includes('as Aaron Beck') && turnPrompt.includes('MID-SENTENCE')) {
      return 'Hold on, Carl--test that hypothesis with real evidence!';
    }
    if (turnPrompt.includes('as Carl Jung')) {
      return 'Your hesitation reveals an archetypal shadow rebelling violently against conscious ambition right now.';
    }
    return 'Noted.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'individual',
      outrageInterrupts: true,
      outrageThreshold: 9,
      maxAutoTurns: 2,
      streamCharsPerSec: 120,
      turnPauseMs: 15,
    });

    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);
    await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'I keep putting off hard decisions.' }),
    });
    await idlePromise;

    // All 4 active characters should have been polled individually for bidding
    assert.equal(bidCallers.length, 4);
    assert.deepEqual(
      [...bidCallers].sort(),
      ['Aaron Beck', 'Alfred Adler', 'Carl Jung', 'Sigmund Freud']
    );

    // All 3 listeners (everyone except Carl Jung) should have been polled individually for outrage
    assert.equal(outrageCallers.length, 3);
    assert.deepEqual(
      [...outrageCallers].sort(),
      ['Aaron Beck', 'Alfred Adler', 'Sigmund Freud']
    );

    const msgs = srv.orchestrator.messages;
    assert.equal(msgs.length, 3);
    assert.equal(msgs[1].authorName, 'Carl Jung');
    assert.equal(msgs[1].interruptedBy?.name, 'Aaron Beck');
    assert.equal(msgs[1].interruptedBy?.kind, 'outrage');
    assert.equal(msgs[2].authorName, 'Aaron Beck');
    assert.equal(msgs[2].isOutrageInterjection, true);
  } finally {
    await srv.close();
  }
});

test('explicit replyToId routes directly to the replied character without calling bidding', async () => {
  let bidCalls = 0;

  const mockHandler = async ({ turnPrompt }) => {
    if (
      turnPrompt.includes('wants to speak next') ||
      turnPrompt.includes('how strongly you want to speak next')
    ) {
      bidCalls += 1;
      // Bidding would always pick Carl Jung
      return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 2, 'Aaron Beck': 2, 'Sigmund Freud': 2 });
    }
    if (turnPrompt.includes('as Alfred Adler')) {
      return 'Glad you asked me directly.';
    }
    return 'Jung speaking.';
  };

  const srv = await createServer({ port: 0, mockHandler });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      streamCharsPerSec: 120,
      turnPauseMs: 10,
    });

    // Seed a prior assistant message from Alfred Adler to target via replyToId
    const adlerMsg = {
      id: 'bot_adler_seed',
      role: 'assistant',
      authorId: 'alfred-adler',
      authorName: 'Alfred Adler',
      text: 'Look at the goal behind the behavior.',
      timestamp: Date.now(),
    };
    srv.orchestrator.messages.push(adlerMsg);

    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);
    const res = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Can you elaborate on that point?',
        replyToId: adlerMsg.id,
      }),
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.message.replyToId, adlerMsg.id);

    await idlePromise;

    assert.equal(bidCalls, 0, 'Explicit replyToId must bypass LLM bidding');
    const msgs = srv.orchestrator.messages;
    assert.equal(msgs.length, 3);
    assert.equal(msgs[2].authorName, 'Alfred Adler');
    assert.equal(msgs[2].replyToId, json.message.id);
    assert.equal(msgs[2].text, 'Glad you asked me directly.');
  } finally {
    await srv.close();
  }
});

test('mid-turn LLM errors redact apiKey in lastError and error event, clear activeStream, and return to idle', async () => {
  const secretKey = 'super-secret-turn-key-777888';

  const mockHandler = async ({ turnPrompt }) => {
    if (turnPrompt.includes('wants to speak next')) {
      return JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 4, 'Aaron Beck': 4, 'Sigmund Freud': 4 });
    }
    throw new Error(`Upstream failure for ${secretKey} with Bearer leaked_bearer_999`);
  };

  const srv = await createServer({ port: 0, mockHandler });
  try {
    // Configure apiKey directly on orchestrator settings while keeping provider 'mock'
    srv.orchestrator.settings.apiKey = secretKey;
    srv.orchestrator.updateSettings({
      biddingMode: 'batch',
      outrageInterrupts: false,
      maxAutoTurns: 1,
      turnPauseMs: 10,
    });

    const errorEvtPromise = waitForEvent(srv.orchestrator, (e) => e.type === 'error');
    const idlePromise = waitForIdleAfterBusy(srv.orchestrator);

    const res = await fetch(`http://127.0.0.1:${srv.port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Trigger an upstream error' }),
    });
    assert.equal(res.status, 200);

    const errorEvt = await errorEvtPromise;
    await idlePromise;

    assert.ok(errorEvt.payload.message.includes('[REDACTED]'));
    assert.ok(!errorEvt.payload.message.includes(secretKey), 'apiKey leaked in error event');
    assert.ok(!errorEvt.payload.message.includes('leaked_bearer_999'), 'Bearer token leaked in error event');

    assert.equal(srv.orchestrator.lastError, errorEvt.payload.message);
    assert.ok(!srv.orchestrator.lastError.includes(secretKey), 'apiKey leaked in lastError');
    assert.equal(srv.orchestrator.activeStream, null);
    assert.equal(srv.orchestrator.status.phase, 'idle');
  } finally {
    await srv.close();
  }
});

test('effectiveUtilityModel routes paid OpenRouter bids/outrage to Haiku 5.5 while keeping :free and speaking replies intact', async () => {
  const paidOpenRouter = new RoomOrchestrator({
    provider: 'openrouter',
    model: 'google/gemini-4-neon',
    utilityModel: '',
  });
  assert.equal(paidOpenRouter.effectiveUtilityModel(), 'anthropic/claude-haiku-5.5');

  const freeOpenRouter = new RoomOrchestrator({
    provider: 'openrouter',
    model: 'google/gemma-4-31b-it:free',
    utilityModel: '',
  });
  assert.equal(freeOpenRouter.effectiveUtilityModel(), 'google/gemma-4-31b-it:free');

  const freeRouter = new RoomOrchestrator({
    provider: 'openrouter',
    model: 'openrouter/free',
    utilityModel: '',
  });
  assert.equal(freeRouter.effectiveUtilityModel(), 'openrouter/free');

  const sameOverride = new RoomOrchestrator({
    provider: 'openrouter',
    model: 'google/gemini-4-neon',
    utilityModel: 'same',
  });
  assert.equal(sameOverride.effectiveUtilityModel(), 'google/gemini-4-neon');

  const customOverride = new RoomOrchestrator({
    provider: 'openrouter',
    model: 'google/gemini-4-neon',
    utilityModel: 'deepseek/deepseek-v4.1-flash',
  });
  assert.equal(customOverride.effectiveUtilityModel(), 'deepseek/deepseek-v4.1-flash');

  const nonOpenRouter = new RoomOrchestrator({
    provider: 'openai',
    model: 'gpt-4o',
    utilityModel: '',
  });
  assert.equal(nonOpenRouter.effectiveUtilityModel(), 'gpt-4o');

  // Verify in a real run that bids & outrage use utilityModel while spoken replies use main model
  const observedCalls = [];
  const orch = new RoomOrchestrator(
    {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'google/gemini-4-neon',
      utilityModel: '',
      biddingMode: 'auto',
      outrageInterrupts: true,
      outrageThreshold: 10,
      maxAutoTurns: 2,
      streamCharsPerSec: 120,
      turnPauseMs: 10,
    },
    {
      completionFn: async ({ model, userPrompt }) => {
        if (userPrompt.includes('wants to speak next')) {
          observedCalls.push({ kind: 'bid', model });
          return {
            text: JSON.stringify({ 'Carl Jung': 9, 'Alfred Adler': 3, 'Aaron Beck': 3, 'Sigmund Freud': 3 }),
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0 },
          };
        }
        if (userPrompt.includes('is mid-sentence saying:')) {
          observedCalls.push({ kind: 'outrage', model });
          return {
            text: JSON.stringify({ 'Alfred Adler': 2, 'Aaron Beck': 2, 'Sigmund Freud': 2 }),
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, costUsd: 0 },
          };
        }
        observedCalls.push({ kind: 'reply', model });
        return {
          text: 'A remarkably thoughtful reflection on the tension between your outer ambition and inner hesitation.',
          usage: { promptTokens: 10, completionTokens: 20, cachedTokens: 0, costUsd: 0 },
        };
      },
    }
  );

  const idlePromise = waitForIdleAfterBusy(orch);
  orch.handleUserMessage({ text: 'I feel conflicted about my next career move.' });
  await idlePromise;

  const bidCalls = observedCalls.filter((c) => c.kind === 'bid');
  const outrageCalls = observedCalls.filter((c) => c.kind === 'outrage');
  const replyCalls = observedCalls.filter((c) => c.kind === 'reply');

  assert.ok(bidCalls.length >= 1, 'Expected at least 1 bid call');
  assert.ok(outrageCalls.length >= 1, 'Expected at least 1 outrage call');
  assert.ok(replyCalls.length >= 1, 'Expected at least 1 reply call');
  assert.ok(bidCalls.every((c) => c.model === 'anthropic/claude-haiku-5.5'));
  assert.ok(outrageCalls.every((c) => c.model === 'anthropic/claude-haiku-5.5'));
  assert.ok(replyCalls.every((c) => c.model === 'google/gemini-4-neon'));
});

});
