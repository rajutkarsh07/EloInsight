import { ConfigService } from '@nestjs/config';

/**
 * Limits and resilience settings for the AI coach. All values come from the
 * environment with conservative defaults; invalid values fall back to the
 * default rather than disabling a limit.
 */
export interface CoachConfig {
    /** Fresh explanations (cache misses) one user may generate per UTC day. */
    userDailyLimit: number;
    /** Input + output tokens the whole deployment may spend per UTC day. */
    globalDailyTokenBudget: number;
    /** How long a de-duplication lock is held before it expires on its own. */
    lockTtlMs: number;
    /** How long a waiter polls the cache for another request's result. */
    lockWaitMs: number;
    /** Poll interval while waiting on another request's lock. */
    lockPollMs: number;
    /** Provider failures inside the window that open the circuit. */
    circuitFailureThreshold: number;
    circuitWindowMs: number;
    /** How long the circuit stays open before a single probe is allowed. */
    circuitCooldownMs: number;
}

export const COACH_CONFIG = Symbol('COACH_CONFIG');

export const COACH_CONFIG_DEFAULTS: Readonly<CoachConfig> = Object.freeze({
    userDailyLimit: 30,
    globalDailyTokenBudget: 2_000_000,
    lockTtlMs: 45_000,
    lockWaitMs: 30_000,
    lockPollMs: 250,
    circuitFailureThreshold: 5,
    circuitWindowMs: 60_000,
    circuitCooldownMs: 30_000,
});

const ENV_KEYS: Record<keyof CoachConfig, string> = {
    userDailyLimit: 'COACH_USER_DAILY_LIMIT',
    globalDailyTokenBudget: 'COACH_GLOBAL_DAILY_TOKEN_BUDGET',
    lockTtlMs: 'COACH_LOCK_TTL_MS',
    lockWaitMs: 'COACH_LOCK_WAIT_MS',
    lockPollMs: 'COACH_LOCK_POLL_MS',
    circuitFailureThreshold: 'COACH_CIRCUIT_FAILURE_THRESHOLD',
    circuitWindowMs: 'COACH_CIRCUIT_WINDOW_MS',
    circuitCooldownMs: 'COACH_CIRCUIT_COOLDOWN_MS',
};

function positiveInt(raw: unknown, fallback: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function readCoachConfig(config?: Pick<ConfigService, 'get'>): CoachConfig {
    const out = { ...COACH_CONFIG_DEFAULTS };
    for (const key of Object.keys(ENV_KEYS) as (keyof CoachConfig)[]) {
        out[key] = positiveInt(config?.get(ENV_KEYS[key]), COACH_CONFIG_DEFAULTS[key]);
    }
    // A waiter must give up before the lock it waits on expires, or a crashed
    // holder would make every waiter time out instead of retrying.
    if (out.lockWaitMs >= out.lockTtlMs) out.lockWaitMs = Math.max(1, out.lockTtlMs - 1);
    if (out.lockPollMs > out.lockWaitMs) out.lockPollMs = out.lockWaitMs;
    return out;
}

/** UTC calendar day as YYYYMMDD; quota and budget windows reset at UTC midnight. */
export function utcDay(now: Date): string {
    return now.toISOString().slice(0, 10).replace(/-/g, '');
}

export function utcDayStart(now: Date): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function nextUtcMidnight(now: Date): Date {
    return new Date(utcDayStart(now).getTime() + 86_400_000);
}
