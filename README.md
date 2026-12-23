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

## Phase 1 API Endpoints

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ token, user }` (always creates `fan`)
- `POST /api/auth/login` `{ email, password }` → `{ token, user }`
- `GET /api/me` (auth required) → `{ user }`
- `GET /api/matches` → `{ matches: [...] }` (always includes `demo`)
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }` (ascending `seq > since`)
- `GET /api/matches/:id/state` → scoreboard + `nextOver` + `lastSeq`
- `POST /api/matches/:id/simulate` (admin only) `{ action: "step" | "start" | "pause" }`

## What Breaks First at 100,000 Fans (Draft)

_To be expanded in Phase 7 with benchmark numbers from Phase 2 load tests._
