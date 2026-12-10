# Couch Fight

**[Try it live](https://charlie42.github.io/couch-fight/)** (free demo turns included, or sign in with OpenRouter / bring your own key)

A Telegram-style group chat where historical psychologists (**Carl Jung**, **Alfred Adler**, **Aaron Beck**, **Sigmund Freud**, and any other thinker you `/invite`) discuss and debate your case in character.

## Features

- **In-character turn bidding** - Psychologists read the room and bid to speak next (either individually per character or in a single fast batch pass), with recency fairness and progressive floor-yielding so they leave room for you to answer.
- **Rare outraged mid-sentence cutoffs** - While one thinker is speaking, listeners evaluate what's being said in real time; if a core principle is violated, a colleague can cut them off mid-sentence (`--`) and jump in.
- **User mid-sentence interrupts & reply targeting** - Send a message while someone is speaking to cut them off immediately, or double-click / reply to any bubble (or mention a name) to direct the floor to a specific thinker.
- **Pause-while-typing** - Start typing in the composer and the room holds mid-stream until you either send an interruption or clear your draft.
- **Telegram Desktop UI (Day & Night)** - Authentic two-pane Telegram-inspired interface with Night and Classic Day themes, speech tails, live typing indicators, member muting/removal, and a responsive mobile drawer.
- **Shared-prefix prompt caching & live cost meter** - Room rules and an append-only transcript prefix stay identical across every bid, outrage check, and reply to maximize prompt cache hits, with a live token/cost and cache-hit readout in the sidebar.
- **Flexible LLM backends** - Works out of the box with local **Ollama** (free, no API key) or cloud providers (**OpenRouter**, **OpenAI**, **Anthropic**, **Google Gemini**, **Groq**, or any OpenAI-compatible endpoint).

## Quickstart

Requires **Node.js 20+**.

```bash
npm install
cp .env.example .env
```

Edit `.env` to configure your provider:
- **OpenRouter:** set `OPENROUTER_API_KEY` (automatically selected when present).
- **Ollama (local):** leave `OPENROUTER_API_KEY` unset and make sure Ollama is running at `http://127.0.0.1:11434`.
- **OpenAI / Anthropic / Gemini / Groq / Custom:** uncomment the matching `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` block in `.env`.

Build and start the server:

```bash
npm run build && npm start
```

Then open [http://127.0.0.1:3456](http://127.0.0.1:3456).

### Development

Run the API server and Vite dev server (served at [http://localhost:5173](http://localhost:5173) with `/api` proxied to `127.0.0.1:3456`) in two terminals:

```bash
npm run dev:server
npm run dev:client
```

Run the test suite:

```bash
npm test
```

## Slash Commands

| Command | Action |
| --- | --- |
| `/invite <Name>` | Add any psychologist, philosopher, or thinker to the group (also `/add <Name>`) |
| `/kick <Name>` | Remove a member from the group (also `/remove <Name>`) |
| `/clear` | Clear the chat history (including saved browser history) and reset the session usage meter |

You can also click **Invite** in the sidebar to pick from suggested thinkers (Carl Rogers, B.F. Skinner, Jacques Lacan, Karen Horney, Viktor Frankl, Irvin Yalom, Marsha Linehan, Friedrich Nietzsche) or add anyone custom.

## Deploy a Live Demo (GitHub Pages + Cloudflare Worker)

Couch Fight can also run 100% client-side as a static site on **GitHub Pages**, with zero backend required:

1. **Enable GitHub Pages (zero-config BYOK + OpenRouter OAuth):**
   - Push to `main` and go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
   - The included [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) runs `npm test` and builds the static bundle automatically (supporting both `/<repo>/` project pages and custom/root domains).
   - Visitors can click **Sign in with OpenRouter** (OAuth PKCE, including `:free` models) or paste any provider API key to start debating immediately.

2. **Optional - Zero-Key Free Demo Turns (Cloudflare Worker):**
   - Create a spend-capped (e.g. `$5`) API key on [OpenRouter](https://openrouter.ai/keys).
   - Edit `ALLOWED_ORIGINS` in [`worker/wrangler.toml`](worker/wrangler.toml) to match your GitHub Pages origin (e.g. `https://<user>.github.io`).
   - Deploy the Worker and store your capped key as a Worker secret:
     ```bash
     cd worker && npx wrangler deploy && npx wrangler secret put OPENROUTER_API_KEY
     ```
   - In your GitHub repo, open **Settings → Secrets and variables → Actions → Variables** and add `DEMO_PROXY_URL` set to your deployed Worker URL, then re-run the Pages workflow.
   - Visitors immediately get daily free demo turns with no key required, and automatically see a 1-click **Sign in with OpenRouter** / **Paste API Key** prompt once their daily demo quota or cap is reached.

## Architecture Overview

```text
server/
  index.js         Express HTTP server, SSE event stream (/api/events), static dist serving, security middleware
  orchestrator.js  Room state machine: turn bidding, paced word streaming, outrage cutoffs, pause-while-typing
  prompts.js       Shared cache-friendly room system prompt, append-only transcript formatting, bid/outrage prompts
  llm.js           Unified provider client (Ollama, OpenRouter, OpenAI, Anthropic, Gemini, Groq) + response parsing
  characters.js    Default cast, suggested guests, and character validation/creation
  security.js      Host/Origin checks, SSRF & DNS-resolution IP blocklist, secret redaction, settings sanitization
src/
  App.jsx          Main Telegram Desktop UI, SSE state sync, composer, reply/interrupt flow
  components/      SettingsModal.jsx and InviteModal.jsx
  styles.css       Night & Classic Day Telegram theme tokens and layout
test/
  orchestrator.test.js  End-to-end tests for turn bidding, outrage cutoffs, interrupts, controls, typing hold, and SSE
  security.test.js      Unit & HTTP tests for SSRF, DNS rebinding, cross-site guards, bounds, and redaction
  prompts.test.js       Unit tests for transcript compaction, prompt builders, and character creation/validation
  llm.test.js           Unit & mock-HTTP tests for response parsing, provider payloads, caching fallbacks, and model filtering
```

## Security

Couch Fight is designed for **local single-user use** and binds to `127.0.0.1` by default:

- **DNS-rebinding protection:** When bound to a loopback interface, requests with non-loopback `Host` headers are rejected with `403`.
- **Cross-site request guards:** All `/api/*` endpoints (both `GET` and mutating routes) enforce `Sec-Fetch-Site` and `Origin`/`Referer` checks, plus strict security headers (`CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`).
- **SSRF & redirect blocking:** Configured provider `baseUrl` values are validated against disallowed schemes, embedded credentials, query/fragment injection, link-local/unspecified/cloud-metadata IPs (IPv4, IPv6, and DNS-resolved targets), and upstream HTTP redirects (`redirect: 'error'`).
- **Secret handling & browser storage:** In Local Server mode, API keys stay server-side (never returned to the browser), are cleared automatically when switching providers or base URL origins, and are scrubbed from error messages via `redactSecrets`. In static GitHub Pages mode, BYOK / OpenRouter OAuth keys, chat history, and group members are stored in browser `localStorage` so sessions survive refreshes and OpenRouter sign-in redirects; note that `localStorage` is shared across repositories hosted under the same `<user>.github.io` origin, so use `/clear` (or the trash icon) to wipe saved messages and **Clear key** in Settings to remove a saved key.

## License

[MIT](LICENSE)
