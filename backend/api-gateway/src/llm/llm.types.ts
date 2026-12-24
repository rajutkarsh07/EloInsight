import { z } from 'zod';

/**
 * Vendor-neutral contract for LLM providers. Callers (the coach) depend only
 * on this file and `llm-error.ts`; each vendor adapter maps its SDK onto it.
 */

export type ValidationResult<T> = { status: 'valid'; value: T } | { status: 'invalid'; issues: string[] };

/** The shape the model must produce, and how to check what it actually produced. */
export interface StructuredOutputSpec<T> {
    /** Short identifier for logs and metrics, e.g. `move_explanation`. */
    name: string;
    /** JSON Schema (draft 2020-12, `type: 'object'`) sent to providers with native structured output. */
    jsonSchema: Record<string, unknown>;
    /** Runs on every reply; the provider never trusts output it has not validated. */
    validate: (raw: unknown) => ValidationResult<T>;
}

export interface StructuredRequest<T> {
    /** Stable instructions. Providers may cache this prefix, so keep it free of per-request data. */
    system: string;
    /** The per-request content. */
    user: string;
    output: StructuredOutputSpec<T>;
    /** Output token cap for this call; never above the provider's configured maximum. */
    maxOutputTokens?: number;
    /** Total time for the call including retries; never above the configured timeout. */
    timeoutMs?: number;
    /** Aborting it cancels the request (e.g. the client disconnected). */
    signal?: AbortSignal;
}

export interface LlmUsage {
    /** Uncached input tokens. */
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}

export const ZERO_USAGE: Readonly<LlmUsage> = Object.freeze({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

export interface StructuredResult<T> {
    value: T;
    usage: LlmUsage;
    /** Provider id, e.g. `anthropic`. */
    provider: string;
    /** The model that was requested. */
    model: string;
    /** The model that produced the answer (differs when a refusal fallback ran). */
    servedModel: string;
    fallbackUsed: boolean;
    /** Estimated cost in millionths of a dollar; null when pricing is not configured or unknown for the served model. */
    costMicroUsd: number | null;
    latencyMs: number;
    /** Provider request id, for support tickets. */
    requestId: string | null;
}

export interface LlmCapabilities {
    enabled: boolean;
    /** `native`: the API enforces the JSON Schema. `none`: provider cannot produce structured output. */
    structuredOutput: 'native' | 'none';
    promptCaching: boolean;
    /** The provider retries a policy refusal on another model inside the same call. */
    refusalFallback: boolean;
    cancellation: boolean;
    /** Largest `maxOutputTokens` a request may ask for. */
    maxOutputTokens: number;
    /** Longest a call may take, SDK retries included; requests may only shorten it. */
    timeoutMs: number;
}

/** Safe to log: never contains credentials. */
export interface LlmProviderDescription {
    provider: string;
    model: string | null;
    capabilities: LlmCapabilities;
    /** Why the provider is disabled, when it is. */
    disabledReason?: string;
}

export interface LlmProvider {
    readonly id: string;
    readonly capabilities: LlmCapabilities;
    describe(): LlmProviderDescription;
    /**
     * Resolves with validated output, or rejects with an `LlmError`. Usage is
     * attached to the error when the provider charged for tokens (refusal,
     * truncation, invalid output) so callers can still account for them.
     */
    generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>>;
}

export const LLM_PROVIDER = Symbol('LLM_PROVIDER');

/** Build an output spec from a Zod object schema. */
export function zodOutput<S extends z.ZodType>(name: string, schema: S): StructuredOutputSpec<z.infer<S>> {
    return {
        name,
        jsonSchema: z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>,
        validate: (raw) => {
            const r = schema.safeParse(raw);
            if (r.success) return { status: 'valid', value: r.data };
            return { status: 'invalid', issues: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
        },
    };
}
