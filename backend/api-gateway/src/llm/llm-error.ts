import { LlmUsage } from './llm.types';

/**
 * Vendor-neutral failure categories. Adapters map every SDK error and every
 * unusable reply onto exactly one of these.
 */
export const LLM_ERROR_CATEGORIES = [
    /** No provider configured, or no API key. */
    'disabled',
    /** Credentials rejected (401). */
    'authentication',
    /** Credentials valid but not allowed (403). */
    'permission',
    /** Account billing problem (402). */
    'billing',
    /** Monthly spend cap reached; fails until the cap resets. */
    'spend_limit',
    /** Too many requests (429), after SDK retries. */
    'rate_limited',
    /** Provider temporarily overloaded (529), after SDK retries. */
    'overloaded',
    /** Our deadline, the SDK timeout, or a provider-side timeout. */
    'timeout',
    /** The caller aborted. */
    'cancelled',
    /** Network failure before a response. */
    'connection',
    /** The request was rejected as malformed (400/413/422): a bug on our side. */
    'invalid_request',
    /** Unknown model or endpoint (404). */
    'not_found',
    /** The model declined for policy reasons. */
    'refused',
    /** Output hit the token limit before finishing. */
    'truncated',
    /** Reply was not valid JSON or did not match the schema. */
    'invalid_output',
    /** Any other provider failure (5xx, unexpected stop). */
    'provider_error',
] as const;
export type LlmErrorCategory = (typeof LLM_ERROR_CATEGORIES)[number];

/** Categories that say the provider is unhealthy or unusable, so a circuit breaker should count them. */
const PROVIDER_FAILURES: ReadonlySet<LlmErrorCategory> = new Set([
    'authentication',
    'permission',
    'billing',
    'spend_limit',
    'rate_limited',
    'overloaded',
    'timeout',
    'connection',
    'not_found',
    'provider_error',
]);

export interface LlmErrorDetails {
    provider: string;
    /** Worth trying again later (not immediately: the SDK already retried). */
    retryable?: boolean;
    status?: number;
    requestId?: string | null;
    /** Tokens charged even though no usable answer came back. */
    usage?: LlmUsage;
    /** Provider's policy category for a refusal, when given. */
    refusalCategory?: string | null;
    /** Schema problems in the reply: paths and rule names only, never reply text. */
    issues?: string[];
    retryAfterMs?: number;
    /** Provider's stable error code (e.g. `enforced_spend_limit_reached`). */
    providerCode?: string | null;
    /** The model that produced the unusable reply, when there was one (may be a fallback model). */
    servedModel?: string | null;
    fallbackUsed?: boolean;
}

/**
 * The only error an `LlmProvider` throws. Its message is built from the
 * category and status only: never from provider text (which can echo the
 * prompt), and never with credentials. The SDK error is not kept as `cause`
 * for the same reason.
 */
export class LlmError extends Error {
    readonly category: LlmErrorCategory;
    readonly provider: string;
    readonly retryable: boolean;
    readonly status?: number;
    readonly requestId: string | null;
    readonly usage?: LlmUsage;
    readonly refusalCategory?: string | null;
    readonly issues?: string[];
    readonly retryAfterMs?: number;
    readonly providerCode?: string | null;
    readonly servedModel: string | null;
    readonly fallbackUsed: boolean;

    constructor(category: LlmErrorCategory, details: LlmErrorDetails) {
        super(`${details.provider} request failed: ${category}${details.status ? ` (HTTP ${details.status})` : ''}`);
        this.name = 'LlmError';
        this.category = category;
        this.provider = details.provider;
        this.retryable = details.retryable ?? false;
        this.status = details.status;
        this.requestId = details.requestId ?? null;
        this.usage = details.usage;
        this.refusalCategory = details.refusalCategory;
        this.issues = details.issues;
        this.retryAfterMs = details.retryAfterMs;
        this.providerCode = details.providerCode;
        this.servedModel = details.servedModel ?? null;
        this.fallbackUsed = details.fallbackUsed ?? false;
    }

    /** Should a circuit breaker count this failure? Content problems and cancellations do not. */
    get isProviderFailure(): boolean {
        return PROVIDER_FAILURES.has(this.category);
    }

    toJSON() {
        return {
            name: this.name,
            category: this.category,
            provider: this.provider,
            retryable: this.retryable,
            status: this.status,
            requestId: this.requestId,
            refusalCategory: this.refusalCategory,
            issues: this.issues,
            retryAfterMs: this.retryAfterMs,
            providerCode: this.providerCode,
            servedModel: this.servedModel,
            fallbackUsed: this.fallbackUsed,
        };
    }
}

export function isLlmError(err: unknown): err is LlmError {
    return err instanceof LlmError;
}
