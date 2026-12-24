import { Inject, Injectable } from '@nestjs/common';
import { COACH_STORE, CoachStore } from './coach-store';
import { COACH_CONFIG, CoachConfig, nextUtcMidnight, utcDay, utcDayStart } from './coach.config';
import { UsageRecorder } from './usage-recorder';

/** Counter keys outlive their UTC day so a late refund still finds them. */
const COUNTER_TTL_MS = 48 * 3_600_000;

export type UserQuotaReservation =
    | { status: 'reserved'; key: string; used: number; limit: number; resetsAt: Date }
    | { status: 'exceeded'; used: number; limit: number; resetsAt: Date };

export type TokenReservation =
    | { status: 'reserved'; key: string; amount: number; used: number; budget: number; resetsAt: Date }
    | { status: 'exceeded'; used: number; budget: number; resetsAt: Date };

/**
 * Per-user daily generation quota and the deployment-wide daily token budget.
 *
 * Both are reserve-then-settle counters in the coach store, so concurrent
 * requests cannot overshoot a limit: a request reserves before calling the
 * provider and refunds (quota) or settles to actual usage (tokens) after.
 *
 * Counters are rebuilt from Postgres (`ai_requests`) whenever the key is
 * missing — first use of the day, after a Redis restart, or when running
 * on the memory fallback — so restarting Redis does not reset anyone's
 * usage. Callers should record usage before settling, so a rebuilt counter
 * already includes the finished request.
 *
 * If the Postgres seed query fails the error propagates: with usage unknown
 * the coach refuses work rather than spending without a limit.
 */
@Injectable()
export class CoachLimits {
    constructor(
        @Inject(COACH_STORE) private readonly store: CoachStore,
        private readonly usage: UsageRecorder,
        @Inject(COACH_CONFIG) private readonly config: CoachConfig,
    ) {}

    static userQuotaKey(userId: string, now: Date) {
        return `coach:quota:user:${userId}:${utcDay(now)}`;
    }

    static tokenBudgetKey(now: Date) {
        return `coach:budget:tokens:${utcDay(now)}`;
    }

    /** Reserve one fresh generation (cache miss) for `userId` today. */
    async reserveUserGeneration(userId: string, now = new Date()): Promise<UserQuotaReservation> {
        if (!userId) throw new RangeError('userId is required');
        const limit = this.config.userDailyLimit;
        const key = CoachLimits.userQuotaKey(userId, now);
        const resetsAt = nextUtcMidnight(now);
        const result = await this.reserveSeeded(key, 1, limit, () =>
            this.usage.countUserGenerationsSince(userId, utcDayStart(now)),
        );
        return result.status === 'reserved'
            ? { status: 'reserved', key, used: result.value, limit, resetsAt }
            : { status: 'exceeded', used: result.value, limit, resetsAt };
    }

    /**
     * Today's usage without reserving anything (for status displays). Reads
     * the live counter, or Postgres when the counter does not exist yet.
     */
    async userUsage(userId: string, now = new Date()): Promise<{ used: number; limit: number; remaining: number; resetsAt: Date }> {
        if (!userId) throw new RangeError('userId is required');
        const limit = this.config.userDailyLimit;
        const raw = await this.store.get(CoachLimits.userQuotaKey(userId, now));
        const used = raw !== null ? Number(raw) : await this.usage.countUserGenerationsSince(userId, utcDayStart(now));
        return { used, limit, remaining: Math.max(0, limit - used), resetsAt: nextUtcMidnight(now) };
    }

    /** Give back a reserved generation when the provider produced nothing. */
    async refundUserGeneration(reservation: UserQuotaReservation): Promise<void> {
        if (reservation.status !== 'reserved') return;
        await this.store.adjust(reservation.key, -1);
    }

    /** Reserve an estimate of the tokens one provider call will use. */
    async reserveTokens(estimate: number, now = new Date()): Promise<TokenReservation> {
        const amount = Math.max(1, Math.ceil(estimate));
        const budget = this.config.globalDailyTokenBudget;
        const key = CoachLimits.tokenBudgetKey(now);
        const resetsAt = nextUtcMidnight(now);
        const result = await this.reserveSeeded(key, amount, budget, () => this.usage.sumBudgetTokensSince(utcDayStart(now)));
        return result.status === 'reserved'
            ? { status: 'reserved', key, amount, used: result.value, budget, resetsAt }
            : { status: 'exceeded', used: result.value, budget, resetsAt };
    }

    /**
     * Replace the estimate with the tokens actually used (0 when the call
     * failed before any usage). Returns the new daily total, or null when
     * the counter was lost (it will be rebuilt from Postgres).
     */
    async settleTokens(reservation: TokenReservation, actualTokens: number): Promise<number | null> {
        if (reservation.status !== 'reserved') return null;
        const actual = Math.max(0, Math.ceil(Number.isFinite(actualTokens) ? actualTokens : 0));
        const delta = actual - reservation.amount;
        return this.store.adjust(reservation.key, delta);
    }

    private async reserveSeeded(key: string, amount: number, limit: number, seed: () => Promise<number>) {
        const first = await this.store.reserve(key, amount, limit, COUNTER_TTL_MS);
        if (first.status !== 'missing') return first;
        const seeded = Math.max(0, Math.floor(await seed()));
        const second = await this.store.reserve(key, amount, limit, COUNTER_TTL_MS, seeded);
        if (second.status === 'missing') throw new Error(`coach counter ${key} missing after seeding`);
        return second;
    }
}
