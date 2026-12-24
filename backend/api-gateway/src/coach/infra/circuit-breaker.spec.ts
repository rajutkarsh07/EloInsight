import IORedis from 'ioredis';
import { CircuitBreaker, CircuitBreakers } from './circuit-breaker';
import { COACH_CONFIG_DEFAULTS } from './coach.config';
import { MemoryCoachStore } from './memory-coach-store';
import { COACH_REDIS_OPTIONS, RedisCoachStore } from './redis-coach-store';

// Production times commands out after 1 s; parallel test workers can exceed that on a busy machine.
const TEST_REDIS_OPTIONS = { ...COACH_REDIS_OPTIONS, commandTimeout: 5_000 };

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const SETTINGS = { failureThreshold: 3, windowMs: 1_000, cooldownMs: 500 };

function setup() {
    const clock = { now: 0 };
    const store = new MemoryCoachStore(() => clock.now);
    return { clock, store, breaker: new CircuitBreaker(store, 'anthropic', SETTINGS) };
}

async function fail(breaker: CircuitBreaker, n: number) {
    for (let i = 0; i < n; i++) await breaker.recordFailure();
}

describe('CircuitBreaker', () => {
    it('stays closed below the failure threshold', async () => {
        const { breaker } = setup();
        await fail(breaker, 2);
        await expect(breaker.check()).resolves.toEqual({ status: 'closed' });
    });

    it('opens at the threshold and reports when to retry', async () => {
        const { breaker, clock } = setup();
        await fail(breaker, 3);
        await expect(breaker.check()).resolves.toEqual({ status: 'open', retryAfterMs: 500 });
        clock.now += 200;
        await expect(breaker.check()).resolves.toEqual({ status: 'open', retryAfterMs: 300 });
    });

    it('forgets failures once the window has passed', async () => {
        const { breaker, clock } = setup();
        await fail(breaker, 2);
        clock.now += 1_001;
        await fail(breaker, 2);
        await expect(breaker.check()).resolves.toEqual({ status: 'closed' });
    });

    it('allows exactly one probe after the cooldown; success closes the circuit', async () => {
        const { breaker, clock } = setup();
        await fail(breaker, 3);
        clock.now += 501;
        const decisions = await Promise.all([breaker.check(), breaker.check(), breaker.check()]);
        expect(decisions.filter((d) => d.status === 'probe')).toHaveLength(1);
        expect(decisions.filter((d) => d.status === 'open')).toHaveLength(2);

        await breaker.recordSuccess();
        await expect(breaker.check()).resolves.toEqual({ status: 'closed' });
        // Failure history was cleared too.
        await fail(breaker, 2);
        await expect(breaker.check()).resolves.toEqual({ status: 'closed' });
    });

    it('re-opens for another cooldown when the probe fails', async () => {
        const { breaker, clock } = setup();
        await fail(breaker, 3);
        clock.now += 501;
        await expect(breaker.check()).resolves.toEqual({ status: 'probe' });
        await breaker.recordFailure(); // one failure is enough while half-open
        await expect(breaker.check()).resolves.toEqual({ status: 'open', retryAfterMs: 500 });
        clock.now += 501;
        await expect(breaker.check()).resolves.toEqual({ status: 'probe' });
    });

    it('allows another probe if the first probe never reports back', async () => {
        const { breaker, clock } = setup();
        await fail(breaker, 3);
        clock.now += 501;
        await expect(breaker.check()).resolves.toEqual({ status: 'probe' });
        clock.now += 501; // probe slot expired
        await expect(breaker.check()).resolves.toEqual({ status: 'probe' });
    });

    it('is shared by every instance using the same store', async () => {
        const { store } = setup();
        const a = new CircuitBreaker(store, 'anthropic', SETTINGS);
        const b = new CircuitBreaker(store, 'anthropic', SETTINGS);
        const other = new CircuitBreaker(store, 'openai', SETTINGS);
        await fail(a, 3);
        await expect(b.check()).resolves.toMatchObject({ status: 'open' });
        await expect(other.check()).resolves.toEqual({ status: 'closed' });
    });

    it('starts closed when its state is lost (Redis restart)', async () => {
        const { breaker } = setup();
        await fail(breaker, 3);
        const fresh = new CircuitBreaker(new MemoryCoachStore(), 'anthropic', SETTINGS);
        await expect(fresh.check()).resolves.toEqual({ status: 'closed' });
        await expect(breaker.check()).resolves.toMatchObject({ status: 'open' });
    });

    it('requires a name', () => {
        expect(() => new CircuitBreaker(new MemoryCoachStore(), '', SETTINGS)).toThrow(RangeError);
    });
});

describe('CircuitBreakers', () => {
    it('returns one breaker per provider configured from coach config', async () => {
        const store = new MemoryCoachStore();
        const breakers = new CircuitBreakers(store, { ...COACH_CONFIG_DEFAULTS, circuitFailureThreshold: 1 });
        expect(breakers.for('anthropic')).toBe(breakers.for('anthropic'));
        expect(breakers.for('anthropic')).not.toBe(breakers.for('openai'));
        await breakers.for('anthropic').recordFailure();
        await expect(breakers.for('anthropic').check()).resolves.toMatchObject({ status: 'open' });
    });
});

(REDIS_TEST_URL ? describe : describe.skip)('CircuitBreaker on Redis (integration)', () => {
    const name = `test-${process.pid}-${Date.now()}`;
    let a: RedisCoachStore;
    let b: RedisCoachStore;

    beforeAll(async () => {
        a = new RedisCoachStore(new IORedis(REDIS_TEST_URL!, TEST_REDIS_OPTIONS));
        b = new RedisCoachStore(new IORedis(REDIS_TEST_URL!, TEST_REDIS_OPTIONS));
        await Promise.all([a.ready(), b.ready()]);
    });
    afterAll(async () => {
        await a.del(...['failures', 'open', 'tripped', 'probe'].map((s) => `coach:cb:${name}:${s}`));
        await Promise.all([a.close(), b.close()]);
    });

    it('opens across instances and admits a single probe after cooldown', async () => {
        const settings = { failureThreshold: 4, windowMs: 2_000, cooldownMs: 150 };
        const one = new CircuitBreaker(a, name, settings);
        const two = new CircuitBreaker(b, name, settings);
        await Promise.all([one.recordFailure(), two.recordFailure(), one.recordFailure(), two.recordFailure()]);
        await expect(two.check()).resolves.toMatchObject({ status: 'open' });
        await new Promise((r) => setTimeout(r, 200));
        const decisions = await Promise.all([one.check(), two.check(), one.check(), two.check()]);
        expect(decisions.filter((d) => d.status === 'probe')).toHaveLength(1);
        await two.recordSuccess();
        await expect(one.check()).resolves.toEqual({ status: 'closed' });
    });
});
