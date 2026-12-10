export function formatTranscript(messages, maxMessages = 60) {
  // Keep prefix append-only in chunks of 20 so prompt caches stay hot instead of sliding every turn
  let slice = messages;
  if (messages.length > maxMessages) {
    const dropCount = Math.floor((messages.length - maxMessages) / 20) * 20 + 20;
    slice = messages.slice(dropCount);
  }
  const byId = new Map(messages.map((m) => [m.id, m]));

  return slice
    .map((m) => {
      let header = `[${m.authorName}]`;
      if (m.replyToId && byId.has(m.replyToId)) {
        const target = byId.get(m.replyToId);
        const snippet = target.text.length > 70 ? target.text.slice(0, 70) + '...' : target.text;
        header += ` (replying to ${target.authorName}: "${snippet}")`;
      }
      let body = m.text;
      if (m.interruptedBy) {
        body += ` [cut off mid-sentence by ${m.interruptedBy.name}]`;
      }
      return `${header}: ${body}`;
    })
    .join('\n');
}

// Shared room rules - IDENTICAL across every psychologist, bid, and outrage check so prefix caches hit!
export function buildSharedRoomSystemPrompt(activeCharacters) {
  const roster = activeCharacters
    .map((c) => (c.subtitle ? `${c.name} (${c.subtitle})` : c.name))
    .join(', ');

  return [
    `This is a live group conversation between a person ("You") and several historical psychologists/thinkers: ${roster || 'none yet'}.`,
    ``,
    `How to speak:`,
    `- Sound like the actual historical person - their real era, prose rhythm, temperament, wit, and sensibilities - not a modern caricature or Wikipedia summary of them. Avoid anachronistic modern filler or internet cadence (like "Honestly, Aaron...", "vibes", "boardroom meeting", "clinical clipboard") unless it truly belongs to your era.`,
    `- Do not buzzword-dump or name-drop your colleagues' clichés before they have even spoken. Let your theoretical lens emerge naturally through what you actually notice, question, and care about.`,
    `- Match the moment: if the person just says hello or makes casual remarks, respond naturally as yourself in a room - do not manufacture a forced ideological brawl out of small talk.`,
    `- When genuine clinical or philosophical differences actually emerge, do not be artificially polite or smooth them over - push back directly and sharply in your own authentic voice.`,
    `- Keep replies concise and natural (usually 1 to 3 sentences; a single sharp line is often best). Never write essays, bullet lists, stage directions (like *sighs*), or AI/therapy disclaimers.`,
    `- Never prefix your reply with your own name or wrapping quotes. Output only what you say.`,
  ].join('\n');
}

export function buildSharedTranscriptBlock(transcript) {
  return `Group chat transcript so far:\n\n${transcript || '(No messages yet.)'}`;
}

export function buildCharacterTurnInstruction(character, contextNote = '', botTurnsSinceUser = 0) {
  const subtitleNote = character.subtitle ? ` (${character.subtitle})` : '';
  const parts = [`Now respond strictly in character as ${character.name}${subtitleNote}.`];
  if (contextNote) {
    parts.push(contextNote);
  } else if (botTurnsSinceUser >= 1) {
    parts.push(
      `Note: ${botTurnsSinceUser} colleague(s) have already spoken since the client last replied. Respond naturally to what was just said without piling on a brand-new set of questions, so the client has space to reply.`
    );
  }
  parts.push(
    `Write ${character.name}'s next line (concise, authentic to their real voice and era, no name prefix):`
  );
  return parts.join('\n\n');
}

export function buildInterruptContextNote(character, interruptedMessage) {
  return `You (${character.name}) just got intellectually outraged and cut off ${interruptedMessage.authorName} MID-SENTENCE while they were saying: "${interruptedMessage.text}". Jump straight in with a sharp, in-character interruption reacting to what they were saying - and if the client had a question on the table, address it from your angle too (1–3 punchy sentences).`;
}

export function buildIndividualBidInstruction(character, botTurnsSinceUser = 0) {
  const floorNote =
    botTurnsSinceUser >= 1
      ? `${botTurnsSinceUser} psychologist(s) have already spoken since the client ("You") last replied. If direct questions are waiting for the client to answer, score 0-4 to yield the floor and let the client speak - only score 7-10 if you strongly disagree with what a colleague just said or feel strongly compelled to build on or reframe their point right now.`
      : `The client just spoke. Rate how naturally you want to be the first to respond.`;
  return [
    `Task: Acting strictly as ${character.name}, rate from 0 to 10 how strongly you want to speak next based on the transcript above.`,
    floorNote,
    `0-4 = stay quiet / let the client answer, 5-6 = mild remark, 7-8 = strong disagreement or compelling addition/reframe to a colleague's point, 9-10 = burning objection or urgent reframe / must speak now.`,
    `Reply with ONLY a single integer from 0 to 10.`,
  ].join('\n');
}

export function buildBatchBidInstruction(candidates, botTurnsSinceUser = 0) {
  const names = candidates.map((c) => c.name);
  const exampleJson = JSON.stringify(
    Object.fromEntries(names.map((n, i) => [n, i === 0 ? 8 : 4]))
  );
  const floorNote =
    botTurnsSinceUser >= 1
      ? `${botTurnsSinceUser} psychologist(s) have already spoken since the client last replied. If the client has pending questions to answer, most should score 0-4 so the client gets a turn; only give 7-10 if someone strongly disagrees with what was just said or feels strongly compelled to build on or reframe a colleague's point.`
      : `The client just spoke.`;
  return [
    `Task: Rate 0-10 how strongly each candidate wants to speak next based on their genuine views (${names.join(', ')}).`,
    floorNote,
    `0-4 = yield floor to client, 5-6 = mild interest, 7-10 = provoked to push back, build on, or reframe a colleague's point.`,
    `Output ONLY valid JSON like: ${exampleJson}`,
  ].join('\n');
}

export function buildIndividualOutrageInstruction(character, speakerName, partialText) {
  return [
    `Right now, ${speakerName} is mid-sentence saying: "${partialText}..."`,
    `Task: Acting strictly as ${character.name}, rate 0 to 10 how outraged you are right now. Interrupting someone mid-sentence is RUDE and RARE - even if you disagree, normally wait your turn.`,
    `0-6 = let them finish, 7-8 = strongly disagree but wait for your turn, 9-10 = outrageous violation of your core principles, rudely cut them off MID-SENTENCE RIGHT NOW.`,
    `Reply with ONLY a single integer from 0 to 10.`,
  ].join('\n');
}

export function buildBatchOutrageInstruction(listeners, speakerName, partialText) {
  const names = listeners.map((c) => c.name);
  const exampleJson = JSON.stringify(Object.fromEntries(names.map((n) => [n, 4])));
  return [
    `Right now, ${speakerName} is mid-sentence saying: "${partialText}..."`,
    `Task: Rate 0-10 how outraged each listener (${names.join(', ')}) is. Cutting someone off mid-sentence is RUDE and RARE (0-8 = wait their turn even if disagreeing, 9-10 = genuinely outraged, cut them off NOW).`,
    `Output ONLY valid JSON like: ${exampleJson}`,
  ].join('\n');
}
