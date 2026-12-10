import test from 'node:test';
import assert from 'node:assert/strict';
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
} from '../server/prompts.js';
import {
  DEFAULT_CHARACTERS,
  makeInitials,
  slugify,
  createCharacter,
} from '../server/characters.js';

function makeMessages(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m_${i}`,
    authorName: i % 2 === 0 ? 'You' : 'Carl Jung',
    text: `Message number ${i}`,
  }));
}

test('formatTranscript preserves append-only prefix stability up to 60 messages', () => {
  assert.equal(formatTranscript([]), '');

  const all60 = makeMessages(60);
  const full60 = formatTranscript(all60);
  const lines60 = full60.split('\n');
  assert.equal(lines60.length, 60);
  assert.equal(lines60[0], '[You]: Message number 0');
  assert.equal(lines60[59], '[Carl Jung]: Message number 59');

  for (const n of [1, 5, 20, 40, 59, 60]) {
    const partial = formatTranscript(all60.slice(0, n));
    assert.ok(
      full60.startsWith(partial),
      `Expected 60-message transcript to start with ${n}-message prefix`
    );
  }
});

test('formatTranscript compacts in 20-message chunks above 60 to keep prefix cache stable', () => {
  const msgs100 = makeMessages(100);

  // 61..79 all drop the first 20 messages (indices 0..19)
  const t61 = formatTranscript(msgs100.slice(0, 61));
  const t70 = formatTranscript(msgs100.slice(0, 70));
  const t79 = formatTranscript(msgs100.slice(0, 79));

  assert.equal(t61.split('\n').length, 41);
  assert.ok(t61.startsWith('[You]: Message number 20'));
  assert.ok(t70.startsWith(t61), 'Expected t70 to preserve t61 prefix');
  assert.ok(t79.startsWith(t70), 'Expected t79 to preserve t70 prefix');
  assert.equal(t79.split('\n').length, 59);
  assert.ok(t79.endsWith('[You]: Message number 78'));

  // 80..99 jump dropCount to 40 (drops 0..39, starts at index 40)
  const t80 = formatTranscript(msgs100.slice(0, 80));
  const t99 = formatTranscript(msgs100.slice(0, 99));
  assert.equal(t80.split('\n').length, 40);
  assert.ok(t80.startsWith('[You]: Message number 40'));
  assert.ok(t99.startsWith(t80), 'Expected t99 to preserve t80 prefix');
  assert.equal(t99.split('\n').length, 59);
  assert.ok(t99.endsWith('[You]: Message number 98'));

  // 100 jumps dropCount to 60 (drops 0..59, starts at index 60)
  const t100 = formatTranscript(msgs100);
  assert.equal(t100.split('\n').length, 40);
  assert.ok(t100.startsWith('[You]: Message number 60'));
  assert.ok(t100.endsWith('[Carl Jung]: Message number 99'));
});

test('formatTranscript renders reply quotes (including >70 char truncation) and interruptedBy suffix', () => {
  const exact70 = 'a'.repeat(70);
  const long85 = 'b'.repeat(70) + '123456789012345';

  const messages = [
    { id: 'm1', authorName: 'You', text: exact70 },
    { id: 'm2', authorName: 'Sigmund Freud', text: long85, interruptedBy: { name: 'Aaron Beck' } },
    { id: 'm3', authorName: 'Carl Jung', text: 'Noted.', replyToId: 'm1' },
    { id: 'm4', authorName: 'Aaron Beck', text: 'Wait a second!', replyToId: 'm2' },
    { id: 'm5', authorName: 'Alfred Adler', text: 'Orphan reply.', replyToId: 'missing_id' },
  ];

  const lines = formatTranscript(messages).split('\n');
  assert.equal(lines[0], `[You]: ${exact70}`);
  assert.equal(
    lines[1],
    `[Sigmund Freud]: ${long85} [cut off mid-sentence by Aaron Beck]`
  );
  // 70 chars exact -> no ellipsis
  assert.equal(lines[2], `[Carl Jung] (replying to You: "${exact70}"): Noted.`);
  // >70 chars -> truncated to 70 + "..."
  assert.equal(
    lines[3],
    `[Aaron Beck] (replying to Sigmund Freud: "${'b'.repeat(70)}..."): Wait a second!`
  );
  // Missing reply target -> no reply clause
  assert.equal(lines[4], '[Alfred Adler]: Orphan reply.');
});

test('formatTranscript still resolves reply target even if target was compacted out of slice', () => {
  const msgs = makeMessages(65);
  msgs[0].text = 'Original opening statement';
  msgs[64].replyToId = 'm_0';

  const out = formatTranscript(msgs);
  const lastLine = out.split('\n').pop();
  assert.ok(
    lastLine.includes('(replying to You: "Original opening statement")'),
    `Expected compacted reply target to resolve, got: ${lastLine}`
  );
});

test('buildSharedRoomSystemPrompt and buildSharedTranscriptBlock format roster and transcript', () => {
  const prompt = buildSharedRoomSystemPrompt([
    { name: 'Carl Jung', subtitle: 'Analytical Psychology' },
    { name: 'Mystery Guest', subtitle: '' },
  ]);
  assert.ok(prompt.includes('Carl Jung (Analytical Psychology), Mystery Guest'));
  assert.ok(prompt.includes('Never prefix your reply with your own name or wrapping quotes'));

  const emptyRosterPrompt = buildSharedRoomSystemPrompt([]);
  assert.ok(emptyRosterPrompt.includes('none yet'));

  assert.equal(buildSharedTranscriptBlock(''), 'Group chat transcript so far:\n\n(No messages yet.)');
  assert.equal(
    buildSharedTranscriptBlock('[You]: Hi'),
    'Group chat transcript so far:\n\n[You]: Hi'
  );
});

test('buildCharacterTurnInstruction handles turn 0, turn 1+, and explicit contextNote', () => {
  const jung = DEFAULT_CHARACTERS[0];

  const turn0 = buildCharacterTurnInstruction(jung, '', 0);
  assert.ok(turn0.includes('as Carl Jung (Analytical Psychology).'));
  assert.ok(!turn0.includes('colleague(s) have already spoken'));
  assert.ok(turn0.includes("Write Carl Jung's next line"));

  const turn2 = buildCharacterTurnInstruction(jung, '', 2);
  assert.ok(turn2.includes('Note: 2 colleague(s) have already spoken since the client last replied.'));

  const withNote = buildCharacterTurnInstruction(jung, 'Custom interruption context.', 2);
  assert.ok(withNote.includes('Custom interruption context.'));
  assert.ok(!withNote.includes('colleague(s) have already spoken'));

  const noSubtitle = buildCharacterTurnInstruction({ name: 'Solo Thinker', subtitle: '' }, '', 0);
  assert.ok(noSubtitle.includes('as Solo Thinker.'));
  assert.ok(!noSubtitle.includes('()'));
});

test('buildInterruptContextNote includes interrupter, target speaker, and partial text', () => {
  const note = buildInterruptContextNote(
    { name: 'Aaron Beck' },
    { authorName: 'Sigmund Freud', text: 'Everything stems from repressed - ' }
  );
  assert.ok(note.includes('You (Aaron Beck)'));
  assert.ok(note.includes('Sigmund Freud MID-SENTENCE'));
  assert.ok(note.includes('"Everything stems from repressed - "'));
});

test('buildIndividualBidInstruction and buildBatchBidInstruction adapt to botTurnsSinceUser', () => {
  const adler = DEFAULT_CHARACTERS[1];

  const ind0 = buildIndividualBidInstruction(adler, 0);
  assert.ok(ind0.includes('Acting strictly as Alfred Adler'));
  assert.ok(ind0.includes('how strongly you want to speak next'));
  assert.ok(ind0.includes('The client just spoke.'));
  assert.ok(ind0.includes('Reply with ONLY a single integer from 0 to 10.'));

  const ind2 = buildIndividualBidInstruction(adler, 2);
  assert.ok(ind2.includes('2 psychologist(s) have already spoken since the client ("You") last replied.'));
  assert.ok(!ind2.includes('The client just spoke.'));

  const batch0 = buildBatchBidInstruction(DEFAULT_CHARACTERS.slice(0, 2), 0);
  assert.ok(batch0.includes('(Carl Jung, Alfred Adler)'));
  assert.ok(batch0.includes('The client just spoke.'));
  assert.ok(batch0.includes('{"Carl Jung":8,"Alfred Adler":4}'));

  const batch1 = buildBatchBidInstruction(DEFAULT_CHARACTERS.slice(0, 2), 1);
  assert.ok(batch1.includes('1 psychologist(s) have already spoken'));
});

test('buildIndividualOutrageInstruction and buildBatchOutrageInstruction include speaker and partial speech', () => {
  const beck = DEFAULT_CHARACTERS[2];
  const ind = buildIndividualOutrageInstruction(beck, 'Carl Jung', 'Your shadow archetype demands');
  assert.ok(ind.includes('Right now, Carl Jung is mid-sentence saying: "Your shadow archetype demands..."'));
  assert.ok(ind.includes('Acting strictly as Aaron Beck'));
  assert.ok(ind.includes('MID-SENTENCE RIGHT NOW'));
  assert.ok(ind.includes('Reply with ONLY a single integer from 0 to 10.'));

  const batch = buildBatchOutrageInstruction(
    DEFAULT_CHARACTERS.slice(1, 3),
    'Carl Jung',
    'Your shadow archetype demands'
  );
  assert.ok(batch.includes('Right now, Carl Jung is mid-sentence saying: "Your shadow archetype demands..."'));
  assert.ok(batch.includes('(Alfred Adler, Aaron Beck)'));
  assert.ok(batch.includes('{"Alfred Adler":4,"Aaron Beck":4}'));
});

test('makeInitials and slugify handle multi-word, single-word, and punctuation-only inputs', () => {
  assert.equal(makeInitials('Carl Jung'), 'CJ');
  assert.equal(makeInitials('B.F. Skinner'), 'BS');
  assert.equal(makeInitials('Viktor E. Frankl'), 'VF');
  assert.equal(makeInitials('Nietzsche'), 'NI');
  assert.equal(makeInitials('X'), 'X');
  assert.equal(makeInitials('   !!!   '), '??');
  assert.equal(makeInitials(''), '??');

  assert.equal(slugify('Carl Jung'), 'carl-jung');
  assert.equal(slugify('  B.F. Skinner!  '), 'b-f-skinner');
  assert.match(slugify('!!!'), /^guest-\d+$/);
});

test('createCharacter enforces unique IDs, palette rotation, defaults, and input validation', () => {
  // Default subtitle & first unused palette color (DEFAULT_CHARACTERS uses first 4 palette colors)
  const rogers = createCharacter({
    name: '  Carl Rogers  ',
    existingCharacters: DEFAULT_CHARACTERS,
  });
  assert.equal(rogers.id, 'carl-rogers');
  assert.equal(rogers.name, 'Carl Rogers');
  assert.equal(rogers.subtitle, 'Guest Thinker');
  assert.equal(rogers.initials, 'CR');
  assert.equal(rogers.enabled, true);
  assert.equal(rogers.color, '#10b981'); // 5th palette entry

  // Duplicate name generates unique suffixed ID
  const rogers2 = createCharacter({
    name: 'Carl Rogers',
    subtitle: 'Humanistic',
    existingCharacters: [...DEFAULT_CHARACTERS, rogers],
  });
  assert.notEqual(rogers2.id, rogers.id);
  assert.match(rogers2.id, /^carl-rogers-[a-z0-9]+$/);
  assert.equal(rogers2.subtitle, 'Humanistic');
  assert.equal(rogers2.color, '#ec4899'); // 6th palette entry

  // Palette rotation wraps around cleanly once all 10 palette colors are used
  const roster = [];
  for (let i = 0; i < 12; i += 1) {
    roster.push(createCharacter({ name: `Thinker ${i}`, existingCharacters: roster }));
  }
  const firstTenColors = new Set(roster.slice(0, 10).map((c) => c.color));
  assert.equal(firstTenColors.size, 10);
  assert.equal(roster[10].color, roster[0].color);
  assert.equal(roster[11].color, roster[1].color);

  // Validation errors
  assert.throws(() => createCharacter({ name: '' }), /required/i);
  assert.throws(() => createCharacter({ name: '   ' }), /required/i);
  assert.throws(() => createCharacter({ name: 123 }), /must be a string/i);
  assert.throws(() => createCharacter({ name: 'A'.repeat(61) }), /at most 60/i);
  assert.throws(() => createCharacter({ name: 'Bad\nName' }), /control characters/i);
  assert.throws(() => createCharacter({ name: 'Bad\rName' }), /control characters/i);
  assert.throws(() => createCharacter({ name: 'Bad\0Name' }), /control characters/i);
  assert.throws(() => createCharacter({ name: 'Valid', subtitle: 42 }), /must be a string/i);
  assert.throws(() => createCharacter({ name: 'Valid', subtitle: 'S'.repeat(81) }), /at most 80/i);
  assert.throws(() => createCharacter({ name: 'Valid', subtitle: 'Line1\nLine2' }), /control characters/i);
  assert.throws(() => createCharacter({ name: 'Valid', color: '#fff' }), /hex/i);
  assert.throws(() => createCharacter({ name: 'Valid', color: 'not-hex' }), /hex/i);

  // Max character cap (16)
  const fullRoom = Array.from({ length: 16 }, (_, i) => ({
    id: `c-${i}`,
    name: `Char ${i}`,
    color: '#8b5cf6',
  }));
  assert.throws(() => createCharacter({ name: 'Extra', existingCharacters: fullRoom }), /Maximum of 16/i);
});
