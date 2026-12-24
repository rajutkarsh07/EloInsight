import { Logger } from '@nestjs/common';
import IORedis from 'ioredis';
import { CoachStore } from './coach-store';
import { MemoryCoachStore } from './memory-coach-store';
import { COACH_REDIS_OPTIONS, RedisCoachStore } from './redis-coach-store';
import { ResilientCoachStore } from './resilient-coach-store';

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;

/** A primary store whose calls fail while `down` is true. */
function flakyStore() {
    const inner = new MemoryCoachStore();
    const state = { down: false, calls: 0 };
    const store = new Proxy(inner, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                state.calls++;
                if (state.down) return Promise.reject(new Error('connection refused'));
                return value.apply(target, args);
            };
        },
    }) as CoachStore;
    return { store, inner, state };
}

describe('ResilientCoachStore', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('uses the primary while it is healthy', async () => {
        const primary = flakyStore();
        const fallback = new MemoryCoachStore();
        const store = new ResilientCoachStore(primary.store, fallback);
        await store.set('k', 'v', 1_000);
        await expect(primary.inner.get('k')).resolves.toBe('v');
        await expect(fallback.get('k')).resolves.toBeNull();
        expect(warn).not.toHaveBeenCalled();
    });

    it('answers from memory when the primary fails, for every operation', async () => {
        const primary = flakyStore();
        primary.state.down = true;
        const fallback = new MemoryCoachStore();
        const store = new ResilientCoachStore(primary.store, fallback);

        await expect(store.reserve('q', 1, 2, 1_000)).resolves.toEqual({ status: 'missing' });
        await expect(store.reserve('q', 1, 2, 1_000, 0)).resolves.toEqual({ status: 'reserved', value: 1 });
        await expect(store.adjust('q', 1)).resolves.toBe(2);
        await expect(store.incrementWindow('w', 1_000)).resolves.toBe(1);
        await expect(store.setIfAbsent('l', 't', 1_000)).resolves.toBe(true);
        await expect(store.deleteIfEquals('l', 't')).resolves.toBe(true);
        await store.set('s', 'v', 1_000);
        await expect(store.get('s')).resolves.toBe('v');
        await expect(store.ttl('s')).resolves.toEqual(expect.any(Number));
        await store.del('s');
        await expect(store.get('s')).resolves.toBeNull();
        await expect(fallback.get('q')).resolves.toBe('2');
    });

    it('rate-limits outage warnings and reports how many were suppressed', async () => {
        let now = 0;
        const primary = flakyStore();
        primary.state.down = true;
        const store = new ResilientCoachStore(primary.store, new MemoryCoachStore(), () => now);
        for (let i = 0; i < 5; i++) await store.get('k');
        expect(warn).toHaveBeenCalledTimes(1);
        now += 31_000;
        await store.get('k');
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls[1][0]).toContain('4 similar failures suppressed');
    });

    it('goes back to the primary as soon as it recovers', async () => {
        const primary = flakyStore();
        const fallback = new MemoryCoachStore();
        const store = new ResilientCoachStore(primary.store, fallback);
        primary.state.down = true;
        await store.set('k', 'during-outage', 1_000);
        primary.state.down = false;
        await store.set('k', 'after', 1_000);
        await expect(primary.inner.get('k')).resolves.toBe('after');
        await expect(fallback.get('k')).resolves.toBe('during-outage');
    });

    it('re-throws argument errors instead of hiding them behind the fallback', async () => {
        const primary = flakyStore();
        const fallback = new MemoryCoachStore();
        const spy = jest.spyOn(fallback, 'reserve');
        const store = new ResilientCoachStore(primary.store, fallback);
        await expect(store.reserve('k', -1, 5, 1_000)).rejects.toThrow(RangeError);
        expect(spy).not.toHaveBeenCalled();
    });

    it('falls back immediately when Redis is unreachable (no offline queueing)', async () => {
        // Port 1 refuses connections; enableOfflineQueue=false makes commands
        // fail at once instead of hanging until a timeout.
        const redis = new IORedis('redis://127.0.0.1:1', { ...COACH_REDIS_OPTIONS, retryStrategy: () => null });
        redis.on('error', () => undefined);
        const store = new ResilientCoachStore(new RedisCoachStore(redis), new MemoryCoachStore());
        try {
            const started = Date.now();
            await expect(store.setIfAbsent('lock', 't', 1_000)).resolves.toBe(true);
            await expect(store.setIfAbsent('lock', 't2', 1_000)).resolves.toBe(false);
            expect(Date.now() - started).toBeLessThan(500);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            redis.disconnect();
        }
    });

    it('closes both stores', async () => {
        const a = { close: jest.fn(async () => undefined) } as unknown as CoachStore;
        const b = { close: jest.fn(async () => undefined) } as unknown as CoachStore;
        await new ResilientCoachStore(a, b).close();
        expect(a.close).toHaveBeenCalled();
        expect(b.close).toHaveBeenCalled();
    });
});

(REDIS_TEST_URL ? describe : describe.skip)('ResilientCoachStore over a real Redis outage (integration)', () => {
    let warn: jest.SpyInstance;
    beforeAll(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterAll(() => warn.mockRestore());

    it('serves from memory while disconnected and returns to Redis after reconnecting', async () => {
        const prefix = `test:coach:outage:${process.pid}:${Date.now()}:`;
        const redis = new IORedis(REDIS_TEST_URL!, COACH_REDIS_OPTIONS);
        redis.on('error', () => undefined);
        const primary = new RedisCoachStore(redis);
        const fallback = new MemoryCoachStore();
        const store = new ResilientCoachStore(primary, fallback);
        try {
            await primary.ready();
            await store.set(`${prefix}a`, 'redis', 10_000);

            redis.disconnect(); // simulate Redis going away
            for (let i = 0; redis.status !== 'end' && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
            expect(redis.status).toBe('end');
            await store.set(`${prefix}b`, 'memory', 10_000);
            await expect(fallback.get(`${prefix}b`)).resolves.toBe('memory');
            // Redis-held state is not visible while it is down.
            await expect(store.get(`${prefix}a`)).resolves.toBeNull();

            await redis.connect();
            await primary.ready();
            await expect(store.get(`${prefix}a`)).resolves.toBe('redis');
            await store.set(`${prefix}c`, 'redis-again', 10_000);
            await expect(redis.get(`${prefix}c`)).resolves.toBe('redis-again');
        } finally {
            const keys = await redis.keys(`${prefix}*`).catch(() => [] as string[]);
            if (keys.length) await redis.del(...keys);
            await primary.close();
        }
    });
});
