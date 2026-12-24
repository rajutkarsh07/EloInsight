import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { COACH_STORE, CoachStore } from './coach-store';
import { COACH_CONFIG, CoachConfig } from './coach.config';

export type LockAcquisition =
    | { status: 'acquired'; key: string; token: string; release: () => Promise<boolean> }
    | { status: 'busy'; key: string };

export type WaitResult<T> =
    | { status: 'ready'; value: T }
    /** The holder finished or crashed without a result; the caller may try again. */
    | { status: 'released' }
    | { status: 'timeout' };

export interface WaitOptions {
    timeoutMs?: number;
    pollMs?: number;
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Makes concurrent requests for the same explanation share one provider
 * call: the first request takes the lock and generates; the rest wait for
 * the cached result.
 *
 * The lock is a key holding a random token, set with NX and a TTL, and
 * released by compare-and-delete, so a holder whose lock already expired
 * can never release a lock someone else now holds. If the holder crashes
 * or Redis restarts, the lock simply disappears (TTL or lost state) and
 * the next request generates; the unique cache key in Postgres still
 * prevents a duplicate stored row.
 */
@Injectable()
export class DedupLock {
    constructor(
        @Inject(COACH_STORE) private readonly store: CoachStore,
        @Inject(COACH_CONFIG) private readonly config: CoachConfig,
    ) {}

    /** Replaceable in tests to avoid real waits. */
    sleep: (ms: number) => Promise<void> = sleepReal;

    static lockKey(cacheKey: string) {
        return `coach:lock:${cacheKey}`;
    }

    async acquire(cacheKey: string, ttlMs = this.config.lockTtlMs): Promise<LockAcquisition> {
        if (!cacheKey) throw new RangeError('cacheKey is required');
        const key = DedupLock.lockKey(cacheKey);
        const token = randomUUID();
        if (!(await this.store.setIfAbsent(key, token, ttlMs))) return { status: 'busy', key };
        let released = false;
        return {
            status: 'acquired',
            key,
            token,
            release: async () => {
                if (released) return false;
                released = true;
                return this.store.deleteIfEquals(key, token);
            },
        };
    }

    async isHeld(cacheKey: string): Promise<boolean> {
        return (await this.store.get(DedupLock.lockKey(cacheKey))) !== null;
    }

    /**
     * Poll `lookup` (normally a cache read) until it returns a value, the
     * lock is released, or the wait times out. The lookup runs once more
     * after the lock is seen free, so a result stored just before release
     * is not missed.
     */
    async waitForResult<T>(cacheKey: string, lookup: () => Promise<T | null>, opts: WaitOptions = {}): Promise<WaitResult<T>> {
        const timeoutMs = opts.timeoutMs ?? this.config.lockWaitMs;
        const pollMs = Math.max(1, opts.pollMs ?? this.config.lockPollMs);
        let waited = 0;
        for (;;) {
            const value = await lookup();
            if (value !== null && value !== undefined) return { status: 'ready', value };
            if (!(await this.isHeld(cacheKey))) {
                const last = await lookup();
                return last !== null && last !== undefined ? { status: 'ready', value: last } : { status: 'released' };
            }
            if (waited >= timeoutMs) return { status: 'timeout' };
            const step = Math.min(pollMs, timeoutMs - waited);
            await this.sleep(step);
            waited += step;
        }
    }
}
