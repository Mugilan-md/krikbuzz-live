# Krikbuzz Live — Architecture

This document details the system design, data model, realtime replay algorithm, prediction locking, AI reliability ladder, retention strategy, trade-offs, and 100k-fan scaling plan for **Krikbuzz Live**.

---

## 1. System Architecture

```mermaid
flowchart LR
  Client["React 19 + Vite SPA"] -->|REST /api/* + gzip| Express["Express (Node 22, strict TS)"]
  Client -->|WebSocket /ws| WSHub["WsHub (serialize-once fan-out)"]
  Express --> PG["PostgreSQL (Supabase Pooler)"]
  Sim["Fixed-Rate Simulator (1800ms)"] -->|Single atomic CTE| PG
  Sim -->|Hot path| WSHub
  Sim -.->|Async post-broadcast| Score["Over Scoring + Summary"]
  Sim -.->|Async if clients > 0| AI["AI Commentary Upgrade"]
  Ret["Adaptive Retention (30s, ≤200 rows)"] -.->|Skips if slow/failed tick| PG
  WD["Watchdog (15s poll, 2m cap)"] -.->|Auto-restart| Sim
  Express --> Static["/client/dist"]
```

- Single origin deployable container (`node:22-alpine`): Express serves the built React SPA (`/client/dist`), REST API (`/api/*`), and WebSocket endpoint (`/ws`) on the same port (`process.env.PORT`, bound to `0.0.0.0`).
- Zero-LLM-first design: ball generation, scoreboard math, prediction scoring, Ask common queries, and commentary templates run with **0 external network calls**.

---

## 2. Data Model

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
    text email UK "lower-cased"
    text name
    text password_hash "bcrypt cost 10"
    text role "fan | admin"
    timestamptz created_at
  }
  matches {
    text id PK
    text title
    text team_a
    text team_b
    text status
    int last_seq "monotonic counter"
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

### Key Constraints & Indexes
- `balls`: `UNIQUE(match_id, seq)`, index on `(match_id, innings, over)`.
- `predictions`: `UNIQUE(user_id, match_id, innings, over)` prevents double predictions even under parallel races; indexes on `(match_id, innings, over, scored)` and `(match_id, user_id)`.
- Plain SQL migrations (`server/migrations/001..005_*.sql`) run automatically on boot inside `pg_advisory_lock(728391042)`.

---

## 3. Realtime Flow & Replay Algorithm

1. **Ball creation (atomic single CTE):**
   `UPDATE matches SET last_seq = last_seq + 1 ... RETURNING ...` followed immediately by `INSERT INTO balls ...` in **one SQL statement**. Deliberately **not retried** so a network drop after commit can never allocate a second `seq` or duplicate a ball.
2. **Hot-path fan-out:**
   The server updates the in-memory `ScoreboardState` in O(1), serializes the JSON payload **once**, and calls `ws.send(raw)` for every live socket in the match room — zero DB calls, zero LLM calls, zero per-client awaits.
3. **Reconnect & replay (handles the buffering race):**
   1. Parse `?since=<seq>` (defaults to `match.lastSeq` for live-only).
   2. Register socket in the match room in **`buffering` mode** *before* any async DB query.
   3. Send `hello` (`lastSeq`, `since`, plus `truncated: true` and `oldestSeq` if retention trimmed older rows).
   4. Stream DB balls `seq > since` in ascending batches of `200`, advancing `lastSentSeq`.
   5. Sort and flush the bounded per-socket buffer (`max 500`), **skipping any `seq <= lastSentSeq`**.
   6. Switch socket to **`live` mode**.
4. **Liveness & backpressure:** 15 s ping/pong heartbeat terminates dead sockets; slow sockets with `bufferedAmount > 1 MB` are closed to reconnect cleanly with `since`. Global cap: `2000` WS connections (no per-IP cap below 200).

---

## 4. Prediction Locking & Scoring

- Valid target is strictly **`(nextInnings, nextOver)`** (rolls to `(innings + 1, 1)` after `SIM_OVERS_PER_INNINGS` or 10 wickets).
- Prediction transactions take `SELECT ... FROM matches WHERE id = $1 FOR SHARE` so they serialize against the `UPDATE matches` in ball insertion: a prediction can never slip in after the first ball of an over commits.
- Scoring runs asynchronously after the 6th legal ball (or innings end) and is also backed by an idempotent 30 s catch-up sweeper.
- Points: exact bucket = **10**, neighbouring bucket = **3**, otherwise **0**.

---

## 5. AI Reliability Ladder & Grounding

- **Commentary (M6a):** deterministic template immediately on insert → on over completion (ONLY when ≥1 WS client is connected and budget allows) async upgrade via `gemini-3.1-flash-lite` (`thinkingBudget: 0`) → `gemini-3.5-flash-lite` (`thinkingLevel: 'MINIMAL'`, JSON only) → `groq:qwen/qwen3.8-27b` → keep template. Gemma 4 is OFF by default (`ENABLE_GEMMA_COMMENTARY=false`).
- **Commentary grounding (`temperature: 0.3`, ≤20 words):** system prompt with 4 grounded examples + strict validator checking banned vocabulary (field positions, shots, delivery pace/type, ends/strike, unseen tone), ungrounded numbers, invented/wrong names, `over.ball` label mismatch, dismissal mismatch, bowler credit on run-outs, boundary/dot contradictions, and extra labels.
- **Ask the Match (M6b):** injection/refusal guard → rule-based intent router (0 LLM calls) → `gemini-3.1-flash-lite` (function calling) → `groq:qwen/qwen3.8-27b` → refusal line. Closed `zod`-validated SQL tools; answers composed strictly by code, answer-first. `wickets_count` and `fall_of_wickets` are distinct intents.
- **Moderation (M5):** local normalized EN/HI/TA rules → Groq `qwen/qwen3.8-27b` → Gemini `gemini-3.1-flash-lite` → local fallback (never blocks chat if LLM is down).
- **Budgets & circuit breaker:** unified per-model daily counter (`90%` overall cap, `60%` commentary share reserving `30%` for Ask/summaries). HTTP `401`/`403` disables a provider for 1 hour.

---

## 6. Adaptive Retention Job

- Keeps latest `DEMO_BALL_RETENTION` (`4000`) balls, `CHAT_RETENTION` (`2000`) chat messages, and `SUMMARY_RETENTION` (`200`) innings summaries.
- Gentle batch size `RETENTION_BATCH_SIZE` (`200` rows, max 1 batch per `30 s`).
- **Adaptive guard:** skips any cycle if any of the last 3 simulator ticks took `> 1200 ms` or the last tick failed.
- Never resets or reuses `seq`; never touches balls whose over has unscored predictions unless older than `60 min`.

---

## 7. Deployment Topology

- **Render** (free Docker web service, Singapore region): runs Express + WsHub + Simulator + Retention + Watchdog on port `$PORT`.
- **Supabase** (PostgreSQL Session pooler, port `5432`): primary persistent store with `keepAlive: true`, `idleTimeoutMillis: 60s`, and simulator `SELECT 1` keep-warm every `20 s`.
- **UptimeRobot**: HTTP ping every `5 min` on `/api/health` to prevent free-tier cold sleeps.

---

## 8. Trade-offs & Decisions

| Decision | Why |
| --- | --- |
| **PostgreSQL over NoSQL/in-memory** | Strong uniqueness guarantees (`predictions`), `FOR SHARE` row locking, atomic CTE `seq` allocation, and reliable restart recovery. |
| **`ws` over Socket.IO** | Lower overhead, direct control over `bufferedAmount`, single-string serialize-once broadcast, and exact replay-buffer ordering. |
| **No Redis on the free tier** | Avoids an extra paid service & failure mode while running 1 instance; `RateLimiterStore` interface and `REDIS_URL` slot keep G1 ready. |
| **Template-first commentary** | Zero latency on the broadcast hot path; fans always get grounded commentary even at 0 LLM quota. |
| **Code-composed Ask answers** | Makes invented numbers mathematically impossible without fragile post-hoc LLM rewrites. |
| **Retention instead of unlimited history** | Keeps the free 500 MB database bounded indefinitely (~48k balls/day would otherwise fill storage in days) while marking older `?since=` requests `truncated: true`. |
| **Public admin safeguards** | Rate-limits `/simulate` to 1 req/s per admin, auto-resumes `pause` after 60 s, and runs a 2-minute watchdog so the demo never stalls. |

---

## 9. What Breaks First at 100,000 Fans

1. **Single Node.js process fan-out CPU & socket memory/FDs** break first (~1.5–4 GB RAM + saturated event loop broadcasting 100k frames every 1.8 s).
   - **Fix:** Scale horizontally to ~20 stateless WS gateway instances behind an L4/L7 load balancer connected via **Redis pub/sub** (G1), keep serialize-once per room, and shard hot matches.
2. **Reconnect replay storms on `/balls?since=`** after deploys or outages.
   - **Fix:** Cache immutable gzipped `seq` ranges in Redis/CDN with short TTLs + jittered client backoff (already implemented).
3. **Database connection limits** (~20–60 on free Postgres).
   - **Fix:** PgBouncer transaction pooling + read replicas for `/balls`, `/state`, `/leaderboard`, and Ask SQL.
4. **AI rate limits & latency.**
   - **Fix:** Already off the hot path (one commentary upgrade per over shared by all 100k fans; rule-router Ask needs 0 LLM calls).
5. **Slow client memory bloat.**
   - **Fix:** Already mitigated via `1 MB` `bufferedAmount` disconnect guard.

---

## 10. Bonus Features (Phase 8)

- **Offline PWA Scorecard:** Versioned hand-written service worker (`client/public/sw.js`) precaches app shell, uses network-first for `index.html`, cache-first for hashed `/assets/*`, and network-first with cached fallback (`X-Cached-At`) for `GET /api/matches`, `/state`, and `/scorecard`. Never caches `POST`, `/api/auth`, `Authorization` requests, or `/ws`. Express serves `/sw.js` (`Cache-Control: no-cache`) and `/manifest.webmanifest` explicitly before SPA fallback.
- **Voice Ask:** Client-only Web Speech API (`SpeechRecognition`/`webkitSpeechRecognition`, `en-IN` → fallback `en-US`) with live interim transcript, auto-submit on final with cancel, and optional `speechSynthesis` readout remembered in `localStorage`. Hidden automatically when unsupported.
- **Wicket Push Notifications:** `web-push` with VAPID keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`). Stored in `push_subscriptions` (max `2000`, `6 h` expiry, `60 s` per-subscription throttle, automatic `404`/`410` cleanup, expired-row pruning in the sequential retention scheduler). Fires **asynchronously after WS broadcast** on wickets only with bounded concurrency (`5`) and `TTL: 60 s`.
