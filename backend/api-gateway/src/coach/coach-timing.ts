/**
 * Time budget for one generation, derived so that everything a request does
 * while it holds the de-duplication lock finishes before the lock expires.
 * If the lock could expire mid-generation, a second request would start a
 * duplicate (paid) provider call.
 *
 *   lockTtl >= maxAttempts * attemptTimeout + overhead
 *
 * `attemptTimeout` bounds one provider call including the SDK's own retries
 * (the provider enforces it as a single deadline). `overhead` covers the
 * Postgres and Redis work done under the lock (cache re-check, quota and
 * budget reservations, saving, usage recording).
 */
export const COACH_MAX_ATTEMPTS = 2; // one call + one validation retry
export const MIN_ATTEMPT_TIMEOUT_MS = 2_000;

export interface CoachTiming {
    lockTtlMs: number;
    maxAttempts: number;
    /** Per provider call, SDK retries included. */
    attemptTimeoutMs: number;
    /** Reserved for non-LLM work under the lock. */
    overheadMs: number;
    /** Time from lock acquisition by which all provider calls must have ended. */
    generationBudgetMs: number;
}

export class CoachTimingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CoachTimingError';
    }
}

export function computeCoachTiming(lockTtlMs: number, llmTimeoutMs: number, maxAttempts = COACH_MAX_ATTEMPTS): CoachTiming {
    const overheadMs = Math.max(5_000, Math.ceil(lockTtlMs * 0.1));
    const generationBudgetMs = lockTtlMs - overheadMs;
    const perAttemptBudgetMs = Math.floor(generationBudgetMs / maxAttempts);
    // Only the lock budget can make the configuration unsafe; a short provider
    // timeout is fine. A provider without a timeout (disabled: 0) gets the budget.
    if (perAttemptBudgetMs < MIN_ATTEMPT_TIMEOUT_MS) {
        throw new CoachTimingError(
            `COACH_LOCK_TTL_MS=${lockTtlMs} leaves ${perAttemptBudgetMs} ms per provider call ` +
                `(${maxAttempts} attempts, ${overheadMs} ms overhead); at least ${MIN_ATTEMPT_TIMEOUT_MS} ms is required`,
        );
    }
    const attemptTimeoutMs = llmTimeoutMs > 0 ? Math.min(llmTimeoutMs, perAttemptBudgetMs) : perAttemptBudgetMs;
    return { lockTtlMs, maxAttempts, attemptTimeoutMs, overheadMs, generationBudgetMs };
}
