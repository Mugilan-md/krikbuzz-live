# Krikbuzz Live

**Krikbuzz Live** is a real-time cricket scoreboard, ball-by-ball simulator, over-prediction game, moderated fan chat, and strictly grounded AI match assistant packaged as a single deployable Node.js + React + PostgreSQL service. Built for **India AI Open — Round 2 (Full Stack Track)**, it prioritizes exact ball-level correctness, zero-gap WebSocket replay under load, non-blocking zero-LLM-first AI, and unattended multi-day stability on free-tier infrastructure.

**Live demo:** https://krikbuzz-live-w5ba.onrender.com  
*(Admin credentials are provided only in the hackathon submission form, never in this repository.)*

---

## Repository Structure

```text
/
├── client/                  # React 19 + Vite + TypeScript + Tailwind SPA
│   ├── index.html
│   └── src/
│       ├── components/      # Scoreboard, BallFeed, Predict/Board/Chat/Ask tabs, AdminStatusCard, ErrorBoundary, OfflineBanner
│       ├── hooks/           # useMatchSocket (reconnect, backoff+jitter, dedupe)
│       ├── lib/             # API client, auth token helpers, theme, formatting
│       └── views/           # MatchListView, AuthView, MatchCentreView
├── server/                  # Node 22 + Express + ws + TypeScript (strict)
│   ├── migrations/          # 001..005 plain SQL migrations (advisory-locked runner)
│   └── src/
│       ├── ai/              # budget, grounding, commentary, askRouter, askTools, askService, summary
│       ├── auth/            # bcryptjs, JWT HS256, requireAuth/requireRole, bounded SlidingWindowRateLimiter
│       ├── db/              # pg Pool (keepAlive, retry helper), migrations, seed
│       ├── domain/          # pure scoreboard, predictions, simulator, teams
│       ├── middleware/      # zero-dependency gzip compression
│       ├── moderation/      # local EN/HI/TA rules + LLM JSON classifier
│       ├── routes/          # auth, matches, predictions, chat, ai, admin
│       ├── services/        # matches, simulator, predictions sweeper, chat, retention
│       └── ws/              # WsHub (serialize-once broadcast, replay-then-live)
├── scripts/
│   ├── contract-check.ts    # Full & read-only API/WS contract verifier
│   ├── loadtest.ts          # 50-client WS load + reconnect catch-up test
│   ├── eval-ask.ts          # 61-question offline Ask eval + zero-wicket check
│   ├── check-gaps.ts        # Live ball cadence gap inspector
│   ├── bench-moderation.ts  # Moderation model latency/accuracy benchmark
│   └── check-llm.ts         # LLM connectivity probe
├── Dockerfile               # Multi-stage node:22-alpine build
├── render.yaml              # Render single Docker web service blueprint
└── LICENSE                  # MIT
```

---

## Requirements Checklist

| ID | Requirement | Status | Implementation |
| --- | --- | --- | --- |
| **M1** | Auth & Roles (`fan`/`admin`, bcrypt, JWT, seeded admin) | **Done** | `server/src/routes/auth.ts`, `server/src/auth/middleware.ts`, `server/src/db/seed.ts` |
| **M2** | Ball sequence, scoreboard correctness, simulator | **Done** | `server/src/domain/scoreboard.ts`, `server/src/services/simulator.ts`, `server/src/services/matches.ts` |
| **M3** | Realtime WS `/ws`, replay-then-live, 50-client load test | **Done** | `server/src/ws/hub.ts`, `client/src/hooks/useMatchSocket.ts`, `scripts/loadtest.ts` |
| **M4** | Predictions (lock/race/unique/scoring) & leaderboard | **Done** | `server/src/domain/predictions.ts`, `server/src/services/predictions.ts`, `server/src/routes/predictions.ts` |
| **M5** | Chat (5/10 s rate limit + 2-layer moderation, 422) | **Done** | `server/src/routes/chat.ts`, `server/src/moderation/local.ts`, `server/src/moderation/llm.ts` |
| **M6a** | Async grounded AI commentary (non-blocking) | **Done** | `server/src/ai/commentary.ts`, `server/src/ai/grounding.ts` |
| **M6b** | Ask the Match (closed SQL tools, zero-hallucination, refusals) | **Done** | `server/src/ai/askRouter.ts`, `server/src/ai/askTools.ts`, `server/src/ai/askService.ts` |
| **M7** | Responsive, accessible mobile-first UI | **Done** | `client/src/*` (360 px–1280 px, light/dark, WAI-ARIA tablist, ErrorBoundary, OfflineBanner) |
| **G1** | Multi-instance scale (Redis pub/sub + advisory-lock simulator) | **Not yet done** | Planned for Phase 8 (`REDIS_URL` config slot and `RateLimiterStore` interface ready) |
| **G2** | Innings summary (headline + 3 highlights, idempotent) | **Done** | `server/src/ai/summary.ts`, `innings_summaries` table, `InningsSummaryCard.tsx` |
| **Bonus 1** | PWA offline scorecard | **Not yet done** | Planned for Phase 8 |
| **Bonus 2** | Web Push wicket notifications (VAPID) | **Not yet done** | Planned for Phase 8 |
| **Bonus 3** | Voice "Ask the Match" (Web Speech API) | **Not yet done** | Planned for Phase 8 |

---

## Architecture & Data Model

```mermaid
flowchart LR
  Client["React 19 + Vite UI"] -->|REST /api/*| Express["Express (Node 22 + gzip)"]
  Client -->|WebSocket /ws| WSHub["WsHub (serialize once)"]
  Express --> PG["PostgreSQL (Supabase)"]
  Sim["Fixed-Rate Simulator (1800ms)"] -->|Single atomic CTE| PG
  Sim -->|Hot path| WSHub
  Sim -.->|Async post-broadcast| Score["Over Scoring + Summary"]
  Sim -.->|Async if clients > 0| AI["AI Commentary Upgrade"]
  Ret["Batched Retention (3m)"] -.->|≤500 rows/batch| PG
  Express --> Static["/client/dist"]
```

```mermaid
erDiagram
  users ||--o{ predictions : places
  users ||--o{ chat_messages : sends
  matches ||--o{ balls : contains
  matches ||--o{ predictions : tracks
  matches ||--o{ chat_messages : hosts
  matches ||--o{ innings_summaries : summarizes

  users {
    uuid id PK
    text email UK
    text name
    text password_hash
    text role "fan | admin"
    timestamptz created_at
  }
  matches {
    text id PK
    text title
    text team_a
    text team_b
    text status
    int last_seq
  }
  balls {
    bigserial id PK
    text match_id FK
    int seq UK "strictly increasing"
    int innings
    int over "1-based"
    int ball_in_over "1..6"
    int delivery_in_over
    bool legal
    int runs_bat
    int extras
    text extra_type
    bool wicket
    text wicket_type
    text batter
    text non_striker
    text bowler
    text commentary
    text commentary_source "template | ai"
  }
  predictions {
    uuid id PK
    uuid user_id FK
    text match_id FK
    int innings
    int over
    text bucket "0-5 | 6-10 | 11+"
    int points
    bool scored
    int actual_runs
  }
  chat_messages {
    uuid id PK
    text match_id FK
    uuid user_id FK
    text user_name
    text text
    timestamptz created_at
  }
  innings_summaries {
    text match_id PK
    int innings PK
    jsonb summary
    timestamptz created_at
  }
```

---

## Tech Stack

| Choice | Reason |
| --- | --- |
| **Node.js 22 + Express + TypeScript (strict)** | Single deployable origin serving REST, WebSocket, and built React SPA with strict type safety. |
| **`ws`** | Low-overhead, battle-tested WebSocket server allowing serialize-once fan-out and exact buffer control. |
| **PostgreSQL (`pg`) + plain SQL migrations** | Atomic CTE `seq` allocation, row-level locks (`FOR SHARE`) for race-free predictions, advisory-locked migrations. |
| **`zod`** | Runtime request, env, and AI tool-argument validation with clear 400 error messages. |
| **`bcryptjs` + `jsonwebtoken` (HS256)** | Stateless bearer auth with cost-10 password hashing and DB role re-check on admin routes. |
| **Gemini + Groq REST APIs** | Free-tier friendly multi-provider ladder with strict timeouts, budgets, and 1-hour auth circuit breaker. |
| **React 19 + Vite + Tailwind CSS** | Fast mobile-first UI with tabular numerals, dark/light themes, and clean accessible primitives. |
| **Pino** | Structured JSON logging slimmed to omit headers, cookies, tokens, bodies, and client IPs. |
| **Vitest + Supertest** | Fast unit and isolated Postgres integration tests in one workspace command. |

---

## API Reference

All errors return `{ "error": "<code>", "message": "<human text>" }`. Replace `$TOKEN` with a JWT from `/api/auth/login`.

```bash
# Health (public)
curl -s http://localhost:3000/api/health

# Signup (always role "fan") / Login / Me
curl -s -X POST http://localhost:3000/api/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"fan@example.com","password":"Password!123","name":"Asha"}'
curl -s -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"fan@example.com","password":"Password!123"}'
curl -s http://localhost:3000/api/me -H "Authorization: Bearer $TOKEN"

# Matches, State & Balls replay (public)
curl -s http://localhost:3000/api/matches
curl -s http://localhost:3000/api/matches/demo/state
curl -s "http://localhost:3000/api/matches/demo/balls?since=0"

# Predictions & Leaderboard
curl -s -X POST http://localhost:3000/api/matches/demo/predictions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"innings":1,"over":2,"bucket":"6-10"}'
curl -s http://localhost:3000/api/matches/demo/predictions/mine -H "Authorization: Bearer $TOKEN"
curl -s http://localhost:3000/api/matches/demo/leaderboard

# Chat (auth to post; 5 msgs / 10 s -> 429; abusive -> 422)
curl -s http://localhost:3000/api/matches/demo/chat
curl -s -X POST http://localhost:3000/api/matches/demo/chat \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"Great shot!"}'

# Ask the Match & Innings Summary
curl -s -X POST http://localhost:3000/api/matches/demo/ask \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"question":"how many wickets down?"}'
curl -s "http://localhost:3000/api/matches/demo/summary?innings=1"

# Admin-only endpoints (401 no token, 403 fan)
curl -s -X POST http://localhost:3000/api/matches/demo/simulate \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"step"}'
curl -s http://localhost:3000/api/ai/status -H "Authorization: Bearer $ADMIN_TOKEN"
curl -s http://localhost:3000/api/admin/status -H "Authorization: Bearer $ADMIN_TOKEN"
```

### WebSocket Protocol (`/ws?matchId=<id>&since=<seq>`)

| `type` | Fields | Description |
| --- | --- | --- |
| `hello` | `matchId`, `lastSeq`, `since`, `oldestSeq?`, `truncated?`, `ts` | Sent immediately on connect; `truncated: true` if `since < oldestSeq - 1`. |
| `ball` | `seq`, `matchId`, `innings`, `over`, `ball`, `deliveryInOver`, `legal`, `runs`, `extras`, `extraType`, `wicket`, `wicketType`, `batter`, `nonStriker?`, `bowler`, `commentary`, `commentarySource`, `score`, `ts` | Strictly ascending integer `seq`; broadcast serialized **once**. |
| `commentary` | `seq`, `text`, `source` | Async AI commentary upgrade replacing template line in place. |
| `over_complete` | `innings`, `over`, `runs`, `bucket` | Emitted after over scoring completes. |
| `leaderboard` | `leaderboard` (top 20) | Live leaderboard snapshot after scoring. |
| `chat` | `id`, `user: { id, name }`, `text`, `ts` | Clean, moderated fan chat message. |
| `summary` | `innings`, `headline`, `highlights[3]` | Idempotent innings summary on innings end. |
| `error` | `error`, `message` | Invalid `since` or unknown match before close. |

---

## Reconnect & Replay Algorithm

1. Parse `since` query param (defaults to `match.lastSeq` for live-only if omitted).
2. Register the socket in the match room in **`buffering` mode** *before* any async DB call (live balls queue in a bounded per-socket buffer of max `500` frames).
3. Send `hello` (including `truncated: true` and `oldestSeq` when retention has trimmed past `since`).
4. Stream DB balls where `seq > since` in ascending batches of `200`, advancing `lastSentSeq`.
5. Flush the per-socket buffer sorted by `seq`, **skipping every frame with `seq <= lastSentSeq`**.
6. Switch the socket to **`live` mode**.

Result: **0 gaps, 0 duplicates, strictly ascending `seq`**, even when balls commit mid-replay. Dead sockets are culled by a 15 s ping/pong heartbeat, and slow clients exceeding `1 MB` `bufferedAmount` are closed to reconnect cleanly with `since`.

---

## Over Numbering & Prediction Rules

- Overs are **1-based** (`over: 1` is the first over); `ball_in_over` is `1..6` for legal balls; extras repeat the next legal slot (`delivery_in_over` counts all deliveries).
- Valid prediction target: **`(nextInnings, nextOver)`** only (`over == SIM_OVERS_PER_INNINGS` or 10 wickets rolls target to `(innings + 1, 1)`).
- Lock safety: `SELECT ... FROM matches ... FOR SHARE` + check + insert in one transaction (serialized against ball insertion).
- One prediction per user per over (`UNIQUE(user_id, match_id, innings, over)` → `409 already_predicted`).
- Scoring: `0-5`, `6-10`, `11+` runs (including extras). **10 pts** exact, **3 pts** neighbouring (`0-5 ↔ 6-10`, `6-10 ↔ 11+`), **0** otherwise.
- Idempotent catch-up sweeper runs on boot and every `30 s`.

---

## Chat Rate Limit & Moderation

- Pipeline order on `POST /api/matches/:id/chat`: `auth (401)` → `validate/trim (1–280 chars, 400)` → `sliding-window rate limit (5 / 10 s / user, 429 + Retry-After)` → `two-layer moderation (422 message_blocked)` → `DB insert` → `WS broadcast`.
- **Layer 1 (local, 0 network):** normalized text (lowercase, accents, leetspeak, spaced/repeated letters), EN/HI/TA slurs & profanity, second-person insults, threats, doxxing patterns, spam links. Normal cricket banter passes.
- **Layer 2 (LLM JSON classifier):** `temperature: 0`, `2 s` timeout, quoted untrusted input, bounded cache (`2000` entries), per-provider budget. Primary: Groq `qwen/qwen3.8-27b`; fallback: Gemini `gemini-3.1-flash-lite`; on failure/timeout/quota, falls back to local rules only.

---

## AI Design (Zero-LLM-First)

- **Commentary ladder (M6a):** deterministic seeded template on every ball (instant, cannot fail). On over completion **only when ≥1 WS client is connected** and budget allows (≤60% daily share), async upgrade runs: `gemini-3.1-flash-lite` (`thinkingBudget: 0`) → `gemini-3.5-flash-lite` (`thinkingLevel: 'MINIMAL'`, plain JSON only) → `groq:qwen/qwen3.8-27b` → keep template. Gemma 4 is OFF by default (`ENABLE_GEMMA_COMMENTARY=false`).
- **Tight grounding rules (`temperature: 0.3`, ≤20 words):**
  - System prompt allows only facts in that ball object (batter, bowler, non-striker if needed, runs, extras/type, wicket/type, `over.ball` label, score snapshot) with 4 grounded examples.
  - Validator rejects banned vocabulary (field positions, shot names, delivery pace/type, end/strike words, unseen tone words), ungrounded numbers, invented/wrong player names, `over.ball` label mismatch, dismissal mismatch, bowler credit on run-outs, boundary/dot-ball contradictions, and missing extra labels.
- **Ask the Match ladder (M6b):** `refusal/injection guard` → `rule-based intent router (0 LLM calls)` → `gemini-3.1-flash-lite` (function calling) → `groq:qwen/qwen3.8-27b` → exact refusal line. Answers are **composed strictly by code** from read-only SQL tools, answer-first. `wickets_count` and `fall_of_wickets` are distinct intents; when the current innings has 0 wickets, `fall_of_wickets` reports that and falls back to the previous innings' last wicket with score at the fall.
- **Unified budgets:** `AiBudgetRegistry` tracks one counter per model (90% overall cap, 60% commentary share reserving 30% for Ask/summaries). HTTP `401`/`403` disables a provider for 1 hour (circuit breaker).

---

## Retention Policy (Phase 7A)

- Background job runs every `3 min` (≤`500` rows/batch, never on hot path, never resets `matches.last_seq` or reuses `seq`):
  - `DEMO_BALL_RETENTION` (default `4000`): skips balls whose over has unscored predictions unless older than `60 min`.
  - `CHAT_RETENTION` (default `2000`) and `SUMMARY_RETENTION` (default `200`).
- `/balls?since=` older than the oldest retained ball returns `truncated: true` and `oldestSeq` (same on WS `hello`).

---

## What Breaks First at 100,000 Fans (and How We'd Fix It)

1. **First bottleneck — Single Node.js event loop fan-out CPU, socket memory & file descriptors:** 100,000 live WebSocket sockets consume ~1.5–4 GB RAM (TLS + buffers) and serializing/looping 100k `ws.send()` calls every 1.8 s saturates one CPU core.
   - **Fix:** Run `N` stateless WS gateway instances behind an L4/L7 load balancer (e.g., 20 instances × 5,000 sockets each), keep **serialize-once** per match room, and connect instances via **Redis pub/sub** (G1). Shard hot rooms by match/region.
2. **REST replay spikes after deploys/outages:** 100k clients hitting `/balls?since=` simultaneously would hammer Postgres.
   - **Fix:** Cache immutable `seq` ranges (gzipped) in Redis/CDN with short TTLs; add jittered client reconnect backoff (already implemented).
3. **Database connections & writes:** One free Postgres instance caps concurrent connections (~20–60).
   - **Fix:** PgBouncer transaction pooling, read replicas for `/balls`, `/state`, `/leaderboard`, and Ask SQL queries; keep only ball/prediction/chat writes on the primary.
4. **AI latency & quotas:** Per-fan LLM calls would exhaust quotas in seconds.
   - **Fix:** Already moved off the hot path; commentary upgrades **once per over** (shared by all 100k fans); Ask routes common questions locally (0 LLM calls) and queues planner calls with per-provider circuit breakers.
5. **Slow clients:** One stalled mobile socket can bloat RAM.
   - **Fix:** Already enforced (`1 MB` `bufferedAmount` guard closes slow sockets so they reconnect with `since`).

---

## Security Notes

- `helmet`, same-origin `cors`, `20kb` JSON body limit (`413`), WS `maxPayload: 16 KB`, global WS max `2000` connections.
- Password hashes never returned; production refuses boot with missing/default `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, or `ADMIN_PASSWORD`.
- Slim structured request logs omit headers, cookies, `Authorization`, bodies, and client IPs.
- Error handler never leaks stack traces or DB connection strings (`503 service_unavailable` on transient DB errors).
- Full 24-commit git history scanned clean — `.env` was never committed.

---

## Testing & Measured Results

```bash
npm run typecheck    # Server + client strict TypeScript
npm run build        # Vite client dist + server tsc build
npm test             # Unit + isolated Postgres integration tests (vitest)
npx --workspace=server tsx ../scripts/eval-ask.ts
npx --workspace=server tsx ../scripts/contract-check.ts --base-url https://krikbuzz-live-w5ba.onrender.com --read-only
npx --workspace=server tsx ../scripts/loadtest.ts
```

- **Unit + integration suite:** **18/18 files passed, 89/89 tests** (0 skipped, 0 failed).
- **Ask eval (`scripts/eval-ask.ts`):** **61/61 (100.0%)** + zero-wicket fallback **2/2 (100.0%)**, 0 LLM calls.
- **Tightened AI commentary grounding (2-min live run):** **63/63 passed (0.0% rejected)**.
- **Live Render 50-client WS load test:** 0 duplicates, 0 gaps, 0 out-of-order, arrival spread p50 `31 ms`, max `57 ms`.
- **20-min dev-DB soak (50 WS clients + chat/prediction/Ask bots + 60 s retention):**
  - Memory: start `18.37 / 90.33 MB` → mid `41.39 / 156.40 MB` → end **`24.78 / 96.45 MB`** (`heapUsed / rss`), `wsClients = 50`.
  - Ball gaps (667 balls): `min 0.071 s`, `avg 1.800 s`, `p95 1.842 s`, `p99 3.091 s`, `max 3.768 s`, `10` gaps `> 2.5 s`.
  - Retention: `3,397` old balls pruned across 19 cycles, newest `4,000` kept, **0 duplicates / 0 gaps / 0 out-of-order** on all 50 live clients.
  - Contract check: **14/14 PASS**.
- **Gzip compression:** `/api/matches/demo/balls?since=0` (`7,880` balls): `3.12 MB` uncompressed → **`218.8 KB`** gzipped.

---

## Deployment (Render + Supabase + UptimeRobot)

1. **Supabase:** Create a Postgres project; copy the **Session pooler** URI (`port 5432`).
2. **Render:** Connect the repo using `render.yaml` (`runtime: docker`, `region: singapore`, `plan: free`, `healthCheckPath: /api/health`). Set all `sync: false` secrets in the Render dashboard (`DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `GEMINI_API_KEY`, `GROQ_API_KEY`).
3. **UptimeRobot:** Add a 5-minute HTTP monitor on `https://<your-app>.onrender.com/api/health` to prevent free-tier cold sleeps.

---

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP server port |
| `DATABASE_URL` | Yes (prod) | dev local URL | PostgreSQL connection string |
| `JWT_SECRET` | Yes (prod) | dev default | HS256 signing secret (≥8 chars) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Yes (prod) | dev defaults | Seeded admin credentials (never commit) |
| `SIM_INTERVAL_MS` | No | `1800` | Ball simulator interval (max `3000`) |
| `SIM_OVERS_PER_INNINGS` | No | `5` | Overs per simulated innings |
| `DEMO_BALL_RETENTION` | No | `4000` | Retained balls per match |
| `CHAT_RETENTION` | No | `2000` | Retained chat messages per match |
| `SUMMARY_RETENTION` | No | `200` | Retained innings summaries per match |
| `GEMINI_API_KEY` / `GROQ_API_KEY` | No | `""` | Optional LLM provider keys |
| `COMMENTARY_PREFERRED_MODEL` | No | `gemini-3.1-flash-lite` | Primary commentary model |
| `COMMENTARY_FALLBACK_MODEL` | No | `gemini-3.5-flash-lite` | Secondary commentary model |
| `COMMENTARY_GROQ_MODEL` | No | `qwen/qwen3.8-27b` | Groq fallback commentary model |
| `ENABLE_GEMMA_COMMENTARY` | No | `false` | Optional Gemma 4 commentary toggle |
| `COMMENTARY_RPD_SHARE` | No | `0.6` | Max fraction of daily budget for commentary |
| `ASK_PLANNER_MODEL` | No | `gemini-3.1-flash-lite` | Primary Ask function-calling planner |
| `ASK_PLANNER_GROQ_MODEL` | No | `qwen/qwen3.8-27b` | Groq fallback Ask planner |
| `MODERATION_PRIMARY_PROVIDER` / `MODEL` | No | `groq` / `qwen/qwen3.8-27b` | Primary chat moderation classifier |
| `MODERATION_FALLBACK_PROVIDER` / `MODEL` | No | `gemini` / `gemini-3.1-flash-lite` | Fallback chat moderation classifier |
| `REDIS_URL` / `VAPID_*` | No | `""` | Reserved for Phase 8 scale & push |

---

## Known Limitations & Next Steps

- **G1 multi-instance Redis pub/sub** and **bonus features** (PWA offline shell, Web Push wickets, voice Ask) are planned for Phase 8.
- Single free-tier Render instance runs one simulator loop; add Postgres advisory lock + Redis pub/sub before running >1 replica.
- Free-tier LLM quotas are tight; the app intentionally degrades cleanly to templates and rule routing when exhausted.

---

## Walkthrough Q&A

1. **How does a reconnecting fan get every missed ball with zero gaps or duplicates?**  
   On connect with `?since=<lastSeq>`, the server registers the socket in **buffering mode** before querying Postgres, sends `hello` (with `truncated`/`oldestSeq` if retention trimmed older rows), streams missed balls (`seq > since`) in ascending batches of 200 while tracking `lastSentSeq`, flushes the live buffer skipping any `seq <= lastSentSeq`, and then switches to live mode. The client also dedupes by `seq`.
2. **How do we stop the AI from inventing stats or cricket details?**  
   For **Ask**, common questions are routed deterministically with zero LLM calls, optional planner calls pick only from a closed `zod`-validated SQL tool set, and **answers are composed by code** so numbers cannot be hallucinated. For **Commentary**, a strict system prompt (≤20 words, `temperature: 0.3`) feeds only that ball's object, and `validateCommentaryLine` rejects banned vocabulary (shots, field positions, delivery pace, strike/ends, unseen tone), ungrounded numbers, wrong names, label mismatches, bowler credit on run-outs, and dot-ball/boundary/extra contradictions.
3. **What breaks first at 100,000 fans, and how would we fix it?**  
   Single-process WebSocket fan-out CPU and socket memory/file descriptors break first. We would run ~20 stateless WS instances behind a load balancer joined by Redis pub/sub, keep serialize-once broadcasts, cache gzipped `/balls` replay ranges at a CDN, put PgBouncer + read replicas in front of Postgres, and keep AI strictly off the hot path (one upgrade per over shared by all fans).
