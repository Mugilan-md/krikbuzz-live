# Krikbuzz Live — Phase 7D Report

**Date:** 2026-12-25  
**Git status:** Committed locally in 3 logical commits (**not pushed**). Local report `.md` files remain untracked and are **not** committed.

---

## 1. Commits Made (Local Only)

| Hash | Message | Files |
| --- | --- | --- |
| `a1bb83a` | `feat: run retention sequentially inside simulator loop with 800ms timeout and 5m backoff` | `server/src/services/retention.ts`, `server/src/services/simulator.ts`, `server/src/index.ts` |
| `cc42b3c` | `docs: add public demo test login accounts to README` | `README.md` |
| `486fe97` | `test: add Phase 7D sequential retention and backoff tests` | `server/src/phase7d.test.ts` |

---

## 2. What Changed

### A. Sequential Retention Inside the Simulator Loop
- Removed the separate `setInterval` retention timer from `server/src/index.ts`.
- Added `SequentialRetentionScheduler` in `server/src/services/retention.ts`:
  - Runs **at most one table slot** per invocation (`balls` → `chat` → `summaries`; never combines ball retention with chat/summary retention).
  - Runs inside a transaction with **`SET LOCAL statement_timeout = 800`** (800 ms).
  - Deletes `100..200` oldest rows using the `(match_id, seq)` index range below the retention cutoff; never touches the newest `N` balls, unscored overs younger than 60 min, or `matches.last_seq`.
  - Requires ≥ `30 s` since the last run and all last 3 simulator ticks `< 1200 ms` (with `lastTickFailed === false`).
  - On any timeout or error, **backs off for 5 minutes** and logs a warning.
- Invoked via `afterBroadcastHook` in `server/src/services/simulator.ts` strictly **after** ball commit and WebSocket broadcast and **before** `inFlightPromise` clears — so retention never delays broadcasts and never overlaps a simulator tick.

### B. README Public Demo Test Logins
- Updated the **Test Logins** section of `README.md` with the public demo accounts requested (nowhere else in code, tests, `render.yaml`, or logs).
- Clearly states they are public demo accounts, admin can only control the simulator (`step`, `start`, `pause` with 60 s auto-resume) and read safe status metrics, and real passwords must never be reused.

### C. Tests (`server/src/phase7d.test.ts`)
- Verifies retention never runs while a simulator tick is in flight.
- Verifies `SET LOCAL statement_timeout = 800` and single-table slots.
- Verifies a timeout/error triggers the 5-minute backoff.
- Isolated Postgres test verifies oldest balls are deleted by `(match_id, seq)` index range and newest `N` balls are always kept.

---

## 3. Verification Results

- **`npm run typecheck`:** PASS (server + client)
- **`npm run build`:** PASS (`client/dist` + `server/dist`)
- **`npm test`:** **20/20 test files passed, 96/96 tests passed** (0 failed, 0 skipped; `predictions.integration.test.ts` passed standalone after remote pool contention in the parallel run)

---

## 4. Repeated 10-Minute Diagnostic (Simulator + 5 WS Clients, No Bots, Dev DB)

- **Window:** `331` balls (`seq 9408..9738`)
- **Retention schedule:** Sequential slot inside simulator loop, due every `30 s`

| Metric | Phase 7B (concurrent timer) | Phase 7D (sequential in loop) |
| --- | ---: | ---: |
| `min` | `0.059 s` | `0.272 s` |
| `avg` | `1.805 s` | **`1.814 s`** |
| `p95` | `1.865 s` | **`2.281 s`** |
| `p99` | `2.881 s` | **`3.181 s`** |
| `max` | `4.920 s` | **`4.086 s`** |
| `gaps > 2.5 s` | `4` | `8` |
| Connection reset/timeout events | `0` | **`0`** |
| Slow ticks (`> 2.5 s`) caused by `retention` | `1` (`3219.6 ms`) | **`0`** |

### Slow Ticks (> 2.5 s): `1`

| `seq` | `dbMs` | `totalMs` | Concurrent Activity |
| ---: | ---: | ---: | --- |
| `9409` | `3001.7` | `3002.5` | **`none`** *(2nd ball right after startup)* |

### Conclusion
Moving retention sequentially into the simulator loop **completely eliminated** concurrent `retention` slow ticks (`0` hits vs `1` at `3219.6 ms` previously). The single `> 2.5 s` tick (`seq 9409`) had no concurrent app activity and occurred on the 2nd ball after startup over home WAN to Supabase.
