/**
 * Quick, low-quota model check for Phase 6 (at most 4 real LLM calls, spaced 5s apart).
 * NEVER prints or logs any API key.
 *
 * Usage:
 *   npx --workspace=server tsx ../scripts/check-ai-models.ts
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY ?? '').trim();

const SAMPLE_OVER = [
  { seq: 101, label: '1.1', batter: 'Aarav Rao', nonStriker: 'Dev Malhotra', bowler: 'Mohit Kapoor', runs: 0, extras: 0, wicket: false, score: '0/0' },
  { seq: 102, label: '1.2', batter: 'Aarav Rao', nonStriker: 'Dev Malhotra', bowler: 'Mohit Kapoor', runs: 4, extras: 0, wicket: false, score: '4/0' },
  { seq: 103, label: '1.3', batter: 'Aarav Rao', nonStriker: 'Dev Malhotra', bowler: 'Mohit Kapoor', runs: 1, extras: 0, wicket: false, score: '5/0' },
  { seq: 104, label: '1.4', batter: 'Dev Malhotra', nonStriker: 'Aarav Rao', bowler: 'Mohit Kapoor', runs: 6, extras: 0, wicket: false, score: '11/0' },
  { seq: 105, label: '1.5', batter: 'Dev Malhotra', nonStriker: 'Aarav Rao', bowler: 'Mohit Kapoor', runs: 0, extras: 0, wicket: true, wicketType: 'caught', score: '11/1' },
  { seq: 106, label: '1.6', batter: 'Kabir Nair', nonStriker: 'Aarav Rao', bowler: 'Mohit Kapoor', runs: 2, extras: 0, wicket: false, score: '13/1' },
];

interface CheckRow {
  test: string;
  model: string;
  latencyMs: string;
  jsonValid: string;
  toolCalling: string;
  notes: string;
}

function extractText(data: unknown): string {
  const parts =
    (data as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> })
      ?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim();
}

function extractFnCall(data: unknown): string | null {
  const parts =
    (data as { candidates?: Array<{ content?: { parts?: Array<{ functionCall?: { name?: string } }> } }> })
      ?.candidates?.[0]?.content?.parts ?? [];
  const hit = parts.find((p) => p.functionCall?.name);
  return hit?.functionCall?.name ?? null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function testCommentary(model: string): Promise<CheckRow> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const t0 = performance.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: `Write one crisp cricket commentary line (<=20 words, only using facts and names given) for each ball in this JSON data. Return ONLY a JSON array of objects [{"seq":number,"text":string}]:\n${JSON.stringify(SAMPLE_OVER)}`,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 512,
          ...(model.startsWith('gemini-3') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      }),
    });
    clearTimeout(timer);
    const ms = String(Math.round(performance.now() - t0));
    if (!res.ok) {
      return { test: 'commentary(6)', model, latencyMs: ms, jsonValid: 'NO', toolCalling: 'n/a', notes: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const text = extractText(data)
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = JSON.parse(text) as Array<{ seq?: unknown; text?: unknown }>;
    const ok =
      Array.isArray(parsed) &&
      parsed.length === 6 &&
      parsed.every((item) => typeof item.seq === 'number' && typeof item.text === 'string');
    return {
      test: 'commentary(6)',
      model,
      latencyMs: ms,
      jsonValid: ok ? 'YES (6/6)' : 'PARTIAL',
      toolCalling: 'n/a',
      notes: ok ? 'OK' : `len=${Array.isArray(parsed) ? parsed.length : 'non-array'}`,
    };
  } catch (err) {
    return {
      test: 'commentary(6)',
      model,
      latencyMs: String(Math.round(performance.now() - t0)),
      jsonValid: 'ERR',
      toolCalling: 'n/a',
      notes: err instanceof Error ? err.message.slice(0, 60) : String(err),
    };
  }
}

async function testPlanner(model: string): Promise<CheckRow> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const t0 = performance.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Who has scored the most runs in innings 1?' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'top_scorers',
                description: 'Returns top run scorers.',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    innings: { type: 'INTEGER' },
                    limit: { type: 'INTEGER' },
                  },
                },
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 128,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });
    clearTimeout(timer);
    const ms = String(Math.round(performance.now() - t0));
    if (!res.ok) {
      return { test: 'planner(tool)', model, latencyMs: ms, jsonValid: 'n/a', toolCalling: 'NO', notes: `HTTP ${res.status}` };
    }
    const fnName = extractFnCall(await res.json());
    return {
      test: 'planner(tool)',
      model,
      latencyMs: ms,
      jsonValid: 'n/a',
      toolCalling: fnName ? `YES (${fnName})` : 'NO',
      notes: fnName ? 'OK' : 'No functionCall returned',
    };
  } catch (err) {
    return {
      test: 'planner(tool)',
      model,
      latencyMs: String(Math.round(performance.now() - t0)),
      jsonValid: 'n/a',
      toolCalling: 'ERR',
      notes: err instanceof Error ? err.message.slice(0, 60) : String(err),
    };
  }
}

async function main(): Promise<void> {
  if (!GEMINI_API_KEY) {
    console.log('GEMINI_API_KEY not set — skipping live check.');
    return;
  }

  const rows: CheckRow[] = [];
  console.log('Running 4 spaced live calls (5s apart)...');

  rows.push(await testCommentary('gemma-4-31b-it'));
  await sleep(5000);
  rows.push(await testCommentary('gemini-3.1-flash-lite'));
  await sleep(5000);
  rows.push(await testPlanner('gemini-3.1-flash-lite'));
  await sleep(5000);
  rows.push(await testPlanner('gemini-3.5-flash-lite'));

  console.log('\n=== PHASE 6 AI MODEL CHECK (4 calls total) ===');
  console.table(rows);
}

main().catch((err) => {
  console.error('check-ai-models failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
