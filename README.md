# Krikbuzz Live

Real-time cricket scoreboard, ball-by-ball simulator, over predictions, moderated fan chat, and grounded AI assistant built as a single deployable Node.js + React + PostgreSQL service.

## Architecture

```mermaid
flowchart LR
  Client["React + Vite Client (PWA)"] -->|REST /api/*| Express["Express Server (Node 20)"]
  Client -->|WebSocket /ws| WSHub["WS Hub (Phase 2)"]
  Express --> PG["PostgreSQL"]
  Sim["Ball Simulator"] -->|txn + last_seq++| PG
  Sim --> WSHub
  Express --> Static["/client/dist"]
```

## Quick Start (Local)

1. Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Build client & server:
   ```bash
   npm run build
   ```
4. Start the server (migrations and seed run automatically on boot):
   ```bash
   npm start
   ```
5. Run tests:
   ```bash
   npm test
   ```

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP server port |
| `DATABASE_URL` | Yes | `postgres://postgres:postgres@localhost:5432/krikbuzz` | PostgreSQL connection string |
| `JWT_SECRET` | Yes | dev default | HS256 secret for JWT signing |
| `ADMIN_EMAIL` | Yes | `admin@krikbuzz.local` | Seeded admin account email |
| `ADMIN_PASSWORD` | Yes | `admin12345` | Seeded admin account password |
| `GEMINI_API_KEY` | No | `""` | Google Gemini API key (Phase 5/6) |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Gemini model name |
| `SIM_INTERVAL_MS` | No | `2000` | Ball simulator interval (max 3000 ms) |
| `SIM_OVERS_PER_INNINGS` | No | `5` | Overs per simulated innings |
| `REDIS_URL` | No | `""` | Optional Redis URL for multi-instance scale (Phase 8) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | No | `""` | Optional Web Push keys (Phase 8) |

## Over Numbering Convention

- Overs are **1-based**: `over: 1` is the first over of an innings.
- `ball_in_over` is `1..6` for legal balls. Extras (wide, no-ball) repeat the next legal ball's slot without advancing legal balls.
- `delivery_in_over` counts every delivery bowled in the over (including extras).
- `nextOver` (returned by `GET /api/matches/:id/state`) is the next over eligible for predictions (`1` before any ball, otherwise `currentHighestOver + 1`).

## Predictions Rules

- **Target:** fans can only predict the **next** over (`nextInnings`, `nextOver` in `GET /api/matches/:id/state`).
  - Before any ball in the innings: `(innings, 1)`.
  - While over `k < SIM_OVERS_PER_INNINGS` is in progress: `(innings, k + 1)`.
  - While the **last over** (`over == SIM_OVERS_PER_INNINGS`) is in progress, or after **10 wickets** end the innings early: `(innings + 1, 1)`.
- **Validation & locking:**
  - `over > SIM_OVERS_PER_INNINGS` or further in the future than `(nextInnings, nextOver)` → `400 invalid_over`.
  - Any over with ≥ 1 delivery stored (or in the past) → `409 over_locked`.
  - Lock check and insert run in a single transaction holding `SELECT ... FROM matches ... FOR SHARE` (serialized against ball insertion).
  - One prediction per user per over (`UNIQUE(user_id, match_id, innings, over)`) → `409 already_predicted` on duplicate or parallel race.
- **Scoring:**
  - Runs in an over = `SUM(runs_bat + extras)` (including wides & no-balls).
  - Buckets: `0-5`, `6-10`, `11+`.
  - Points: **10** exact match, **3** neighbouring bucket (`0-5 ↔ 6-10`, `6-10 ↔ 11+`), **0** otherwise.
  - Idempotent: only rows with `scored = FALSE` are updated in one transaction.
- **Catch-up sweeper:** runs on boot and every 30 s to score any completed over (or ended-innings partial over) whose predictions are still unscored, and voids impossible ghost predictions (0 balls with `over > SIM_OVERS_PER_INNINGS` or from a finished innings).

## Chat and Moderation

- **API order (`POST /api/matches/:id/chat`):** `auth (401)` → `validate & sanitize (1–280 chars, 400)` → `sliding-window rate limit (5 / 10 s / user, 429 + Retry-After)` → `two-layer moderation (422 message_blocked)` → `store in chat_messages` → `broadcast over WS`. Blocked messages count toward the rate limit and are never stored or broadcast.
- **Layer 1 (local rules, zero network):** normalizes text (lowercase, accents, leetspeak, spaced & repeated letters), checks English/Hindi/Tamil profanity & slurs (native scripts + transliterated), second-person insults, threats, doxxing (phone/email), and spam links. Cricket banter (`"what a rubbish shot"`, `"pathetic bowling"`) passes.
- **Layer 2 (LLM classifier):** strict JSON (`{"abusive":boolean,"category":string,"reason":string}`), `temperature: 0`, `2 s` timeout, quoted untrusted user input, prompt-injection instruction, per-minute/per-day budget guard, and normalised-text cache. On timeout, `429`, invalid JSON, or exhausted budget, falls back gracefully to local rules only.
- **Benchmark-selected models (`scripts/bench-moderation.ts`, 10 abusive + 10 benign):**
  - **Primary:** Groq `qwen/qwen3.8-27b` (`p50: 225 ms`, `p95: 461 ms`, `10/10` valid JSON & accuracy on non-429 calls).
  - **Fallback:** Gemini `gemini-3.1-flash-lite` (`p50: 1026 ms`, `p95: 3860 ms`, `16/16` valid JSON & accuracy on non-429 calls).
  - `gemini-3.5-flash-lite` hit `HTTP 429` quota on all 20 benchmark calls during testing. Budget guards + caching prevent unnecessary calls.

## AI Design (Zero-LLM-First)

- **Reliability ladder:**
  - **Commentary (M6a):** every ball immediately stores & broadcasts a deterministic seeded template (`commentary_source='template'`). Only when an over completes **and** ≥1 WS client is connected **and** budget allows (≤60% of the model's daily limit, ≤90% overall) does an async job upgrade the over via `gemini-3.1-flash-lite` → `gemini-3.5-flash-lite` (plain JSON output only, minimal thinking, no tool calling) → `groq:qwen/qwen3.8-27b` → keep template. **Gemma 4 (`gemma-4-31b-it`) is OFF by default** and only enabled when `ENABLE_GEMMA_COMMENTARY=true`.
  - **Ask the Match (M6b):** `prompt-injection & refusal guard` → `rule-based intent router` (0 LLM calls) → `optional function-calling planner` (`gemini-3.1-flash-lite` → `groq:qwen/qwen3.8-27b`) → `closed read-only SQL tool` → `code-composed answer` (always states scope and ball count) → exact refusal line if unclassifiable. `gemini-3.5-flash-lite` is **not** used in the planner because its tool calling returns HTTP 400.
  - **Moderation (M5):** `local rules (0 network)` → `Groq qwen/qwen3.8-27b` → `Gemini gemini-3.1-flash-lite` → `local fallback`.
  - **Innings Summary (G2):** deterministic headline + 3 highlights from SQL aggregates, stored idempotently in `innings_summaries` and broadcast on innings end.
- **Hallucination prevention:** closed SQL tool set with `zod`-validated arguments, player names verified against stored match balls, code-composed answers (numbers can never be invented), and strict `validateCommentaryLine` rules (`temperature: 0.3`, max **20 words**):
  - **System prompt:** only facts present in that ball object (bowler, batter, non-striker if needed, runs, extras/type, wicket/type, `over.ball` label, score snapshot) with 4 grounded few-shot examples. Prohibits shot direction/names, field positions, delivery pace/type, pitch/weather/crowd/emotions, earlier balls, or saying which batter is at which end / who takes strike.
  - **Banned vocabulary:** field positions (`cover`, `covers`, `midwicket`, `mid-on`, `mid-off`, `point`, `slip`, `gully`, `third man`, `fine leg`, `square leg`, `long-on`, `long-off`, `deep`, `keeper`, `gap`), shot names (`drive`, `pull`, `hook`, `cut`, `sweep`, `glance`, `flick`, `loft`, `slog`, `punch`, `nudge`, `push`, `steer`, `defend`, `block`, `edge`, `tuck`, `work`, `scoop`), delivery words (`yorker`, `bouncer`, `full toss`, `googly`, `slower ball`, `swing`, `seam`, `spin`, `short`, `full`, `length`), end/strike words (`non-striker`, `striker's end`, `at the other end`, `takes strike`, `on strike`, `rotates`), and unseen-tone words (`sharp`, `fierce`, `thunderous`, `timid`, `nervous`, `brilliant fielding`, `misfield`, `tight`).
  - **Consistency checks:** dismissal word must match `wicketType`; `run-out` lines never credit the bowler or mention `bowled`/`lbw`/`caught`/`stumped`; non-wicket lines cannot mention dismissals; boundaries must match `4`/`6`; dot balls cannot mention positive runs; `wide`/`no-ball`/`bye`/`leg-bye` lines must mention the extra; any `over.ball` decimal must equal the ball's exact label.
  - **Identity & numeric grounding:** rejects any ungrounded number, invented capitalized name, external cricketer, or roster player/team not involved in that ball. Any rejected line stays as the deterministic template.
- **Rate limits & unified per-model budgets:** `AiBudgetRegistry` tracks one unified daily counter per model (shared across commentary, Ask, and summaries). Overall usage is capped at **90%** of RPM/RPD limits (10% safety margin), and **commentary is capped at `COMMENTARY_RPD_SHARE` (default `60%`)** of each model's daily limit so **at least 30%** stays reserved for Ask and innings summaries. A provider returning HTTP `401`/`403` is disabled for 1 hour (circuit breaker) instead of retried on every request. Admin-only `GET /api/ai/status` exposes per-model usage, `rpdCommentaryCap`, `commentaryUsedToday`, circuit-breaker state, last error, and ladder without any secrets.
- **At 100,000 fans:** AI runs **off the broadcast hot path**. Commentary upgrades once per over (shared across all fans); Ask uses zero-LLM rule routing + cached SQL aggregates; fan-out scales horizontally via Redis pub/sub + read replicas.
- **Eval (`scripts/eval-ask.ts`):** **57/57 (100%)** offline across Set 1 (25 core questions) and Set 2 (32 paraphrased/typo questions) with 0 LLM calls.

## Phase 1 API Endpoints

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ token, user }` (always creates `fan`)
- `POST /api/auth/login` `{ email, password }` → `{ token, user }`
- `GET /api/me` (auth required) → `{ user }`
- `GET /api/matches` → `{ matches: [...] }` (always includes `demo`)
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }` (ascending `seq > since`)
- `GET /api/matches/:id/state` → scoreboard + `nextOver` + `lastSeq`
- `POST /api/matches/:id/simulate` (admin only) `{ action: "step" | "start" | "pause" }`

## Contract Check

Run the automated contract check against any environment:

```bash
# Read-only mode (safe on live URL; creates no users or data):
npx --workspace=server tsx ../scripts/contract-check.ts --base-url https://krikbuzz-live-w5ba.onrender.com --read-only

# Full mode (local or dev ONLY — tests auth, predictions, chat 422/429, ask, simulate):
npx --workspace=server tsx ../scripts/contract-check.ts --base-url http://127.0.0.1:3000
```

Exits with code `0` when all checks pass and non-zero on any failure.

## Retention & Operations (Phase 7A)

- Background retention runs in small batches (≤500 rows) every 3 minutes, never on the ball hot path, and never resets `matches.last_seq` or reuses `seq`:
  - `DEMO_BALL_RETENTION` (default `4000`): skips balls whose over still has unscored predictions unless older than 1 hour.
  - `CHAT_RETENTION` (default `2000`) and `SUMMARY_RETENTION` (default `200`).
- When `?since=` is older than the oldest retained ball, REST `/balls` returns `truncated: true` and `oldestSeq`, and WS `hello` includes the same fields.
- Request logging is slimmed to request ID, method, sanitized path (no sensitive query values), status code, response time, and WS connect/disconnect events. Headers, cookies, `Authorization`, bodies, and client IPs are never logged, and `GET /api/health` + static assets are skipped.

## What Breaks First at 100,000 Fans (Draft)

_To be expanded in Phase 7 with benchmark numbers from Phase 2 load tests._
