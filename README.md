# Krikbuzz Live

**Krikbuzz Live** is a real-time cricket scoreboard, ball-by-ball simulator, over-prediction game, moderated fan chat, and strictly grounded AI match assistant packaged as a single deployable Node.js + React + PostgreSQL service (India AI Open — Round 2, Full Stack Track).

**Live demo:** https://krikbuzz-live-w5ba.onrender.com  
**Architecture deep-dive:** [ARCHITECTURE.md](./ARCHITECTURE.md) · **License:** [MIT](./LICENSE)

---

## Quick Start (5 lines)

```bash
npm install
cp .env.example .env       # set DATABASE_URL, JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
npm run build              # builds client/dist and server/dist (migrations run automatically on boot)
npm run dev                # starts server + live ball simulator
npm test                   # runs unit + isolated Postgres integration tests
```

---

## Test Logins (Public Demo Accounts)

These are **public demo accounts** intended for judges and reviewers trying out the app. **Never reuse real passwords** on demo accounts. The **admin** role can only control the simulator (`step`, `start`, and `pause` with automatic 60-second resume) and view safe read-only system status metrics — nothing destructive.

| Role | Email | Password |
| --- | --- | --- |
| **Judge Admin** | `adminfan26@gmail.com` | `123456789` |
| **Demo Fan** | `krikbuzz26@gmail.com` | `987654321` |

---

## Feature Status

| ID | Requirement | Status | Where Implemented |
| --- | --- | --- | --- |
| **M1** | Auth & Roles (`fan`/`admin`, bcrypt, JWT, seeded upsert) | **Done** | `server/src/routes/auth.ts`, `server/src/db/seed.ts` |
| **M2** | Ball sequence, exact scoreboard, live simulator | **Done** | `server/src/domain/scoreboard.ts`, `server/src/services/simulator.ts` |
| **M3** | Realtime WS `/ws`, replay-then-live, 50-client load test | **Done** | `server/src/ws/hub.ts`, `client/src/hooks/useMatchSocket.ts` |
| **M4** | Predictions (lock/race/unique/scoring) & leaderboard | **Done** | `server/src/services/predictions.ts`, `server/src/routes/predictions.ts` |
| **M5** | Chat (5/10 s rate limit + 2-layer moderation, 422) | **Done** | `server/src/routes/chat.ts`, `server/src/moderation/*` |
| **M6a** | Async grounded AI commentary (non-blocking) | **Done** | `server/src/ai/commentary.ts`, `server/src/ai/grounding.ts` |
| **M6b** | Ask the Match (closed SQL tools, zero-hallucination) | **Done** | `server/src/ai/askRouter.ts`, `server/src/ai/askTools.ts` |
| **M7** | Responsive, accessible mobile-first UI + Admin Status | **Done** | `client/src/*` (WAI-ARIA tablist, ErrorBoundary, OfflineBanner) |
| **G1** | Multi-instance Redis pub/sub + advisory-lock simulator | **Not done** | Config slot `REDIS_URL` & `RateLimiterStore` interface ready |
| **G2** | Innings summary (headline + 3 highlights, idempotent) | **Done** | `server/src/ai/summary.ts`, `InningsSummaryCard.tsx` |
| **Bonus 1** | PWA offline scorecard | **Done** | `client/public/manifest.webmanifest`, `client/public/sw.js`, `PwaUpdateToast.tsx` |
| **Bonus 2** | Web Push wicket notifications (VAPID) | **Done** | `server/src/services/push.ts`, `server/src/routes/push.ts`, `WicketAlertsToggle.tsx` |
| **Bonus 3** | Voice "Ask the Match" (Web Speech API) | **Done** | `client/src/components/AskTab.tsx` *(hides gracefully when unsupported)* |

---

## AI Usage Log

### (a) AI Used While Building
- **Antigravity with Gemini models** for scaffolding, code generation, test authoring, and debugging/review.
- **AI assistant** for architecture planning, specification breakdown, and security/quality review.
- **Human ownership:** all generated code, migrations, prompts, and security checks were reviewed and tested directly by me against unit, integration, contract, and live soak suites.

### (b) AI Used at Runtime
| Feature | Ladder / Models | Daily Budget & Share | Grounding & Fallback |
| --- | --- | --- | --- |
| **Commentary (M6a)** | `gemini-3.1-flash-lite` → `gemini-3.5-flash-lite` (plain JSON, `thinkingLevel: MINIMAL`) → `groq:qwen/qwen3.8-27b` → template *(Gemma 4 OFF by default)* | Gemini 500 RPD (`90%` cap, `60%` max commentary); Groq 100 RPD | Only when ≥1 WS client connected; `temperature: 0.3`, ≤20 words; banned-vocab + numeric + name + label + dismissal validator; keeps template on failure. Measured 2-min live run: **63/63 passed (0% rejected)**. |
| **Ask the Match (M6b)** | Rule router (0 LLM calls) → `gemini-3.1-flash-lite` (function calling) → `groq:qwen/qwen3.8-27b` → refusal | Shared unified per-model counter (`30%` reserved for Ask/summary) | Closed `zod`-validated SQL tools; **code-composed** answers (answer-first); exact refusal line for unanswerable/injection queries. Offline eval: **61/61 (100%)** + zero-wicket fallback **2/2 (100%)**. |
| **Moderation (M5)** | Local EN/HI/TA rules (0 network) → `groq:qwen/qwen3.8-27b` → `gemini-3.1-flash-lite` → local fallback | Provider RPM/RPD + 2000-entry normalized cache | `temperature: 0`, `2 s` timeout, quoted untrusted data; never blocks chat when LLM is down. |
| **Innings Summary (G2)** | Deterministic SQL aggregates (optional LLM polish reserved in budget) | Shared `30%` reserve | Idempotent in `innings_summaries`; headline + 3 highlights. |

---

## Environment Variables (`.env.example`)

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP server port |
| `DATABASE_URL` | Yes (prod) | dev local URL | PostgreSQL connection string |
| `JWT_SECRET` | Yes (prod) | dev default | HS256 signing secret (≥8 chars) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Yes (prod) | dev defaults | Seeded admin account (upserted on boot) |
| `DEMO_FAN_EMAIL` / `DEMO_FAN_PASSWORD` | No | `""` | Optional demo fan account (upserted on boot, role `fan`) |
| `SIM_INTERVAL_MS` | No | `1800` | Ball simulator interval (max `3000`) |
| `SIM_OVERS_PER_INNINGS` | No | `5` | Overs per simulated innings |
| `DEMO_BALL_RETENTION` | No | `4000` | Retained balls per match |
| `CHAT_RETENTION` | No | `2000` | Retained chat messages per match |
| `SUMMARY_RETENTION` | No | `200` | Retained innings summaries per match |
| `RETENTION_BATCH_SIZE` | No | `200` | Max rows deleted per adaptive retention batch |
| `GEMINI_API_KEY` / `GROQ_API_KEY` | No | `""` | Optional LLM API keys |
| `COMMENTARY_PREFERRED_MODEL` | No | `gemini-3.1-flash-lite` | Primary commentary model |
| `COMMENTARY_FALLBACK_MODEL` | No | `gemini-3.5-flash-lite` | Secondary commentary model |
| `COMMENTARY_GROQ_MODEL` | No | `qwen/qwen3.8-27b` | Groq commentary fallback |
| `ENABLE_GEMMA_COMMENTARY` | No | `false` | Optional Gemma 4 commentary toggle |
| `COMMENTARY_RPD_SHARE` | No | `0.6` | Max fraction of daily model budget for commentary |
| `ASK_PLANNER_MODEL` | No | `gemini-3.1-flash-lite` | Primary Ask planner |
| `ASK_PLANNER_GROQ_MODEL` | No | `qwen/qwen3.8-27b` | Groq Ask fallback |
| `MODERATION_PRIMARY_PROVIDER` / `MODEL` | No | `groq` / `qwen/qwen3.8-27b` | Primary moderation classifier |
| `MODERATION_FALLBACK_PROVIDER` / `MODEL` | No | `gemini` / `gemini-3.1-flash-lite` | Fallback moderation classifier |
| `REDIS_URL` / `VAPID_*` | No | `""` | Reserved for Phase 8 |

---

## Testing & Verification

```bash
npm run typecheck
npm run build
npm test
npx --workspace=server tsx ../scripts/eval-ask.ts
npx --workspace=server tsx ../scripts/contract-check.ts --base-url https://krikbuzz-live-w5ba.onrender.com --read-only
npx --workspace=server tsx ../scripts/loadtest.ts
```

- **Tests:** unit + isolated Postgres integration suite (`vitest`) green across auth, scoreboard, predictions race/sweeper, chat 422/429, AI grounding, retention, slim logging, and `GET /api/admin/status`; client `axe-core` + keyboard suite runs as part of root `npm test`.
- **Ask eval:** `61/61 (100.0%)` + zero-wicket fallback `2/2 (100.0%)`.
- **Live Render 50-client WS load test:** 0 duplicates, 0 gaps, 0 out-of-order, arrival spread p50 `31 ms` / max `57 ms`.
- **Contract check:** `14/14 PASS` in full mode; `--read-only` safe on live URL.

---

## Accessibility

- **Verified (automated `axe-core` + `jsdom` + keyboard tests in `client/src/a11y.test.tsx`):**
  - **0 serious or critical axe violations** across Match List, Sign in, Sign up, Live (with innings summary + AI commentary), Predict, Board, Chat, Ask (answer + refusal cards), Admin cards (`SimulatorPanel` + `AdminStatusCard`), 404 Not Found, and `ErrorBoundary` fallback.
  - Keyboard navigation verified: WAI-ARIA tablist `ArrowRight`, `ArrowLeft`, `Home`, `End`, skip-to-content link targeting `#main-content`, and `Enter` submitting Chat and Ask forms.
- **Not yet verified:** manual testing with a real screen reader (NVDA / VoiceOver / TalkBack), live CSS `color-contrast` in a full browser (`color-contrast` disabled in `jsdom`), real microphone recognition accuracy, and end-to-end device push delivery (server push logic is verified with mocked `web-push`).
- **Voice Ask privacy note:** the browser's Web Speech API may send audio to the browser vendor's speech service; the Krikbuzz Live server receives **only** the final recognized text string.

### Manual Offline Scorecard Verification
1. Open the site once while **online**, wait ~10 seconds (so the service worker activates, pre-warms `/api/matches` and `/api/matches/demo/state`, and saves a client snapshot).
2. Open Chrome DevTools → **Network** → switch throttling to **Offline**.
3. Reload the page.
4. Expect the app shell, the **last known scorecard**, the banner **`"Offline, showing the last update at hh:mm"`**, a **Retry** button, and the WebSocket badge showing **Offline**.
5. Switch back to **No throttling** (online) — the live WebSocket reconnects and resumes automatically.
- **Cached:** app shell (`index.html`, hashed `/assets/*`, manifest, icons), public `GET /api/matches`, `/state`, `/scorecard`, `/summary`, up to 3 `/balls` entries, and a compact ≤200 KB `localStorage` snapshot (matches, state, latest 50 balls, summary).
- **Never cached:** `POST`/non-`GET` requests, `/api/auth/*`, anything with an `Authorization` header, user tokens/emails, or WebSocket frames.

---

## Known Limitations

- **`npm audit` finding:** `zod < 4.6.6` (`GHSA-mrhx-c7xc-m3w5`, high severity: memory exhaustion on oversized constrained collections). Mitigated in production by the strict `20kb` JSON request body limit (`413 payload_too_large`). Fixing requires a breaking upgrade to `zod@4`.
- **G1 / bonus features:** multi-instance Redis pub/sub, PWA offline scorecard, Web Push wickets, and voice Ask are planned for Phase 8.

---

## Operations Runbook

- **Health check:** `GET /api/health` → `{"status":"ok"}` (pinged every 5 min by UptimeRobot).
- **Admin status panel:** Sign in as admin → open Match Centre → expand **System & AI status** (or `GET /api/admin/status`) for uptime, heap/RSS, WS client count, retained balls/`oldestSeq`, chat rows, retention settings, and per-model AI quota/circuit-breaker status.
- **Logs:** Render Dashboard → Logs (slim JSON: `reqId`, `method`, sanitized `path`, `statusCode`, response time, WS connect/disconnect, 30 s memory telemetry; no secrets or IPs).
- **Public admin safeguards:** `POST /api/matches/:id/simulate` is rate-limited to `1 req/s` per admin; `pause` auto-resumes after `60 s`; watchdog restarts any stopped simulator after `2 min`.
- **If Render sleeps / suspends:** UptimeRobot wakes it via `/api/health`; on boot the simulator resumes seamlessly from Postgres `balls` + `matches.last_seq`.
- **If Supabase pauses (free tier inactivity):** Resume the project in the Supabase dashboard; API routes return clean `503 service_unavailable` until reachable and recover automatically.
- **Long-run safety:** No date-gated logic; JWT expiry triggers clean auto-logout with a sign-in prompt; adaptive retention bounds DB size indefinitely.
