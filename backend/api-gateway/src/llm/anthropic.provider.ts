import Anthropic from '@anthropic-ai/sdk';
import { betaJSONSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { estimateCostMicroUsd, LlmConfig } from './llm.config';
import { LlmError, LlmErrorCategory } from './llm-error';
import {
    LlmCapabilities,
    LlmProvider,
    LlmProviderDescription,
    LlmUsage,
    StructuredRequest,
    StructuredResult,
    ZERO_USAGE,
} from './llm.types';

export const ANTHROPIC_PROVIDER_ID = 'anthropic';
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
/** Beta flag for server-side refusal fallback (`fallbacks: "default"`). */
export const REFUSAL_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** The single SDK method the adapter uses; tests replace it. */
export interface AnthropicMessagesClient {
    beta: {
        messages: {
            create(
                params: MessageCreateParamsNonStreaming,
                options?: { signal?: AbortSignal; timeout?: number; maxRetries?: number },
            ): PromiseLike<BetaMessage>;
        };
    };
}

export type AnthropicProviderConfig = Pick<
    LlmConfig,
    'maxOutputTokens' | 'timeoutMs' | 'maxRetries' | 'effort' | 'refusalFallback' | 'promptCaching' | 'pricing'
> & { model: string };

/**
 * Models for which server-side refusal fallback (`fallbacks: "default"`) is
 * documented on the Claude API. For any other model the adapter never sends
 * it, even when configured on, because compatibility is not established.
 * It is not available on Bedrock, Vertex AI or Foundry; this adapter only
 * talks to the Claude API.
 */
export const REFUSAL_FALLBACK_MODELS: readonly string[] = Object.freeze([
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-sonnet-5-5',
]);

export function supportsRefusalFallback(model: string): boolean {
    return REFUSAL_FALLBACK_MODELS.includes(model);
}

/**
 * Build the SDK client. The key and base URL are passed explicitly so the
 * SDK never falls back to other credentials (ANTHROPIC_AUTH_TOKEN, a local
 * `ant` profile) or to an ANTHROPIC_BASE_URL from the environment, which
 * could send the key elsewhere. SDK logging is off: errors are reported
 * through LlmError, which carries no provider text.
 */
export function createAnthropicClient(apiKey: string, cfg: Pick<LlmConfig, 'timeoutMs' | 'maxRetries'>, fetchImpl?: typeof fetch): Anthropic {
    return new Anthropic({
        apiKey,
        authToken: null,
        baseURL: ANTHROPIC_BASE_URL,
        timeout: cfg.timeoutMs,
        maxRetries: cfg.maxRetries,
        logLevel: 'off',
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
}

type AbortReason = 'deadline' | 'caller';

/**
 * Anthropic implementation of `LlmProvider`: one non-streaming Messages API
 * call with native structured output (JSON Schema), validated again on our
 * side before anything is returned.
 */
export class AnthropicLlmProvider implements LlmProvider {
    readonly id = ANTHROPIC_PROVIDER_ID;
    readonly capabilities: LlmCapabilities;
    // A true private field: the client holds the API key and must never be
    // reachable through logging or JSON serialisation of the provider.
    readonly #client: AnthropicMessagesClient;

    constructor(
        client: AnthropicMessagesClient,
        cfg: AnthropicProviderConfig,
        private readonly now: () => number = Date.now,
    ) {
        if (!cfg.model) throw new RangeError('AnthropicLlmProvider requires a model');
        this.#client = client;
        // Fallback only where it is documented for the model.
        this.cfg = { ...cfg, refusalFallback: cfg.refusalFallback && supportsRefusalFallback(cfg.model) };
        this.capabilities = Object.freeze({
            enabled: true,
            structuredOutput: 'native',
            promptCaching: cfg.promptCaching,
            refusalFallback: this.cfg.refusalFallback,
            cancellation: true,
            maxOutputTokens: cfg.maxOutputTokens,
            timeoutMs: cfg.timeoutMs,
        });
    }

    private readonly cfg: AnthropicProviderConfig;

    describe(): LlmProviderDescription {
        return { provider: this.id, model: this.cfg.model, capabilities: this.capabilities };
    }

    toJSON() {
        return this.describe();
    }

    /** The exact request body sent to the API (exposed for tests and review). */
    buildParams<T>(request: StructuredRequest<T>): MessageCreateParamsNonStreaming {
        const maxTokens = Math.min(this.cfg.maxOutputTokens, Math.max(1, Math.floor(request.maxOutputTokens ?? this.cfg.maxOutputTokens)));
        // The helper adapts the schema to what structured outputs accept.
        const format = betaJSONSchemaOutputFormat(request.output.jsonSchema as { type: 'object' });
        return {
            model: this.cfg.model,
            max_tokens: maxTokens,
            system: [
                {
                    type: 'text',
                    text: request.system,
                    ...(this.cfg.promptCaching ? { cache_control: { type: 'ephemeral' as const } } : {}),
                },
            ],
            messages: [{ role: 'user', content: request.user }],
            output_config: {
                ...(this.cfg.effort ? { effort: this.cfg.effort } : {}),
                format: { type: 'json_schema', schema: format.schema },
            },
            ...(this.cfg.refusalFallback ? { betas: [REFUSAL_FALLBACK_BETA], fallbacks: 'default' as const } : {}),
        };
    }

    async generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
        if (request.signal?.aborted) throw this.error('cancelled');
        const timeoutMs = Math.min(this.cfg.timeoutMs, Math.max(1, request.timeoutMs ?? this.cfg.timeoutMs));
        const params = this.buildParams(request);

        // One deadline for the whole call, retries included; the SDK's own
        // timeout applies per attempt.
        const controller = new AbortController();
        let abortReason: AbortReason | null = null;
        const timer = setTimeout(() => {
            abortReason = 'deadline';
            controller.abort();
        }, timeoutMs);
        const onCallerAbort = () => {
            abortReason ??= 'caller';
            controller.abort();
        };
        request.signal?.addEventListener('abort', onCallerAbort, { once: true });

        const started = this.now();
        let message: BetaMessage;
        try {
            message = await this.#client.beta.messages.create(params, {
                signal: controller.signal,
                timeout: timeoutMs,
                maxRetries: this.cfg.maxRetries,
            });
        } catch (err) {
            throw this.mapSdkError(err, abortReason);
        } finally {
            clearTimeout(timer);
            request.signal?.removeEventListener('abort', onCallerAbort);
        }
        return this.interpret(message, request, this.now() - started);
    }

    private interpret<T>(message: BetaMessage, request: StructuredRequest<T>, latencyMs: number): StructuredResult<T> {
        const usage = usageOf(message);
        const requestId = (message as { _request_id?: string | null })._request_id ?? null;
        // Who actually answered: differs from the requested model when a fallback ran.
        const fallbackUsed = (message.usage?.iterations ?? []).some((i) => i.type === 'fallback_message');
        const servedModel = message.model || this.cfg.model;
        const fail = (category: LlmErrorCategory, extra: { retryable?: boolean; refusalCategory?: string | null; issues?: string[] } = {}) =>
            new LlmError(category, { provider: this.id, usage, requestId, servedModel, fallbackUsed, ...extra });

        switch (message.stop_reason) {
            case 'end_turn':
                break;
            case 'refusal': {
                const details = message.stop_details;
                throw fail('refused', { refusalCategory: details && details.type === 'refusal' ? details.category ?? null : null });
            }
            case 'max_tokens':
            case 'model_context_window_exceeded':
                throw fail('truncated');
            case 'server_timeout':
                throw fail('timeout', { retryable: true });
            case 'schema_enforcement_failed':
                throw fail('invalid_output', { issues: ['(root): provider could not enforce the schema'] });
            default:
                // tool_use, pause_turn, stop_sequence, ...: none expected for a plain structured call.
                throw fail('provider_error', { issues: [`unexpected stop reason: ${String(message.stop_reason)}`] });
        }

        const text = message.content
            .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('');
        let raw: unknown;
        try {
            raw = JSON.parse(text);
        } catch {
            throw fail('invalid_output', { issues: ['(root): reply is not valid JSON'] });
        }
        const checked = request.output.validate(raw);
        if (checked.status !== 'valid') throw fail('invalid_output', { issues: checked.issues.slice(0, 20) });

        return {
            value: checked.value,
            usage,
            provider: this.id,
            model: this.cfg.model,
            servedModel,
            fallbackUsed,
            // Configured prices are for the configured model only.
            costMicroUsd: fallbackUsed || servedModel !== this.cfg.model ? null : estimateCostMicroUsd(this.cfg.pricing, usage),
            latencyMs,
            requestId,
        };
    }

    private error(category: LlmErrorCategory, details: Omit<ConstructorParameters<typeof LlmError>[1], 'provider'> = {}) {
        return new LlmError(category, { provider: this.id, ...details });
    }

    /** Most specific SDK class first; subclasses before their parents. */
    private mapSdkError(err: unknown, abortReason: AbortReason | null): LlmError {
        if (err instanceof LlmError) return err;
        if (err instanceof Anthropic.APIUserAbortError || abortReason) {
            return abortReason === 'deadline' ? this.error('timeout', { retryable: true }) : this.error('cancelled');
        }
        if (err instanceof Anthropic.APIConnectionTimeoutError) return this.error('timeout', { retryable: true });
        if (err instanceof Anthropic.APIConnectionError) return this.error('connection', { retryable: true });
        if (!(err instanceof Anthropic.APIError)) return this.error('provider_error', { retryable: true });

        const base = {
            status: err.status,
            requestId: err.requestID ?? null,
            providerCode: err.errorCode ?? null,
        };
        if (err instanceof Anthropic.AuthenticationError) return this.error('authentication', base);
        if (err instanceof Anthropic.PermissionDeniedError) return this.error('permission', base);
        if (err instanceof Anthropic.PaymentRequiredError) return this.error('billing', base);
        if (err instanceof Anthropic.NotFoundError) return this.error('not_found', base);
        if (err instanceof Anthropic.RateLimitError) {
            if (err.errorCode === 'enforced_spend_limit_reached') return this.error('spend_limit', base);
            return this.error('rate_limited', { ...base, retryable: true, retryAfterMs: retryAfterMs(err.headers) });
        }
        if (
            err instanceof Anthropic.BadRequestError ||
            err instanceof Anthropic.ContentTooLargeError ||
            err instanceof Anthropic.UnprocessableEntityError
        ) {
            return this.error('invalid_request', base);
        }
        if (err instanceof Anthropic.OverloadedError) {
            return this.error('overloaded', { ...base, retryable: true, retryAfterMs: retryAfterMs(err.headers) });
        }
        if (err instanceof Anthropic.GatewayTimeoutError || err instanceof Anthropic.RequestTimeoutError) {
            return this.error('timeout', { ...base, retryable: true });
        }
        return this.error('provider_error', { ...base, retryable: (err.status ?? 500) >= 500 });
    }
}

function usageOf(message: BetaMessage): LlmUsage {
    const u = message.usage;
    if (!u) return { ...ZERO_USAGE };
    return {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    };
}

function retryAfterMs(headers: Headers | undefined): number | undefined {
    const ms = Number(headers?.get('retry-after-ms'));
    if (Number.isFinite(ms) && ms > 0) return ms;
    const s = Number(headers?.get('retry-after'));
    return Number.isFinite(s) && s > 0 ? s * 1_000 : undefined;
}
