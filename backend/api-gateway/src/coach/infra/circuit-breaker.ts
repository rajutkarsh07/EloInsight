import { Inject, Injectable } from '@nestjs/common';
import { COACH_STORE, CoachStore } from './coach-store';
import { COACH_CONFIG, CoachConfig } from './coach.config';

export type CircuitDecision =
    | { status: 'closed' }
    /** This caller is the single probe allowed after the cooldown. */
    | { status: 'probe' }
    | { status: 'open'; retryAfterMs: number };

export interface CircuitSettings {
    failureThreshold: number;
    windowMs: number;
    cooldownMs: number;
}

/**
 * Shared circuit breaker for one provider.
 *
 * closed: requests flow; failures are counted in a sliding-from-first
 *   window and `failureThreshold` of them open the circuit.
 * open: requests are refused for `cooldownMs`.
 * half-open: after the cooldown exactly one caller (SET NX) gets a probe;
 *   success closes the circuit, failure re-opens it for another cooldown.
 *
 * Only failures that say the provider is unhealthy (timeouts, 5xx,
 * connection errors) should be recorded; invalid or ungrounded output is
 * a content problem, not an outage. State lives in the coach store, so it
 * is shared across instances with Redis; if Redis restarts the breaker
 * starts closed, which is safe because the quota and budget still apply.
 */
export class CircuitBreaker {
    private readonly keys: { failures: string; open: string; tripped: string; probe: string };

    constructor(
        private readonly store: CoachStore,
        readonly name: string,
        private readonly settings: CircuitSettings,
    ) {
        if (!name) throw new RangeError('circuit name is required');
        const base = `coach:cb:${name}`;
        this.keys = { failures: `${base}:failures`, open: `${base}:open`, tripped: `${base}:tripped`, probe: `${base}:probe` };
    }

    /** Remember a trip long enough to require a probe, then forget it. */
    private get trippedTtlMs() {
        return this.settings.cooldownMs * 10 + this.settings.windowMs;
    }

    async check(): Promise<CircuitDecision> {
        const openTtl = await this.store.ttl(this.keys.open);
        if (openTtl !== null) return { status: 'open', retryAfterMs: Math.max(1, openTtl) };
        if ((await this.store.get(this.keys.tripped)) === null) return { status: 'closed' };
        if (await this.store.setIfAbsent(this.keys.probe, '1', this.settings.cooldownMs)) return { status: 'probe' };
        const probeTtl = await this.store.ttl(this.keys.probe);
        return { status: 'open', retryAfterMs: Math.max(1, probeTtl ?? this.settings.cooldownMs) };
    }

    async recordSuccess(): Promise<void> {
        await this.store.del(this.keys.failures, this.keys.open, this.keys.tripped, this.keys.probe);
    }

    async recordFailure(): Promise<void> {
        if ((await this.store.get(this.keys.tripped)) !== null) {
            // Failure while half-open (or still recovering): back to open.
            await this.trip();
            return;
        }
        const failures = await this.store.incrementWindow(this.keys.failures, this.settings.windowMs);
        if (failures >= this.settings.failureThreshold) await this.trip();
    }

    private async trip() {
        await this.store.set(this.keys.open, '1', this.settings.cooldownMs);
        await this.store.set(this.keys.tripped, '1', this.trippedTtlMs);
        await this.store.del(this.keys.failures, this.keys.probe);
    }
}

/** One breaker per provider name, all backed by the shared coach store. */
@Injectable()
export class CircuitBreakers {
    private readonly breakers = new Map<string, CircuitBreaker>();

    constructor(
        @Inject(COACH_STORE) private readonly store: CoachStore,
        @Inject(COACH_CONFIG) private readonly config: CoachConfig,
    ) {}

    for(name: string): CircuitBreaker {
        let breaker = this.breakers.get(name);
        if (!breaker) {
            breaker = new CircuitBreaker(this.store, name, {
                failureThreshold: this.config.circuitFailureThreshold,
                windowMs: this.config.circuitWindowMs,
                cooldownMs: this.config.circuitCooldownMs,
            });
            this.breakers.set(name, breaker);
        }
        return breaker;
    }
}
