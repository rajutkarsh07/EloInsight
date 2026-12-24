import IORedis from 'ioredis';
import { CoachLimits } from './coach-limits.service';
import { CoachStore } from './coach-store';
import { COACH_CONFIG_DEFAULTS, CoachConfig } from './coach.config';
import { MemoryCoachStore } from './memory-coach-store';
import { COACH_REDIS_OPTIONS, RedisCoachStore } from './redis-coach-store';

// Production times commands out after 1 s; parallel test workers can exceed that on a busy machine.
const TEST_REDIS_OPTIONS = { ...COACH_REDIS_OPTIONS, commandTimeout: 5_000 };
import { UsageRecorder } from './usage-recorder';

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const NOW = new Date('2026-12-24T15:30:00Z');

/** Stand-in for the Postgres usage log. */
function fakeUsage(initial: { generations?: Record<string, number>; tokens?: number } = {}) {
    const db = { generations: { ...(initial.generations ?? {}) }, tokens: initial.tokens ?? 0 };
    const usage = {
        countUserGenerationsSince: jest.fn(async (userId: string) => db.generations[userId] ?? 0),
        sumBudgetTokensSince: jest.fn(async () => db.tokens),
    };
    return { db, usage: usage as unknown as UsageRecorder & typeof usage };
}

function limitsWith(store: CoachStore, usage: UsageRecorder, overrides: Partial<CoachConfig> = {}) {
    return new CoachLimits(store, usage, { ...COACH_CONFIG_DEFAULTS, userDailyLimit: 3, globalDailyTokenBudget: 1_000, ...overrides });
}

describe('CoachLimits: per-user daily quota', () => {
    it('seeds from Postgres on first use and counts from there', async () => {
        const { usage } = fakeUsage({ generations: { u1: 1 } });
        const limits = limitsWith(new MemoryCoachStore(), usage);
        const r = await limits.reserveUserGeneration('u1', NOW);
        expect(r).toEqual({
            status: 'reserved',
            key: 'coach:quota:user:u1:20261224',
            used: 2,
            limit: 3,
            resetsAt: new Date('2026-12-25T00:00:00Z'),
        });
        expect(usage.countUserGenerationsSince).toHaveBeenCalledWith('u1', new Date('2026-12-24T00:00:00Z'));
        await limits.reserveUserGeneration('u1', NOW);
        expect(usage.countUserGenerationsSince).toHaveBeenCalledTimes(1);
    });

    it('refuses once the limit is reached, until refunded', async () => {
        const { usage } = fakeUsage();
        const limits = limitsWith(new MemoryCoachStore(), usage);
        const reservations = [];
        for (let i = 0; i < 3; i++) reservations.push(await limits.reserveUserGeneration('u1', NOW));
        expect(reservations.map((r) => r.status)).toEqual(['reserved', 'reserved', 'reserved']);
        const refused = await limits.reserveUserGeneration('u1', NOW);
        expect(refused).toEqual({ status: 'exceeded', used: 3, limit: 3, resetsAt: new Date('2026-12-25T00:00:00Z') });

        await limits.refundUserGeneration(reservations[2]);
        await expect(limits.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'reserved', used: 3 });
        // Refunding a refused reservation is a no-op.
        await limits.refundUserGeneration(refused);
        await expect(limits.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'exceeded' });
    });

    it('keeps users independent', async () => {
        const { usage } = fakeUsage({ generations: { u1: 3 } });
        const limits = limitsWith(new MemoryCoachStore(), usage);
        await expect(limits.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'exceeded' });
        await expect(limits.reserveUserGeneration('u2', NOW)).resolves.toMatchObject({ status: 'reserved', used: 1 });
    });

    it('never lets concurrent requests exceed the limit', async () => {
        const { usage } = fakeUsage({ generations: { u1: 1 } });
        const limits = limitsWith(new MemoryCoachStore(), usage, { userDailyLimit: 10 });
        const results = await Promise.all(Array.from({ length: 25 }, () => limits.reserveUserGeneration('u1', NOW)));
        expect(results.filter((r) => r.status === 'reserved')).toHaveLength(9);
    });

    it('rebuilds the count from Postgres after the store loses its state (Redis restart)', async () => {
        const { db, usage } = fakeUsage();
        const before = limitsWith(new MemoryCoachStore(), usage);
        await before.reserveUserGeneration('u1', NOW);
        await before.reserveUserGeneration('u1', NOW);
        db.generations.u1 = 2; // both generations were recorded in ai_requests

        const after = limitsWith(new MemoryCoachStore(), usage); // empty store
        await expect(after.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'reserved', used: 3 });
        await expect(after.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'exceeded' });
    });

    it('does not create a counter when refunding after state was lost', async () => {
        const { usage } = fakeUsage();
        const store = new MemoryCoachStore();
        const r = await limitsWith(store, usage).reserveUserGeneration('u1', NOW);
        await store.del('coach:quota:user:u1:20261224');
        await limitsWith(store, usage).refundUserGeneration(r);
        await expect(store.get('coach:quota:user:u1:20261224')).resolves.toBeNull();
    });

    it('starts a fresh window at UTC midnight', async () => {
        const { usage } = fakeUsage({ generations: { u1: 3 } });
        const limits = limitsWith(new MemoryCoachStore(), usage);
        await expect(limits.reserveUserGeneration('u1', NOW)).resolves.toMatchObject({ status: 'exceeded' });
        usage.countUserGenerationsSince.mockResolvedValueOnce(0);
        await expect(limits.reserveUserGeneration('u1', new Date('2026-12-25T00:00:01Z'))).resolves.toMatchObject({
            status: 'reserved',
            key: 'coach:quota:user:u1:20261225',
        });
    });

    it('fails closed when usage cannot be read from Postgres', async () => {
        const { usage } = fakeUsage();
        usage.countUserGenerationsSince.mockRejectedValueOnce(new Error('db down'));
        const limits = limitsWith(new MemoryCoachStore(), usage);
        await expect(limits.reserveUserGeneration('u1', NOW)).rejects.toThrow('db down');
    });

    it('reports usage without reserving', async () => {
        const { usage } = fakeUsage({ generations: { u1: 2 } });
        const store = new MemoryCoachStore();
        const limits = limitsWith(store, usage);
        await expect(limits.userUsage('u1', NOW)).resolves.toEqual({ used: 2, limit: 3, remaining: 1, resetsAt: new Date('2026-12-25T00:00:00Z') });
        await expect(store.get(CoachLimits.userQuotaKey('u1', NOW))).resolves.toBeNull(); // nothing created
        await limits.reserveUserGeneration('u1', NOW);
        await expect(limits.userUsage('u1', NOW)).resolves.toMatchObject({ used: 3, remaining: 0 });
        await expect(limits.userUsage('', NOW)).rejects.toThrow(RangeError);
    });

    it('requires a user id', async () => {
        const limits = limitsWith(new MemoryCoachStore(), fakeUsage().usage);
        await expect(limits.reserveUserGeneration('', NOW)).rejects.toThrow(RangeError);
    });
});

describe('CoachLimits: global daily token budget', () => {
    it('reserves an estimate, then settles to actual usage', async () => {
        const { usage } = fakeUsage({ tokens: 100 });
        const store = new MemoryCoachStore();
        const limits = limitsWith(store, usage);
        const r = await limits.reserveTokens(300, NOW);
        expect(r).toMatchObject({ status: 'reserved', key: 'coach:budget:tokens:20261224', amount: 300, used: 400, budget: 1_000 });
        await expect(limits.settleTokens(r, 120)).resolves.toBe(220);
        const over = await limits.reserveTokens(200, NOW);
        await expect(limits.settleTokens(over, 450)).resolves.toBe(670);
    });

    it('refuses a reservation that would pass the budget', async () => {
        const { usage } = fakeUsage({ tokens: 900 });
        const limits = limitsWith(new MemoryCoachStore(), usage);
        await expect(limits.reserveTokens(200, NOW)).resolves.toMatchObject({ status: 'exceeded', used: 900, budget: 1_000 });
        await expect(limits.reserveTokens(100, NOW)).resolves.toMatchObject({ status: 'reserved', used: 1_000 });
    });

    it('settles a failed call to zero and ignores refused reservations', async () => {
        const { usage } = fakeUsage();
        const limits = limitsWith(new MemoryCoachStore(), usage);
        const r = await limits.reserveTokens(400, NOW);
        await expect(limits.settleTokens(r, 0)).resolves.toBe(0);
        await expect(limits.settleTokens({ status: 'exceeded', used: 0, budget: 1_000, resetsAt: NOW }, 50)).resolves.toBeNull();
        await expect(limits.settleTokens(r, Number.NaN)).resolves.toBe(0);
    });

    it('rounds fractional estimates up and never reserves zero', async () => {
        const limits = limitsWith(new MemoryCoachStore(), fakeUsage().usage);
        await expect(limits.reserveTokens(10.2, NOW)).resolves.toMatchObject({ amount: 11 });
        await expect(limits.reserveTokens(0, NOW)).resolves.toMatchObject({ amount: 1 });
    });

    it('rebuilds the budget from Postgres after a restart; a late settle does not corrupt it', async () => {
        const { db, usage } = fakeUsage({ tokens: 0 });
        const r = await limitsWith(new MemoryCoachStore(), usage).reserveTokens(500, NOW);
        db.tokens = 480; // the call finished and was recorded before Redis restarted
        const fresh = new MemoryCoachStore();
        const after = limitsWith(fresh, usage);
        await expect(after.settleTokens(r, 480)).resolves.toBeNull();
        await expect(after.reserveTokens(500, NOW)).resolves.toMatchObject({ status: 'reserved', used: 980 });
    });

    it('never lets concurrent reservations pass the budget', async () => {
        const limits = limitsWith(new MemoryCoachStore(), fakeUsage().usage);
        const results = await Promise.all(Array.from({ length: 20 }, () => limits.reserveTokens(150, NOW)));
        expect(results.filter((r) => r.status === 'reserved')).toHaveLength(6);
    });
});

(REDIS_TEST_URL ? describe : describe.skip)('CoachLimits on Redis (integration)', () => {
    const userId = `test-${process.pid}-${Date.now()}`;
    let redis: IORedis;
    let store: RedisCoachStore;

    beforeAll(async () => {
        redis = new IORedis(REDIS_TEST_URL!, TEST_REDIS_OPTIONS);
        store = new RedisCoachStore(redis);
        await store.ready();
    });
    afterAll(async () => {
        await redis.del(CoachLimits.userQuotaKey(userId, NOW));
        await store.close();
    });

    it('two gateway instances share one quota and never exceed it together', async () => {
        const { usage } = fakeUsage({ generations: { [userId]: 2 } });
        const second = new RedisCoachStore(new IORedis(REDIS_TEST_URL!, TEST_REDIS_OPTIONS));
        await second.ready();
        try {
            const a = limitsWith(store, usage, { userDailyLimit: 12 });
            const b = limitsWith(second, usage, { userDailyLimit: 12 });
            const results = await Promise.all(
                Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).reserveUserGeneration(userId, NOW)),
            );
            expect(results.filter((r) => r.status === 'reserved')).toHaveLength(10);
            await expect(redis.get(CoachLimits.userQuotaKey(userId, NOW))).resolves.toBe('12');
            const ttl = await redis.pttl(CoachLimits.userQuotaKey(userId, NOW));
            expect(ttl).toBeGreaterThan(47 * 3_600_000);
        } finally {
            await second.close();
        }
    });

    it('re-seeds from Postgres when the key disappears (Redis restart or flush)', async () => {
        const { usage } = fakeUsage({ generations: { [userId]: 11 } });
        await redis.del(CoachLimits.userQuotaKey(userId, NOW));
        const limits = limitsWith(store, usage, { userDailyLimit: 12 });
        await expect(limits.reserveUserGeneration(userId, NOW)).resolves.toMatchObject({ status: 'reserved', used: 12 });
        await expect(limits.reserveUserGeneration(userId, NOW)).resolves.toMatchObject({ status: 'exceeded' });
    });
});
