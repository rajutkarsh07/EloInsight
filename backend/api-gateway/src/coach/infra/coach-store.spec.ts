import IORedis from 'ioredis';
import { CoachStore } from './coach-store';
import { MemoryCoachStore } from './memory-coach-store';
import { COACH_REDIS_OPTIONS, RedisCoachStore } from './redis-coach-store';

// Production times commands out after 1 s; parallel test workers can exceed that on a busy machine.
const TEST_REDIS_OPTIONS = { ...COACH_REDIS_OPTIONS, commandTimeout: 5_000 };

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Behaviour every CoachStore must share. Expiry is checked with real short
 * TTLs so the same assertions hold for Redis.
 */
type Made = { store: CoachStore; prefix: string; teardown?: () => Promise<void> };
function storeContract(name: string, make: () => Made | Promise<Made>) {
    describe(`${name}: CoachStore contract`, () => {
        let store: CoachStore;
        let prefix: string;
        let teardown: (() => Promise<void>) | undefined;
        const k = (s: string) => `${prefix}${s}`;

        beforeAll(async () => {
            ({ store, prefix, teardown } = await make());
        });
        afterAll(async () => {
            await teardown?.();
        });

        it('reports a missing counter when no seed is given', async () => {
            await expect(store.reserve(k('r0'), 1, 5, 10_000)).resolves.toEqual({ status: 'missing' });
            await expect(store.get(k('r0'))).resolves.toBeNull();
        });

        it('seeds a missing counter, then increments', async () => {
            await expect(store.reserve(k('r1'), 1, 5, 10_000, 3)).resolves.toEqual({ status: 'reserved', value: 4 });
            await expect(store.reserve(k('r1'), 1, 5, 10_000)).resolves.toEqual({ status: 'reserved', value: 5 });
        });

        it('refuses a reservation that would pass the limit and leaves the value unchanged', async () => {
            await store.reserve(k('r2'), 3, 5, 10_000, 0);
            await expect(store.reserve(k('r2'), 3, 5, 10_000)).resolves.toEqual({ status: 'exceeded', value: 3 });
            await expect(store.get(k('r2'))).resolves.toBe('3');
            await expect(store.reserve(k('r2'), 2, 5, 10_000)).resolves.toEqual({ status: 'reserved', value: 5 });
        });

        it('ignores a seed when the counter already exists (first seeder wins)', async () => {
            await store.reserve(k('r3'), 1, 100, 10_000, 10);
            await expect(store.reserve(k('r3'), 1, 100, 10_000, 50)).resolves.toEqual({ status: 'reserved', value: 12 });
        });

        it('refuses outright when the seed alone is already over the limit', async () => {
            await expect(store.reserve(k('r4'), 1, 5, 10_000, 9)).resolves.toEqual({ status: 'exceeded', value: 9 });
        });

        it('never over-reserves under concurrency', async () => {
            const results = await Promise.all(Array.from({ length: 40 }, () => store.reserve(k('r5'), 1, 10, 10_000, 0)));
            expect(results.filter((r) => r.status === 'reserved')).toHaveLength(10);
            expect(results.filter((r) => r.status === 'exceeded')).toHaveLength(30);
            await expect(store.get(k('r5'))).resolves.toBe('10');
        });

        it('expires counters after their TTL', async () => {
            await store.reserve(k('r6'), 1, 5, 80, 0);
            await sleep(150);
            await expect(store.reserve(k('r6'), 1, 5, 80)).resolves.toEqual({ status: 'missing' });
        });

        it('adjusts existing counters, floors at zero and keeps the TTL', async () => {
            await store.reserve(k('a1'), 5, 10, 10_000, 0);
            await expect(store.adjust(k('a1'), -2)).resolves.toBe(3);
            await expect(store.adjust(k('a1'), -10)).resolves.toBe(0);
            await expect(store.adjust(k('a1'), 4)).resolves.toBe(4);
            const ttl = await store.ttl(k('a1'));
            expect(ttl).not.toBeNull();
            expect(ttl!).toBeGreaterThan(0);
        });

        it('leaves a missing counter missing on adjust (refund after restart)', async () => {
            await expect(store.adjust(k('a2'), -1)).resolves.toBeNull();
            await expect(store.get(k('a2'))).resolves.toBeNull();
        });

        it('counts within a window that starts at the first increment', async () => {
            await expect(store.incrementWindow(k('w1'), 100)).resolves.toBe(1);
            await expect(store.incrementWindow(k('w1'), 100)).resolves.toBe(2);
            await sleep(160);
            await expect(store.incrementWindow(k('w1'), 100)).resolves.toBe(1);
        });

        it('setIfAbsent only succeeds once until the key expires', async () => {
            await expect(store.setIfAbsent(k('n1'), 'a', 80)).resolves.toBe(true);
            await expect(store.setIfAbsent(k('n1'), 'b', 80)).resolves.toBe(false);
            await expect(store.get(k('n1'))).resolves.toBe('a');
            await sleep(150);
            await expect(store.setIfAbsent(k('n1'), 'c', 80)).resolves.toBe(true);
        });

        it('exactly one concurrent setIfAbsent wins', async () => {
            const wins = await Promise.all(Array.from({ length: 20 }, (_, i) => store.setIfAbsent(k('n2'), String(i), 10_000)));
            expect(wins.filter(Boolean)).toHaveLength(1);
        });

        it('deleteIfEquals only deletes a matching value', async () => {
            await store.set(k('d1'), 'mine', 10_000);
            await expect(store.deleteIfEquals(k('d1'), 'theirs')).resolves.toBe(false);
            await expect(store.get(k('d1'))).resolves.toBe('mine');
            await expect(store.deleteIfEquals(k('d1'), 'mine')).resolves.toBe(true);
            await expect(store.get(k('d1'))).resolves.toBeNull();
            await expect(store.deleteIfEquals(k('d1'), 'mine')).resolves.toBe(false);
        });

        it('reports TTLs and deletes several keys', async () => {
            await expect(store.ttl(k('t-missing'))).resolves.toBeNull();
            await store.set(k('t1'), 'x', 5_000);
            await store.set(k('t2'), 'y', 5_000);
            const ttl = await store.ttl(k('t1'));
            expect(ttl!).toBeGreaterThan(4_000);
            expect(ttl!).toBeLessThanOrEqual(5_000);
            await store.del(k('t1'), k('t2'));
            await expect(store.get(k('t1'))).resolves.toBeNull();
            await expect(store.get(k('t2'))).resolves.toBeNull();
            await expect(store.del()).resolves.toBeUndefined();
        });

        it('rejects invalid counter arguments', async () => {
            await expect(store.reserve(k('x'), 0, 5, 1_000, 0)).rejects.toThrow(RangeError);
            await expect(store.reserve(k('x'), 1, -1, 1_000, 0)).rejects.toThrow(RangeError);
            await expect(store.reserve(k('x'), 1, 5, 0, 0)).rejects.toThrow(RangeError);
            await expect(store.reserve(k('x'), 1, 5, 1_000, -2)).rejects.toThrow(RangeError);
            await expect(store.reserve(k('x'), 1.5, 5, 1_000, 0)).rejects.toThrow(RangeError);
            await expect(store.adjust(k('x'), 0.5)).rejects.toThrow(RangeError);
        });
    });
}

storeContract('MemoryCoachStore', () => ({ store: new MemoryCoachStore(), prefix: 'mem:' }));

describe('MemoryCoachStore housekeeping', () => {
    it('sweeps expired entries so memory stays bounded', async () => {
        let now = 1_000;
        const store = new MemoryCoachStore(() => now);
        for (let i = 0; i < 300; i++) await store.set(`k${i}`, 'v', 10);
        expect(store.size).toBe(300);
        now += 11;
        expect(store.size).toBe(0);
    });
});

if (REDIS_TEST_URL) {
    storeContract('RedisCoachStore', async () => {
        const prefix = `test:coach:${process.pid}:${Date.now()}:`;
        const redis = new IORedis(REDIS_TEST_URL, TEST_REDIS_OPTIONS);
        const store = new RedisCoachStore(redis);
        await store.ready();
        return {
            store,
            prefix,
            teardown: async () => {
                try {
                    const keys = await redis.keys(`${prefix}*`);
                    if (keys.length) await redis.del(...keys);
                } finally {
                    await store.close();
                }
            },
        };
    });
} else {
    describe.skip('RedisCoachStore: CoachStore contract (set REDIS_TEST_URL)', () => {
        it('runs against a real Redis', () => undefined);
    });
}
