import { ConfigService } from '@nestjs/config';

export const LLM_PROVIDER_IDS = ['disabled', 'anthropic'] as const;
export type LlmProviderId = (typeof LLM_PROVIDER_IDS)[number];

export const LLM_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];

/** USD per million tokens. All optional: without input and output prices, cost is reported as unknown. */
export interface LlmPricing {
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
}

export interface LlmConfig {
    /** Requested provider; anything unknown is treated as disabled. */
    provider: string;
    /** Required to enable a provider; there is deliberately no default model. */
    model: string | null;
    maxOutputTokens: number;
    timeoutMs: number;
    /** SDK retries for retryable failures (429, 5xx, connection). */
    maxRetries: number;
    /** Reasoning effort, or null to omit the parameter (for models without it). */
    effort: LlmEffort | null;
    /**
     * Ask the provider to retry a policy refusal on another model. Off unless
     * set, and the adapter only honours it for models where it is documented.
     */
    refusalFallback: boolean;
    promptCaching: boolean;
    pricing: LlmPricing | null;
    /**
     * Read from ANTHROPIC_API_KEY. Non-enumerable, so it does not appear when
     * the config object is logged, spread or serialised.
     */
    readonly apiKey?: string;
}

export const LLM_CONFIG_DEFAULTS = Object.freeze({
    provider: 'disabled',
    // No default model: production model choice is a deployment decision (COACH_LLM_MODEL).
    model: null as string | null,
    maxOutputTokens: 4_096,
    timeoutMs: 30_000,
    maxRetries: 1,
    effort: 'low' as LlmEffort,
    refusalFallback: false,
    promptCaching: true,
});

export const LLM_LIMITS = Object.freeze({
    maxOutputTokens: 32_000,
    timeoutMs: 120_000,
    maxRetries: 5,
});

type Getter = Pick<ConfigService, 'get'>;

function int(raw: unknown, fallback: number, min: number, max: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

function bool(raw: unknown, fallback: boolean): boolean {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const s = String(raw).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
    return fallback;
}

function price(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function readLlmConfig(config?: Getter): LlmConfig {
    const get = (k: string) => config?.get<string>(k);
    const provider = (get('COACH_LLM_PROVIDER') ?? '').trim().toLowerCase() || LLM_CONFIG_DEFAULTS.provider;
    const rawEffort = (get('COACH_LLM_EFFORT') ?? '').trim().toLowerCase();
    const effort: LlmEffort | null =
        rawEffort === '' ? LLM_CONFIG_DEFAULTS.effort : rawEffort === 'none' ? null : (LLM_EFFORTS as readonly string[]).includes(rawEffort) ? (rawEffort as LlmEffort) : LLM_CONFIG_DEFAULTS.effort;

    const input = price(get('COACH_LLM_PRICE_INPUT_USD_PER_MTOK'));
    const output = price(get('COACH_LLM_PRICE_OUTPUT_USD_PER_MTOK'));
    const pricing: LlmPricing | null =
        input !== undefined && output !== undefined
            ? {
                  inputPerMTok: input,
                  outputPerMTok: output,
                  cacheReadPerMTok: price(get('COACH_LLM_PRICE_CACHE_READ_USD_PER_MTOK')),
                  cacheWritePerMTok: price(get('COACH_LLM_PRICE_CACHE_WRITE_USD_PER_MTOK')),
              }
            : null;

    const out: LlmConfig = {
        provider,
        model: (get('COACH_LLM_MODEL') ?? '').trim().slice(0, 80) || LLM_CONFIG_DEFAULTS.model,
        maxOutputTokens: int(get('COACH_LLM_MAX_OUTPUT_TOKENS'), LLM_CONFIG_DEFAULTS.maxOutputTokens, 1, LLM_LIMITS.maxOutputTokens),
        timeoutMs: int(get('COACH_LLM_TIMEOUT_MS'), LLM_CONFIG_DEFAULTS.timeoutMs, 1_000, LLM_LIMITS.timeoutMs),
        maxRetries: int(get('COACH_LLM_MAX_RETRIES'), LLM_CONFIG_DEFAULTS.maxRetries, 0, LLM_LIMITS.maxRetries),
        effort,
        refusalFallback: bool(get('COACH_LLM_REFUSAL_FALLBACK'), LLM_CONFIG_DEFAULTS.refusalFallback),
        promptCaching: bool(get('COACH_LLM_PROMPT_CACHE'), LLM_CONFIG_DEFAULTS.promptCaching),
        pricing,
    };
    const apiKey = (get('ANTHROPIC_API_KEY') ?? '').trim();
    Object.defineProperty(out, 'apiKey', { value: apiKey || undefined, enumerable: false, writable: false });
    return out;
}

/** Estimated cost in millionths of a dollar, rounded up; null without pricing. */
export function estimateCostMicroUsd(
    pricing: LlmPricing | null,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
): number | null {
    if (!pricing) return null;
    // USD per MTok equals micro-USD per token.
    const micro =
        usage.inputTokens * pricing.inputPerMTok +
        usage.outputTokens * pricing.outputPerMTok +
        usage.cacheReadTokens * (pricing.cacheReadPerMTok ?? pricing.inputPerMTok) +
        usage.cacheWriteTokens * (pricing.cacheWritePerMTok ?? pricing.inputPerMTok);
    return Math.ceil(micro);
}
