/**
 * Shared in-memory per-provider budget & status tracker for AI features.
 * Stops at ~90% of configured free-tier limits so we stay safely under quotas.
 * Never stores or exposes API keys.
 */
export interface ProviderBudgetConfig {
  id: string;
  provider: 'gemini' | 'groq';
  model: string;
  rpmLimit: number;
  rpdLimit: number;
  reserveRatio?: number; // default 0.90 (stop at 90% of limit)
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
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
}

interface BudgetState {
  cfg: ProviderBudgetConfig;
  minuteHits: number[];
  dayKey: string;
  dayCount: number;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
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
      lastError: null,
      lastErrorAt: null,
      lastSuccessAt: null,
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
    }
  }

  canConsume(id: string): boolean {
    const state = this.states.get(id);
    if (!state) return false;
    const ts = this.now();
    this.refresh(state, ts);
    const ratio = state.cfg.reserveRatio ?? 0.9;
    const rpmCap = Math.max(1, Math.floor(state.cfg.rpmLimit * ratio));
    const rpdCap = Math.max(1, Math.floor(state.cfg.rpdLimit * ratio));
    return state.minuteHits.length < rpmCap && state.dayCount < rpdCap;
  }

  consume(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    const ts = this.now();
    this.refresh(state, ts);
    state.minuteHits.push(ts);
    state.dayCount += 1;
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
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt,
        lastSuccessAt: state.lastSuccessAt,
      });
    }
    return out;
  }
}

export const sharedAiBudget = new AiBudgetRegistry();
