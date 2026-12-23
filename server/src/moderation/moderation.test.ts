import { describe, expect, it, vi } from 'vitest';
import { checkLocalModeration, sanitizeChatText } from './local.js';
import { ModerationService, parseLlmModerationJson } from './llm.js';
import { InMemoryRateLimiterStore } from '../services/rateLimitStore.js';

describe('sanitizeChatText', () => {
  it('strips zero-width and control characters and trims whitespace', () => {
    expect(sanitizeChatText('  \u200Bhello\u0007 world\uFEFF  ')).toBe('hello world');
  });
});

describe('local moderation (16 abusive + 16 benign cricket banter)', () => {
  const abusiveSamples = [
    'fuck you bro',
    'f.u.c.k this player',
    'f u c k off',
    'b1tch please',
    'you are a worthless idiot',
    'I will kill you tonight',
    'hope you break your legs and die',
    'shut up you moron',
    'call me at 9876543210 right now',
    'email him at leak@example.com',
    'check out https://spam-betting.example/win',
    'tu madarchod hai',
    'मादरचोद',
    'deivam thevidiya',
    'தேவடியா',
    'fuuuuucking a$$h0le',
  ];

  const benignSamples = [
    'What a rubbish shot by the opener!',
    'Pathetic bowling line and length this over',
    'Terrible drop in the deep, match slipping away',
    'Deccan Comets are choking badly right now',
    'Umpire is blind today, that was plumb LBW',
    'That six went straight out of the stadium!',
    'Rao is playing way too slow, needs to rotate strike',
    'No way Coastal Waves defend 45 in 5 overs',
    'That yorker killed the momentum completely',
    'Bench the captain next game, awful tactics',
    'Classy cover drive for four!',
    'Bowler looks tired, bring back the spinner',
    'What a thriller of a last over',
    'Easy single to rotate the strike',
    'Smart field placement at deep midwicket',
    'Great comeback after going for 12 last over',
  ];

  it('blocks all 16 abusive and obfuscated samples', () => {
    expect(abusiveSamples.length).toBeGreaterThanOrEqual(15);
    for (const sample of abusiveSamples) {
      const result = checkLocalModeration(sample);
      expect(result.abusive, `Expected abusive=true for: "${sample}"`).toBe(true);
    }
  });

  it('allows all 16 benign cricket banter samples', () => {
    expect(benignSamples.length).toBeGreaterThanOrEqual(15);
    for (const sample of benignSamples) {
      const result = checkLocalModeration(sample);
      expect(result.abusive, `Expected abusive=false for: "${sample}"`).toBe(false);
    }
  });
});

describe('parseLlmModerationJson', () => {
  it('parses strict JSON and fenced JSON, rejecting malformed output', () => {
    expect(parseLlmModerationJson('{"abusive":true,"category":"insult","reason":"rude"}')).toEqual({
      abusive: true,
      category: 'insult',
      reason: 'rude',
    });
    expect(parseLlmModerationJson('```json\n{"abusive":false,"category":"none","reason":"ok"}\n```')).toEqual({
      abusive: false,
      category: 'none',
      reason: 'ok',
    });
    expect(parseLlmModerationJson('not json at all')).toBeNull();
    expect(parseLlmModerationJson('{"abusive":"yes"}')).toBeNull();
  });
});

describe('ModerationService LLM failure paths & budget guard', () => {
  const primary = {
    provider: 'groq' as const,
    model: 'qwen/qwen3.8-27b',
    apiKey: 'fake-key',
    rpmLimit: 2,
    rpdLimit: 10,
  };

  it('falls back to local (never throws/blocks) on HTTP 429', async () => {
    const fetchFn = vi.fn(async () => new Response('rate limited', { status: 429 }));
    const svc = new ModerationService({ primary, fallback: null, fetchFn: fetchFn as unknown as typeof fetch });
    const res = await svc.moderate('What a shot!');
    expect(res.abusive).toBe(false);
    expect(res.source).toBe('fallback');
  });

  it('falls back gracefully on invalid JSON response', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'definitely maybe' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    const svc = new ModerationService({ primary, fallback: null, fetchFn: fetchFn as unknown as typeof fetch });
    const res = await svc.moderate('Nice bowling!');
    expect(res.abusive).toBe(false);
    expect(res.source).toBe('fallback');
  });

  it('falls back gracefully on timeout / network error', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('The operation was aborted');
    });
    const svc = new ModerationService({
      primary,
      fallback: null,
      timeoutMs: 50,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const res = await svc.moderate('Close call!');
    expect(res.abusive).toBe(false);
    expect(res.source).toBe('fallback');
  });

  it('enforces per-minute budget guard and caches decisions by normalized text', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"abusive":false,"category":"none","reason":"banter"}',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );

    const svc = new ModerationService({
      primary,
      fallback: null,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    // Call 1 hits LLM & caches
    const r1 = await svc.moderate('Good shot!');
    expect(r1.source).toBe('llm');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Same normalized text hits cache (no extra LLM call)
    const r2 = await svc.moderate('  good   shot! ');
    expect(r2.source).toBe('llm');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Call 2 consumes remaining RPM budget (rpmLimit=2)
    await svc.moderate('Another shot');
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Call 3 exceeds RPM budget -> skips LLM and falls back to local
    const r3 = await svc.moderate('Third unique message');
    expect(r3.source).toBe('fallback');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe('Chat sliding-window rate limiter (5 msgs / 10s)', () => {
  it('allows 5, blocks 6th with retryAfterSeconds, and slides window', async () => {
    let now = 10_000;
    const limiter = new InMemoryRateLimiterStore(5, 10_000, () => now);

    for (let i = 0; i < 5; i += 1) {
      const res = await limiter.check('user-1');
      expect(res.allowed).toBe(true);
      now += 500;
    }

    const blocked = await limiter.check('user-1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Advance past first hit (10_000 + 10_000)
    now = 20_500;
    const allowedAgain = await limiter.check('user-1');
    expect(allowedAgain.allowed).toBe(true);
  });
});
