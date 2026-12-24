/**
 * The small set of atomic primitives the coach needs from shared state.
 *
 * Implementations: `RedisCoachStore` (shared by every gateway instance),
 * `MemoryCoachStore` (single process) and `ResilientCoachStore` (Redis with a
 * per-operation fallback to memory). Each method must be atomic on its own;
 * callers never rely on two calls being atomic together.
 */
export type ReserveResult =
    /** Counter incremented; `value` is the new total. */
    | { status: 'reserved'; value: number }
    /** Increment refused because it would pass the limit; `value` is unchanged. */
    | { status: 'exceeded'; value: number }
    /** The counter does not exist and no seed was supplied. */
    | { status: 'missing' };

export interface CoachStore {
    /**
     * Atomically: if `key` is missing and `seed` is given, create it with
     * `seed` and `ttlMs`; then add `amount` unless the total would pass
     * `limit`. With `seed` omitted a missing key returns `missing`, so the
     * caller can compute a seed (e.g. from Postgres) and call again; a seed
     * is ignored when another caller created the key first.
     */
    reserve(key: string, amount: number, limit: number, ttlMs: number, seed?: number): Promise<ReserveResult>;

    /**
     * Add `delta` (may be negative) to an existing counter, flooring at 0.
     * A missing counter is left missing: a refund after a Redis restart must
     * not create a negative counter that would later skip its Postgres seed.
     * Returns the new value, or null when the key was missing.
     */
    adjust(key: string, delta: number): Promise<number | null>;

    /** Increment a counter that expires `windowMs` after its first increment. */
    incrementWindow(key: string, windowMs: number): Promise<number>;

    /** SET NX PX. True when this call created the key. */
    setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;

    set(key: string, value: string, ttlMs: number): Promise<void>;

    get(key: string): Promise<string | null>;

    /** Remaining TTL in ms; null when the key is missing or has no TTL. */
    ttl(key: string): Promise<number | null>;

    del(...keys: string[]): Promise<void>;

    /** Delete `key` only if it still holds `value` (lock release). */
    deleteIfEquals(key: string, value: string): Promise<boolean>;

    /** Release connections, if any. */
    close?(): Promise<void>;
}

export const COACH_STORE = Symbol('COACH_STORE');

export function assertCounterArgs(amount: number, limit: number, ttlMs: number, seed?: number) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError(`amount must be a positive integer, got ${amount}`);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`limit must be a non-negative integer, got ${limit}`);
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError(`ttlMs must be a positive integer, got ${ttlMs}`);
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) {
        throw new RangeError(`seed must be a non-negative integer, got ${seed}`);
    }
}
