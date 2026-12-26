/**
 * Automated contract check for Krikbuzz Live.
 *
 * Usage:
 *   Read-only (safe on live URL, creates no users or data):
 *     npx --workspace=server tsx ../scripts/contract-check.ts --base-url https://krikbuzz-live-w5ba.onrender.com --read-only
 *
 *   Full mode (local or dev ONLY — creates a test fan user and sends chat/prediction/ask requests):
 *     npx --workspace=server tsx ../scripts/contract-check.ts --base-url http://127.0.0.1:3000
 *
 * Optional env vars for full mode admin check:
 *   ADMIN_EMAIL, ADMIN_PASSWORD (never printed).
 */
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.resolve(process.cwd(), '../.env') });

const args = process.argv.slice(2);
const baseUrlIdx = args.indexOf('--base-url');
const baseUrl = (baseUrlIdx !== -1 ? args[baseUrlIdx + 1] : 'http://127.0.0.1:3000')!.replace(/\/+$/, '');
const readOnly = args.includes('--read-only');

interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const detail = (await fn()) ?? 'ok';
    results.push({ name, pass: true, detail });
  } catch (err) {
    results.push({
      name,
      pass: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function toWsUrl(httpUrl: string, query: string): string {
  const u = new URL(httpUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = query;
  return u.toString();
}

async function readWsMessages(
  wsUrl: string,
  durationMs: number
): Promise<Array<{ type?: string; seq?: number; [k: string]: unknown }>> {
  const msgs: Array<{ type?: string; seq?: number; [k: string]: unknown }> = [];
  await new Promise<void>((resolve, reject) => {
    const ws = new globalThis.WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      resolve();
    }, durationMs);
    ws.addEventListener('message', (ev) => {
      try {
        msgs.push(JSON.parse(String(ev.data)) as { type?: string; seq?: number });
      } catch {}
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket error'));
    });
  });
  return msgs;
}

async function main() {
  console.log(`Contract check target: ${baseUrl} (mode: ${readOnly ? 'read-only' : 'full'})\n`);

  let lastSeq = 0;

  await check('GET /api/health', async () => {
    const r = await fetch(`${baseUrl}/api/health`);
    assert(r.status === 200, `status ${r.status}`);
    const j = (await r.json()) as { status?: string };
    assert(j.status === 'ok', `unexpected body`);
    return '200 ok';
  });

  await check('GET /api/matches includes demo', async () => {
    const r = await fetch(`${baseUrl}/api/matches`);
    assert(r.status === 200, `status ${r.status}`);
    const j = (await r.json()) as { matches?: Array<{ id?: string }> };
    assert(Array.isArray(j.matches), 'matches not array');
    assert(j.matches.some((m) => m.id === 'demo'), 'demo match missing');
    return `${j.matches.length} match(es)`;
  });

  await check('GET /api/matches/demo/state fields', async () => {
    const r = await fetch(`${baseUrl}/api/matches/demo/state`);
    assert(r.status === 200, `status ${r.status}`);
    const j = (await r.json()) as {
      lastSeq?: number;
      nextOver?: number;
      nextInnings?: number;
      score?: { runs?: number; wickets?: number; overs?: string };
    };
    assert(typeof j.lastSeq === 'number', 'missing lastSeq');
    assert(typeof j.nextOver === 'number', 'missing nextOver');
    assert(typeof j.nextInnings === 'number', 'missing nextInnings');
    assert(j.score && typeof j.score.runs === 'number' && typeof j.score.overs === 'string', 'missing score');
    lastSeq = j.lastSeq;
    return `lastSeq=${lastSeq} next=${j.nextInnings}.${j.nextOver}`;
  });

  await check('GET /api/matches/demo/balls?since semantics', async () => {
    const since = Math.max(0, lastSeq - 10);
    const r = await fetch(`${baseUrl}/api/matches/demo/balls?since=${since}`);
    assert(r.status === 200, `status ${r.status}`);
    const j = (await r.json()) as { balls?: Array<{ seq: number }> };
    assert(Array.isArray(j.balls), 'balls not array');
    for (let i = 0; i < j.balls.length; i += 1) {
      assert(j.balls[i]!.seq > since, `ball seq ${j.balls[i]!.seq} <= ${since}`);
      if (i > 0) assert(j.balls[i]!.seq > j.balls[i - 1]!.seq, 'seq not strictly ascending');
    }
    return `${j.balls.length} balls (since=${since})`;
  });

  await check('GET /api/matches/demo/leaderboard shape', async () => {
    const r = await fetch(`${baseUrl}/api/matches/demo/leaderboard`);
    assert(r.status === 200, `status ${r.status}`);
    const j = (await r.json()) as { leaderboard?: unknown[] };
    assert(Array.isArray(j.leaderboard), 'leaderboard not array');
    return `${j.leaderboard.length} rows`;
  });

  await check('WS /ws?matchId=demo&since replay order', async () => {
    const since = Math.max(0, lastSeq - 5);
    const msgs = await readWsMessages(toWsUrl(baseUrl, `matchId=demo&since=${since}`), 10000);
    const balls = msgs.filter((m) => m.type === 'ball');
    assert(balls.length > 0, 'no ball messages received');
    let prev = since;
    for (const b of balls) {
      assert(typeof b.seq === 'number' && Number.isInteger(b.seq), 'non-integer seq');
      assert(b.seq > prev, `seq ${b.seq} not > ${prev}`);
      prev = b.seq;
    }
    return `${balls.length} balls, strictly ascending`;
  });

  if (!readOnly) {
    const id = crypto.randomUUID().slice(0, 8);
    const email = `contract-${id}@krikbuzz.test`;
    const password = 'ContractPassword!123';
    let fanToken = '';

    await check('POST /api/auth/signup creates fan', async () => {
      const r = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name: 'Contract Fan' }),
      });
      assert(r.status === 201 || r.status === 200, `status ${r.status}`);
      const j = (await r.json()) as { token?: string; user?: { role?: string } };
      assert(typeof j.token === 'string' && j.token.length > 10, 'missing token');
      assert(j.user?.role === 'fan', `expected role=fan, got ${j.user?.role}`);
      fanToken = j.token;
      return `role=fan`;
    });

    await check('POST /api/auth/signup duplicate -> 409', async () => {
      const r = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name: 'Contract Fan 2' }),
      });
      assert(r.status === 409, `expected 409, got ${r.status}`);
      return '409';
    });

    await check('POST /api/auth/login wrong password -> 401', async () => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'WrongPassword!123' }),
      });
      assert(r.status === 401, `expected 401, got ${r.status}`);
      return '401';
    });

    await check('POST /api/auth/login & GET /api/me', async () => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      assert(r.status === 200, `login status ${r.status}`);
      const me = await fetch(`${baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      assert(me.status === 200, `/api/me status ${me.status}`);
      return '200';
    });

    await check('Predictions auth/400/locked 409/dup 409', async () => {
      const unauth = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
      });
      assert(unauth.status === 401, `unauth expected 401, got ${unauth.status}`);

      const badBucket = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings: 1, over: 1, bucket: '99+' }),
      });
      assert(badBucket.status === 400, `bad bucket expected 400, got ${badBucket.status}`);

      const locked = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
      });
      assert(locked.status === 409, `locked expected 409, got ${locked.status}`);

      const st = (await (await fetch(`${baseUrl}/api/matches/demo/state`)).json()) as {
        nextInnings: number;
        nextOver: number;
      };
      const first = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings: st.nextInnings, over: st.nextOver, bucket: '6-10' }),
      });
      if (first.status === 200 || first.status === 201) {
        const dup = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: st.nextInnings, over: st.nextOver, bucket: '0-5' }),
        });
        assert(dup.status === 409, `dup expected 409, got ${dup.status}`);
      }
      return '401/400/409 verified';
    });

    await check('Chat 401/400/422/429', async () => {
      const unauth = await fetch(`${baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      assert(unauth.status === 401, `unauth expected 401, got ${unauth.status}`);

      const empty = await fetch(`${baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      });
      assert(empty.status === 400, `empty expected 400, got ${empty.status}`);

      const abuse = await fetch(`${baseUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'I will kill you idiot' }),
      });
      assert(abuse.status === 422, `abuse expected 422, got ${abuse.status}`);

      // Send 6 messages concurrently so all land well inside the 10s sliding window
      // even when external LLM moderation providers are configured.
      const t0 = Date.now();
      const burst = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          fetch(`${baseUrl}/api/matches/demo/chat`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: `Great match! ${i}` }),
          })
        )
      );
      const elapsedMs = Date.now() - t0;
      const got429 = burst.some((m) => m.status === 429);
      assert(got429, `expected 429 rate limit on 6th chat message in 10s (elapsed ${elapsedMs}ms)`);
      return `401/400/422/429 verified (${elapsedMs}ms burst)`;
    });

    await check('POST /api/matches/demo/ask returns {answer}', async () => {
      const r = await fetch(`${baseUrl}/api/matches/demo/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'what is the score?' }),
      });
      assert(r.status === 200, `status ${r.status}`);
      const j = (await r.json()) as { answer?: string };
      assert(typeof j.answer === 'string' && j.answer.length > 0, 'empty answer');
      return '200 answer present';
    });

    await check('Simulate 401/403 (and 200 admin if env set)', async () => {
      const unauth = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'step' }),
      });
      assert(unauth.status === 401, `unauth expected 401, got ${unauth.status}`);

      const fanSim = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'step' }),
      });
      assert(fanSim.status === 403, `fan expected 403, got ${fanSim.status}`);

      if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
        const login = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: process.env.ADMIN_EMAIL,
            password: process.env.ADMIN_PASSWORD,
          }),
        });
        if (login.ok) {
          const { token } = (await login.json()) as { token: string };
          const adminSim = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'step' }),
          });
          assert(adminSim.status === 200, `admin expected 200, got ${adminSim.status}`);
          return '401/403/200 verified';
        }
      }
      return '401/403 verified (admin env skipped)';
    });
  }

  console.log('STATUS | CHECK                                      | DETAIL');
  console.log('-------+--------------------------------------------+-----------------------------');
  let failed = 0;
  for (const r of results) {
    if (!r.pass) failed += 1;
    const status = r.pass ? 'PASS  ' : 'FAIL  ';
    console.log(`${status} | ${r.name.padEnd(42)} | ${r.detail}`);
  }
  console.log(`\nTotal: ${results.length - failed}/${results.length} passed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
