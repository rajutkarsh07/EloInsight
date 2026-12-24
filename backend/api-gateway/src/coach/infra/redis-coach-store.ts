import IORedis, { RedisOptions } from 'ioredis';
import { assertCounterArgs, CoachStore, ReserveResult } from './coach-store';

/**
 * Seed-if-missing, then reserve. Returns {-1, 0} when the key is missing and
 * no seed was given, {0, current} when the limit would be passed, otherwise
 * {1, newValue}. A key without a TTL (should not happen) gets one so a
 * counter can never outlive its window.
 */
const RESERVE_LUA = `
local cur = redis.call('GET', KEYS[1])
if not cur then
  if ARGV[4] == '' then return {-1, 0} end
  redis.call('SET', KEYS[1], ARGV[4], 'PX', ARGV[3])
  cur = ARGV[4]
elseif redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
end
cur = tonumber(cur)
local amt = tonumber(ARGV[1])
if cur + amt > tonumber(ARGV[2]) then return {0, cur} end
return {1, redis.call('INCRBY', KEYS[1], amt)}
`;

/** INCRBY keeps the TTL; floor at zero; leave missing keys missing. */
const ADJUST_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
local v = redis.call('INCRBY', KEYS[1], ARGV[1])
if v < 0 then
  redis.call('INCRBY', KEYS[1], -v)
  v = 0
end
return v
`;

const WINDOW_LUA = `
local v = redis.call('INCR', KEYS[1])
if v == 1 or redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return v
`;

const DELETE_IF_EQUALS_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/**
 * Connection settings for coach traffic: fail fast instead of queueing while
 * Redis is down (the resilient store then uses memory), and keep reconnecting
 * in the background so Redis is used again as soon as it is back.
 */
export const COACH_REDIS_OPTIONS: RedisOptions = {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 1_000,
    connectTimeout: 2_000,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
};

export class RedisCoachStore implements CoachStore {
    constructor(private readonly redis: IORedis) {}

    static fromUrl(url: string): RedisCoachStore {
        return new RedisCoachStore(new IORedis(url, COACH_REDIS_OPTIONS));
    }

    async reserve(key: string, amount: number, limit: number, ttlMs: number, seed?: number): Promise<ReserveResult> {
        assertCounterArgs(amount, limit, ttlMs, seed);
        const [flag, value] = (await this.redis.eval(
            RESERVE_LUA,
            1,
            key,
            amount,
            limit,
            ttlMs,
            seed === undefined ? '' : seed,
        )) as [number, number];
        if (flag === -1) return { status: 'missing' };
        return flag === 1 ? { status: 'reserved', value: Number(value) } : { status: 'exceeded', value: Number(value) };
    }

    async adjust(key: string, delta: number): Promise<number | null> {
        if (!Number.isSafeInteger(delta)) throw new RangeError(`delta must be an integer, got ${delta}`);
        const v = Number(await this.redis.eval(ADJUST_LUA, 1, key, delta));
        return v < 0 ? null : v;
    }

    async incrementWindow(key: string, windowMs: number): Promise<number> {
        return Number(await this.redis.eval(WINDOW_LUA, 1, key, windowMs));
    }

    async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
        return (await this.redis.set(key, value, 'PX', ttlMs, 'NX')) === 'OK';
    }

    async set(key: string, value: string, ttlMs: number): Promise<void> {
        await this.redis.set(key, value, 'PX', ttlMs);
    }

    async get(key: string): Promise<string | null> {
        return this.redis.get(key);
    }

    async ttl(key: string): Promise<number | null> {
        const ms = await this.redis.pttl(key);
        return ms < 0 ? null : ms;
    }

    async del(...keys: string[]): Promise<void> {
        if (keys.length) await this.redis.del(...keys);
    }

    async deleteIfEquals(key: string, value: string): Promise<boolean> {
        return Number(await this.redis.eval(DELETE_IF_EQUALS_LUA, 1, key, value)) === 1;
    }

    /** Resolves once connected (tests and diagnostics; production never waits). */
    async ready(timeoutMs = 5_000): Promise<void> {
        if (this.redis.status === 'ready') return;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Redis not ready')), timeoutMs);
            this.redis.once('ready', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    async close(): Promise<void> {
        await this.redis.quit().catch(() => this.redis.disconnect());
    }
}
