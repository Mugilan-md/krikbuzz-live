# Krikbuzz Live — Phase 7B Addendums 1 & 2 Report

**Date:** 2026-12-25  
**Git status:** Committed locally in 4 logical commits (**not pushed**). This report file is kept untracked for local reference (not committed).

---

## 1. Commits Made (Local Only)

| Hash | Message | Files |
| --- | --- | --- |
| `c02ecf0` | `feat: upsert admin and optional demo fan accounts on boot` | `server/src/config.ts`, `server/src/db/seed.ts`, `.env.example`, `render.yaml` |
| `f376c05` | `feat: add simulate rate limit, 60s auto-resume, watchdog, and adaptive retention` | `server/src/services/simulator.ts`, `server/src/routes/matches.ts`, `server/src/services/retention.ts`, `server/src/index.ts` |
| `9b4921d` | `docs: add ARCHITECTURE.md and tighten README with test logins, AI log, and runbook` | `ARCHITECTURE.md`, `README.md` |
| `918b4eb` | `test: add Addendum 1 & 2 tests and update simulate rate-limit wait` | `server/src/addendum.test.ts`, `server/src/api.integration.test.ts` |

---

## 2. What Changed

### Addendum 1
- **`ARCHITECTURE.md` at repo root:** Mermaid architecture & ER diagrams, realtime ball creation/fan-out/reconnect replay (buffering race), prediction locking (`FOR SHARE`), AI reliability ladder & grounding, adaptive retention, deployment topology, trade-offs & decisions, and "What breaks first at 100,000 fans".
- **`README.md` tightened:** Live URL, 5-line quick start, `.env.example` table, **Test Logins** (env/submission placeholders — no hardcoded passwords), **Feature Status** table (M1–M7, G1, G2, bonus items honestly marked), **AI Usage Log** (build-time + runtime models/budgets/ladder/grounding), and **Operations Runbook**.
- **Optional demo fan seed (`DEMO_FAN_EMAIL`, `DEMO_FAN_PASSWORD`):** Added to `config.ts`, `seed.ts` (role `fan`), `.env.example`, and `render.yaml` (`sync: false`).
- **Public admin safeguards:**
  - `POST /api/matches/:id/simulate` limited to **1 req/s per admin** (`429 rate_limited`).
  - `pause` automatically resumes after **60 seconds**.
  - **Watchdog** restarts the simulator if stopped for more than **2 minutes** for any reason.
- **Long-run safety:** No date-dependent code paths, graceful JWT expiry auto-logout, adaptive DB retention.

### Addendum 2
- **Gentler adaptive retention:** Default batch size lowered to **`200`** (`RETENTION_BATCH_SIZE`), max 1 batch per **`30 s`**, logs deleted counts + duration, and **skips adaptively** when any of the last 3 simulator ticks exceeded `1200 ms` or the last tick failed.
- **Slow-tick diagnostics:** Simulator tracks concurrent activity flags (`retention`, `keepwarm`) and logs `dbMs`, `totalMs`, and `concurrent` for any tick `> 2.5 s`.
- **Seed upsert:** `upsertSeedUser` updates `password_hash` and `role` on redeploy for both admin (`ADMIN_EMAIL`/`ADMIN_PASSWORD`) and optional demo fan (`DEMO_FAN_EMAIL`/`DEMO_FAN_PASSWORD`). Never logs passwords.

---

## 3. Verification Results

- **`npm run typecheck`:** PASS (server + client)
- **`npm run build`:** PASS (`client/dist` + `server/dist`)
- **`npm test`:** **19/19 test files passed, 93/93 tests passed** (0 failed, 0 skipped)

---

## 4. 10-Minute Slow-Tick Diagnostic (Simulator + 5 WS Clients, No Bots)

- **Window:** `333` balls (`seq 9074..9406`)

| Metric | Value |
| --- | ---: |
| `min` | `0.059 s` |
| `avg` | **`1.805 s`** |
| `p95` | **`1.865 s`** |
| `p99` | **`2.881 s`** |
| `max` | **`4.920 s`** |
| `gaps > 2.5 s` | `4` |
| Connection reset/timeout events | `0` |

### Slow Ticks (> 2.5 s): `1`

| `seq` | `dbMs` | `totalMs` | Concurrent Activity |
| ---: | ---: | ---: | --- |
| `9338` | `3219.6` | `3220.1` | **`retention`** |

### Root Cause
- Neither `keepwarm` nor connection resets caused any slow tick (`0` occurrences).
- The single `> 2.5 s` tick (`seq 9338`) overlapped directly with a **`retention`** `DELETE FROM balls` batch against Supabase.
- Lowering `RETENTION_BATCH_SIZE` to `200` and adding the adaptive skip-when-slow guard (`> 1200 ms` in last 3 ticks or failed last tick) keeps retention from stacking pressure on the simulator.
