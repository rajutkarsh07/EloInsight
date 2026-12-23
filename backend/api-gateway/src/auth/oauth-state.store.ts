import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import IORedis from 'ioredis';

const KEY_PREFIX = 'oauth:state:';

/**
 * Short-lived, single-use storage for OAuth `state` values (and the PKCE
 * verifier bound to them).
 *
 * With REDIS_URL set, state is shared by every API gateway instance, so the
 * OAuth callback may land on a different instance than the one that started
 * the flow. `take` uses GETDEL so a state can be redeemed exactly once.
 * Without Redis (bare local runs) an in-memory map is used.
 */
@Injectable()
export class OAuthStateStore implements OnModuleDestroy {
    private readonly logger = new Logger(OAuthStateStore.name);
    private readonly redis?: IORedis;
    private readonly memory = new Map<string, { value: string; expiresAt: number }>();

    constructor(@Optional() config?: ConfigService, @Optional() redis?: IORedis) {
        const url = config?.get<string>('REDIS_URL');
        this.redis = redis ?? (url ? new IORedis(url, { maxRetriesPerRequest: 3, lazyConnect: false }) : undefined);
        if (!this.redis) {
            this.logger.warn('REDIS_URL not set: OAuth state is kept in memory (single instance only)');
        }
    }

    async put<T>(state: string, value: T, ttlSeconds: number): Promise<void> {
        const json = JSON.stringify(value);
        if (this.redis) {
            await this.redis.set(KEY_PREFIX + state, json, 'EX', ttlSeconds);
            return;
        }
        this.sweep();
        this.memory.set(state, { value: json, expiresAt: Date.now() + ttlSeconds * 1000 });
    }

    /** Return and delete the value for `state`; null if unknown or expired. */
    async take<T>(state: string): Promise<T | null> {
        if (!state) return null;
        if (this.redis) {
            const json = await this.redis.getdel(KEY_PREFIX + state);
            return json ? (JSON.parse(json) as T) : null;
        }
        const entry = this.memory.get(state);
        this.memory.delete(state);
        if (!entry || entry.expiresAt < Date.now()) return null;
        return JSON.parse(entry.value) as T;
    }

    private sweep() {
        const now = Date.now();
        for (const [k, v] of this.memory) if (v.expiresAt < now) this.memory.delete(k);
    }

    async onModuleDestroy() {
        await this.redis?.quit().catch(() => undefined);
    }
}
