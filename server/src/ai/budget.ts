/**
 * Shared in-memory per-model budget & status tracker for AI features.
 * Each model has ONE unified daily counter shared across commentary, Ask, and summaries.
 * - Overall cap: 90% of rpmLimit / rpdLimit (10% safety margin).
 * - Commentary cap: `commentaryDailyShare` (default 60%) of rpdLimit so at least 30%
 *   of every model's daily budget stays reserved for Ask and innings summaries.
 * Never stores or exposes API keys.
 */
export type BudgetCategory = 'commentary' | 'ask' | 'summary' | 'default';

export interface ProviderBudgetConfig {
  id: string;
  provider: 'gemini' | 'groq';
  model: string;
  rpmLimit: number;
  rpdLimit: number;
  reserveRatio?: number; // default 0.90
  commentaryDailyShare?: number; // default 0.60
}

export interface ProviderStatusSnapshot {
  id: string;
  provider: 'gemini' | 'groq';
  model: string;
  rpmUsed: number;
  rpmLimit: number;
  rpmCap: number;
  rpdUsed: number;
  rpdLimit: number;
  rpdCap: number;
  rpdCommentaryCap: number;
  commentaryUsedToday: number;
  disabledUntil: string | null;
  disabledReason: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  selfTestResult: string | null;
  selfTestAt: string | null;
}

interface BudgetState {
  cfg: ProviderBudgetConfig;
  minuteHits: number[];
  dayKey: string;
  dayCount: number;
  commentaryDayCount: number;
  disabledUntil: number | null;
  disabledReason: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  selfTestResult: string | null;
  selfTestAt: string | null;
}

export class AiBudgetRegistry {
  private readonly states = new Map<string, BudgetState>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  register(cfg: ProviderBudgetConfig): void {
    if (this.states.has(cfg.id)) return;
    this.states.set(cfg.id, {
      cfg,
      minuteHits: [],
      dayKey: this.currentDayKey(this.now()),
      dayCount: 0,
      commentaryDayCount: 0,
      disabledUntil: null,
      disabledReason: null,
      lastError: null,
      lastErrorAt: null,
      lastSuccessAt: null,
      selfTestResult: null,
      selfTestAt: null,
    });
  }

  private currentDayKey(ts: number): string {
    return new Date(ts).toISOString().slice(0, 10);
  }

  private refresh(state: BudgetState, ts: number): void {
    const cutoff = ts - 60_000;
    state.minuteHits = state.minuteHits.filter((t) => t > cutoff);
    const dk = this.currentDayKey(ts);
    if (dk !== state.dayKey) {
      state.dayKey = dk;
      state.dayCount = 0;
      state.commentaryDayCount = 0;
    }
  }

  canConsume(id: string, category: BudgetCategory = 'default'): boolean {
    const state = this.states.get(id);
    if (!state) return false;
    const ts = this.now();
    if (state.disabledUntil !== null) {
      if (ts < state.disabledUntil) return false;
      state.disabledUntil = null;
      state.disabledReason = null;
    }
    this.refresh(state, ts);
    const ratio = state.cfg.reserveRatio ?? 0.9;
    const rpmCap = Math.max(1, Math.floor(state.cfg.rpmLimit * ratio));
    const rpdCap = Math.max(1, Math.floor(state.cfg.rpdLimit * ratio));
    if (state.minuteHits.length >= rpmCap || state.dayCount >= rpdCap) {
      return false;
    }
    if (category === 'commentary') {
      const share = state.cfg.commentaryDailyShare ?? 0.6;
      const commentaryCap = Math.max(1, Math.floor(state.cfg.rpdLimit * share));
      if (state.commentaryDayCount >= commentaryCap) {
        return false;
      }
    }
    return true;
  }

  consume(id: string, category: BudgetCategory = 'default'): void {
    const state = this.states.get(id);
    if (!state) return;
    const ts = this.now();
    this.refresh(state, ts);
    state.minuteHits.push(ts);
    state.dayCount += 1;
    if (category === 'commentary') {
      state.commentaryDayCount += 1;
    }
  }

  disableFor(id: string, durationMs: number, reason: string): void {
    const state = this.states.get(id);
    if (!state) return;
    const ts = this.now();
    state.disabledUntil = ts + durationMs;
    state.disabledReason = reason.slice(0, 120);
    state.lastError = reason.slice(0, 160);
    state.lastErrorAt = new Date(ts).toISOString();
  }

  recordSuccess(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    state.lastSuccessAt = new Date(this.now()).toISOString();
  }

  recordError(id: string, message: string): void {
    const state = this.states.get(id);
    if (!state) return;
    state.lastError = message.slice(0, 160);
    state.lastErrorAt = new Date(this.now()).toISOString();
  }

  getSnapshots(): ProviderStatusSnapshot[] {
    const ts = this.now();
    const out: ProviderStatusSnapshot[] = [];
    for (const state of this.states.values()) {
      this.refresh(state, ts);
      const ratio = state.cfg.reserveRatio ?? 0.9;
      const share = state.cfg.commentaryDailyShare ?? 0.6;
      out.push({
        id: state.cfg.id,
        provider: state.cfg.provider,
        model: state.cfg.model,
        rpmUsed: state.minuteHits.length,
        rpmLimit: state.cfg.rpmLimit,
        rpmCap: Math.max(1, Math.floor(state.cfg.rpmLimit * ratio)),
        rpdUsed: state.dayCount,
        rpdLimit: state.cfg.rpdLimit,
        rpdCap: Math.max(1, Math.floor(state.cfg.rpdLimit * ratio)),
        rpdCommentaryCap: Math.max(1, Math.floor(state.cfg.rpdLimit * share)),
        commentaryUsedToday: state.commentaryDayCount,
        disabledUntil:
          state.disabledUntil !== null && ts < state.disabledUntil
            ? new Date(state.disabledUntil).toISOString()
            : null,
        disabledReason:
          state.disabledUntil !== null && ts < state.disabledUntil
            ? state.disabledReason
            : null,
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt,
        lastSuccessAt: state.lastSuccessAt,
        selfTestResult: state.selfTestResult,
        selfTestAt: state.selfTestAt,
      });
    }
    return out;
  }

  recordSelfTest(id: string, resultClass: string): void {
    const state = this.states.get(id);
    if (!state) return;
    state.selfTestResult = resultClass;
    state.selfTestAt = new Date(this.now()).toISOString();
    if (resultClass === 'ok') {
      state.lastSuccessAt = state.selfTestAt;
    } else {
      state.lastError = resultClass;
      state.lastErrorAt = state.selfTestAt;
    }
  }
}

export const sharedAiBudget = new AiBudgetRegistry();
