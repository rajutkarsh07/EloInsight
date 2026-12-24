import IORedis from 'ioredis';
import { CoachStore } from './coach-store';
import { COACH_CONFIG_DEFAULTS } from './coach.config';
import { DedupLock } from './dedup-lock';
import { MemoryCoachStore } from './memory-coach-store';
import { COACH_REDIS_OPTIONS, RedisCoachStore } from './redis-coach-store';

// Production times commands out after 1 s; parallel test workers can exceed that on a busy machine.
const TEST_REDIS_OPTIONS = { ...COACH_REDIS_OPTIONS, commandTimeout: 5_000 };

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lockOn(store: CoachStore, overrides: Partial<typeof COACH_CONFIG_DEFAULTS> = {}) {
    const lock = new DedupLock(store, { ...COACH_CONFIG_DEFAULTS, lockTtlMs: 1_000, lockWaitMs: 500, lockPollMs: 50, ...overrides });
    const sleeps: number[] = [];
    lock.sleep = async (ms) => {
        sleeps.push(ms);
    };
    return { lock, sleeps };
}

describe('DedupLock', () => {
    it('lets exactly one of many concurrent requests generate', async () => {
        const { lock } = lockOn(new MemoryCoachStore());
        const results = await Promise.all(Array.from({ length: 10 }, () => lock.acquire('coach:expl:v1:abc')));
        expect(results.filter((r) => r.status === 'acquired')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'busy')).toHaveLength(9);
        expect(results[0].key).toBe('coach:lock:coach:expl:v1:abc');
    });

    it('can be acquired again after release; release is idempotent', async () => {
        const { lock } = lockOn(new MemoryCoachStore());
        const first = await lock.acquire('k');
        if (first.status !== 'acquired') throw new Error('expected lock');
        await expect(first.release()).resolves.toBe(true);
        await expect(first.release()).resolves.toBe(false);
        await expect(lock.acquire('k')).resolves.toMatchObject({ status: 'acquired' });
    });

    it('an expired holder cannot release the lock a newer holder owns', async () => {
        let now = 0;
        const store = new MemoryCoachStore(() => now);
        const { lock } = lockOn(store);
        const stale = await lock.acquire('k', 100);
        now += 150; // stale holder's lock expired (e.g. it hung)
        const fresh = await lock.acquire('k', 1_000);
        if (stale.status !== 'acquired' || fresh.status !== 'acquired') throw new Error('expected locks');
        await expect(stale.release()).resolves.toBe(false);
        await expect(lock.isHeld('k')).resolves.toBe(true);
        await expect(fresh.release()).resolves.toBe(true);
    });

    it('a crashed holder never blocks forever: the lock expires', async () => {
        let now = 0;
        const { lock } = lockOn(new MemoryCoachStore(() => now));
        await lock.acquire('k', 100);
        await expect(lock.acquire('k')).resolves.toMatchObject({ status: 'busy' });
        now += 101;
        await expect(lock.acquire('k')).resolves.toMatchObject({ status: 'acquired' });
    });

    it('rejects an empty cache key', async () => {
        await expect(lockOn(new MemoryCoachStore()).lock.acquire('')).rejects.toThrow(RangeError);
    });

    describe('waitForResult', () => {
        it('returns the cached result as soon as the holder stores it', async () => {
            const { lock, sleeps } = lockOn(new MemoryCoachStore());
            await lock.acquire('k');
            let polls = 0;
            const lookup = jest.fn(async () => (++polls >= 3 ? { text: 'done' } : null));
            await expect(lock.waitForResult('k', lookup)).resolves.toEqual({ status: 'ready', value: { text: 'done' } });
            expect(sleeps).toEqual([50, 50]);
        });

        it('reports released when the holder gave up without a result', async () => {
            const { lock } = lockOn(new MemoryCoachStore());
            const held = await lock.acquire('k');
            if (held.status !== 'acquired') throw new Error('expected lock');
            let polls = 0;
            const lookup = jest.fn(async () => {
                if (++polls === 2) await held.release();
                return null;
            });
            await expect(lock.waitForResult('k', lookup)).resolves.toEqual({ status: 'released' });
        });

        it('re-checks the cache after release so a just-stored result is not missed', async () => {
            const { lock } = lockOn(new MemoryCoachStore());
            const held = await lock.acquire('k');
            if (held.status !== 'acquired') throw new Error('expected lock');
            let stored: string | null = null;
            const lookup = jest.fn(async () => {
                const seen = stored;
                if (lookup.mock.calls.length === 1) {
                    // Holder stores and releases between our lookup and lock check.
                    stored = 'result';
                    await held.release();
                }
                return seen;
            });
            await expect(lock.waitForResult('k', lookup)).resolves.toEqual({ status: 'ready', value: 'result' });
        });

        it('times out while the lock is still held', async () => {
            const { lock, sleeps } = lockOn(new MemoryCoachStore(), { lockWaitMs: 120, lockPollMs: 50 });
            await lock.acquire('k');
            await expect(lock.waitForResult('k', async () => null)).resolves.toEqual({ status: 'timeout' });
            expect(sleeps).toEqual([50, 50, 20]);
        });

        it('returns released immediately when nobody holds the lock', async () => {
            const { lock, sleeps } = lockOn(new MemoryCoachStore());
            await expect(lock.waitForResult('k', async () => null)).resolves.toEqual({ status: 'released' });
            expect(sleeps).toEqual([]);
        });
    });
});

(REDIS_TEST_URL ? describe : describe.skip)('DedupLock on Redis (integration)', () => {
    const cacheKey = `test:${process.pid}:${Date.now()}`;
    let stores: RedisCoachStore[];

    beforeAll(async () => {
        stores = [0, 1, 2].map(() => new RedisCoachStore(new IORedis(REDIS_TEST_URL!, TEST_REDIS_OPTIONS)));
        await Promise.all(stores.map((s) => s.ready()));
    });
    afterAll(async () => {
        await stores[0].del(DedupLock.lockKey(cacheKey));
        await Promise.all(stores.map((s) => s.close()));
    });

    it('only one of several instances acquires; waiters see the result; lock expires by TTL', async () => {
        const locks = stores.map((s) => new DedupLock(s, { ...COACH_CONFIG_DEFAULTS, lockTtlMs: 300, lockWaitMs: 250, lockPollMs: 20 }));
        const attempts = await Promise.all(locks.flatMap((l) => [l.acquire(cacheKey), l.acquire(cacheKey)]));
        const winners = attempts.filter((a) => a.status === 'acquired');
        expect(winners).toHaveLength(1);

        let result: string | null = null;
        const waiting = locks[1].waitForResult(cacheKey, async () => result);
        await realSleep(60);
        result = 'explanation';
        await expect(waiting).resolves.toEqual({ status: 'ready', value: 'explanation' });

        // Holder never releases: the TTL frees the lock for the next request.
        await realSleep(350);
        await expect(locks[2].acquire(cacheKey)).resolves.toMatchObject({ status: 'acquired' });
        const stale = winners[0];
        if (stale.status !== 'acquired') throw new Error('expected lock');
        await expect(stale.release()).resolves.toBe(false);
        await expect(locks[0].isHeld(cacheKey)).resolves.toBe(true);
    });
});
