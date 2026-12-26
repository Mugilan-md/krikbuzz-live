import { logger } from '../logger.js';
import type { AppConfig } from '../config.js';
import type { AiBudgetRegistry } from './budget.js';
import { classifyProviderError, type ProviderErrorClass } from './errorClass.js';

export interface SelfTestOutcome {
  id: string;
  provider: 'gemini' | 'groq';
  model: string;
  result: ProviderErrorClass;
  latencyMs: number;
}

/**
 * Runs a single tiny non-blocking self-test call per configured LLM provider at boot,
 * counting it against the provider budget and recording ONLY the safe error class
 * (never keys, URLs, headers, or response bodies).
 */
export async function runProviderSelfTests(
  budget: AiBudgetRegistry,
  config: AppConfig,
  fetchFn: typeof fetch = fetch
): Promise<SelfTestOutcome[]> {
  const targets: Array<{
    id: string;
    provider: 'gemini' | 'groq';
    model: string;
    apiKey: string;
  }> = [];

  if (config.GEMINI_API_KEY) {
    targets.push({
      id: `gemini:${config.COMMENTARY_PREFERRED_MODEL}`,
      provider: 'gemini',
      model: config.COMMENTARY_PREFERRED_MODEL,
      apiKey: config.GEMINI_API_KEY,
    });
  }
  if (config.GROQ_API_KEY) {
    targets.push({
      id: `groq:${config.COMMENTARY_GROQ_MODEL}`,
      provider: 'groq',
      model: config.COMMENTARY_GROQ_MODEL,
      apiKey: config.GROQ_API_KEY,
    });
  }

  const outcomes: SelfTestOutcome[] = [];
  for (const t of targets) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let result: ProviderErrorClass = 'network_error';

    try {
      budget.consume(t.id, 'default');
      let res: Response;
      if (t.provider === 'groq') {
        res = await fetchFn('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${t.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: t.model,
            max_tokens: 4,
            temperature: 0,
            messages: [{ role: 'user', content: 'ping' }],
          }),
        });
      } else {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(t.model)}:generateContent`;
        res = await fetchFn(url, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': t.apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: 'ping' }] }],
            generationConfig: { maxOutputTokens: 4, temperature: 0 },
          }),
        });
      }

      if (res.ok) {
        result = 'ok';
      } else {
        result = classifyProviderError(null, res.status);
        if (res.status === 401 || res.status === 403) {
          budget.disableFor(t.id, 60 * 60_000, result);
        }
      }
    } catch (err) {
      result = classifyProviderError(err);
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Date.now() - start;
    budget.recordSelfTest(t.id, result);
    outcomes.push({ id: t.id, provider: t.provider, model: t.model, result, latencyMs });
    logger.info(
      { provider: t.provider, model: t.model, result, latencyMs },
      'AI provider boot self-test'
    );
  }

  return outcomes;
}
