import { Logger } from '@nestjs/common';
import { CoachStore, ReserveResult } from './coach-store';
import { MemoryCoachStore } from './memory-coach-store';

const WARN_INTERVAL_MS = 30_000;

/**
 * Uses the primary (Redis) store and, when a call to it fails, answers that
 * call from an in-process memory store instead of failing the request. This
 * matches the gateway's other Redis users, which degrade to memory rather
 * than going down with Redis.
 *
 * What degrades while Redis is unavailable:
 * - quotas and the token budget become per instance, but are re-seeded from
 *   Postgres so each instance still starts from the true daily usage;
 * - de-duplication locks become per instance; the unique cache key in
 *   Postgres still prevents duplicate stored explanations;
 * - the circuit breaker becomes per instance.
 *
 * Argument errors (RangeError) are programming mistakes and are re-thrown,
 * not hidden by the fallback. Warnings are rate-limited so a Redis outage
 * does not flood the log.
 */
export class ResilientCoachStore implements CoachStore {
    private readonly logger = new Logger('CoachStore');
    private lastWarnAt = -Infinity;
    private suppressed = 0;

    constructor(
        private readonly primary: CoachStore,
        private readonly fallback: CoachStore = new MemoryCoachStore(),
        private readonly now: () => number = Date.now,
    ) {}

    reserve(key: string, amount: number, limit: number, ttlMs: number, seed?: number): Promise<ReserveResult> {
        return this.run('reserve', (s) => s.reserve(key, amount, limit, ttlMs, seed));
    }
    adjust(key: string, delta: number) {
        return this.run('adjust', (s) => s.adjust(key, delta));
    }
    incrementWindow(key: string, windowMs: number) {
        return this.run('incrementWindow', (s) => s.incrementWindow(key, windowMs));
    }
    setIfAbsent(key: string, value: string, ttlMs: number) {
        return this.run('setIfAbsent', (s) => s.setIfAbsent(key, value, ttlMs));
    }
    set(key: string, value: string, ttlMs: number) {
        return this.run('set', (s) => s.set(key, value, ttlMs));
    }
    get(key: string) {
        return this.run('get', (s) => s.get(key));
    }
    ttl(key: string) {
        return this.run('ttl', (s) => s.ttl(key));
    }
    del(...keys: string[]) {
        return this.run('del', (s) => s.del(...keys));
    }
    deleteIfEquals(key: string, value: string) {
        return this.run('deleteIfEquals', (s) => s.deleteIfEquals(key, value));
    }

    async close(): Promise<void> {
        await this.primary.close?.();
        await this.fallback.close?.();
    }

    private async run<T>(op: string, call: (store: CoachStore) => Promise<T>): Promise<T> {
        try {
            return await call(this.primary);
        } catch (err) {
            if (err instanceof RangeError) throw err;
            this.warn(op, err);
            return call(this.fallback);
        }
    }

    private warn(op: string, err: unknown) {
        const now = this.now();
        if (now - this.lastWarnAt < WARN_INTERVAL_MS) {
            this.suppressed++;
            return;
        }
        const extra = this.suppressed ? ` (${this.suppressed} similar failures suppressed)` : '';
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis unavailable for coach ${op}, using in-memory fallback: ${message}${extra}`);
        this.lastWarnAt = now;
        this.suppressed = 0;
    }
}
