# Krikbuzz Live — Phase 7A Soak, Gap & Contract Check Report

**Date:** 2026-12-25  
**Target:** DEV database (`NODE_ENV=development`, Supabase Session Pooler `<dev-postgres-host>`, db `postgres`)  
**Server:** `http://127.0.0.1:3020` (production build `server/dist/index.js`)  
**Duration:** 20 minutes (`1,200 s`) + final full contract check  
**Result:** **PASS** (no code changes needed, not pushed)

---

## 1. Pre-Run Database Target Check (Redacted)

| Field | Value |
| --- | --- |
| `NODE_ENV` | `development` |
| Host pattern | `<dev-postgres-host>` |
| Port | `5432` |
| Database name | `postgres` |
| User prefix | `postgres` |
| `DEMO_BALL_RETENTION` | `4000` |
| Initial `demo` balls | `7,892` (`min_seq = 501`, `max_seq = 8392`) |
| Initial `matches.last_seq` | `8392` |

---

## 2. Load Profile During Soak

- **WebSocket clients:** `50` simultaneous connections to `/ws?matchId=demo`
- **Chat bot:** 1 message every `3 s` rotating across 3 temporary fan users
- **Prediction bot:** 1 prediction every over (`nextInnings`, `nextOver`)
- **Ask bot:** 2 questions per minute (every `30 s`, rule-router queries)
- **Retention job:** every `60 s` (batch size ≤ `500`, `DEMO_BALL_RETENTION=4000`, `CHAT_RETENTION=2000`, `SUMMARY_RETENTION=200`, unscored grace `60 min`)

---

## 3. Memory Stability (40 samples, every 30 s)

| Point | Elapsed | `heapUsed` | `rss` | `wsClients` |
| --- | ---: | ---: | ---: | ---: |
| Start | `34 s` | `18.37 MB` | `90.33 MB` | `50` |
| Middle | `634 s` | `41.39 MB` | `156.40 MB` | `50` |
| **End** | **`1204 s`** | **`24.78 MB`** | **`96.45 MB`** | **`50`** |

- Heap and RSS remained flat (sawtooth GC during active retention batches, returning to baseline by the end).
- `wsClients` held steady at `50/50` throughout.
- The server absorbed a live Supabase `ECONNRESET` (`Unexpected idle PostgreSQL client error (kept alive)`) with zero crash and zero dropped WebSocket clients.

---

## 4. Retention Verification

- **Script cycles run:** `19` (every `60 s`)
- **Deleted by script cycles:** `3,397` balls, `0` chat messages, `0` innings summaries
  - Cycles 1–6 deleted `500` balls each to catch up from `7,892` down to `4,000`.
  - Cycles 7–19 settled into `~33–34` balls/min matching the simulator's exact output rate.
  - The server's built-in 3-minute retention timer also ran concurrently with zero conflicts or errors.
- **Final `demo` DB state:**
  - Remaining balls: **`4,034`** (newest `4,000` kept intact)
  - `min_seq`: `5026`
  - `max_seq`: `9059`
  - `matches.last_seq`: `9059` (never reset or reused)

| Cycle | Balls Deleted | Cumulative |
| --- | ---: | ---: |
| #1 – #6 | `500` each | `3,000` |
| #7 | `126` | `3,126` |
| #8 | `33` | `3,159` |
| #9 | `1` | `3,160` |
| #10 | `33` | `3,193` |
| #11 | `34` | `3,227` |
| #12 | `1` | `3,228` |
| #13 | `33` | `3,261` |
| #14 | `34` | `3,295` |
| #15 | `1` | `3,296` |
| #16 | `33` | `3,329` |
| #17 | `34` | `3,363` |
| #18 | `1` | `3,364` |
| #19 | `33` | `3,397` |

---

## 5. 50-Client WebSocket Integrity

| Metric | Value |
| --- | --- |
| Balls per client | `min = 666`, `max = 667` |
| Duplicates | **`0`** |
| Gaps | **`0`** |
| Out-of-order | **`0`** |

Deleting older balls via retention had zero effect on live WebSocket clients.

---

## 6. Ball Gap Statistics (20 min, 667 balls, 666 gaps)

Window: `seq 8393..9059`

| Metric | Value |
| --- | ---: |
| `min` | `0.071 s` |
| `avg` | **`1.800 s`** *(exact match to `SIM_INTERVAL_MS = 1800 ms`)* |
| `p95` | **`1.842 s`** |
| `p99` | `3.091 s` |
| `max` | `3.768 s` |
| `gaps > 2.5 s` | `10` (`1.5%`, over home WAN to Supabase Session Pooler) |

---

## 7. Final Full Contract Check (`http://127.0.0.1:3020`, full mode)

```text
STATUS | CHECK                                       | DETAIL
-------+---------------------------------------------+-----------------------------
PASS   | GET /api/health                             | 200 ok
PASS   | GET /api/matches includes demo              | 1 match(es)
PASS   | GET /api/matches/demo/state fields          | lastSeq=9063 next=315.4
PASS   | GET /api/matches/demo/balls?since semantics | 12 balls (since=9053)
PASS   | GET /api/matches/demo/leaderboard shape     | 6 rows
PASS   | WS /ws?matchId=demo&since replay order      | 10 balls, strictly ascending
PASS   | POST /api/auth/signup creates fan           | role=fan
PASS   | POST /api/auth/signup duplicate -> 409      | 409
PASS   | POST /api/auth/login wrong password -> 401  | 401
PASS   | POST /api/auth/login & GET /api/me          | 200
PASS   | Predictions auth/400/locked 409/dup 409     | 401/400/409 verified
PASS   | Chat 401/400/422/429                        | 401/400/422/429 verified
PASS   | POST /api/matches/demo/ask returns {answer} | 200 answer present
PASS   | Simulate 401/403 (and 200 admin if env set) | 401/403/200 verified

Total: 14/14 passed
```
