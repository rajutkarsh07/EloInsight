import { assertCounterArgs, CoachStore, ReserveResult } from './coach-store';

interface Entry {
    value: string;
    /** Epoch ms; undefined means no expiry. */
    expiresAt?: number;
}

/**
 * In-process `CoachStore`. Node runs each method to completion before the
 * next starts (no awaits inside), so every method is atomic within one
 * process. State is not shared between gateway instances and is lost on
 * restart; that is the documented cost of running without Redis.
 */
export class MemoryCoachStore implements CoachStore {
    private readonly entries = new Map<string, Entry>();
    private ops = 0;

    constructor(private readonly now: () => number = Date.now) {}

    async reserve(key: string, amount: number, limit: number, ttlMs: number, seed?: number): Promise<ReserveResult> {
        assertCounterArgs(amount, limit, ttlMs, seed);
        let entry = this.live(key);
        if (!entry) {
            if (seed === undefined) return { status: 'missing' };
            entry = { value: String(seed), expiresAt: this.now() + ttlMs };
            this.entries.set(key, entry);
        }
        const current = Number(entry.value);
        if (current + amount > limit) return { status: 'exceeded', value: current };
        entry.value = String(current + amount);
        return { status: 'reserved', value: current + amount };
    }

    async adjust(key: string, delta: number): Promise<number | null> {
        if (!Number.isSafeInteger(delta)) throw new RangeError(`delta must be an integer, got ${delta}`);
        const entry = this.live(key);
        if (!entry) return null;
        const next = Math.max(0, Number(entry.value) + delta);
        entry.value = String(next);
        return next;
    }

    async incrementWindow(key: string, windowMs: number): Promise<number> {
        const entry = this.live(key);
        if (!entry) {
            this.entries.set(key, { value: '1', expiresAt: this.now() + windowMs });
            return 1;
        }
        const next = Number(entry.value) + 1;
        entry.value = String(next);
        return next;
    }

    async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
        if (this.live(key)) return false;
        this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
        return true;
    }

    async set(key: string, value: string, ttlMs: number): Promise<void> {
        this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    }

    async get(key: string): Promise<string | null> {
        return this.live(key)?.value ?? null;
    }

    async ttl(key: string): Promise<number | null> {
        const entry = this.live(key);
        if (!entry || entry.expiresAt === undefined) return null;
        return Math.max(0, entry.expiresAt - this.now());
    }

    async del(...keys: string[]): Promise<void> {
        for (const k of keys) this.entries.delete(k);
    }

    async deleteIfEquals(key: string, value: string): Promise<boolean> {
        const entry = this.live(key);
        if (!entry || entry.value !== value) return false;
        this.entries.delete(key);
        return true;
    }

    /** Number of live keys (for tests and diagnostics). */
    get size(): number {
        this.sweep(true);
        return this.entries.size;
    }

    private live(key: string): Entry | undefined {
        this.sweep();
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt !== undefined && entry.expiresAt <= this.now()) {
            this.entries.delete(key);
            return undefined;
        }
        return entry;
    }

    /** Drop expired entries every few hundred operations so the map stays bounded. */
    private sweep(force = false) {
        if (!force && ++this.ops % 256 !== 0) return;
        const now = this.now();
        for (const [k, e] of this.entries) if (e.expiresAt !== undefined && e.expiresAt <= now) this.entries.delete(k);
    }
}
