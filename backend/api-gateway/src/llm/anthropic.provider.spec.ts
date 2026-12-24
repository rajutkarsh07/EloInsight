import Anthropic from '@anthropic-ai/sdk';
import { moveExplanationJsonSchema, parseMoveExplanation } from '../coach/domain/explanation.schema';
import { FAKE_API_KEY, message, REQUEST } from './__fixtures__/llm-fixtures';
import { AnthropicLlmProvider, AnthropicProviderConfig, REFUSAL_FALLBACK_BETA } from './anthropic.provider';
import { LlmError } from './llm-error';

const CFG: AnthropicProviderConfig = {
    model: 'claude-opus-5-5',
    maxOutputTokens: 2_000,
    timeoutMs: 5_000,
    maxRetries: 1,
    effort: 'low',
    refusalFallback: true,
    promptCaching: true,
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.4, cacheWritePerMTok: 5 },
};

function setup(cfg: Partial<AnthropicProviderConfig> = {}) {
    const create = jest.fn();
    const provider = new AnthropicLlmProvider({ beta: { messages: { create } } }, { ...CFG, ...cfg });
    return { provider, create };
}

async function failure(p: Promise<unknown>): Promise<LlmError> {
    try {
        await p;
    } catch (err) {
        expect(err).toBeInstanceOf(LlmError);
        return err as LlmError;
    }
    throw new Error('expected the call to fail');
}

/** A real SDK error, built the way the SDK builds them from a response. */
function apiError(status: number, type: string, opts: { code?: string; headers?: Record<string, string> } = {}) {
    const body = { type: 'error', error: { type, message: 'provider text that may echo the prompt', ...(opts.code ? { details: { error_code: opts.code } } : {}) } };
    return Anthropic.APIError.generate(status, body, undefined, new Headers({ 'request-id': 'req_123', ...(opts.headers ?? {}) }));
}

describe('AnthropicLlmProvider', () => {
    describe('request shape', () => {
        it('sends one structured-output Messages request', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message());
            await provider.generateStructured(REQUEST);
            const [params, options] = create.mock.calls[0];
            expect(params).toEqual({
                model: 'claude-opus-5-5',
                max_tokens: 2_000,
                system: [{ type: 'text', text: REQUEST.system, cache_control: { type: 'ephemeral' } }],
                messages: [{ role: 'user', content: REQUEST.user }],
                output_config: { effort: 'low', format: { type: 'json_schema', schema: expect.objectContaining({ type: 'object' }) } },
                betas: [REFUSAL_FALLBACK_BETA],
                fallbacks: 'default',
            });
            // No thinking config, sampling parameters, tools or user identifiers.
            for (const key of ['thinking', 'temperature', 'top_p', 'top_k', 'tools', 'metadata']) expect(params).not.toHaveProperty(key);
            expect(options).toEqual({ signal: expect.any(AbortSignal), timeout: 5_000, maxRetries: 1 });
        });

        it('never sends refusal fallback for a model where it is not documented', () => {
            const { provider } = setup({ model: 'claude-some-future-model', refusalFallback: true });
            const params = provider.buildParams(REQUEST);
            expect(params).not.toHaveProperty('betas');
            expect(params).not.toHaveProperty('fallbacks');
            expect(provider.capabilities.refusalFallback).toBe(false);
        });

        it('requires a model', () => {
            expect(() => new AnthropicLlmProvider({ beta: { messages: { create: jest.fn() } } }, { ...CFG, model: '' })).toThrow(RangeError);
        });

        it('omits optional features when they are configured off', () => {
            const { provider } = setup({ effort: null, refusalFallback: false, promptCaching: false });
            const params = provider.buildParams(REQUEST);
            expect(params.system).toEqual([{ type: 'text', text: REQUEST.system }]);
            expect(params.output_config).toEqual({ format: { type: 'json_schema', schema: expect.any(Object) } });
            expect(params).not.toHaveProperty('betas');
            expect(params).not.toHaveProperty('fallbacks');
        });

        it('caps per-request token and time limits at the configured maximum', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message());
            await provider.generateStructured({ ...REQUEST, maxOutputTokens: 99_999, timeoutMs: 999_999 });
            expect(create.mock.calls[0][0].max_tokens).toBe(2_000);
            expect(create.mock.calls[0][1].timeout).toBe(5_000);
            await provider.generateStructured({ ...REQUEST, maxOutputTokens: 300, timeoutMs: 1_000 });
            expect(create.mock.calls[1][0].max_tokens).toBe(300);
            expect(create.mock.calls[1][1].timeout).toBe(1_000);
        });

        it('sends the coach move-explanation schema in a form structured outputs accept', () => {
            const { provider } = setup();
            const params = provider.buildParams({ system: 's', user: 'u', output: { name: 'move_explanation', jsonSchema: moveExplanationJsonSchema, validate: parseMoveExplanation } });
            const schema = (params.output_config!.format as { schema: Record<string, any> }).schema;
            expect(schema.type).toBe('object');
            expect(schema.additionalProperties).toBe(false);
            expect(Object.keys(schema.properties).sort()).toEqual(['concept', 'lesson', 'referencedMoves', 'summary', 'whatWasMissed', 'whyBestIsBetter']);
            expect(schema.properties.concept.enum).toContain('king_safety');
        });
    });

    describe('successful replies', () => {
        it('returns validated output with usage, cost and ids', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(Object.assign(message(), { _request_id: 'req_ok' }));
            const result = await provider.generateStructured(REQUEST);
            expect(result).toEqual({
                value: { answer: 'Qh4#', confidence: 'high' },
                usage: { inputTokens: 420, outputTokens: 80, cacheReadTokens: 300, cacheWriteTokens: 0 },
                provider: 'anthropic',
                model: 'claude-opus-5-5',
                servedModel: 'claude-opus-5-5',
                fallbackUsed: false,
                // 420*4 + 80*20 + 300*0.4 = 3,400 micro-USD
                costMicroUsd: 3_400,
                latencyMs: expect.any(Number),
                requestId: 'req_ok',
            });
        });

        it('reports cost as unknown without pricing', async () => {
            const { provider, create } = setup({ pricing: null });
            create.mockResolvedValue(message());
            await expect(provider.generateStructured(REQUEST)).resolves.toMatchObject({ costMicroUsd: null });
        });

        it('reports a refusal fallback and does not price it with the primary model’s rates', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(
                message({
                    model: 'claude-opus-4-8' as any,
                    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [{ type: 'fallback_message', model: 'claude-opus-4-8' }] } as any,
                }),
            );
            await expect(provider.generateStructured(REQUEST)).resolves.toMatchObject({ fallbackUsed: true, servedModel: 'claude-opus-4-8', costMicroUsd: null });
        });

        it('joins split text blocks and ignores thinking blocks', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(
                message({ content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: '{"answer":"Nc3",' }, { type: 'text', text: '"confidence":"low"}' }] as any }),
            );
            await expect(provider.generateStructured(REQUEST)).resolves.toMatchObject({ value: { answer: 'Nc3', confidence: 'low' } });
        });
    });

    describe('unusable replies', () => {
        it('identifies the model that actually answered, including a fallback', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(
                message({
                    model: 'claude-opus-4-8' as any,
                    stop_reason: 'refusal',
                    text: '',
                    usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [{ type: 'fallback_message', model: 'claude-opus-4-8' }] } as any,
                }),
            );
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category: 'refused', servedModel: 'claude-opus-4-8', fallbackUsed: true });
            create.mockResolvedValue(message({ text: 'not json' }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ servedModel: 'claude-opus-5-5', fallbackUsed: false });
        });

        it('refusal: reports the policy category and the tokens charged', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' } as any, text: '' }));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category: 'refused', refusalCategory: 'cyber', retryable: false, usage: { inputTokens: 420, outputTokens: 80 } });
            expect(err.isProviderFailure).toBe(false);
        });

        it('refusal without a named category', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message({ stop_reason: 'refusal', stop_details: null, text: '' }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'refused', refusalCategory: null });
        });

        it.each(['max_tokens', 'model_context_window_exceeded'])('%s: truncated, with usage', async (stop) => {
            const { provider, create } = setup();
            create.mockResolvedValue(message({ stop_reason: stop as any, text: '{"answer":"Qh' }));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category: 'truncated', usage: { outputTokens: 80 } });
        });

        it('malformed JSON: invalid_output without echoing the reply', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message({ text: 'Sure! Here is my answer: Qh4#' }));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category: 'invalid_output', issues: ['(root): reply is not valid JSON'] });
            expect(JSON.stringify(err)).not.toContain('Here is my answer');
        });

        it('schema mismatch: invalid_output listing paths and rules only', async () => {
            const { provider, create } = setup();
            create.mockResolvedValue(message({ text: JSON.stringify({ answer: 'x'.repeat(60), confidence: 'certain', extra: 'SECRET-REPLY-TEXT' }) }));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err.category).toBe('invalid_output');
            expect(err.issues!.length).toBeGreaterThanOrEqual(2);
            expect(err.issues!.join(' ')).toMatch(/answer/);
            expect(JSON.stringify(err)).not.toContain('SECRET-REPLY-TEXT');
        });

        it('schema_enforcement_failed, server_timeout and unexpected stops', async () => {
            const { provider, create } = setup();
            create.mockResolvedValueOnce(message({ stop_reason: 'schema_enforcement_failed' as any }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'invalid_output' });
            create.mockResolvedValueOnce(message({ stop_reason: 'server_timeout' as any }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'timeout', retryable: true });
            create.mockResolvedValueOnce(message({ stop_reason: 'tool_use' }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'provider_error' });
        });
    });

    describe('SDK errors', () => {
        it.each([
            [401, 'authentication_error', 'authentication', false],
            [403, 'permission_error', 'permission', false],
            [402, 'billing_error', 'billing', false],
            [404, 'not_found_error', 'not_found', false],
            [400, 'invalid_request_error', 'invalid_request', false],
            [413, 'request_too_large', 'invalid_request', false],
            [529, 'overloaded_error', 'overloaded', true],
            [504, 'timeout_error', 'timeout', true],
            [500, 'api_error', 'provider_error', true],
        ])('HTTP %i %s → %s', async (status, type, category, retryable) => {
            const { provider, create } = setup();
            create.mockRejectedValue(apiError(status, type));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category, status, retryable, requestId: 'req_123' });
            expect(err.message).toBe(`anthropic request failed: ${category} (HTTP ${status})`);
        });

        it('rate limit: retryable, with the server’s retry-after', async () => {
            const { provider, create } = setup();
            create.mockRejectedValue(apiError(429, 'rate_limit_error', { headers: { 'retry-after': '7' } }));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(err).toMatchObject({ category: 'rate_limited', retryable: true, retryAfterMs: 7_000 });
            expect(err.isProviderFailure).toBe(true);
        });

        it('monthly spend cap is not a rate limit', async () => {
            const { provider, create } = setup();
            create.mockRejectedValue(apiError(429, 'rate_limit_error', { code: 'enforced_spend_limit_reached' }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({
                category: 'spend_limit',
                retryable: false,
                providerCode: 'enforced_spend_limit_reached',
            });
        });

        it('network failures and SDK timeouts', async () => {
            const { provider, create } = setup();
            create.mockRejectedValueOnce(new Anthropic.APIConnectionTimeoutError());
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'timeout', retryable: true });
            create.mockRejectedValueOnce(new Anthropic.APIConnectionError({ message: 'ECONNRESET' }));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'connection', retryable: true });
            create.mockRejectedValueOnce(new TypeError('something odd'));
            await expect(failure(provider.generateStructured(REQUEST))).resolves.toMatchObject({ category: 'provider_error' });
        });

        it('never surfaces provider text in the error', async () => {
            const { provider, create } = setup();
            create.mockRejectedValue(apiError(400, 'invalid_request_error'));
            const err = await failure(provider.generateStructured(REQUEST));
            expect(`${err.message} ${JSON.stringify(err)}`).not.toContain('may echo the prompt');
            expect(err).not.toHaveProperty('cause');
        });
    });

    describe('timeouts and cancellation', () => {
        /** A create() that only settles when its signal aborts, like the SDK. */
        function hanging(create: jest.Mock) {
            create.mockImplementation(
                (_p, opts: { signal: AbortSignal }) =>
                    new Promise((_r, reject) => opts.signal.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError()))),
            );
        }

        it('aborts the call at the overall deadline and reports timeout', async () => {
            const { provider, create } = setup();
            hanging(create);
            const started = Date.now();
            const err = await failure(provider.generateStructured({ ...REQUEST, timeoutMs: 50 }));
            expect(err).toMatchObject({ category: 'timeout', retryable: true });
            expect(Date.now() - started).toBeLessThan(1_000);
        });

        it('cancels when the caller aborts, and reports cancelled (not a provider failure)', async () => {
            const { provider, create } = setup();
            hanging(create);
            const caller = new AbortController();
            const pending = provider.generateStructured({ ...REQUEST, signal: caller.signal });
            setTimeout(() => caller.abort(), 10);
            const err = await failure(pending);
            expect(err.category).toBe('cancelled');
            expect(err.isProviderFailure).toBe(false);
        });

        it('does not call the API when already cancelled', async () => {
            const { provider, create } = setup();
            const caller = new AbortController();
            caller.abort();
            await expect(failure(provider.generateStructured({ ...REQUEST, signal: caller.signal }))).resolves.toMatchObject({ category: 'cancelled' });
            expect(create).not.toHaveBeenCalled();
        });
    });

    describe('capabilities and secrets', () => {
        it('declares its capabilities', () => {
            expect(setup().provider.describe()).toEqual({
                provider: 'anthropic',
                model: 'claude-opus-5-5',
                capabilities: { enabled: true, structuredOutput: 'native', promptCaching: true, refusalFallback: true, cancellation: true, maxOutputTokens: 2_000, timeoutMs: 5_000 },
            });
        });

        it('never exposes the client (which holds the key) through serialisation', () => {
            const client = { apiKey: FAKE_API_KEY, beta: { messages: { create: jest.fn() } } };
            const provider = new AnthropicLlmProvider(client, CFG);
            expect(JSON.stringify(provider)).not.toContain(FAKE_API_KEY);
            expect(Object.values(provider).some((v) => v === client)).toBe(false);
            expect(require('util').inspect(provider, { depth: 5 })).not.toContain(FAKE_API_KEY);
        });
    });
});
