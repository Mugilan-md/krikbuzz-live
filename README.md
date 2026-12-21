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
