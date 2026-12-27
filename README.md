<div align="center">

# Krikbuzz Live

**Real-time cricket scoreboard, ball-by-ball simulator, over-prediction game, moderated fan chat, and strictly grounded AI match assistant — built as a single deployable Node.js + React + PostgreSQL service.**

[![Live Demo](https://img.shields.io/badge/Live_Demo-Render-047857?style=for-the-badge&logo=render&logoColor=white)](https://krikbuzz-live-w5ba.onrender.com)
[![Node.js](https://img.shields.io/badge/Node.js-22-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=0F172A)](https://react.dev)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Supabase-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://supabase.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-1E293B?style=for-the-badge)](./LICENSE)

[Live Demo](https://krikbuzz-live-w5ba.onrender.com) · [Architecture](./ARCHITECTURE.md) · [Quick Start](#quick-start) · [Demo Logins](#test-logins-public-demo-accounts) · [Benchmarks](#verified-benchmarks) · [Testing](#testing--verification)

**Live URL:** [https://krikbuzz-live-w5ba.onrender.com](https://krikbuzz-live-w5ba.onrender.com)

</div>

---

## Why Krikbuzz Live Stands Out

| Pillar | What Makes It Solid |
| --- | --- |
| **Zero-Drop Realtime** | Single-process `ws` hub with serialize-once fan-out, buffer-then-replay catch-up on reconnect, and strictly increasing integer `seq` stored transactionally in Postgres. |
| **Real-Cricket Scorecard** | Pure client-side `computeInningsScorecard(balls)` over already-loaded balls — exact batting, bowling (`O-M-R-W`), maidens, extras, fall of wickets, partnership, and 2nd-innings chase math with **zero extra DB queries**. |
| **Strictly Grounded AI** | Template-first commentary with async LLM upgrade + banned-vocab/numeric/dismissal validator; Ask the Match uses closed `zod`-validated SQL tools and code-composed answers (zero hallucinated stats). |
| **Production Resilience** | Adaptive retention, `RecentBallBuffer` ring cache, coalescing TTL caches, 700 ms overall moderation deadline, transient DB error mapping (`503`), offline PWA scorecard, and WAI-ARIA + `axe-core` verified UI. |

---

## Verified Benchmarks

Measured directly against the live Render deployment and isolated dev suites:

| Check | Result |
| --- | --- |
| **Test Suite (`npm test`)** | **28/28 files · 133/133 tests passed** (0 skipped, 0 failed) |
| **Live 50-Client WS Load Test** | **50/50 connected · 0 duplicates · 0 gaps · 0 out-of-order** · arrival spread **p50 `29 ms` / max `642 ms`** (including 10 clients dropped 20 s & replayed via `?since=<lastSeq>`) |
| **API Contract Check** | **`14/14 PASS`** full mode (local) · **`6/6 PASS`** read-only mode (live Render) |
| **Ask the Match Offline Eval** | **`61/61 (100.0%)`** + zero-wicket fallback **`2/2 (100.0%)`** |
| **AI Commentary Grounding** | **`63/63 passed` (`0%` rejected)** on a 2-minute live run |
| **Chat 6-Message Burst (w/ real LLM keys)** | **`608 ms` total** (enforces `429` before moderation; `700 ms` overall deadline) |
| **DB Egress (2-min load sample)** | **`199.40 MB/day`** including warmup (**`~144.5 MB/day`** steady state, under the `300 MB/day` target) |
| **Accessibility (`axe-core`)** | **`0` serious or critical violations** across all views + keyboard tests |

---

## Architecture at a Glance

> Full diagrams, trade-offs, prediction locking, retention policy, and scaling analysis ("what breaks first at 100,000 fans"): see **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

```mermaid
flowchart LR
  subgraph Client["React 19 + Vite + Tailwind (PWA)"]
    UI["Live Scorecard & Tabs"]
    WSClient["useMatchSocket<br/>(replay → live)"]
    SW["Service Worker +<br/>Offline Snapshot"]
  end

  subgraph Server["Node.js 22 + Express + ws"]
    REST["REST API<br/>(gzip, 20kb limit, JWT)"]
    Cache["Coalescing TTL Cache<br/>+ 300-ball Ring Buffer"]
    Hub["WsHub<br/>(serialize-once fan-out)"]
    Sim["MatchSimulator<br/>(drift-compensated)"]
    AI["AI Layer<br/>(Gemini / Groq → Rules)"]
  end

  DB[("PostgreSQL<br/>(Supabase)")]

  UI <--> REST
  WSClient <--> Hub
  UI --- SW
  REST <--> Cache
  Cache <--> DB
  Sim --> DB
  Sim --> Cache
  Sim --> Hub
  Sim -. async .-> AI
  AI -. grounded update .-> Hub
```

### Repository Structure

```text
├── client/                  # React 19 + Vite + TypeScript + Tailwind PWA
│   ├── public/              # manifest.webmanifest, icons, hand-written sw.js
│   └── src/
│       ├── components/      # ScoreboardHeader, ScorecardView, BallFeed, Predict, Board, Chat, Ask, Admin
│       ├── hooks/           # useMatchSocket (replay-then-live WS client)
│       ├── lib/             # scorecard.ts, api.ts, offlineSnapshot.ts, auth.ts, format.ts
│       └── views/           # MatchListView, MatchCentreView, AuthView
├── server/                  # Node 22 + Express + ws + TypeScript (strict)
│   ├── migrations/          # Additive SQL migrations run automatically on boot
│   └── src/
│       ├── ai/              # Commentary, Ask router/tools, summary, budget, self-test, errorClass
│       ├── auth/            # JWT, bcrypt, role middleware, rate limiter
│       ├── db/              # Pool resilience, egress tracker, migrations, seed upsert
│       ├── domain/          # Pure scoreboard, simulator, and prediction scoring logic
│       ├── moderation/      # Local EN/HI/TA rules + 700ms deadline LLM classifier
│       ├── routes/          # Auth, matches, predictions, chat, AI, admin, push
│       ├── services/        # Simulator, retention, cache + ring buffer, push, chat
│       └── ws/              # WsHub replay-then-live broadcast
├── scripts/                 # contract-check.ts, eval-ask.ts, check-gaps.ts, loadtest.ts
├── .github/workflows/ci.yml # Typecheck, build, client + server unit tests
├── ARCHITECTURE.md          # Deep-dive system design & trade-offs
├── Dockerfile               # Multi-stage Node 22 single-service image
└── render.yaml              # Render Docker service blueprint
```

---

## Quick Start

```bash
npm install
cp .env.example .env       # set DATABASE_URL, JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
npm run build              # builds client/dist and server/dist (migrations run automatically on boot)
npm run dev                # starts server + live ball simulator
npm test                   # runs unit + isolated Postgres integration tests
```

---

## Test Logins (Public Demo Accounts)

These are **public demo accounts** intended for reviewers and developers trying out the app. **Never reuse real passwords** on demo accounts. The **admin** role can only control the simulator (`step`, `start`, and `pause` with automatic 60-second resume) and view safe read-only system status metrics — nothing destructive.

| Role | Email | Password |
| --- | --- | --- |
| **Demo Admin** | `adminfan26@gmail.com` | `123456789` |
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

## Scorecard (`ui-v2`)

The Match Centre Live tab includes a **Ball by ball | Scorecard** segmented control (keeping 5 bottom tabs) powered by a pure client-side calculator (`computeInningsScorecard` in `client/src/lib/scorecard.ts`) over already-loaded balls — **zero extra database queries or API calls**.

- **Batting:** `R` (`runs_bat` only), `B` (legal balls + no-balls; wides excluded), `4s`, `6s`, `SR`, and factual dismissals (`b`, `lbw b`, `caught b`, `st b`, `run out` — never invented fielder names).
- **Bowling:** `O` (`O.B` from legal balls), `M` (completed overs with 0 runs charged to the bowler), `R` (`runs_bat` + wides + no-balls; byes/leg-byes excluded), `W` (excluding run-outs), and `Econ`.
- **Extras, Total, Fall of Wickets, Partnership, Last Wicket & 2nd-Innings Chase:** shows target, runs needed, balls remaining, and `RRR` vs `CRR` when the first innings balls are loaded.
- **Responsive & Offline:** two-column sticky scoreboard layout on wide desktop screens (`lg:`), accessible tables (`<caption>`, `scope`, sticky first column), and compact scorecard data saved inside the offline snapshot.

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
| **Moderation (M5)** | Local EN/HI/TA rules (0 network) → `groq:qwen/qwen3.8-27b` → `gemini-3.1-flash-lite` → local fallback | Provider RPM/RPD + 2000-entry normalized cache | `temperature: 0`, **700 ms overall deadline**, safe-skip for harmless banter, quoted untrusted data; never blocks chat when LLM is down. |
| **Innings Summary (G2)** | Deterministic SQL aggregates (optional LLM polish reserved in budget) | Shared `30%` reserve | Idempotent in `innings_summaries`; headline + 3 highlights. |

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

- **Tests:** unit + isolated Postgres integration suite (`vitest`) green across auth, scoreboard, predictions race/sweeper, chat 422/429, AI grounding, retention, egress caching, slim logging, `GET /api/admin/status`, offline snapshot, role refresh, scorecard math/view, and `axe-core` + keyboard accessibility.
- **Ask eval:** `61/61 (100.0%)` + zero-wicket fallback `2/2 (100.0%)`.
- **Live Render 50-client WS load test:** 0 duplicates, 0 gaps, 0 out-of-order, arrival spread p50 `29 ms` / max `642 ms`.
- **Contract check:** `14/14 PASS` in full mode; `6/6 PASS` in `--read-only` mode on the live URL.

---

<details>
<summary><strong>Environment Variables (<code>.env.example</code>)</strong></summary>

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
| `REDIS_URL` / `VAPID_*` | No | `""` | Redis slot (`G1`) & Web Push VAPID keys |

</details>

<details>
<summary><strong>Accessibility & Manual Offline Verification</strong></summary>

- **Verified (automated `axe-core` + `jsdom` + keyboard tests in `client/src/a11y.test.tsx`):**
  - **0 serious or critical axe violations** across Match List, Sign in, Sign up, Live (with innings summary + AI commentary), Predict, Board, Chat, Ask (answer + refusal cards), Admin cards (`SimulatorPanel` + `AdminStatusCard`), 404 Not Found, and `ErrorBoundary` fallback.
  - Keyboard navigation verified: WAI-ARIA tablist `ArrowRight`, `ArrowLeft`, `Home`, `End`, skip-to-content link targeting `#main-content`, and `Enter` submitting Chat and Ask forms.
- **Not yet verified:** manual testing with a real screen reader (NVDA / VoiceOver / TalkBack), live CSS `color-contrast` in a full browser (`color-contrast` disabled in `jsdom`), real microphone recognition accuracy, and end-to-end device push delivery (server push logic is verified with mocked `web-push`).
- **Voice Ask privacy note:** the browser's Web Speech API may send audio to the browser vendor's speech service; the Krikbuzz Live server receives **only** the final recognized text string.

#### Manual Offline Scorecard Verification
1. Open the site once while **online**, wait ~10 seconds (so the service worker activates, pre-warms `/api/matches` and `/api/matches/demo/state`, and saves a client snapshot).
2. Open Chrome DevTools → **Network** → switch throttling to **Offline**.
3. Reload the page.
4. Expect the app shell, the **last known scorecard**, the banner **`"Offline, showing the last update at hh:mm"`**, a **Retry** button, and the WebSocket badge showing **Offline**.
5. Switch back to **No throttling** (online) — the live WebSocket reconnects and resumes automatically.
- **Cached:** app shell (`index.html`, hashed `/assets/*`, manifest, icons), public `GET /api/matches`, `/state`, `/scorecard`, `/summary`, up to 3 `/balls` entries, and a compact ≤200 KB `localStorage` snapshot (matches, state, latest 50 balls, summary, scorecard).
- **Never cached:** `POST`/non-`GET` requests, `/api/auth/*`, anything with an `Authorization` header, user tokens/emails, or WebSocket frames.

</details>

<details>
<summary><strong>Operations Runbook & Known Limitations</strong></summary>

#### Operations Runbook
- **Health check:** `GET /api/health` → `{"status":"ok"}` (pinged every 5 min by UptimeRobot).
- **Admin status panel:** Sign in as admin → open Match Centre → expand **System & AI status** (or `GET /api/admin/status`) for uptime, heap/RSS, WS client count, retained balls/`oldestSeq`, chat rows, DB egress top 10, retention settings, boot self-test result, and per-model AI quota/circuit-breaker status.
- **Logs:** Render Dashboard → Logs (slim JSON: `reqId`, `method`, sanitized `path`, `statusCode`, response time, WS connect/disconnect, 30 s memory telemetry; no secrets or IPs).
- **Public admin safeguards:** `POST /api/matches/:id/simulate` is rate-limited to `1 req/s` per admin; `pause` auto-resumes after `60 s`; watchdog restarts any stopped simulator after `2 min`.
- **If Render sleeps / suspends:** UptimeRobot wakes it via `/api/health`; on boot the simulator resumes seamlessly from Postgres `balls` + `matches.last_seq`.
- **If Supabase pauses (free tier inactivity):** Resume the project in the Supabase dashboard; API routes return clean `503 service_unavailable` until reachable and recover automatically.
- **Long-run safety:** No date-gated logic; JWT expiry triggers clean auto-logout with a sign-in prompt; adaptive retention bounds DB size indefinitely.

#### Known Limitations
- **`npm audit` finding:** `zod < 4.6.6` (`GHSA-mrhx-c7xc-m3w5`, high severity: memory exhaustion on oversized constrained collections). Mitigated in production by the strict `20kb` JSON request body limit (`413 payload_too_large`). Fixing requires a breaking upgrade to `zod@4`.
- **G1 (multi-instance scaling):** Redis pub/sub and distributed advisory-lock simulator coordination are not yet enabled (`REDIS_URL` config slot and `RateLimiterStore` interface are ready).

</details>

---

<div align="center">
  <sub>MIT Licensed · Built with TypeScript, React, Express, WebSockets, and PostgreSQL</sub>
</div>
