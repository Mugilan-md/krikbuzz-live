/**
 * Checks available Gemini & Groq models, latency, JSON output, tool calling,
 * and Groq rate-limit headers. NEVER prints or logs any API key.
 *
 * Usage:
 *   npx --workspace=server tsx ../scripts/check-llm.ts
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY ?? '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY ?? '').trim();

interface GeminiModel {
  name: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
}

interface SummaryRow {
  provider: string;
  target: string;
  modelId: string;
  latencyMs: string;
  jsonOk: string;
  toolCallOk: string;
  notes: string;
}

function stripModelPrefix(name: string): string {
  return name.startsWith('models/') ? name.slice('models/'.length) : name;
}

function extractTextFromGemini(data: unknown): string {
  const candidates = (data as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> })
    ?.candidates;
  const parts = candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim();
}

function hasGeminiFunctionCall(data: unknown): boolean {
  const candidates = (
    data as { candidates?: Array<{ content?: { parts?: Array<{ functionCall?: unknown }> } }> }
  )?.candidates;
  const parts = candidates?.[0]?.content?.parts ?? [];
  return parts.some((p) => Boolean(p.functionCall));
}

function tryParseJson(raw: string): boolean {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return false;
  try {
    JSON.parse(cleaned);
    return true;
  } catch {
    return false;
  }
}

function pickBestMatch(models: GeminiModel[], patterns: RegExp[]): GeminiModel | null {
  for (const re of patterns) {
    const hits = models.filter((m) => re.test(stripModelPrefix(m.name)));
    if (hits.length > 0) {
      // Prefer non-tts/non-image/non-embedding generateContent models
      const gen = hits.filter((m) =>
        (m.supportedGenerationMethods ?? []).includes('generateContent')
      );
      const pool = gen.length > 0 ? gen : hits;
      const clean = pool.find(
        (m) => !/(tts|image|audio|embedding|live|exp-0)/i.test(stripModelPrefix(m.name))
      );
      return clean ?? pool[0]!;
    }
  }
  return null;
}

async function testGeminiModel(
  target: string,
  model: GeminiModel | null
): Promise<SummaryRow> {
  if (!model) {
    return {
      provider: 'Gemini',
      target,
      modelId: '(not listed)',
      latencyMs: '-',
      jsonOk: '-',
      toolCallOk: '-',
      notes: 'No matching model in models list',
    };
  }

  const modelId = stripModelPrefix(model.name);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;

  let latencyMs = '-';
  let jsonOk = 'ERR';
  let toolCallOk = 'ERR';
  const notes: string[] = [];

  // 1. JSON-only call
  try {
    const t0 = performance.now();
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [{ text: 'Return ONLY valid JSON: {"ok":true,"runs":4}' }],
          },
        ],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 64,
        },
      }),
    });
    latencyMs = `${Math.round(performance.now() - t0)}`;
    if (!res.ok) {
      const errBody = await res.text();
      notes.push(`json HTTP ${res.status}: ${errBody.slice(0, 120)}`);
    } else {
      const data = await res.json();
      const text = extractTextFromGemini(data);
      jsonOk = tryParseJson(text) ? 'YES' : `NO (${text.slice(0, 40)})`;
    }
  } catch (err) {
    notes.push(`json err: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Function/tool-calling call
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [{ text: 'What is the current score of innings 1? Use the get_score tool.' }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_score',
                description: 'Returns the current score for an innings.',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    innings: { type: 'INTEGER', description: 'Innings number (1-based)' },
                  },
                  required: ['innings'],
                },
              },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: { mode: 'AUTO' },
        },
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 128,
        },
      }),
    });
    if (!res.ok) {
      const errBody = await res.text();
      toolCallOk = `NO (HTTP ${res.status})`;
      notes.push(`tool HTTP ${res.status}: ${errBody.slice(0, 120)}`);
    } else {
      const data = await res.json();
      toolCallOk = hasGeminiFunctionCall(data) ? 'YES' : 'NO';
    }
  } catch (err) {
    notes.push(`tool err: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    provider: 'Gemini',
    target,
    modelId,
    latencyMs,
    jsonOk,
    toolCallOk,
    notes: notes.join(' | ') || 'OK',
  };
}

async function runGeminiChecks(summary: SummaryRow[]): Promise<void> {
  console.log('\n=== GEMINI ===');
  console.log(`GEMINI_API_KEY: ${GEMINI_API_KEY ? 'set' : 'MISSING'}`);
  if (!GEMINI_API_KEY) {
    summary.push({
      provider: 'Gemini',
      target: 'all',
      modelId: '-',
      latencyMs: '-',
      jsonOk: '-',
      toolCallOk: '-',
      notes: 'GEMINI_API_KEY missing in .env',
    });
    return;
  }

  const models: GeminiModel[] = [];
  let pageToken = '';
  do {
    const u = new URL('https://generativelanguage.googleapis.com/v1beta/models');
    u.searchParams.set('pageSize', '100');
    if (pageToken) u.searchParams.set('pageToken', pageToken);

    const res = await fetch(u.toString(), {
      headers: { 'x-goog-api-key': GEMINI_API_KEY },
    });
    if (!res.ok) {
      const text = await res.text();
      console.error(`Failed to list Gemini models: HTTP ${res.status} ${text.slice(0, 200)}`);
      return;
    }
    const data = (await res.json()) as { models?: GeminiModel[]; nextPageToken?: string };
    if (data.models) models.push(...data.models);
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);

  const filtered = models.filter((m) => {
    const id = stripModelPrefix(m.name).toLowerCase();
    return id.includes('flash-lite') || id.includes('gemma');
  });

  console.log(`\nMatching Gemini models ("flash-lite" or "gemma"): ${filtered.length}`);
  for (const m of filtered) {
    const id = stripModelPrefix(m.name);
    const methods = (m.supportedGenerationMethods ?? []).join(', ');
    console.log(`  - ${id}  [methods: ${methods}]`);
  }

  const targets: Array<{ label: string; patterns: RegExp[] }> = [
    {
      label: 'Gemini 3.5 Flash Lite',
      patterns: [/gemini-3\.5-flash-lite/i, /3\.5.*flash-lite/i],
    },
    {
      label: 'Gemini 3.1 Flash Lite',
      patterns: [/gemini-3\.1-flash-lite/i, /3\.1.*flash-lite/i],
    },
    {
      label: 'Gemma 4 31B',
      patterns: [/gemma-4.*31b/i, /gemma.*31b/i],
    },
    {
      label: 'Gemma 4 26B',
      patterns: [/gemma-4.*26b/i, /gemma.*26b/i],
    },
  ];

  console.log('\nRunning tiny probe calls on matched Gemini models...');
  for (const t of targets) {
    const match = pickBestMatch(filtered, t.patterns);
    const row = await testGeminiModel(t.label, match);
    summary.push(row);
    console.log(
      `  * ${t.label} -> ${row.modelId} | ${row.latencyMs} ms | JSON: ${row.jsonOk} | Tools: ${row.toolCallOk} | ${row.notes}`
    );
  }
}

async function runGroqChecks(summary: SummaryRow[]): Promise<void> {
  console.log('\n=== GROQ ===');
  console.log(`GROQ_API_KEY: ${GROQ_API_KEY ? 'set' : 'MISSING'}`);
  if (!GROQ_API_KEY) {
    summary.push({
      provider: 'Groq',
      target: 'fast chat',
      modelId: '-',
      latencyMs: '-',
      jsonOk: '-',
      toolCallOk: '-',
      notes: 'GROQ_API_KEY missing in .env',
    });
    return;
  }

  const listRes = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
  });
  if (!listRes.ok) {
    const text = await listRes.text();
    console.error(`Failed to list Groq models: HTTP ${listRes.status} ${text.slice(0, 200)}`);
    return;
  }

  const listData = (await listRes.json()) as { data?: Array<{ id: string; owned_by?: string }> };
  const allIds = (listData.data ?? []).map((m) => m.id).sort();
  const chatIds = allIds.filter(
    (id) => !/(whisper|playai|orpheus|guard|safeguard|embed)/i.test(id)
  );

  console.log(`\nAvailable Groq chat models (${chatIds.length} of ${allIds.length} total):`);
  for (const id of chatIds) {
    console.log(`  - ${id}`);
  }

  const preferred = [
    'llama-3.1-8b-instant',
    'openai/gpt-oss-20b',
    'llama-3.3-70b-versatile',
  ];
  const chosen = preferred.find((p) => chatIds.includes(p)) ?? chatIds[0];
  if (!chosen) {
    console.log('No Groq chat model available to test.');
    return;
  }

  const t0 = performance.now();
  const chatRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: chosen,
      temperature: 0,
      max_tokens: 40,
      messages: [
        { role: 'user', content: 'Return ONLY valid JSON: {"ok":true,"runs":4}' },
      ],
    }),
  });
  const latencyMs = String(Math.round(performance.now() - t0));

  console.log(`\nGroq test model: ${chosen} | HTTP ${chatRes.status} | ${latencyMs} ms`);
  console.log('x-ratelimit-* headers:');
  const rlHeaders: Array<[string, string]> = [];
  chatRes.headers.forEach((value, key) => {
    if (key.toLowerCase().startsWith('x-ratelimit-')) {
      rlHeaders.push([key, value]);
    }
  });
  rlHeaders.sort((a, b) => a[0].localeCompare(b[0]));
  if (rlHeaders.length === 0) {
    console.log('  (none returned)');
  } else {
    for (const [k, v] of rlHeaders) {
      console.log(`  ${k}: ${v}`);
    }
  }

  let jsonOk = 'ERR';
  let notes = 'OK';
  if (!chatRes.ok) {
    const errText = await chatRes.text();
    notes = `HTTP ${chatRes.status}: ${errText.slice(0, 120)}`;
  } else {
    const data = (await chatRes.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content?.trim() ?? '';
    jsonOk = tryParseJson(content) ? 'YES' : `NO (${content.slice(0, 40)})`;
  }

  summary.push({
    provider: 'Groq',
    target: 'fast chat',
    modelId: chosen,
    latencyMs,
    jsonOk,
    toolCallOk: 'n/a',
    notes,
  });
}

async function main(): Promise<void> {
  const summary: SummaryRow[] = [];
  await runGeminiChecks(summary);
  await runGroqChecks(summary);

  console.log('\n=== SUMMARY TABLE ===');
  console.table(summary);
}

main().catch((err) => {
  console.error('check-llm failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
