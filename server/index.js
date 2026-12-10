import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RoomOrchestrator } from './orchestrator.js';
import { SUGGESTED_CHARACTERS } from './characters.js';
import { listOllamaModels, listOpenRouterModels } from './llm.js';
import {
  MAX_SSE_CLIENTS,
  extractHostHeaderHostname,
  isAllowedOrigin,
  isLoopbackHost,
  redactSecrets,
  validateBaseUrl,
} from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

export async function createServer({
  port,
  host,
  mockHandler = null,
} = {}) {
  if (!mockHandler) {
    loadDotEnv(path.join(rootDir, '.env'));
  }

  const listenPort = port !== undefined ? port : Number(process.env.PORT) || 3456;
  const listenHost = host || process.env.HOST || '127.0.0.1';
  const isLoopbackBind = isLoopbackHost(listenHost);

  const app = express();
  app.disable('x-powered-by');

  // Security headers for all responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://openrouter.ai; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    next();
  });

  // Guard against DNS rebinding when bound to a loopback address
  if (isLoopbackBind) {
    app.use((req, res, next) => {
      const hostname = extractHostHeaderHostname(req.headers.host);
      if (!hostname || !isLoopbackHost(hostname)) {
        return res.status(403).json({ ok: false, error: 'Forbidden host' });
      }
      return next();
    });
  }

  // Guard ALL API routes (GET and mutating) against cross-site browser requests
  app.use('/api', (req, res, next) => {
    const fetchSite = String(req.headers['sec-fetch-site'] || '')
      .trim()
      .toLowerCase();
    if (fetchSite === 'cross-site') {
      return res.status(403).json({ ok: false, error: 'Forbidden cross-site request' });
    }

    const originOpts = {
      loopbackOnly: isLoopbackBind,
      expectedHost: req.headers.host || null,
    };

    if (req.headers.origin !== undefined) {
      if (!isAllowedOrigin(req.headers.origin, originOpts)) {
        return res.status(403).json({ ok: false, error: 'Forbidden origin' });
      }
    } else if (req.headers.referer !== undefined) {
      if (!isAllowedOrigin(req.headers.referer, originOpts)) {
        return res.status(403).json({ ok: false, error: 'Forbidden referer' });
      }
    }

    return next();
  });

  app.use(express.json({ limit: '64kb' }));

  let detectedOllamaModels = [];
  if (!mockHandler) {
    try {
      detectedOllamaModels = await listOllamaModels(process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434');
    } catch {
      // Ollama not running
    }
  }

  let detectedOpenRouterModels = [];
  if (!mockHandler) {
    listOpenRouterModels()
      .then((models) => {
        detectedOpenRouterModels = models;
      })
      .catch(() => {});
  }

  const openRouterKey = process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_KEY || '';
  const hasOpenRouter = Boolean(openRouterKey);

  const ollamaBaseUrl = mockHandler
    ? 'http://127.0.0.1:11434'
    : process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
  const defaultOllamaModel = detectedOllamaModels[0] || 'llama3.2';
  const providerDefaults = {
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-haiku-5.5',
    },
    ollama: {
      baseUrl: ollamaBaseUrl,
      model: defaultOllamaModel,
    },
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    },
    anthropic: {
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-5-haiku-latest',
    },
    gemini: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-2.5-flash',
    },
    groq: {
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'llama-3.3-70b-versatile',
    },
    'openai-compatible': {
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'local-model',
    },
    mock: {
      baseUrl: ollamaBaseUrl,
      model: 'mock-model',
    },
  };

  let initialProvider = mockHandler
    ? 'mock'
    : process.env.LLM_PROVIDER || (hasOpenRouter ? 'openrouter' : 'ollama');

  const activeDefaults = providerDefaults[initialProvider] || providerDefaults.ollama;

  let initialBaseUrl = mockHandler
    ? activeDefaults.baseUrl
    : process.env.LLM_BASE_URL || activeDefaults.baseUrl;
  initialBaseUrl = validateBaseUrl(initialBaseUrl, { loopbackOnly: false });

  let initialApiKey = mockHandler
    ? ''
    : process.env.LLM_API_KEY || (initialProvider === 'openrouter' ? openRouterKey : '');

  let initialModel = mockHandler
    ? activeDefaults.model
    : process.env.LLM_MODEL || activeDefaults.model;

  const orchestrator = new RoomOrchestrator(
    {
      provider: initialProvider,
      baseUrl: initialBaseUrl,
      apiKey: initialApiKey,
      model: initialModel,
    },
    { mockHandler }
  );

  const sseClients = new Set();
  function sendSse(res, chunk) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }

  orchestrator.on('event', (event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      sendSse(res, payload);
    }
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      sendSse(res, ': keep-alive\n\n');
    }
  }, 15000);

  app.get('/api/events', (req, res) => {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      return res
        .status(503)
        .json({ ok: false, error: 'Too many active event stream connections' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    sendSse(
      res,
      `data: ${JSON.stringify({ type: 'snapshot', payload: orchestrator.getSnapshot(), ts: Date.now() })}\n\n`
    );
    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json({
      ...orchestrator.getSnapshot(),
      suggestedCharacters: SUGGESTED_CHARACTERS,
      ollamaModels: detectedOllamaModels,
      openRouterModels: detectedOpenRouterModels,
    });
  });

  app.get('/api/openrouter/models', async (req, res) => {
    try {
      const models = await listOpenRouterModels(req.query.refresh === '1');
      detectedOpenRouterModels = models;
      res.json({ ok: true, models });
    } catch (err) {
      res
        .status(200)
        .json({ ok: false, models: detectedOpenRouterModels, error: redactSecrets(err.message) });
    }
  });

  app.get('/api/ollama/models', async (req, res) => {
    const rawBaseUrl =
      req.query.baseUrl !== undefined
        ? req.query.baseUrl
        : orchestrator.settings.baseUrl || 'http://127.0.0.1:11434';

    let validatedBaseUrl;
    try {
      validatedBaseUrl = validateBaseUrl(rawBaseUrl, { loopbackOnly: false });
    } catch (err) {
      return res.status(400).json({ ok: false, models: [], error: redactSecrets(err.message) });
    }

    try {
      const models = await listOllamaModels(validatedBaseUrl);
      detectedOllamaModels = models;
      return res.json({ ok: true, models });
    } catch (err) {
      return res.status(200).json({ ok: false, models: [], error: redactSecrets(err.message) });
    }
  });

  app.post('/api/messages', (req, res) => {
    try {
      const { text, replyToId } = req.body || {};
      const result = orchestrator.handleUserMessage({ text, replyToId });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: redactSecrets(err.message) });
    }
  });

  app.post('/api/control/pause', (_req, res) => {
    orchestrator.pause();
    res.json({ ok: true, paused: true });
  });

  app.post('/api/control/resume', (_req, res) => {
    orchestrator.resume();
    res.json({ ok: true, paused: false });
  });

  app.post('/api/control/nudge', (_req, res) => {
    orchestrator.nudge();
    res.json({ ok: true });
  });

  app.post('/api/control/clear', (_req, res) => {
    orchestrator.clearChat();
    res.json({ ok: true });
  });

  app.post('/api/control/typing', (req, res) => {
    const typing = Boolean(req.body?.typing);
    orchestrator.setUserTyping(typing);
    res.json({ ok: true, userTyping: orchestrator.userTyping });
  });

  app.post('/api/characters', (req, res) => {
    try {
      const char = orchestrator.addCharacter(req.body || {});
      res.json({ ok: true, character: char });
    } catch (err) {
      res.status(400).json({ ok: false, error: redactSecrets(err.message) });
    }
  });

  app.patch('/api/characters/:id', (req, res) => {
    try {
      const char = orchestrator.toggleCharacter(req.params.id, req.body?.enabled);
      res.json({ ok: true, character: char });
    } catch (err) {
      res.status(404).json({ ok: false, error: redactSecrets(err.message) });
    }
  });

  app.delete('/api/characters/:id', (req, res) => {
    try {
      const removed = orchestrator.removeCharacter(req.params.id);
      res.json({ ok: true, character: removed });
    } catch (err) {
      res.status(404).json({ ok: false, error: redactSecrets(err.message) });
    }
  });

  app.patch('/api/settings', (req, res) => {
    try {
      const updated = orchestrator.updateSettings(req.body || {});
      res.json({ ok: true, settings: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: redactSecrets(err.message) });
    }
  });

  // Clean JSON error handling for body parser / oversized payloads / unexpected errors
  app.use((err, _req, res, next) => {
    if (!err) return next();
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Request body exceeds 64kb limit' });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'Invalid JSON request body' });
    }
    const rawStatus = Number(err.status || err.statusCode);
    if (rawStatus >= 400 && rawStatus < 500) {
      return res.status(rawStatus).json({
        ok: false,
        error: redactSecrets(err.message || 'Bad request'),
      });
    }
    return res.status(500).json({ ok: false, error: 'Internal server error' });
  });

  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return new Promise((resolve) => {
    const server = app.listen(listenPort, listenHost, () => {
      const addr = server.address();
      resolve({
        app,
        server,
        orchestrator,
        host: listenHost,
        port: addr.port,
        close: () =>
          new Promise((resClose) => {
            clearInterval(heartbeat);
            orchestrator.cancelActiveWork(null);
            for (const client of sseClients) client.end();
            sseClients.clear();
            server.close(() => resClose());
          }),
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  createServer().then(({ host, port, orchestrator }) => {
    console.log(
      `Couch Fight server listening on http://${host}:${port} (provider=${orchestrator.settings.provider}, model=${orchestrator.settings.model})`
    );
  });
}
