import type { DbPool } from '../db/pool.js';
import type { BallEventPayload, DeliveryInput } from '../domain/types.js';
import { logger } from '../logger.js';
import type { AiBudgetRegistry } from './budget.js';
import { validateCommentaryLine } from './grounding.js';

export type CommentarySource = 'template' | 'ai';

function pick<T>(arr: readonly T[], seed: number): T {
  const idx = Math.abs(Math.floor(seed)) % arr.length;
  return arr[idx]!;
}

/**
 * Deterministic, zero-LLM commentary template chosen by seeded pick from `seq`.
 * Uses ONLY the ball data & score snapshot so it can never hallucinate or fail.
 */
export function buildTemplateCommentary(
  seq: number,
  delivery: Pick<
    DeliveryInput,
    'over' | 'ballInOver' | 'batter' | 'bowler' | 'runsBat' | 'extras' | 'extraType' | 'wicket' | 'wicketType'
  >,
  score?: { runs: number; wickets: number; overs: string }
): string {
  const batter = delivery.batter;
  const bowler = delivery.bowler;
  const scoreSuffix = score ? ` ${score.runs}/${score.wickets} after ${score.overs}.` : '';

  if (delivery.wicket) {
    const how = delivery.wicketType ? ` (${delivery.wicketType})` : '';
    const variants = [
      `WICKET${how}! ${bowler} strikes and removes ${batter}.${scoreSuffix}`,
      `OUT${how}! ${bowler} gets the breakthrough against ${batter}.${scoreSuffix}`,
      `Big moment! ${batter} departs${how}, bowled by ${bowler}.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  if (delivery.extraType === 'wide') {
    const variants = [
      `Wide from ${bowler} to ${batter}, ${delivery.extras} extra.${scoreSuffix}`,
      `${bowler} strays down the line, wide called, ${delivery.extras} extra.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  if (delivery.extraType === 'no-ball') {
    const batPart = delivery.runsBat > 0 ? ` plus ${delivery.runsBat} off the bat` : '';
    const variants = [
      `No ball from ${bowler}, ${delivery.extras} extra${batPart}.${scoreSuffix}`,
      `${bowler} oversteps, ${delivery.extras} extra${batPart} to ${batter}.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  if (delivery.extraType === 'bye' || delivery.extraType === 'leg-bye') {
    const kind = delivery.extraType === 'bye' ? 'bye' : 'leg bye';
    return `${delivery.extras} ${kind}${delivery.extras === 1 ? '' : 's'} off ${bowler} to ${batter}.${scoreSuffix}`;
  }

  if (delivery.runsBat === 6) {
    const variants = [
      `SIX! ${batter} launches ${bowler} cleanly for 6 runs.${scoreSuffix}`,
      `MASSIVE SIX! ${batter} sends ${bowler} over the rope for 6.${scoreSuffix}`,
      `Gone all the way! ${batter} takes 6 runs off ${bowler}.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  if (delivery.runsBat === 4) {
    const variants = [
      `FOUR! ${batter} cracks ${bowler} to the boundary for 4 runs.${scoreSuffix}`,
      `Crisp timing! ${batter} finds the gap off ${bowler} for 4.${scoreSuffix}`,
      `Raced away for 4! ${batter} punishes ${bowler}.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  if (delivery.runsBat === 0) {
    const variants = [
      `Dot ball. ${bowler} keeps ${batter} quiet.${scoreSuffix}`,
      `No run. Solid length from ${bowler} to ${batter}.${scoreSuffix}`,
      `Defended neatly by ${batter} off ${bowler}, no run.${scoreSuffix}`,
    ];
    return pick(variants, seq);
  }

  const runWord = delivery.runsBat === 1 ? 'run' : 'runs';
  const variants = [
    `${batter} picks up ${delivery.runsBat} ${runWord} off ${bowler}.${scoreSuffix}`,
    `Worked away off ${bowler}, ${batter} adds ${delivery.runsBat} ${runWord}.${scoreSuffix}`,
    `${delivery.runsBat} ${runWord} taken by ${batter} against ${bowler}.${scoreSuffix}`,
  ];
  return pick(variants, seq);
}

export interface CommentaryModelConfig {
  id: string;
  provider?: 'gemini' | 'groq';
  model: string;
  apiKey: string;
}

export interface CommentaryUpgraderOptions {
  preferred: CommentaryModelConfig | null;
  fallback: CommentaryModelConfig | null;
  groqFallback?: CommentaryModelConfig | null;
  gemmaOptional?: CommentaryModelConfig | null;
  budget: AiBudgetRegistry;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const COMMENTARY_SYSTEM_PROMPT = [
  'You write plain, varied, strictly factual cricket ball-by-ball commentary (max 20 words per line).',
  'Use ONLY facts present in that ball object: bowler, batter, non-striker name if needed, runs, extras and their exact type, wicket and its exact type, over.ball label, and score snapshot.',
  'Do NOT mention shot direction, shot names (drive, pull, cut, push, nudge, defend, flick, loft, etc.), fielding positions (cover, point, slip, midwicket, deep, keeper, gap, etc.), field settings, delivery type or pace (yorker, bouncer, swing, seam, spin, short, full, length, etc.), pitch, weather, crowd, emotions, intent, or any earlier ball.',
  'Do NOT say which batter is at which end or who takes strike.',
  'Wickets: use the exact dismissal type. Run-outs MUST NOT mention or credit the bowler; only bowled, lbw, caught, and stumped may mention the bowler.',
  'Extras: explicitly say wide, no ball, bye, or leg bye.',
  'Good examples:',
  '- "Arjun Pillai takes 1 run off Tarun Bhatia. 15/0 after 2.2."',
  '- "FOUR! Kiran Das hits Tarun Bhatia for 4. 20/0 after 3.1."',
  '- "Dot ball. No run for Kiran Das off Tarun Bhatia. 15/0 after 2.3."',
  '- "WICKET (run-out)! Kiran Das is run out. 21/1 after 3.2."',
  'Return ONLY a JSON array: [{"seq":number,"text":string}]',
].join('\n');

const AUTH_DISABLE_MS = 60 * 60 * 1000; // 1 hour

/**
 * Generates an upgraded JSON array of [{seq, text}] commentary lines for a completed over.
 * Strictly validates EVERY line against that ball's data (names, numbers, <=25 words).
 * Never throws or blocks the ball broadcast hot path.
 */
export class CommentaryUpgrader {
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: CommentaryUpgraderOptions) {
    this.timeoutMs = options.timeoutMs ?? 6000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async upgradeOver(
    pool: DbPool,
    matchId: string,
    innings: number,
    over: number,
    hasConnectedClients: boolean,
    broadcast: (matchId: string, payload: Record<string, unknown>) => void
  ): Promise<number> {
    if (!hasConnectedClients) return 0;

    const chain = [
      this.options.preferred,
      this.options.fallback,
      this.options.groqFallback ?? null,
      this.options.gemmaOptional ?? null,
    ].filter((c): c is CommentaryModelConfig => c !== null && Boolean(c.apiKey));
    if (chain.length === 0) return 0;

    // Fetch just this over's balls (<= ~10 rows)
    const { rows } = await pool.query<{
      seq: number;
      over: number;
      ball_in_over: number;
      runs_bat: number;
      extras: number;
      extra_type: string | null;
      wicket: boolean;
      wicket_type: string | null;
      batter: string;
      non_striker: string | null;
      bowler: string;
    }>(
      `SELECT seq, over, ball_in_over, runs_bat, extras, extra_type,
              wicket, wicket_type, batter, non_striker, bowler
       FROM balls
       WHERE match_id = $1 AND innings = $2 AND over = $3
       ORDER BY seq ASC`,
      [matchId, innings, over]
    );

    if (rows.length === 0) return 0;

    // Fetch running score prior to this over so every ball carries an exact score snapshot
    const priorRes = await pool.query<{ runs: string; wickets: string }>(
      `SELECT
         COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
         COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets
       FROM balls
       WHERE match_id = $1 AND innings = $2 AND over < $3`,
      [matchId, innings, over]
    );
    let runningRuns = Number(priorRes.rows[0]?.runs ?? '0');
    let runningWickets = Number(priorRes.rows[0]?.wickets ?? '0');

    const compactData = rows.map((r) => {
      runningRuns += r.runs_bat + r.extras;
      if (r.wicket) runningWickets += 1;
      return {
        seq: r.seq,
        label: `${r.over - 1}.${r.ball_in_over}`,
        batter: r.batter,
        nonStriker: r.non_striker ?? undefined,
        bowler: r.bowler,
        runs: r.runs_bat,
        extras: r.extras,
        extraType: r.extra_type ?? undefined,
        wicket: r.wicket,
        wicketType: r.wicket_type ?? undefined,
        score: `${runningRuns}/${runningWickets}`,
      };
    });

    const bySeq = new Map(compactData.map((b) => [b.seq, b]));

    for (const cfg of chain) {
      if (!this.options.budget.canConsume(cfg.id, 'commentary')) continue;

      this.options.budget.consume(cfg.id, 'commentary');
      const lines =
        cfg.provider === 'groq'
          ? await this.callGroq(cfg, compactData)
          : await this.callGemini(cfg, compactData);
      if (!lines) continue;

      let upgradedCount = 0;
      for (const item of lines) {
        const ball = bySeq.get(item.seq);
        if (!ball) continue;

        const allowedNames = [ball.batter, ball.bowler];
        if (ball.nonStriker) allowedNames.push(ball.nonStriker);

        const check = validateCommentaryLine(item.text, {
          names: allowedNames,
          data: ball,
          ball,
        });
        if (!check.valid) {
          logger.debug(
            { seq: item.seq, reason: check.reason },
            'Rejected ungrounded AI commentary line; keeping template'
          );
          continue;
        }

        await pool.query(
          `UPDATE balls SET commentary = $1, commentary_source = 'ai'
           WHERE match_id = $2 AND seq = $3`,
          [item.text.trim(), matchId, item.seq]
        );
        broadcast(matchId, {
          type: 'commentary',
          seq: item.seq,
          text: item.text.trim(),
          source: 'ai',
        });
        upgradedCount += 1;
      }

      if (upgradedCount > 0) {
        this.options.budget.recordSuccess(cfg.id);
      }
      return upgradedCount;
    }

    return 0;
  }

  private async callGemini(
    cfg: CommentaryModelConfig,
    balls: unknown[]
  ): Promise<Array<{ seq: number; text: string }> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
      const res = await this.fetchFn(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cfg.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: COMMENTARY_SYSTEM_PROMPT }],
          },
          contents: [
            {
              parts: [
                {
                  text: JSON.stringify(balls),
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 512,
            ...(cfg.model.startsWith('gemini-3.5')
              ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
              : cfg.model.startsWith('gemini-3')
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
          },
        }),
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          this.options.budget.disableFor(cfg.id, AUTH_DISABLE_MS, `HTTP ${res.status} (auth rejected)`);
          logger.warn(
            { provider: 'gemini', model: cfg.model, status: res.status },
            'Disabling Gemini commentary provider for 1 hour after auth failure'
          );
        } else {
          this.options.budget.recordError(cfg.id, `HTTP ${res.status}`);
        }
        return null;
      }

      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const raw = (data.candidates?.[0]?.content?.parts ?? [])
        .map((p) => (typeof p.text === 'string' ? p.text : ''))
        .join('')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        this.options.budget.recordError(cfg.id, 'Non-array JSON');
        return null;
      }

      return parsed.filter(
        (x): x is { seq: number; text: string } =>
          typeof x === 'object' &&
          x !== null &&
          typeof (x as { seq?: unknown }).seq === 'number' &&
          typeof (x as { text?: unknown }).text === 'string'
      );
    } catch (err) {
      this.options.budget.recordError(
        cfg.id,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async callGroq(
    cfg: CommentaryModelConfig,
    balls: unknown[]
  ): Promise<Array<{ seq: number; text: string }> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.3,
          max_tokens: 768,
          messages: [
            { role: 'system', content: COMMENTARY_SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(balls) },
          ],
        }),
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          this.options.budget.disableFor(cfg.id, AUTH_DISABLE_MS, `HTTP ${res.status} (auth rejected)`);
          logger.warn(
            { provider: 'groq', model: cfg.model, status: res.status },
            'Disabling Groq commentary provider for 1 hour after auth failure'
          );
        } else {
          this.options.budget.recordError(cfg.id, `HTTP ${res.status}`);
        }
        return null;
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = (data.choices?.[0]?.message?.content ?? '')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        this.options.budget.recordError(cfg.id, 'Non-array JSON');
        return null;
      }

      return parsed.filter(
        (x): x is { seq: number; text: string } =>
          typeof x === 'object' &&
          x !== null &&
          typeof (x as { seq?: unknown }).seq === 'number' &&
          typeof (x as { text?: unknown }).text === 'string'
      );
    } catch (err) {
      this.options.budget.recordError(
        cfg.id,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Triggered asynchronously AFTER a ball is broadcast on the WS hot path.
 */
export function handleBallForCommentaryUpgrade(
  pool: DbPool,
  upgrader: CommentaryUpgrader,
  event: BallEventPayload,
  getClientCount: (matchId: string) => number,
  broadcast: (matchId: string, payload: Record<string, unknown>) => void
): void {
  const overDone = event.legal && event.ball === 6;
  const inningsDone = event.wicket && event.score.wickets >= 10;
  if (!overDone && !inningsDone) return;

  // Fire-and-forget so it NEVER delays ball broadcast or simulator loop
  void upgrader
    .upgradeOver(
      pool,
      event.matchId,
      event.innings,
      event.over,
      getClientCount(event.matchId) > 0,
      broadcast
    )
    .catch((err) => {
      logger.warn(
        { matchId: event.matchId, innings: event.innings, over: event.over, err: err instanceof Error ? err.message : String(err) },
        'Async commentary upgrade failed; template lines retained'
      );
    });
}
