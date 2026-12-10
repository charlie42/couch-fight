export function cleanReply(rawText, characterName) {
  let text = String(rawText || '');
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”'))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (characterName) {
    const escaped = characterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRe = new RegExp(`^\\[?${escaped}\\]?\\s*[:\u2014-]\\s*`, 'i');
    text = text.replace(prefixRe, '').trim();
  }
  text = text.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return text;
}

export function parseSingleScore(rawText) {
  const cleaned = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const match = cleaned.match(/\b(10|[0-9])\b/);
  return match ? Number(match[1]) : 5;
}

export function parseScoreMap(rawText, candidates) {
  const cleaned = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const scores = {};
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      for (const c of candidates) {
        const direct = parsed[c.name];
        const lowerKey = Object.keys(parsed).find(
          (k) => k.toLowerCase() === c.name.toLowerCase() || k.toLowerCase() === c.id.toLowerCase()
        );
        const val =
          direct !== undefined ? direct : lowerKey !== undefined ? parsed[lowerKey] : undefined;
        if (val !== undefined && !Number.isNaN(Number(val))) {
          scores[c.id] = Math.max(0, Math.min(10, Number(val)));
        }
      }
    } catch {
      // Fall through to regex extraction
    }
  }

  for (const c of candidates) {
    if (scores[c.id] === undefined) {
      const lastName = c.name.split(/\s+/).pop();
      const escaped = lastName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`${escaped}[^0-9]{0,12}(10|[0-9])`, 'i');
      const m = cleaned.match(re);
      scores[c.id] = m ? Number(m[1]) : 5;
    }
  }

  return scores;
}

export function filterOpenRouterModels(rawModels = []) {
  return (rawModels || [])
    .filter((m) => {
      if (!m?.id || /:batch\b|-image\b/i.test(m.id)) return false;
      const outMods = m.architecture?.output_modalities;
      if (Array.isArray(outMods) && outMods.length > 0) {
        const mods = outMods.map((x) => String(x).toLowerCase());
        if (!mods.includes('text') || mods.includes('image')) return false;
      }
      return true;
    })
    .map((m) => {
      const rawPrompt = Number(m.pricing?.prompt);
      const rawCompletion = Number(m.pricing?.completion);
      const promptPerM = Number.isFinite(rawPrompt) ? Math.max(0, rawPrompt * 1e6) : 0;
      const completionPerM = Number.isFinite(rawCompletion) ? Math.max(0, rawCompletion * 1e6) : 0;
      const rawCacheRead =
        m.pricing?.input_cache_read !== undefined && m.pricing?.input_cache_read !== null
          ? Number(m.pricing.input_cache_read)
          : NaN;
      const cacheReadPerM = Number.isFinite(rawCacheRead) ? Math.max(0, rawCacheRead * 1e6) : null;
      return {
        id: m.id,
        name: m.name || m.id,
        promptPerM,
        completionPerM,
        cacheReadPerM,
      };
    });
}
